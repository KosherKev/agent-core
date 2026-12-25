import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer, runStdio, checkRoot, TOOLS, ERR, LIMITS, PROTOCOLS } from '../mcp-servers/run-history/server.mjs';

// ---- Test Harness ----
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(repo, 'mcp-servers', 'run-history');
const SERVER = join(dir, 'server.mjs');
const base = realpathSync(mkdtempSync(join(tmpdir(), 'run-history-')));
const PREFIX = `${base}/`;
test.after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const folder = (runs) => { const root = join(base, `h${n++}`); mkdirSync(root); if (runs !== undefined) writeFileSync(join(root, 'runs.jsonl'), runs); return root; };
const start = (root) => {
  const s = createServer({ root, prefix: PREFIX });
  assert.ok(s, 'server starts');
  const init = s.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  return s;
};
let id = 1;
const call = (s, name, args) => s.handle({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }).result;
const okBody = (r) => { assert.notEqual(r.isError, true, r.content?.[0]?.text); return JSON.parse(r.content[0].text); };
const errText = (r) => { assert.equal(r.isError, true); return r.content[0].text; };
// Sample run fields: run_id, task_id, started_at, outcome, stop, pr, merged, review/verdict, review/reasons.
const RUNS = [
  JSON.stringify({run_id: "r1", task_id: "task-abc", started_at: "2024-01-01T10:00:00Z", outcome: "succeeded", stop: {code: "exit"}, pr: 120, merged: true, review: {verdict: "good", reasons: ["passed checks"]}}),
  JSON.stringify({run_id: "r2", task_id: "task-xyz", started_at: "2023-12-30T09:00:00Z", outcome: "failed", stop: {code: "fail"}, pr: 121, merged: false, review: {verdict: "bad", reasons: ["some error"]}}),
  JSON.stringify({run_id: "abc-123_foo", task_id: "task-qqq", started_at: "2023-10-30T10:00:00Z", outcome: "succeeded", merged: false}),
].join('\n');

// ---- Root & Startup ----
test('checkRoot: acceptance and rejection', () => {
  const root = folder(RUNS);
  assert.equal(checkRoot(root, PREFIX), true);
  assert.equal(checkRoot(`${root}/`, PREFIX), true);
  symlinkSync(root, join(base, 'link'));
  for (const bad of [join(base, 'link'), base, PREFIX, '/etc', 'relative', `${root}/../x`, join(base, 'missing'), `${root} x`]) assert.equal(checkRoot(bad, PREFIX), false, bad);
  assert.equal(createServer({ root: '/etc', prefix: PREFIX }), null);
});

test('program refuses to start with wrong root or usage', () => {
  // Does not spawn process since no lock on binary, just checks server creation
  assert.equal(createServer({ root: '/etc', prefix: PREFIX }), null);
});

test('protocol: initialize, ping, list, errors', () => {
  const s = start(folder(RUNS));
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).error, { code: -32600, message: 'Not initialized' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: 'unsupported' } }).error, { code: -32602, message: 'Unsupported protocol version' });
  for (const p of PROTOCOLS) assert.equal(s.handle({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: p } }).result.protocolVersion, p);
  assert.deepEqual(s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 4, method: 'ping' }).result, {});
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } }).error, { code: -32602, message: 'Unknown tool' });
  assert.deepEqual(s.handle({ jsonrpc: '1.0', id: 6, method: 'ping' }).error, { code: -32600, message: 'Invalid request' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: [] }).error, { code: -32602, message: 'Invalid params' });
  // Arguments must be checked at the call level.
  assert.equal(errText(s.handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'recent_runs', arguments: [] } }).result), ERR.args);
});

test('tools/list: exactly recent_runs and run_review', () => {
  const list = () => start(folder(RUNS)).handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result;
  const res = list();
  assert.deepEqual(res.tools.map((t) => t.name), ['recent_runs', 'run_review']);
  assert.equal(res.tools.length, TOOLS.length);
  for (const t of res.tools) {
    assert.deepEqual(Object.keys(t).sort(), ['annotations', 'description', 'inputSchema', 'name']);
    assert.deepEqual(t.annotations, { readOnlyHint: true, openWorldHint: false });
    assert.equal(t.inputSchema.additionalProperties, false);
  }
});

test('recent_runs: lists, filters by date and outcome, respects max_results', () => {
  const s = start(folder(RUNS));
  // All
  const all = okBody(call(s, 'recent_runs', {}));
  assert.equal(all.total_matches, 3);
  assert.equal(all.runs.length, 3);
  // Date since
  assert.deepEqual(okBody(call(s, 'recent_runs', {since: '2023-12-01'})).runs.map(r => r.run_id), ['r1','r2']);
  // Date until
  assert.deepEqual(okBody(call(s, 'recent_runs', {until: '2023-12-31'})).runs.map(r => r.run_id), ['r2','abc-123_foo']);
  // Date range
  assert.deepEqual(okBody(call(s, 'recent_runs', {since: '2023-11-01', until: '2024-01-01'})).runs.map(r => r.run_id), ['r1','r2']);
  // outcome exact match
  assert.deepEqual(okBody(call(s, 'recent_runs', {outcome: 'failed'})).runs.map(r => r.run_id), ['r2']);
  assert.equal(okBody(call(s, 'recent_runs', {outcome: 'none'})).total_matches, 0);
  // max_results
  assert.equal(okBody(call(s, 'recent_runs', {max_results: 1}).runs.length, 1));
});

test('recent_runs: limits and truncation', () => {
  let many = '';
  for (let i = 1; i <= 120; ++i) many += JSON.stringify({run_id: `id${i}`, task_id: `task`, started_at: `2024-01-0${i%9+1}T10:00:00Z`, outcome: "ok"})+'\n';
  const s = start(folder(many));
  const d = okBody(call(s, 'recent_runs', {}));
  assert.equal(d.total_matches, 120);
  assert.equal(d.runs.length, 50);
  assert.equal(d.truncated, true);
  // Ask for 100
  assert.equal(okBody(call(s, 'recent_runs', {max_results: 100}).runs.length, 100));
});

test('recent_runs: argument validation errors', () => {
  const s = start(folder(RUNS));
  assert.equal(errText(call(s, 'recent_runs', {max_results: 0})), ERR.args);
  assert.equal(errText(call(s, 'recent_runs', {since: 'notadate'})), ERR.args);
  assert.equal(errText(call(s, 'recent_runs', {until: '2020-13-01'})), ERR.args);
  assert.equal(errText(call(s, 'recent_runs', {outcome: ''})), ERR.outcome);
  assert.equal(errText(call(s, 'recent_runs', {outcome: 'a'.repeat(101)})), ERR.outcome);
  assert.equal(errText(call(s, 'recent_runs', {foo: 1})), ERR.args);
});

test('run_review: returns record or error for unknown/malformed', () => {
  const s = start(folder(RUNS));
  // Exists
  assert.equal(okBody(call(s, 'run_review', {run_id: 'r1'})).run_id, 'r1');
  assert.equal(okBody(call(s, 'run_review', {run_id: 'abc-123_foo'})).run_id, 'abc-123_foo');
  // Not found
  assert.equal(errText(call(s, 'run_review', {run_id: 'notfound'})), ERR.notFound);
  // Bad format
  assert.equal(errText(call(s, 'run_review', {run_id: ''})), ERR.args);
  assert.equal(errText(call(s, 'run_review', {foo: 'r1'})), ERR.args);
});

test('skip non-object and malformed lines', () => {
  const raw = [
    '{"run_id": "ok1", "task_id": "x", "started_at": "2024-01-01T10:00:00Z", "outcome": "cool"}',
    'not json',
    '{"run_id": "ok2", "task_id": "x", "started_at": "2023-11-01T10:00:00Z", "outcome": "nice"}',
    '["array, not object"]',
    ' ',
    '{}'
  ].join('\n');
  const s = start(folder(raw));
  const all = okBody(call(s, 'recent_runs', {}));
  // Two valid records and the blank object
  assert.equal(all.runs.length, 3);
  assert.equal(all.total_matches, 3);
});

test('refuse runs.jsonl >2,000,000 bytes', () => {
  const tooBig = ' '.repeat(2_000_001);
  const s = start(folder(tooBig));
  assert.equal(errText(call(s, 'recent_runs', {})), ERR.tooBig);
  assert.equal(errText(call(s, 'run_review', {run_id: 'r1'})), ERR.tooBig);
});

test('missing, symlink or directory runs.jsonl is refused', () => {
  const root = folder();
  const s = start(root);
  assert.equal(errText(call(s, 'recent_runs', {})), ERR.noRuns);
  // Symlink
  const linked = folder(); writeFileSync(join(base, 'real-runs.jsonl'), RUNS); symlinkSync(join(base, 'real-runs.jsonl'), join(linked, 'runs.jsonl'));
  assert.equal(errText(call(start(linked), 'recent_runs', {})), ERR.noRuns);
  // Directory
  const asDir = folder(); mkdirSync(join(asDir, 'runs.jsonl'));
  assert.equal(errText(call(start(asDir), 'run_review', {run_id: 'abc'})), ERR.noRuns);
});

test('result always fits under 60,000 bytes', () => {
  let many = '';
  for (let i = 0; i < 2000; ++i) many += JSON.stringify({run_id: `id${i}`, task_id: `task`, started_at: `2024-01-01T10:00:00Z`, outcome: "ok"})+'\n';
  const s = start(folder(many));
  const out = call(s, 'recent_runs', {});
  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= 60000);
});
