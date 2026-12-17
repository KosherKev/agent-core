import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, grantHash, createApprovedGrants, approveGrant, listApproved, revokeGrant, preflightApprove } from '../src/gateway/grants.js';
import { main, EXIT, USAGE, ask, startGateway, grantsDirMissing } from '../src/gateway/cli.js';
import { request } from '../src/gateway/client.js';
import { rmdirSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { runDoctor } from '../src/gateway/doctor.js';
import { createGatewayApi } from '../src/gateway/api.js';
import { loadConfig, validateConfig, defaultConfig } from '../src/gateway/config.js';
import { runInit } from '../src/gateway/init.js';
import { createFileLedgerStore } from '../src/gateway/store.js';
import { createRunStore } from '../src/gateway/runs.js';
import { loadCredentials } from '../src/gateway/credentials.js';
import { loadPriceTable } from '../src/grant/index.js';
import { tempHome, makeApi, makeGrant, approveAll, PAID_TABLE } from './gateway-helpers.js';

const UID = typeof process.getuid === 'function' ? process.getuid() : 1000;
const tmp = () => mkdtempSync(join(tmpdir(), 'gw-grants-'));
const grantsDir = () => { const d = tmp(); chmodSync(d, 0o700); return d; };
const g = (over = {}) => makeGrant(over);
const NOW = Date.parse('2026-11-29T00:00:00Z');
const FUTURE = '2099-01-01T00:00:00Z';

// ---------- canonicalize and hash ----------
test('canonicalize: output does not depend on key order, at any level', () => {
  assert.equal(canonicalize({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }), canonicalize({ a: { c: null, d: [3, { x: 2, y: 1 }] }, b: 1 }));
  assert.equal(canonicalize({ b: 1, a: [true, null, 'xé'] }), '{"a":[true,null,"xé"],"b":1}');
  assert.equal(canonicalize([2, 1]), '[2,1]'); // array order is kept
  assert.equal(canonicalize(Object.create(null)), '{}');
});

test('canonicalize: refuses undefined, functions, symbols, bigint, non-finite numbers, non-plain objects, holes and depth over 20', () => {
  for (const bad of [undefined, () => 1, Symbol('x'), 10n, NaN, Infinity, -Infinity, new Date(0), new Map(), new (class A {})(), /x/, { a: undefined }, { a: () => 1 }, { [Symbol('k')]: 1 }, [1, , 3], [undefined]]) {
    assert.throws(() => canonicalize(bad), TypeError, String(bad));
  }
  let ok = 1; for (let i = 0; i < 20; i += 1) ok = [ok];
  assert.doesNotThrow(() => canonicalize(ok)); // 20 levels of array around a leaf
  assert.throws(() => canonicalize([ok]), /deeper than 20/);
  let o = {}; for (let i = 0; i < 25; i += 1) o = { a: o };
  assert.throws(() => canonicalize(o), /deeper than 20/);
});

test('grantHash: fixed vectors (sha256 of the UTF-8 canonical text)', () => {
  assert.equal(grantHash({}), '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  assert.equal(grantHash([]), '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
  assert.equal(grantHash({ b: 1, a: [true, null, 'xé'] }), 'dd658fd01d6b53d0a239f98be8320cb849416ab745d76521fc4f59c994f76845');
  const vec = { schema_version: '1', task_id: 't-vec', scope: { repos: ['r'], paths: ['a/'] }, budget: { max_usd: 1, max_tool_calls: 10 }, expires_at: FUTURE.replace('2099-01-01', '2099-01-01'), allowed_risk_tiers: ['low'] };
  assert.equal(canonicalize(vec), '{"allowed_risk_tiers":["low"],"budget":{"max_tool_calls":10,"max_usd":1},"expires_at":"2099-01-01T00:00:00Z","schema_version":"1","scope":{"paths":["a/"],"repos":["r"]},"task_id":"t-vec"}');
  assert.equal(grantHash(vec), '51b2ad0dc6cf9c5892e0cff9044f7791d0f8b351a5e4e18442f8a15c0292f23b');
  assert.match(grantHash(g()), /^[0-9a-f]{64}$/);
});

// ---------- check, with injected stat ----------
const dirSt = (o = {}) => ({ isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false, uid: 1000, mode: 0o040700, size: 0, ...o });
const fileSt = (o = {}) => ({ isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true, uid: 1000, mode: 0o100600, size: 100, ...o });
function fakes(grant, { dir = {}, file = {}, text, throwRead, missingFile } = {}) {
  const hash = grantHash(grant); const D = '/fake/grants'; const F = `${D}/${hash}.json`;
  const stat = (p) => {
    if (p === D) { if (dir === null) { const e = new Error('x'); e.code = 'ENOENT'; throw e; } return dirSt(dir); }
    if (p === F) { if (missingFile) { const e = new Error('x'); e.code = 'ENOENT'; throw e; } return fileSt(file); }
    throw new Error('unexpected path');
  };
  const readFile = () => { if (throwRead) throw new Error('EIO'); return text ?? canonicalize(grant); };
  return createApprovedGrants(D, { stat, readFile, getuid: () => 1000 });
}

test('check: passes when the directory and the file are exactly right, and returns the hash', () => {
  const grant = g();
  assert.deepEqual(fakes(grant).check(grant), { ok: true, hash: grantHash(grant) });
});

test('check: every failure is ok:false with a reason (fail closed)', () => {
  const grant = g();
  const cases = [
    ['dir missing', { dir: null }, /cannot be inspected/],
    ['dir is a symlink', { dir: { isSymbolicLink: () => true, isDirectory: () => false } }, /not a plain directory/],
    ['dir is a file', { dir: { isDirectory: () => false } }, /not a plain directory/],
    ['dir owned by another uid', { dir: { uid: 1001 } }, /owned by uid 1001/],
    ['dir group bits', { dir: { mode: 0o040750 } }, /mode is 750/],
    ['dir other bits', { dir: { mode: 0o040701 } }, /mode is 701/],
    ['file missing', { missingFile: true }, /no approval file/],
    ['file is a symlink', { file: { isSymbolicLink: () => true, isFile: () => false } }, /not a regular file/],
    ['file is a directory', { file: { isFile: () => false } }, /not a regular file/],
    ['file owned by another uid', { file: { uid: 0 } }, /owned by uid 0/],
    ['file group readable', { file: { mode: 0o100640 } }, /mode is 640/],
    ['file other readable', { file: { mode: 0o100604 } }, /mode is 604/],
    ['file over 64 KiB', { file: { size: 64 * 1024 + 1 } }, /larger than 64 KiB/],
    ['read throws', { throwRead: true }, /unreadable/],
    ['not JSON', { text: '{nope' }, /unreadable or not valid JSON/],
    ['content does not hash to its name', { text: canonicalize({ ...grant, task_id: 'other' }) }, /does not match its name/],
    ['content is not a string', { text: 42 }, /could not be read as text/],
  ];
  for (const [name, opts, why] of cases) {
    const r = fakes(grant, opts).check(grant);
    assert.equal(r.ok, false, name); assert.match(r.reason, why, name);
  }
  assert.equal(fakes(grant, { file: { size: 64 * 1024 } }).check(grant).ok, true); // exactly 64 KiB is allowed
});

test('check: a grant that cannot be canonicalized, or a throwing stat, is refused and never throws', () => {
  const c = createApprovedGrants('/fake', { stat: () => { throw new Error('boom'); }, readFile: () => '', getuid: () => 1 });
  assert.equal(c.check(g()).ok, false);
  assert.equal(c.check(undefined).ok, false);
  assert.equal(c.check({ a: () => 1 }).ok, false);
  assert.equal(c.check(null).ok, false);
});

test('check: a file whose text re-canonicalizes to the right hash but under a different name is refused', () => {
  const a = g(); const b = g();
  const D = '/fake/grants'; const files = { [`${D}/${grantHash(a)}.json`]: canonicalize(b) };
  const c = createApprovedGrants(D, { stat: (p) => (p === D ? dirSt() : fileSt()), readFile: (p) => files[p], getuid: () => 1000 });
  assert.equal(c.check(a).ok, false);
});

// ---------- approve, list, revoke on a real directory ----------
test('approveGrant: writes canonical text at <hash>.json mode 0600, leaves no temp file, and check then passes', () => {
  const dir = grantsDir(); const grant = g({ expires_at: FUTURE });
  const r = approveGrant({ dir, grant, now: NOW });
  assert.equal(r.created, true); assert.equal(r.hash, grantHash(grant));
  const f = join(dir, `${r.hash}.json`);
  assert.equal(readFileSync(f, 'utf8'), canonicalize(grant));
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), [`${r.hash}.json`]);
  assert.deepEqual(createApprovedGrants(dir).check(grant), { ok: true, hash: r.hash });
  // key order does not matter: the same grant with keys shuffled is the same approval
  const shuffled = Object.fromEntries(Object.entries(grant).reverse());
  assert.deepEqual(createApprovedGrants(dir).check(shuffled), { ok: true, hash: r.hash });
});

test('approveGrant: approving the same grant again is a no-op success', () => {
  const dir = grantsDir(); const grant = g();
  assert.equal(approveGrant({ dir, grant, now: NOW }).created, true);
  const before = statSync(join(dir, `${grantHash(grant)}.json`)).mtimeMs;
  const again = approveGrant({ dir, grant, now: NOW });
  assert.equal(again.created, false); assert.equal(readdirSync(dir).length, 1);
  assert.equal(statSync(join(dir, `${grantHash(grant)}.json`)).mtimeMs, before);
});

test('approveGrant: one grant per task; an expired grant is refused; nothing is written on a refusal', () => {
  const dir = grantsDir(); const a = g({ task_id: 'same-task' });
  approveGrant({ dir, grant: a, now: NOW });
  const b = { ...a, budget: { max_usd: 2, max_tool_calls: 10 } };
  assert.throws(() => approveGrant({ dir, grant: b, now: NOW }), /already has a different approved grant/);
  assert.equal(readdirSync(dir).length, 1);
  assert.throws(() => approveGrant({ dir, grant: g({ task_id: 'late', expires_at: '2020-01-01T00:00:00Z' }), now: NOW }), /already expired/);
  assert.throws(() => approveGrant({ dir, grant: g({ task_id: 'bad', expires_at: 'soon' }), now: NOW }), /not a valid date-time/);
  assert.equal(readdirSync(dir).length, 1);
  revokeGrant(dir, grantHash(a));
  assert.equal(approveGrant({ dir, grant: b, now: NOW }).created, true); // after a revoke the task may have a new grant
});

test('approveGrant: an unreadable approval blocks a new one (it could hide a duplicate task); revoke clears it', () => {
  const dir = grantsDir(); const a = g({ task_id: 'tt' });
  approveGrant({ dir, grant: a, now: NOW });
  writeFileSync(join(dir, `${'a'.repeat(64)}.json`), 'garbage', { mode: 0o600 });
  assert.throws(() => approveGrant({ dir, grant: g({ task_id: 'other' }), now: NOW }), /cannot be read/);
  revokeGrant(dir, 'a'.repeat(64));
  assert.equal(approveGrant({ dir, grant: g({ task_id: 'other' }), now: NOW }).created, true);
});

test('approveGrant, listApproved and revokeGrant refuse an unsafe directory', () => {
  const loose = tmp(); chmodSync(loose, 0o755);
  assert.throws(() => approveGrant({ dir: loose, grant: g(), now: NOW }), /mode is 755/);
  assert.throws(() => listApproved(loose), /mode is 755/);
  assert.throws(() => revokeGrant(loose, 'a'.repeat(64)), /mode is 755/);
  const real = grantsDir(); const link = join(tmp(), 'link'); symlinkSync(real, link);
  assert.throws(() => listApproved(link), /not a plain directory/);
  assert.throws(() => listApproved(join(tmp(), 'missing')), /cannot be inspected/);
});

test('listApproved: lists approvals sorted by hash, shows unreadable entries, ignores other names', () => {
  const dir = grantsDir(); const a = g(); const b = g();
  approveGrant({ dir, grant: a, now: NOW }); approveGrant({ dir, grant: b, now: NOW });
  writeFileSync(join(dir, '.tmp-leftover'), 'x', { mode: 0o600 });
  writeFileSync(join(dir, 'README.txt'), 'x', { mode: 0o600 });
  writeFileSync(join(dir, `${'b'.repeat(64)}.json`), '{}', { mode: 0o600 });
  const all = listApproved(dir);
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((x) => x.hash), [...all.map((x) => x.hash)].sort());
  assert.equal(all.filter((x) => x.ok).length, 2);
  assert.match(all.find((x) => !x.ok).reason, /does not match its name/);
});

test('revokeGrant: deletes the approval so check fails; unknown or malformed hashes are errors', () => {
  const dir = grantsDir(); const grant = g();
  const { hash } = approveGrant({ dir, grant, now: NOW });
  revokeGrant(dir, hash);
  assert.equal(createApprovedGrants(dir).check(grant).ok, false);
  assert.throws(() => revokeGrant(dir, hash), /no approved grant has this hash/);
  for (const bad of ['', 'abc', 'G'.repeat(64), '../x', undefined, 'A'.repeat(64)]) assert.throws(() => revokeGrant(dir, bad), /64 lowercase hex/);
});

// ---------- config, init ----------
test('config: grants_dir is optional (default grants), must be inside AGENT_HOME and not AGENT_HOME; config_version stays 1', () => {
  const home = '/h/agent';
  const base = defaultConfig({ gatewayUid: 1, runnerUid: 2, socketDir: '/run/x' });
  assert.equal(base.grants_dir, 'grants'); assert.equal(base.config_version, 1);
  const { grants_dir, ...old } = base;
  const v0 = validateConfig(old, home); assert.equal(v0.valid, true, v0.errors?.join()); assert.equal(v0.config.grants_dir, '/h/agent/grants');
  assert.equal(validateConfig({ ...base, grants_dir: 'sub/g' }, home).config.grants_dir, '/h/agent/sub/g');
  assert.equal(validateConfig({ ...base, grants_dir: '/h/agent/abs' }, home).valid, true);
  for (const bad of ['/elsewhere', '..', '../g', '.', '/h/agent', '', 5]) assert.equal(validateConfig({ ...base, grants_dir: bad }, home).valid, false, String(bad));
});

test('init creates the grants directory with mode 0700 and keeps an existing one', () => {
  const home = join(tmp(), 'home');
  const r = runInit({ home });
  const gd = join(home, 'grants');
  assert.ok(r.made.includes(gd)); assert.equal(statSync(gd).mode & 0o777, 0o700);
  assert.ok(runInit({ home }).kept.includes(gd));
});

// ---------- the api ----------
test('openRun: a grant that is not approved gets grant_not_approved with a 12 hex hash prefix, and nothing is opened', async () => {
  const t = tempHome(); const logs = [];
  const credentials = loadCredentials(t.config.credentials_file);
  const store = createFileLedgerStore(t.config.ledger_dir, {}); const runs = createRunStore(t.config.runs_dir, {});
  const grant = g();
  const checks = [];
  const api = createGatewayApi({ config: t.config, store, runs, credentials, priceTable: loadPriceTable().table, log: (l) => logs.push(l), approvals: (x) => { checks.push(x); return { ok: false, reason: 'no approval file for this grant' }; } });
  const r = await api.handle({ id: 1, method: 'openRun', params: { run_id: 'u1', grant } });
  assert.equal(r.ok, false); assert.equal(r.error.code, 'grant_not_approved');
  assert.equal(r.error.message, `grant is not approved on this gateway; refusing (hash ${grantHash(grant).slice(0, 12)})`);
  assert.equal(checks.length, 1);
  assert.equal(runs.exists('u1'), false);
  assert.deepEqual(existsSync(t.config.runs_dir) ? readdirSync(t.config.runs_dir) : [], []); // no run file, no spend file
  assert.deepEqual(existsSync(t.config.ledger_dir) ? readdirSync(t.config.ledger_dir) : [], []); // no ledger entry
  const again = await api.handle({ id: 2, method: 'openRun', params: { run_id: 'u1', grant } });
  assert.equal(again.error.code, 'grant_not_approved'); // the run id was not used up
});

test('openRun: without an approvals function EVERY grant is refused (no default allow)', async () => {
  const t = tempHome();
  const credentials = loadCredentials(t.config.credentials_file);
  const api = createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials, priceTable: loadPriceTable().table });
  for (const approvals of [undefined, null, 'yes', {}, true]) {
    const a = approvals === undefined ? api : createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials, priceTable: loadPriceTable().table, approvals });
    const r = await a.handle({ id: 1, method: 'openRun', params: { run_id: 'n1', grant: g() } });
    assert.equal(r.error.code, 'grant_not_approved', String(approvals));
  }
  assert.deepEqual(readdirSync(t.config.runs_dir), []);
});

test('openRun: an approvals function that throws, answers ok:false, or answers anything but ok:true refuses', async () => {
  const t = tempHome();
  const credentials = loadCredentials(t.config.credentials_file);
  for (const approvals of [() => { throw new Error('boom'); }, () => ({ ok: false }), () => ({ ok: 'true' }), () => undefined, () => null, () => ({})]) {
    const api = createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials, priceTable: loadPriceTable().table, approvals });
    assert.equal((await api.handle({ id: 1, method: 'openRun', params: { run_id: 'x1', grant: g() } })).error.code, 'grant_not_approved');
  }
});

test('openRun: an invalid grant is still invalid_grant (structure first), and the approval is asked only for a valid grant', async () => {
  const t = tempHome(); let asked = 0;
  const credentials = loadCredentials(t.config.credentials_file);
  const api = createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials, priceTable: loadPriceTable().table, approvals: () => { asked += 1; return { ok: true }; } });
  assert.equal((await api.handle({ id: 1, method: 'openRun', params: { run_id: 'i1', grant: { nope: 1 } } })).error.code, 'invalid_grant');
  assert.equal(asked, 0);
});

test('openRun with a real approved-grants directory: only the approved grant opens; an approved grant keeps its budget and expiry behaviour', async () => {
  const t = tempHome(); const logs = [];
  const credentials = loadCredentials(t.config.credentials_file);
  const approvals = createApprovedGrants(t.config.grants_dir).check;
  const api = createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials, priceTable: loadPriceTable().table, approvals, log: (l) => logs.push(l) });
  const grant = g({ budget: { max_usd: 1, max_tool_calls: 2 } });
  assert.equal((await api.handle({ id: 1, method: 'openRun', params: { run_id: 'a1', grant } })).error.code, 'grant_not_approved');
  approveGrant({ dir: t.config.grants_dir, grant });
  const ok = await api.handle({ id: 2, method: 'openRun', params: { run_id: 'a1', grant } });
  assert.equal(ok.ok, true);
  assert.equal(ok.budget.max_tool_calls, 2); // the meter is the same as before: this is the approved grant's budget
  const other = await api.handle({ id: 3, method: 'openRun', params: { run_id: 'a2', grant: { ...grant, budget: { max_usd: 100, max_tool_calls: 2 } } } });
  assert.equal(other.error.code, 'grant_not_approved'); // a runner-edited budget is a different grant
  // revoke blocks NEW runs only: the open run still answers
  revokeGrant(t.config.grants_dir, grantHash(grant));
  assert.equal((await api.handle({ id: 4, method: 'openRun', params: { run_id: 'a3', grant } })).error.code, 'grant_not_approved');
  assert.equal((await api.handle({ id: 5, method: 'endRun', params: { run_id: 'a1', outcome: 'ok' } })).ok, true);
});

test('an approved grant keeps the existing expiry behaviour: the meter refuses a reservation after expires_at', async () => {
  const t = tempHome(); let clock = NOW;
  const { api } = makeApi({ ...t, now: () => clock, priceTable: PAID_TABLE });
  const grant = g({ expires_at: '2026-11-30T00:00:00Z' });
  assert.equal((await api.handle({ id: 1, method: 'openRun', params: { run_id: 'e1', grant } })).ok, true);
  const ask = (id) => api.handle({ id, method: 'reserve', params: { run_id: 'e1', provider: 'mockprov', model: 'paid/model', input: 'hi', max_tokens: 10 } });
  assert.equal((await ask(2)).ok, true);
  clock = Date.parse('2026-12-02T00:00:00Z');
  const late = await ask(3);
  assert.equal(late.ok, false); assert.notEqual(late.error.code, 'grant_not_approved');
});

test('test helper approveAll approves everything and exists only in test code', () => {
  assert.equal(approveAll(g()).ok, true);
  for (const f of readdirSync(new URL('../src/gateway/', import.meta.url))) assert.ok(!readFileSync(new URL(`../src/gateway/${f}`, import.meta.url), 'utf8').includes('approveAll'), f);
});

// ---------- the CLI ----------
function cli(t, argv, deps = {}) {
  const out = []; const err = [];
  return main(argv, { env: { AGENT_HOME: t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => UID, now: () => NOW, isTTY: false, ...deps } }).then((code) => ({ code, out: out.join('\n'), err: err.join('\n') }));
}
const grantFile = (grant) => { const f = join(tmp(), 'grant.json'); writeFileSync(f, JSON.stringify(grant, null, 2)); return f; };

test('agent grant: refused for any process that is not the gateway user', async () => {
  const t = tempHome(); const f = grantFile(g());
  for (const argv of [['grant', 'approve', f, '--yes'], ['grant', 'list'], ['grant', 'revoke', 'a'.repeat(12)]]) {
    const r = await cli(t, argv, { getuid: () => UID + 1 });
    assert.equal(r.code, EXIT.FAILED); assert.match(r.err, /only the gateway user/);
  }
  assert.deepEqual(readdirSync(t.config.grants_dir), []);
  const noCfg = await cli({ home: tmp() }, ['grant', 'list']);
  assert.equal(noCfg.code, EXIT.FAILED); assert.match(noCfg.err, /cannot read the config/);
});

test('agent grant approve: no terminal needs --yes; with --yes it approves and prints the summary', async () => {
  const t = tempHome(); const grant = g({ expires_at: FUTURE }); const f = grantFile(grant);
  const no = await cli(t, ['grant', 'approve', f]);
  assert.equal(no.code, EXIT.FAILED); assert.match(no.err, /--yes/); assert.deepEqual(readdirSync(t.config.grants_dir), []);
  const yes = await cli(t, ['grant', 'approve', f, '--yes']);
  assert.equal(yes.code, EXIT.OK, yes.err);
  for (const want of [grant.task_id, 'agent-core', 'docs/', 'max_usd:        1', 'max_tool_calls: 10', FUTURE, 'low', grantHash(grant)]) assert.ok(yes.out.includes(want), want);
  assert.match(yes.out, /approved [0-9a-f]{64}/);
  assert.equal(createApprovedGrants(t.config.grants_dir).check(grant).ok, true);
  const again = await cli(t, ['grant', 'approve', f, '--yes']);
  assert.equal(again.code, EXIT.OK); assert.match(again.out, /already approved/);
});

test('agent grant approve: on a terminal it asks and only "y" approves; --yes does not skip the question there', async () => {
  const t = tempHome(); const grant = g(); const f = grantFile(grant); const asked = [];
  for (const [answer, code] of [['n', EXIT.FAILED], ['', EXIT.FAILED], ['yes please', EXIT.FAILED], ['Y', EXIT.OK]]) {
    const t2 = tempHome();
    const r = await cli(t2, ['grant', 'approve', f, '--yes'], { isTTY: true, ask: async (q) => { asked.push(q); return answer; } });
    assert.equal(r.code, code, answer);
    assert.equal(readdirSync(t2.config.grants_dir).length, code === EXIT.OK ? 1 : 0);
  }
  assert.equal(asked.length, 4); assert.ok(asked.every((q) => q.includes('approve? (y/N)')));
  void t;
});

test('agent grant approve: refuses a bad file, an invalid grant, an expired grant and a second grant for the same task', async () => {
  const t = tempHome();
  const bad = join(tmp(), 'bad.json'); writeFileSync(bad, '{nope');
  assert.equal((await cli(t, ['grant', 'approve', bad, '--yes'])).code, EXIT.FAILED);
  assert.equal((await cli(t, ['grant', 'approve', join(tmp(), 'missing.json'), '--yes'])).code, EXIT.FAILED);
  const inv = await cli(t, ['grant', 'approve', grantFile({ task_id: 'x' }), '--yes']);
  assert.equal(inv.code, EXIT.FAILED); assert.match(inv.err, /invalid/);
  const old = await cli(t, ['grant', 'approve', grantFile(g({ expires_at: '2020-01-01T00:00:00Z' })), '--yes']);
  assert.equal(old.code, EXIT.FAILED); assert.match(old.err, /expired/);
  const a = g({ task_id: 'dup-task' });
  assert.equal((await cli(t, ['grant', 'approve', grantFile(a), '--yes'])).code, EXIT.OK);
  const dup = await cli(t, ['grant', 'approve', grantFile({ ...a, budget: { max_usd: 5, max_tool_calls: 10 } }), '--yes']);
  assert.equal(dup.code, EXIT.FAILED); assert.match(dup.err, /one grant per task/);
  assert.equal(readdirSync(t.config.grants_dir).length, 1);
  assert.equal((await cli(t, ['grant', 'approve', '--yes'])).code, EXIT.USAGE);
  assert.equal((await cli(t, ['grant'])).code, EXIT.USAGE);
  assert.equal((await cli(t, ['grant', 'nope'])).code, EXIT.USAGE);
});

test('agent grant list: one line per approval with hash prefix, task_id, expires_at and expired yes/no', async () => {
  const t = tempHome();
  assert.match((await cli(t, ['grant', 'list'])).out, /no approved grants/);
  const live = g({ task_id: 'live-task' }); const old = g({ task_id: 'old-task', expires_at: '2026-11-30T00:00:00Z' });
  await cli(t, ['grant', 'approve', grantFile(live), '--yes']); await cli(t, ['grant', 'approve', grantFile(old), '--yes']);
  const lines = (await cli(t, ['grant', 'list'])).out.split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines.some((l) => l.startsWith(grantHash(live).slice(0, 12)) && l.includes('live-task') && l.includes('expired no')));
  const later = (await cli(t, ['grant', 'list'], { now: () => Date.parse('2026-12-05T00:00:00Z') })).out;
  assert.ok(later.split('\n').some((l) => l.includes('old-task') && l.includes('expired yes')));
});

test('agent grant revoke: deletes by hash or unique prefix, says it refuses new runs and the calls of an open run, refuses unknown and ambiguous', async () => {
  const t = tempHome(); const a = g(); const b = g();
  await cli(t, ['grant', 'approve', grantFile(a), '--yes']); await cli(t, ['grant', 'approve', grantFile(b), '--yes']);
  const r = await cli(t, ['grant', 'revoke', grantHash(a)]);
  assert.equal(r.code, EXIT.OK); assert.match(r.out, /revoked /); assert.match(r.out, /refuses new runs/i); assert.match(r.out, /refuses the calls of a run already open \(grant_revoked\)/);
  assert.equal(createApprovedGrants(t.config.grants_dir).check(a).ok, false);
  assert.equal((await cli(t, ['grant', 'revoke', grantHash(a)])).code, EXIT.FAILED);
  assert.equal((await cli(t, ['grant', 'revoke', 'zz'])).code, EXIT.FAILED);
  assert.equal((await cli(t, ['grant', 'revoke', grantHash(b).slice(0, 10)])).code, EXIT.OK);
  assert.equal((await cli(t, ['grant', 'revoke'])).code, EXIT.USAGE);
  void USAGE;
  // two approvals sharing a prefix cannot be told apart by it: ambiguous is refused
  const dir = t.config.grants_dir;
  for (const h of [`ab000000${'0'.repeat(56)}`, `ab000000${'1'.repeat(56)}`]) writeFileSync(join(dir, `${h}.json`), 'x', { mode: 0o600 });
  const amb = await cli(t, ['grant', 'revoke', 'ab000000']);
  assert.equal(amb.code, EXIT.FAILED); assert.match(amb.err, /more than one/);
  const amb2 = await cli(t, ['grant', 'revoke', 'abababab']);
  assert.equal(amb2.code, EXIT.FAILED);
});

test('USAGE documents the three grant commands', () => {
  for (const s of ['grant approve <file> [--spec <file>] [--yes]', 'grant list', 'grant revoke <hash>']) assert.ok(USAGE.includes(s), s);
});

// ---------- doctor (d) ----------
test('doctor check (d): the runner must be denied reading and listing the grants directory', async () => {
  const t = tempHome(); const GW = 1001; const RUNNER = 2002;
  const cfg = { ...t.config, identities: { gateway_uid: GW, runner_uid: RUNNER } };
  const seen = [];
  const mk = (over = {}) => ({
    uid: () => RUNNER, readConfig: () => ({ valid: true, errors: [], config: cfg }), stat: () => ({ ok: true, type: 'dir', mode: 0o700, uid: GW, gid: 5 }),
    symlinkComponent: () => ({ ok: true, link: null }), resolveGroup: (x) => x, resolveUser: () => GW,
    tryRead: (p) => { seen.push(['read', p]); return 'denied'; }, tryList: (p) => { seen.push(['list', p]); return 'denied'; }, tryCreate: () => 'denied', ...over,
  });
  const ok = await runDoctor({ home: t.home, probes: mk(), only: ['d'] });
  assert.equal(ok.checks[0].ok, true, ok.checks[0].why);
  assert.ok(seen.some(([k, p]) => k === 'read' && p === cfg.grants_dir)); assert.ok(seen.some(([k, p]) => k === 'list' && p === cfg.grants_dir));
  const readable = await runDoctor({ home: t.home, probes: mk({ tryRead: (p) => (p === cfg.grants_dir ? 'allowed' : 'denied') }), only: ['d'] });
  assert.equal(readable.checks[0].ok, false); assert.match(readable.checks[0].why, /grants directory was ALLOWED/);
  const listable = await runDoctor({ home: t.home, probes: mk({ tryList: (p) => (p === cfg.grants_dir ? 'allowed' : 'denied') }), only: ['d'] });
  assert.equal(listable.checks[0].ok, false); assert.match(listable.checks[0].why, /list the grants directory was ALLOWED/);
  const missing = await runDoctor({ home: t.home, probes: mk({ tryList: (p) => (p === cfg.grants_dir ? 'missing' : 'denied') }), only: ['d'] });
  assert.equal(missing.checks[0].ok, false); // not proven denied
});

// ---------- the new file ----------
test('src/gateway/grants.js imports node: modules only and has no path literals, network or listen', () => {
  const src = readFileSync(new URL('../src/gateway/grants.js', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0); assert.ok(imports.every((i) => i.startsWith('node:')), imports.join());
  for (const bad of ['/ho' + 'me/', '/Us' + 'ers/', 'node:net', 'node:http', 'node:https', 'node:dgram', 'listen(', 'fetch(']) assert.ok(!src.includes(bad), bad);
});

test('every module under src/gateway/ imports only src/gateway, src/grant, src/ledger, src/validators.js, src/self-model.js, src/capability-v2.js or node: (the unlocked ones are listed by the LOG)', () => {
  const dir = new URL('../src/gateway/', import.meta.url);
  for (const f of readdirSync(dir)) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    for (const m of src.matchAll(/from '(\.[^']+)'/g)) assert.ok(/^\.\/[a-z-]+\.js$|^\.\.\/(grant|ledger)\/index\.js$|^\.\.\/validators\.js$|^\.\.\/self-model\.js$|^\.\.\/capability-v2\.js$/.test(m[1]), `${f}: ${m[1]}`);
  }
});

// ---------- the REAL ask (no injection) ----------
const askWith = (text) => { const input = new PassThrough(); const output = new PassThrough(); const p = ask('approve? (y/N) ', { input, output }); if (text !== null) input.write(text); input.end(); return p; };

test('real ask: returns what was typed for "y\\n", "n\\n", an empty line and EOF without a newline', async () => {
  assert.equal(await askWith('y\n'), 'y');
  assert.equal(await askWith('n\n'), 'n');
  assert.equal(await askWith('\n'), '');
  assert.equal(await askWith('y'), 'y'); // EOF without a newline still delivers the answer
  assert.equal(await askWith(null), ''); // EOF with nothing typed is an empty answer, and the promise settles
});

test('real ask over a real piped stdin of a child process (the way the VM proof hit the defect)', () => {
  const code = `import { ask } from ${JSON.stringify(new URL('../src/gateway/cli.js', import.meta.url).href)}; const a = await ask('q? '); process.stdout.write('[' + a + ']');`;
  for (const [input, want] of [['y\n', '[y]'], ['n\n', '[n]'], ['', '[]'], ['y', '[y]']]) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { input, encoding: 'utf8' });
    assert.equal(r.stdout, want, JSON.stringify(input));
  }
});

test('agent grant approve on a simulated terminal goes through the real ask: "y" approves, "n" and EOF do not', async () => {
  const run = async (typed) => {
    const t = tempHome(); const grant = g(); const f = grantFile(grant);
    const input = new PassThrough(); const output = new PassThrough();
    if (typed !== null) input.write(typed); input.end();
    const r = await cli(t, ['grant', 'approve', f, '--yes'], { isTTY: true, askIo: { input, output } });
    return { r, approved: createApprovedGrants(t.config.grants_dir).check(grant).ok, prompt: output.read()?.toString() ?? '' };
  };
  const yes = await run('y\n');
  assert.equal(yes.r.code, EXIT.OK, yes.r.err); assert.equal(yes.approved, true); assert.match(yes.prompt, /approve\? \(y\/N\)/);
  for (const typed of ['n\n', '\n', null, 'yes\n']) { const x = await run(typed); assert.equal(x.r.code, EXIT.FAILED, String(typed)); assert.equal(x.approved, false); }
});

// ---------- a missing grants directory ----------
test('grantsDirMissing: missing, a file and a symlink count as missing; a directory does not; other errors do not', () => {
  const d = grantsDir();
  assert.equal(grantsDirMissing(d), false);
  assert.equal(grantsDirMissing(join(d, 'nope')), true);
  const f = join(d, 'f'); writeFileSync(f, 'x'); assert.equal(grantsDirMissing(f), true);
  const l = join(tmp(), 'l'); symlinkSync(d, l); assert.equal(grantsDirMissing(l), true);
  assert.equal(grantsDirMissing('/x', () => { const e = new Error('x'); e.code = 'EACCES'; throw e; }), false);
});

test('a missing grants directory: openRun still says grant_not_approved, names the setup problem without a path, and the gateway logs the path once', async () => {
  const t = tempHome(); rmdirSync(t.config.grants_dir);
  const logs = [];
  const { gw, config } = await startGateway({ home: t.home, log: (l) => logs.push(l) });
  try {
    const r = await request(config.socket_path, 'openRun', { run_id: 'm1', grant: g() });
    assert.equal(r.ok, false); assert.equal(r.error.code, 'grant_not_approved');
    assert.match(r.error.message, /the approved-grants directory is missing on the gateway/);
    assert.ok(!r.error.message.includes(t.home) && !r.error.message.includes('grants'.concat('/')), r.error.message); // no path for the runner
    const refusals = logs.filter((l) => l.includes('approved-grants directory is missing'));
    assert.equal(refusals.length, 1); assert.ok(refusals[0].includes(config.grants_dir));
    assert.deepEqual(readdirSync(t.config.runs_dir), []);
    // a present directory with an unapproved grant keeps the plain message
    mkdirSync(config.grants_dir, { mode: 0o700 }); chmodSync(config.grants_dir, 0o700);
    const plain = await request(config.socket_path, 'openRun', { run_id: 'm2', grant: g() });
    assert.equal(plain.error.code, 'grant_not_approved'); assert.ok(!/missing/.test(plain.error.message));
  } finally { await gw.stop(); }
});

test('agent status and agent grant list/approve/revoke say plainly that the grants directory is missing', async () => {
  const t = tempHome(); rmdirSync(t.config.grants_dir);
  const st = await cli(t, ['status'], { ping: async () => ({ ok: true, result: { version: 'x', uptime_ms: 1, access: 'a' } }) });
  assert.match(st.out, /approved-grants directory is MISSING/); assert.ok(st.out.includes(t.config.grants_dir));
  for (const argv of [['grant', 'list'], ['grant', 'approve', grantFile(g()), '--yes'], ['grant', 'revoke', 'a'.repeat(12)]]) {
    const r = await cli(t, argv);
    assert.equal(r.code, EXIT.FAILED); assert.match(r.err, /approved-grants directory is missing/);
  }
  const ok = tempHome();
  assert.doesNotMatch((await cli(ok, ['status'], { ping: async () => ({ ok: true, result: { version: 'x', uptime_ms: 1, access: 'a' } }) })).out, /MISSING/);
});

test('doctor check (d) FAILS when the gateway layout does not report grants_dir (too old to be checked), instead of skipping', async () => {
  const t = tempHome(); const GW = 1001; const RUNNER = 2002;
  const cfg = { ...t.config, identities: { gateway_uid: GW, runner_uid: RUNNER } };
  const { grants_dir, ...noGrants } = cfg;
  const probes = { uid: () => RUNNER, readConfig: () => ({ valid: true, errors: [], config: noGrants }), stat: () => ({ ok: true, type: 'dir', mode: 0o700, uid: GW, gid: 5 }), symlinkComponent: () => ({ ok: true, link: null }), resolveGroup: (x) => x, resolveUser: () => GW, tryRead: () => 'denied', tryList: () => 'denied', tryCreate: () => 'denied' };
  const r = await runDoctor({ home: t.home, probes, only: ['d'] });
  assert.equal(r.checks[0].ok, false); assert.match(r.checks[0].why, /too old to be checked/);
  const withIt = await runDoctor({ home: t.home, probes: { ...probes, readConfig: () => ({ valid: true, errors: [], config: cfg }) }, only: ['d'] });
  assert.equal(withIt.checks[0].ok, true, withIt.checks[0].why);
});
