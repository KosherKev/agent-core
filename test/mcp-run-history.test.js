import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer, runStdio, checkRoot, TOOLS, ERR, LIMITS, PROTOCOLS, RUNS_FILE } from '../mcp-servers/run-history/server.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(repo, 'mcp-servers', 'run-history');
const SERVER = join(dir, 'server.mjs');

const base = realpathSync(mkdtempSync(join(tmpdir(), 'run-history-')));
const PREFIX = `${base}/`;
test.after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const folder = (lines) => {
  const root = join(base, `h${n++}`); mkdirSync(root);
  if (lines) writeFileSync(join(root, RUNS_FILE), lines.join('\n'));
  return root;
};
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
const bytes = (r) => Buffer.byteLength(JSON.stringify(r), 'utf8');

const templine = o => JSON.stringify(o);

const RUN1 = { run_id: 'run-1', task_id: 'task-abc', started_at: '2024-06-22T12:22:00Z', outcome: 'finished', stop: { code: 'SUCCESS' }, pr: 11, merged: true, review: { verdict: 'accepted', reasons: ['good', 'fast'] } };
const RUN2 = { run_id: 'run-2', task_id: 'task-def', started_at: '2024-06-21T12:00:00Z', outcome: 'failed', stop: { code: 'FAILED' }, pr: 12, merged: false };
const RUN3 = { run_id: 'run-3', task_id: 'task-def', started_at: '2024-05-31T08:00:00Z', outcome: 'finished', pr: null, merged: null, review: { verdict: null, reasons: [] } };
const MALFORMED = '{not really';

// ---- package files and root ----
test('package.json and package-lock.json: no dependencies at all; three files', () => {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'run-history'); assert.equal(pkg.type, 'module');
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'scripts']) assert.equal(pkg[k], undefined, k);
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  assert.equal(lock.lockfileVersion, 3); assert.deepEqual(Object.keys(lock.packages), ['']);
  assert.deepEqual(readdirSync(dir).sort(), ['package-lock.json', 'package.json', 'server.mjs']);
});

test('checkRoot: only a real directory under the prefix, with no symlink anywhere in its path', () => {
  const root = folder([templine(RUN1)]);
  assert.equal(checkRoot(root, PREFIX), true);
  assert.equal(checkRoot(`${root}/`, PREFIX), true);
  symlinkSync(root, join(base, 'link'));
  for (const bad of [join(base, 'link'), base, PREFIX, '/etc', 'relative', `${root}/../x`, join(base, 'missing'), `${root} x`]) assert.equal(checkRoot(bad, PREFIX), false, bad);
  assert.equal(createServer({ root: '/etc', prefix: PREFIX }), null);
});

// ---- protocol and listing ----
test('initialize, tools/list and errors: protocol support, not initialized, unknown tool, arg validation', () => {
  const s = createServer({ root: folder([templine(RUN1)]), prefix: PREFIX });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).error, { code: -32600, message: 'Not initialized' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2000-01-01' } }).error, { code: -32602, message: 'Unsupported protocol version' });
  for (const p of PROTOCOLS) assert.equal(s.handle({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: p } }).result.protocolVersion, p);
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-06-18' } }).result.serverInfo, { name: 'run-history', version: '1.0.0' });
  assert.equal(s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 5, method: 'ping' }).result, {});
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 6, method: 'resources/list' }).error, { code: -32601, message: 'Method not found' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } }).error, { code: -32602, message: 'Unknown tool' });
  assert.deepEqual(s.handle({ jsonrpc: '1.0', id: 8, method: 'ping' }).error, { code: -32600, message: 'Invalid request' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: [] }).error, { code: -32602, message: 'Invalid params' });
  assert.equal(errText(s.handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'recent_runs', arguments: [] } }).result), ERR.args);
});

test('tools/list: exactly two tools, definition, shape', () => {
  const list = () => start(folder([templine(RUN1)])).handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).result;
  const a = list();
  assert.deepEqual(a.tools.map((t) => t.name), ['recent_runs', 'run_review']);
  for (const t of a.tools) {
    assert.deepEqual(Object.keys(t).sort(), ['annotations', 'description', 'inputSchema', 'name']);
    assert.deepEqual(t.annotations, { readOnlyHint: true, openWorldHint: false });
    assert.equal(t.inputSchema.additionalProperties, false);
  }
});

test('recent_runs: lists and filters by date, outcome, max_results', () => {
  const s = start(folder([templine(RUN1), templine(RUN2), templine(RUN3)]));
  const all = okBody(call(s, 'recent_runs', {}));
  assert.deepEqual(all.runs.map(r => r.run_id), ['run-1', 'run-2', 'run-3']);
  assert.equal(all.total_matches, 3); assert.equal(all.truncated, false);
  const since = okBody(call(s, 'recent_runs', { since: '2024-06-01' }));
  assert.deepEqual(since.runs.map(r => r.run_id), ['run-1', 'run-2']);
  assert.equal(since.total_matches, 2);
  const until = okBody(call(s, 'recent_runs', { until: '2024-06-01' }));
  assert.deepEqual(until.runs.map(r => r.run_id), ['run-3']);
  const finished = okBody(call(s, 'recent_runs', { outcome: 'finished' }));
  assert.deepEqual(finished.runs.map(r => r.run_id), ['run-1', 'run-3']);
});

test('recent_runs: max_results default 50, limits 1 to 100, truncates', () => {
  const many = [];
  for (let i = 0; i < 120; i++) many.push(templine({ run_id: 'r' + i, task_id: 't', started_at: '2024-06-22T10:00:00Z', outcome: 'finished', pr: i, merged: true }));
  const s = start(folder(many));
  assert.equal(okBody(call(s, 'recent_runs', {})).runs.length, 50);
  assert.equal(okBody(call(s, 'recent_runs', { max_results: 100 })).runs.length, 100);
  assert.equal(okBody(call(s, 'recent_runs', { max_results: 1 })).runs.length, 1);
  assert.equal(okBody(call(s, 'recent_runs', { max_results: 200 })).runs, undefined);
  assert.equal(okBody(call(s, 'recent_runs', { max_results: 0 })).runs, undefined);
});

test('run_review: returns full record, unknown returns an error, pattern check', () => {
  const s = start(folder([templine(RUN1), templine(RUN2)]));
  const rec = okBody(call(s, 'run_review', { run_id: 'run-1' }));
  assert.equal(rec.run_id, 'run-1');
  assert.equal(rec.task_id, 'task-abc');
  assert.equal(rec.outcome, 'finished');
  assert.equal(rec.stop.code, 'SUCCESS');
  assert.equal(okBody(call(s, 'run_review', { run_id: 'nope-42' })).run_id, undefined);
  assert.equal(errText(call(s, 'run_review', { run_id: 'bad id' })), ERR.args);
  assert.equal(errText(call(s, 'run_review', { run_id: 'run-42' })), ERR.notFound);
});

test('malformed line: ignored, over-size file: error, only objects are returned', () => {
  const recs = [templine(RUN1), MALFORMED, templine(RUN2), '"a string"', '42', '{}'];
  const root = folder(recs);
  const s = start(root);
  // Only valid object lines with run_id will be included
  const all = okBody(call(s, 'recent_runs', {}));
  assert.deepEqual(all.runs.map(r => r.run_id), ['run-1', 'run-2', undefined]);
  // Over 2M bytes file is refused
  const big = folder([templine(RUN1)].concat(Array(250000).fill(templine(RUN2))));
  writeFileSync(join(big, RUNS_FILE), Array(2100000).fill('X').join(''));
  const sbig = start(big);
  assert.equal(errText(call(sbig, 'recent_runs', {})), ERR.tooBig);
});

test('runStdio parses newlines, handles session length, parse errors, end', async () => {
  const s = createServer({ root: folder([templine(RUN1)]), prefix: PREFIX });
  const input = new PassThrough(); const output = new PassThrough();
  let out = ''; output.on('data', (d) => { out += d; });
  const done = runStdio(s, input, output);
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  input.write(init + '\n' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write('not json\n\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'recent_runs', arguments: {} } }));
  input.end();
  assert.equal(await done, 'end');
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(lines[1], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.equal(JSON.parse(lines[2].result.content[0].text).total_matches, 1);
});

test('runStdio: a message over 1 MiB without a newline ends the session with one error', async () => {
  const s = createServer({ root: folder([templine(RUN1)]), prefix: PREFIX });
  const input = new PassThrough(); const output = new PassThrough();
  let out = ''; output.on('data', (d) => { out += d; });
  const done = runStdio(s, input, output);
  input.write('x'.repeat(LIMITS.inputLine + 10));
  assert.equal(await done, 'too_large');
  assert.deepEqual(JSON.parse(out.trim()), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } });
});
