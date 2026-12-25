import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createServer, runStdio, PROTOCOLS, TOOLS, ERR, LIMITS } from '../mcp-servers/word-count/server.mjs';

// ---- helpers ----
let id = 1;
const call = (s, name, args) => s.handle({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }).result;
const okBody = (r) => { assert.notEqual(r.isError, true, r.content?.[0]?.text); return JSON.parse(r.content[0].text); };
const errText = (r) => { assert.equal(r.isError, true); return r.content[0].text; };
const bytes = (r) => Buffer.byteLength(JSON.stringify(r), 'utf8');

function start() {
  const s = createServer();
  assert.ok(s, 'server starts');
  const init = s.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: PROTOCOLS[0], capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  assert.equal(init.result.protocolVersion, PROTOCOLS[0]);
  return s;
}

test('initialize echoes protocol version and refuses any other', () => {
  for (const v of PROTOCOLS) {
    const s = createServer();
    const r = s.handle({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: v } });
    assert.deepEqual(r, { jsonrpc: '2.0', id: 'i', result: { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'word-count', version: '1.0.0' } } });
  }
  const s = createServer();
  for (const v of ['2024-11-05', '2099-01-01', '', undefined, 5]) {
    assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v } }), { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Unsupported protocol version' } });
  }
});

test('tools/list: lists only count_words', () => {
  const s = start();
  const r = s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(r.result.tools.map((t) => t.name), ['count_words']);
  assert.deepEqual(r.result.tools, TOOLS);
  assert.equal(r.result.nextCursor, undefined);
});

test('count_words: basic counts', () => {
  const s = start();
  let b = okBody(call(s, 'count_words', { text: 'a bbb c\nddd' }));
  assert.deepEqual(b, { words: 4, lines: 2, characters: 11 });
  b = okBody(call(s, 'count_words', { text: '   x y  z   ' }));
  assert.deepEqual(b, { words: 3, lines: 1, characters: 12 });
  b = okBody(call(s, 'count_words', { text: 'one\ntwo\nthree' }));
  assert.deepEqual(b, { words: 3, lines: 3, characters: 13 });
});

test('count_words: empty text is 0 words, 0 lines, 0 characters', () => {
  const s = start();
  const b = okBody(call(s, 'count_words', { text: '' }));
  assert.deepEqual(b, { words: 0, lines: 0, characters: 0 });
});

test('count_words: text that is too long is refused', () => {
  const s = start();
  const t = 'a'.repeat(LIMITS.text + 1);
  const r = call(s, 'count_words', { text: t });
  assert.equal(errText(r), ERR.args);
});

test('count_words: missing text argument is refused', () => {
  const s = start();
  const r1 = call(s, 'count_words', {});
  assert.equal(errText(r1), ERR.args);
  const r2 = call(s, 'count_words', { text: 7 });
  assert.equal(errText(r2), ERR.args);
});

test('protocol enforcement for tools/list and tools/call', () => {
  const s = createServer();
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).error, { code: -32600, message: 'Not initialized' });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'count_words', arguments: { text: '' } } }).error, { code: -32600, message: 'Not initialized' });
  s.handle({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: PROTOCOLS[0] } });
  assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 4, method: 'ping' }), { jsonrpc: '2.0', id: 4, result: {} });
  assert.equal(s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  for (const m of ['resources/list', 'tools/listx']) {
    assert.deepEqual(s.handle({ jsonrpc: '2.0', id: 9, method: m }), { jsonrpc: '2.0', id: 9, error: { code: -32601, message: 'Method not found' } });
  }
});

test('malformed requests get fixed JSON-RPC errors', () => {
  const s = start();
  const bad = (m) => s.handle(m).error;
  assert.deepEqual(bad({ jsonrpc: '1.0', id: 1, method: 'ping' }), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad([{ jsonrpc: '2.0', id: 1, method: 'ping' }]), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: 1 }), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }), { code: -32600, message: 'Invalid request' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: 1, method: 'ping', params: [1] }), { code: -32602, message: 'Invalid params' });
  assert.deepEqual(bad({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope' } }), { code: -32602, message: 'Unknown tool' });
});

test('runStdio: single call end-to-end, errors and too large', async () => {
  const s = createServer();
  const input = new PassThrough(); const output = new PassThrough();
  let out = ''; output.on('data', (d) => { out += d; });
  const done = runStdio(s, input, output);
  // 1: initialize, 2: count, 3: notification, 4: parse error
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOLS[0] } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'count_words', arguments: { text: 'hi there\n' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    'not json',
  ];
  input.write(msgs.map((m) => typeof m === 'string' ? m : JSON.stringify(m)).join('\n') + '\n');
  input.end();
  assert.equal(await done, 'end');
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].result.protocolVersion, PROTOCOLS[0]);
  assert.deepEqual(JSON.parse(lines[1].result.content[0].text), { words: 2, lines: 2, characters: 9 });
  assert.deepEqual(lines[2], { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });

  // too large
  const s2 = createServer();
  const input2 = new PassThrough(); const output2 = new PassThrough();
  let out2 = ''; output2.on('data', (d) => { out2 += d; });
  const done2 = runStdio(s2, input2, output2);
  input2.write('x'.repeat(LIMITS.inputLine + 10));
  assert.equal(await done2, 'too_large');
  assert.deepEqual(out2.trim().split('\n').map((l) => JSON.parse(l)), [{ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } }]);
});
