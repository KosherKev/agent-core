// The ledger's capability kind (call_capability build spec s4.1): one MCP tool call counted against max_tool_calls and the
// grant's own max_calls for that capability, across all runs, with a refund only on release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger, LedgerError, sha256, buildReport } from '../src/ledger/index.js';
import { createMeter, GrantError } from '../src/grant/index.js';
import { makeGrant } from './builder-mock.js';

const tdir = () => join(mkdtempSync(join(tmpdir(), 'ledger-cap-')), 'l');
const grant = (over = {}) => ({ schema_version: '1', task_id: 'g-cap', scope: { repos: ['agent-core'], paths: ['docs/'] }, budget: { max_usd: 0.001, max_tool_calls: 5 }, expires_at: '2099-01-01T00:00:00Z', allowed_risk_tiers: ['low'], ...over });
const fileOf = (dir) => join(dir, readdirSync(dir).filter((n) => n.endsWith('.jsonl'))[0]);
const lines = (dir) => readFileSync(fileOf(dir), 'utf8').trim().split('\n');
const refuses = (fn, kind) => assert.throws(fn, (e) => e instanceof LedgerError && (kind === undefined || e.kind === kind), `expected LedgerError(${kind})`);
/** Append a line with a valid chain, so only its content can make it refuse. */
const forge = (dir, body) => {
  const ls = lines(dir);
  const last = JSON.parse(ls[ls.length - 1]);
  ls.push(JSON.stringify({ v: 1, seq: last.seq + 1, at: new Date().toISOString(), prev: sha256(ls[ls.length - 1]), ...body }));
  writeFileSync(fileOf(dir), ls.join('\n') + '\n');
};

test('capability: a reservation counts one call and one per-capability call, and the line names the capability with no money', () => {
  const dir = tdir(); const l = openLedger(dir);
  const r = l.openRun(grant(), 'run-1');
  const id = r.reserveCapability('stub.echo', 2);
  const s = r.remaining();
  assert.equal(s.calls_used, 1);
  assert.deepEqual(s.capability_calls, { 'stub.echo': 1 });
  assert.equal(s.open_micro, 0);
  const e = JSON.parse(lines(dir).at(-1));
  assert.deepEqual({ type: e.type, kind: e.kind, capability: e.capability, micro: e.micro, calls: e.calls, rid: e.rid }, { type: 'reserve', kind: 'capability', capability: 'stub.echo', micro: 0, calls: 1, rid: id });
});

test('capability: settle keeps both counts; release refunds both', () => {
  const dir = tdir(); const l = openLedger(dir);
  const r = l.openRun(grant(), 'run-1');
  r.settle(r.reserveCapability('stub.echo', 3), 0);
  assert.equal(r.remaining().calls_used, 1);
  assert.deepEqual(r.remaining().capability_calls, { 'stub.echo': 1 });
  r.release(r.reserveCapability('stub.echo', 3));
  assert.equal(r.remaining().calls_used, 1, 'the released call is refunded');
  assert.deepEqual(r.remaining().capability_calls, { 'stub.echo': 1 });
  r.release(r.reserveCapability('stub.hang', 3));
  assert.deepEqual(r.remaining().capability_calls, { 'stub.echo': 1 }, 'a capability back at zero is left out of the summary');
});

test('capability: max_calls is shared across runs and refuses with capability_calls_exhausted; a crashed (open) call keeps counting', () => {
  const dir = tdir(); const l = openLedger(dir);
  const r1 = l.openRun(grant(), 'run-1');
  r1.settle(r1.reserveCapability('stub.echo', 2), 0);
  r1.endRun('completed');
  const r2 = l.openRun(grant(), 'run-2');
  r2.reserveCapability('stub.echo', 2); // never settled: a crash
  refuses(() => r2.reserveCapability('stub.echo', 2), 'capability_calls_exhausted');
  refuses(() => openLedger(dir).openRun(grant(), 'run-3').reserveCapability('stub.echo', 2), 'capability_calls_exhausted');
  // another capability on the same grant has its own count
  assert.ok(openLedger(dir).openRun(grant(), 'run-4').reserveCapability('stub.hang', 2));
});

test('capability: max_tool_calls covers capability calls and tool calls together', () => {
  const dir = tdir(); const l = openLedger(dir);
  const r = l.openRun(grant({ budget: { max_usd: 0.001, max_tool_calls: 2 } }), 'run-1');
  r.reserveTool();
  r.reserveCapability('stub.echo', 5);
  refuses(() => r.reserveCapability('stub.echo', 5), 'tool_calls');
  refuses(() => r.reserveTool(), 'tool_calls');
});

test('capability: malformed input is refused and appends nothing', () => {
  const dir = tdir(); const l = openLedger(dir);
  const r = l.openRun(grant(), 'run-1');
  const n = lines(dir).length;
  for (const [name, max] of [['Stub.echo', 1], ['stub', 1], ['stub.', 1], ['stub.echo', 0], ['stub.echo', 1.5], [42, 1], ['stub.echo/../x', 1]]) refuses(() => r.reserveCapability(name, max), 'ledger');
  refuses(() => r.reserve({ kind: 'capability', micro: 0, calls: 1 }), 'ledger');
  assert.equal(lines(dir).length, n);
});

test('capability: replay refuses forged capability lines (money, two calls, a bad name, a capability on a tool line, an unknown kind)', () => {
  const bodies = [
    { kind: 'capability', capability: 'stub.echo', micro: 1, calls: 1 },
    { kind: 'capability', capability: 'stub.echo', micro: 0, calls: 2 },
    { kind: 'capability', capability: 'Bad', micro: 0, calls: 1 },
    { kind: 'capability', micro: 0, calls: 1 },
    { kind: 'tool', capability: 'stub.echo', micro: 0, calls: 1 },
    { kind: 'refund', micro: 0, calls: 1 },
  ];
  for (const b of bodies) {
    const dir = tdir(); const l = openLedger(dir);
    const r = l.openRun(grant(), 'run-1');
    forge(dir, { type: 'reserve', run_id: 'run-1', rid: 'run-1#1', ...b });
    refuses(() => r.remaining(), 'ledger');
  }
});

test('capability: an old ledger with no capability line replays exactly as before (an empty capability_calls)', () => {
  const dir = tdir(); const l = openLedger(dir);
  const r = l.openRun(grant(), 'run-1');
  r.settle(r.reserve({ micro: 100 }), 100); r.reserveTool(); r.endRun('completed');
  const s = openLedger(dir).remaining(grant());
  assert.equal(s.settled_micro, 100); assert.equal(s.calls_used, 1);
  assert.deepEqual(s.capability_calls, {});
  assert.deepEqual(openLedger(tdir()).remaining(grant()).capability_calls, {}, 'an unused grant has an empty map too');
});

test('capability: the report lists capability calls only when there are some', () => {
  const dir = tdir(); const l = openLedger(dir);
  const r = l.openRun(grant(), 'run-1');
  r.settle(r.reserve({ micro: 10 }), 10);
  const before = buildReport(dir);
  assert.doesNotMatch(JSON.stringify(before), /capability calls/);
  r.settle(r.reserveCapability('stub.echo', 2), 0);
  r.settle(r.reserveCapability('stub.echo', 2), 0);
  assert.match(JSON.stringify(buildReport(dir)), /capability calls: +stub\.echo 2/);
});

// --- the meter ---

const T0 = Date.parse('2030-01-01T00:00:00Z');
const meterGrant = (calls = 3) => makeGrant({ budget: { max_usd: 1, max_tool_calls: calls }, expires_at: '2030-01-01T01:00:00Z' });
const meter = (g, over = {}) => createMeter(g, { now: () => T0, model: 'v/x:free', ...over });
const throwsLimit = (fn, limit) => assert.throws(fn, (e) => e instanceof GrantError && e.limit === limit, `expected GrantError(${limit})`);

test('meter: reserveCapability counts per capability and against max_tool_calls; release refunds; settle keeps', () => {
  const m = meter(meterGrant(3));
  const a = m.reserveCapability('stub.echo', 2);
  m.settleCapability(a);
  const b = m.reserveCapability('stub.echo', 2);
  throwsLimit(() => m.reserveCapability('stub.echo', 2), 'capability_calls_exhausted');
  m.releaseCapability(b);
  const c = m.reserveCapability('stub.echo', 2);
  m.settleCapability(c);
  m.reserveCapability('stub.hang', 5);
  throwsLimit(() => m.reserveCapability('stub.hang', 5), 'tool_calls');
  throwsLimit(() => m.checkTool(), 'tool_calls');
});

test('meter: settle or release of an unknown or closed reservation refuses; malformed input refuses', () => {
  const m = meter(meterGrant(3));
  const a = m.reserveCapability('stub.echo', 2);
  m.settleCapability(a);
  throwsLimit(() => m.settleCapability(a), 'internal');
  throwsLimit(() => m.releaseCapability(a), 'internal');
  throwsLimit(() => m.releaseCapability('nope'), 'internal');
  throwsLimit(() => m.reserveCapability('stub.echo', 0), 'grant');
  throwsLimit(() => m.reserveCapability(7, 1), 'grant');
});

test('meter: an expired grant refuses a capability reservation', () => {
  const m = meter(meterGrant(3), { now: () => Date.parse('2030-01-01T02:00:00Z') });
  assert.throws(() => m.reserveCapability('stub.echo', 2), (e) => e instanceof GrantError && (e.limit === 'expiry' || e.limit === 'clock'));
});

test('meter over a ledger: the ledger count wins across runs and maps to the same limits', () => {
  const dir = tdir(); const l = openLedger(dir);
  const g = meterGrant(3);
  const m1 = meter(g, { ledger: l, runId: 'run-1' });
  m1.settleCapability(m1.reserveCapability('stub.echo', 2));
  const m2 = meter(g, { ledger: l, runId: 'run-2' });
  m2.settleCapability(m2.reserveCapability('stub.echo', 2));
  throwsLimit(() => m2.reserveCapability('stub.echo', 2), 'capability_calls_exhausted');
  const id = m2.reserveCapability('stub.hang', 2);
  m2.releaseCapability(id);
  assert.equal(l.remaining(g).calls_used, 2);
  assert.deepEqual(l.remaining(g).capability_calls, { 'stub.echo': 2 });
});
