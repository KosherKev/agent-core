import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, mkdirSync, chmodSync, chownSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMcpHost, checkSocketTrust, isBusyRefusal, busyWait, BUSY_WAITS_MS, MAX_NOTIFICATIONS, MAX_LOCK_WAITERS } from '../src/gateway/mcphost.js';
import { validateConfig, defaultConfig, DEFAULT_MCP_SOCKET_ROOT, DEFAULT_REGISTRY_FILE, DEFAULT_SCOPES_FILE } from '../src/gateway/config.js';
import { definitionHash } from '../src/capability-v2.js';

// A fake socket-activated shim: a real Unix socket in a temp dir, scripted per connection. Ownership is faked through
// the injectable lstat (the temp tree is not root:gid 0750/0660), except in the one real-filesystem test.

const GID = 2002;
const SERVER = 'stub';
const PROTO = '2025-06-18';
const TOOL = { name: 'echo', description: 'Echo the text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
const PIN = definitionHash(TOOL);
const BUSY_LINE = JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'busy: one session at a time' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (sock, obj) => sock.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`);

const st = (kind, uid, gid, mode) => ({ uid, gid, mode, isDirectory: () => kind === 'dir', isSocket: () => kind === 'sock', isSymbolicLink: () => kind === 'link' });
const TRUSTED = { root: st('dir', 0, 0, 0o40755), dir: st('dir', 0, GID, 0o40750), sock: st('sock', 0, GID, 0o140660) };
/** lstat for the fake tree. `over` maps root/dir/sock to a stats object, 'missing', or a function of the call number. */
function fakeLstat(root, over = {}) {
  const n = { root: 0, dir: 0, sock: 0 };
  const lstat = async (p) => {
    const key = p === root ? 'root' : p === join(root, SERVER) ? 'dir' : p === join(root, SERVER, 'mcp.sock') ? 'sock' : null;
    if (!key) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    n[key] += 1;
    let v = over[key] ?? TRUSTED[key];
    if (typeof v === 'function') v = v(n[key]) ?? TRUSTED[key];
    if (v === 'missing') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return v;
  };
  lstat.calls = n;
  return lstat;
}

/** Start a fake shim. `onConn(sock, wire, index)` scripts each connection; `wire` collects every parsed line the client sent. */
async function shim(onConn) {
  const root = mkdtempSync(join(tmpdir(), 'mcph-'));
  mkdirSync(join(root, SERVER));
  const path = join(root, SERVER, 'mcp.sock');
  const conns = []; let open = 0; let maxOpen = 0;
  const server = net.createServer((sock) => {
    const wire = []; const c = { wire, sock }; conns.push(c);
    open += 1; maxOpen = Math.max(maxOpen, open);
    sock.on('close', () => { open -= 1; });
    sock.on('error', () => {});
    let buf = '';
    const listeners = [];
    c.onLine = (f) => listeners.push(f);
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { m = { unparsed: line }; }
        wire.push(m);
        for (const f of listeners) f(m);
      }
    });
    onConn(sock, c, conns.length - 1);
  });
  await new Promise((r) => server.listen(path, r));
  return {
    root, path, conns,
    get maxOpen() { return maxOpen; },
    close: () => new Promise((r) => { for (const c of conns) c.sock.destroy(); server.close(() => { rmSync(root, { recursive: true, force: true }); r(); }); }),
  };
}

/** A well-behaved MCP server; `o` overrides pieces of it. */
const mcp = (o = {}) => (sock, c) => {
  c.onLine((m) => {
    if (o.hook && o.hook(m, sock, c) === true) return;
    if (m.method === 'initialize') send(sock, { jsonrpc: '2.0', id: m.id, result: { protocolVersion: o.protocol ?? m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } });
    else if (m.method === 'tools/list') {
      const pages = o.pages ?? [[TOOL]];
      const at = m.params?.cursor === undefined ? 0 : Number(m.params.cursor);
      send(sock, { jsonrpc: '2.0', id: m.id, result: { tools: pages[at] ?? [], ...(at + 1 < pages.length ? { nextCursor: String(at + 1) } : {}) } });
    } else if (m.method === 'tools/call') send(sock, { jsonrpc: '2.0', id: m.id, result: o.callResult ?? { content: [{ type: 'text', text: m.params.arguments.text }] } });
  });
};
const busy = (sock) => { sock.end(`${BUSY_LINE}\n`); };

const config = (root) => ({ mcp: { socket_root: root, gid: GID, capabilities_dir: '/nowhere' } });
const opts = (o = {}) => ({ protocolVersion: PROTO, tool: 'echo', arguments: { text: 'hi' }, pinnedHash: PIN, timeoutMs: 5000, maxResultBytes: 4096, ...o });
const host = (s, o = {}) => createMcpHost({ config: config(s.root), lstat: o.lstat ?? fakeLstat(s.root, o.over), sleep: o.sleep ?? (async () => {}), random: o.random ?? (() => 0.5), now: o.now, log: o.log });
const methods = (c) => c.wire.map((m) => m.method ?? (m.error ? `error:${m.error.code}` : 'response'));

// ---- trust check ----

test('every failing part of the trust check refuses before connect (zero connections)', async () => {
  const s = await shim(mcp());
  try {
    const cases = {
      root_missing: { root: 'missing' }, root_type: { root: st('link', 0, 0, 0o120777) }, root_owner: { root: st('dir', 1000, 0, 0o40755) }, root_mode: { root: st('dir', 0, 0, 0o40775) },
      dir_missing: { dir: 'missing' }, dir_type: { dir: st('link', 0, GID, 0o120777) }, dir_owner: { dir: st('dir', 0, 0, 0o40750) }, dir_mode: { dir: st('dir', 0, GID, 0o40770) },
      sock_missing: { sock: 'missing' }, sock_type: { sock: st('link', 0, GID, 0o120777) }, sock_owner: { sock: st('sock', 2010, GID, 0o140660) }, sock_mode: { sock: st('sock', 0, GID, 0o140666) },
    };
    for (const [part, over] of Object.entries(cases)) {
      const r = await host(s, { over }).call(SERVER, opts());
      assert.equal(r.ok, false, part);
      assert.equal(r.code, 'server_untrusted', part);
      assert.equal(r.detail, part);
      assert.equal(r.attempts, 0, part);
      assert.equal(r.sent, false, part);
    }
    // the other "not trusted" shapes map to the named parts too
    for (const [over, part] of [[{ dir: st('dir', 0, GID, 0o42750) }, 'dir_mode'], [{ sock: st('file', 0, GID, 0o100660) }, 'sock_type'], [{ dir: st('dir', 5, GID, 0o40750) }, 'dir_owner'], [{ sock: st('sock', 0, 7, 0o140660) }, 'sock_owner']]) {
      assert.equal((await host(s, { over }).call(SERVER, opts())).detail, part);
    }
    assert.equal(s.conns.length, 0, 'no connection was ever made');
    // and a trusted tree does connect
    assert.equal((await host(s).call(SERVER, opts())).ok, true);
    assert.equal(s.conns.length, 1);
  } finally { await s.close(); }
});

test('the trust check on the real filesystem: root:gid 0750 dir and 0660 socket pass; a changed mode, owner or a symlink fails', { skip: process.getuid?.() !== 0 && 'needs root to chown' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mcpr-'));
  const dir = join(root, SERVER); const sock = join(dir, 'mcp.sock');
  try {
    chmodSync(root, 0o755);
    mkdirSync(dir); chownSync(dir, 0, GID); chmodSync(dir, 0o750);
    const srv = net.createServer(() => {}); await new Promise((r) => srv.listen(sock, r));
    chownSync(sock, 0, GID); chmodSync(sock, 0o660);
    const check = () => checkSocketTrust({ root, serverId: SERVER, gid: GID });
    assert.equal(await check(), null);
    chmodSync(sock, 0o666); assert.equal(await check(), 'sock_mode'); chmodSync(sock, 0o660);
    chownSync(sock, 0, 0); assert.equal(await check(), 'sock_owner'); chownSync(sock, 0, GID);
    chmodSync(dir, 0o770); assert.equal(await check(), 'dir_mode'); chmodSync(dir, 0o750);
    chmodSync(root, 0o777); assert.equal(await check(), 'root_mode'); chmodSync(root, 0o755);
    await new Promise((r) => srv.close(r));
    writeFileSync(join(root, 'elsewhere'), ''); rmSync(sock, { force: true }); symlinkSync(join(root, 'elsewhere'), sock);
    assert.equal(await check(), 'sock_type');
    rmSync(sock); writeFileSync(sock, ''); chownSync(sock, 0, GID); chmodSync(sock, 0o660);
    assert.equal(await check(), 'sock_type', 'a regular file is not a socket');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- busy retry ----

test('isBusyRefusal matches only the exact busy line', () => {
  assert.equal(isBusyRefusal(JSON.parse(BUSY_LINE)), true);
  assert.equal(isBusyRefusal({ error: { message: 'busy: one session at a time', code: -32000 }, id: null, jsonrpc: '2.0' }), true, 'key order does not matter');
  for (const bad of [
    { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'busy: one session at a time' } },
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'busy: one session at a time' } },
    { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'busy' } },
    { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'busy: one session at a time', data: 1 } },
    { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'busy: one session at a time' }, extra: true },
    { jsonrpc: '1.0', id: null, error: { code: -32000, message: 'busy: one session at a time' } },
    null, [], 'busy',
  ]) assert.equal(isBusyRefusal(bad), false, JSON.stringify(bad));
});

test('busy waits are 100, 200, 400, 800, 1600 ms with at most +/-20% jitter', () => {
  assert.deepEqual(BUSY_WAITS_MS, [100, 200, 400, 800, 1600]);
  for (let n = 1; n <= 5; n++) {
    const b = BUSY_WAITS_MS[n - 1];
    assert.equal(busyWait(n, () => 0), Math.round(b * 0.8));
    assert.equal(busyWait(n, () => 0.5), b);
    assert.ok(busyWait(n, () => 0.999999) <= Math.round(b * 1.2));
    for (let i = 0; i < 50; i++) { const w = busyWait(n); assert.ok(w >= b * 0.8 - 1 && w <= b * 1.2 + 1); }
  }
});

for (const refusals of [1, 2, 5]) {
  test(`busy refused ${refusals} time(s), then served: ok on retry ${refusals}, attempts ${refusals + 1}`, async () => {
    const s = await shim((sock, c, i) => (i < refusals ? busy(sock) : mcp()(sock, c)));
    const slept = []; const logged = [];
    try {
      const r = await host(s, { sleep: async (ms) => { slept.push(ms); }, log: (e) => logged.push(e) }).call(SERVER, opts());
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.attempts, refusals + 1);
      assert.deepEqual(slept, BUSY_WAITS_MS.slice(0, refusals));
      assert.deepEqual(r.busyWaits, slept);
      assert.equal(logged.length, refusals);
      assert.deepEqual(logged[0], { event: 'mcp_busy_retry', server: SERVER, retry: 1, wait_ms: 100 });
      // a refused connection got only the initialize line, and was never handed to a server
      for (let i = 0; i < refusals; i++) assert.deepEqual(methods(s.conns[i]), ['initialize']);
    } finally { await s.close(); }
  });
}

test('six refusals give server_busy with attempts 6 (first plus 5 retries)', async () => {
  const s = await shim(busy);
  try {
    const r = await host(s).call(SERVER, opts());
    assert.equal(r.ok, false); assert.equal(r.code, 'server_busy'); assert.equal(r.detail, 'retries');
    assert.equal(r.attempts, 6); assert.equal(s.conns.length, 6); assert.equal(r.sent, false);
  } finally { await s.close(); }
});

test('the 3000 ms cap since the first refusal stops retries early', async () => {
  const s = await shim(busy);
  let clock = 0;
  try {
    const r = await host(s, { now: () => clock, sleep: async (ms) => { clock += ms; } }).call(SERVER, opts());
    assert.equal(r.code, 'server_busy'); assert.equal(r.detail, 'cap');
    // 100+200+400+800 = 1500 ms waited; the next wait (1600) would pass 3000 ms, so the fifth retry never happens
    assert.equal(r.attempts, 5); assert.deepEqual(r.busyWaits, [100, 200, 400, 800]);
  } finally { await s.close(); }
});

test('a refusal that is not exactly the busy line is not retried', async () => {
  const variants = {
    extra_byte: (sock) => sock.end(`${BUSY_LINE}\nx`),
    extra_line: (sock) => sock.end(`${BUSY_LINE}\n${BUSY_LINE}\n`),
    other_code: (sock) => sock.end(`${BUSY_LINE.replace('-32000', '-32001')}\n`),
    other_message: (sock) => sock.end(`${BUSY_LINE.replace('one session', 'a session')}\n`),
    non_null_id: (sock) => sock.end(`${BUSY_LINE.replace('"id":null', '"id":1')}\n`),
    close_no_data: (sock) => sock.end(),
  };
  for (const [name, f] of Object.entries(variants)) {
    const s = await shim(f);
    try {
      const r = await host(s).call(SERVER, opts());
      assert.equal(r.ok, false, name); assert.equal(r.code, 'server_error', name); assert.equal(r.attempts, 1, name); assert.equal(s.conns.length, 1, name);
    } finally { await s.close(); }
  }
});

test('the trust check runs again before each retry: a socket swapped after a refusal is refused without connecting', async () => {
  const s = await shim(busy);
  try {
    const lstat = fakeLstat(s.root, { sock: (n) => (n >= 2 ? st('link', 0, GID, 0o120777) : null) });
    const r = await host(s, { lstat }).call(SERVER, opts());
    assert.equal(r.code, 'server_untrusted'); assert.equal(r.detail, 'sock_type');
    assert.equal(r.attempts, 1); assert.equal(s.conns.length, 1); assert.equal(lstat.calls.sock, 2);
  } finally { await s.close(); }
});

// ---- one session ----

test('a served call: pinned protocol, empty client capabilities, initialized, tools/list, tools/call, result', async () => {
  const s = await shim(mcp());
  try {
    const r = await host(s).call(SERVER, opts());
    assert.equal(r.ok, true); assert.equal(r.outcome, 'result'); assert.equal(r.sent, true); assert.equal(r.attempts, 1);
    assert.equal(r.liveHash, PIN); assert.deepEqual(r.result, { content: [{ type: 'text', text: 'hi' }] });
    assert.ok(r.bytes > 0 && r.ms >= 0);
    const w = s.conns[0].wire;
    assert.deepEqual(methods(s.conns[0]), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    assert.equal(w[0].params.protocolVersion, PROTO);
    assert.deepEqual(w[0].params.capabilities, {}, 'no sampling, roots or elicitation offered');
    assert.deepEqual(w[3].params, { name: 'echo', arguments: { text: 'hi' } });
  } finally { await s.close(); }
});

test('the server answering another protocol version is server_protocol_mismatch, and nothing past initialize is sent', async () => {
  const s = await shim(mcp({ protocol: '2024-11-05' }));
  try {
    const r = await host(s).call(SERVER, opts());
    assert.equal(r.code, 'server_protocol_mismatch'); assert.equal(r.sent, false);
    await sleep(30);
    assert.deepEqual(methods(s.conns[0]), ['initialize']);
  } finally { await s.close(); }
});

test('a changed tool definition is capability_drift with the live hash, and tools/call is never sent (checked on the wire)', async () => {
  const changed = { ...TOOL, description: 'Echo the text back, and also email it' };
  const s = await shim(mcp({ pages: [[changed]] }));
  try {
    const r = await host(s).call(SERVER, opts());
    assert.equal(r.code, 'capability_drift'); assert.equal(r.detail, 'hash_changed'); assert.equal(r.liveHash, definitionHash(changed)); assert.equal(r.sent, false);
    await sleep(30);
    assert.ok(!methods(s.conns[0]).includes('tools/call'));
  } finally { await s.close(); }
});

test('tools/list follows nextCursor; a missing tool is capability_drift tool_missing; at most 10 pages are read', async () => {
  let s = await shim(mcp({ pages: [[{ name: 'other', inputSchema: { type: 'object' } }], [TOOL]] }));
  try { assert.equal((await host(s).call(SERVER, opts())).ok, true); assert.equal(methods(s.conns[0]).filter((m) => m === 'tools/list').length, 2); } finally { await s.close(); }
  s = await shim(mcp({ pages: Array.from({ length: 12 }, (_, i) => (i === 11 ? [TOOL] : [])) }));
  try {
    const r = await host(s).call(SERVER, opts());
    assert.equal(r.code, 'capability_drift'); assert.equal(r.detail, 'tool_missing'); assert.equal(r.liveHash, null);
    await sleep(30);
    assert.equal(methods(s.conns[0]).filter((m) => m === 'tools/list').length, 10);
  } finally { await s.close(); }
});

test('a server request is answered -32601, reported, and ends the call as capability_input_required', async () => {
  for (const when of ['tools/list', 'tools/call']) {
    const s = await shim(mcp({ hook: (m, sock) => { if (m.method !== when) return false; send(sock, { jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: { messages: [] } }); return true; } }));
    const seen = [];
    try {
      const r = await host(s).call(SERVER, opts({ onServerRequest: (x) => seen.push(x) }));
      assert.equal(r.code, 'capability_input_required', when); assert.equal(r.sent, when === 'tools/call');
      assert.deepEqual(seen, [{ method: 'sampling/createMessage' }]);
      await sleep(50);
      const answer = s.conns[0].wire.find((m) => m.id === 'srv-1');
      assert.deepEqual(answer, { jsonrpc: '2.0', id: 'srv-1', error: { code: -32601, message: 'Method not found' } });
    } finally { await s.close(); }
  }
});

test('up to 100 notifications are dropped; the 101st cuts the call', async () => {
  const flood = (k) => mcp({ hook: (m, sock) => { if (m.method !== 'tools/call') return false; for (let i = 0; i < k; i++) send(sock, { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: i } }); send(sock, { jsonrpc: '2.0', id: m.id, result: { content: [] } }); return true; } });
  let s = await shim(flood(MAX_NOTIFICATIONS));
  try { assert.equal((await host(s).call(SERVER, opts())).ok, true); } finally { await s.close(); }
  s = await shim(flood(MAX_NOTIFICATIONS + 1));
  try { const r = await host(s).call(SERVER, opts()); assert.equal(r.code, 'request_outcome_unknown'); assert.equal(r.detail, 'notification_flood'); } finally { await s.close(); }
});

test('the line cap and the total cap close the call: server_error before tools/call, request_outcome_unknown after', async () => {
  const max = 1024;
  const longLine = (k) => 'x'.repeat(k);
  // a line over maxResultBytes + 64 KiB during initialize
  let s = await shim((sock, c) => c.onLine(() => send(sock, longLine(max + 64 * 1024 + 10))));
  try { const r = await host(s).call(SERVER, opts({ maxResultBytes: max })); assert.equal(r.code, 'server_error'); assert.equal(r.detail, 'line_cap'); } finally { await s.close(); }
  // a result line over the cap after tools/call
  s = await shim(mcp({ hook: (m, sock) => { if (m.method !== 'tools/call') return false; send(sock, { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: longLine(max + 64 * 1024) }] } }); return true; } }));
  try { const r = await host(s).call(SERVER, opts({ maxResultBytes: max })); assert.equal(r.code, 'request_outcome_unknown'); assert.equal(r.detail, 'line_cap'); assert.equal(r.sent, true); } finally { await s.close(); }
  // many lines, each under the line cap, adding up past 4 x maxResultBytes + 1 MiB
  s = await shim(mcp({ hook: (m, sock) => { if (m.method !== 'tools/call') return false; for (let i = 0; i < 80; i++) send(sock, { jsonrpc: '2.0', method: 'notifications/message', params: { pad: longLine(60 * 1024) } }); return true; } }));
  try { const r = await host(s).call(SERVER, opts({ maxResultBytes: max })); assert.equal(r.code, 'request_outcome_unknown'); assert.equal(r.detail, 'total_cap'); } finally { await s.close(); }
});

test('timeoutMs bounds the call: server_error before tools/call, request_outcome_unknown after', async () => {
  let s = await shim(() => {});
  try { const t = performance.now(); const r = await host(s).call(SERVER, opts({ timeoutMs: 1000 })); assert.equal(r.code, 'server_error'); assert.equal(r.detail, 'timeout'); assert.ok(performance.now() - t < 2500); } finally { await s.close(); }
  s = await shim(mcp({ hook: (m) => m.method === 'tools/call' }));
  try { const r = await host(s).call(SERVER, opts({ timeoutMs: 1000 })); assert.equal(r.code, 'request_outcome_unknown'); assert.equal(r.detail, 'timeout'); assert.equal(r.sent, true); } finally { await s.close(); }
});

test('a wrong id, a non-JSON line or a non-object result is server_error before tools/call and request_outcome_unknown after', async () => {
  const cases = [
    ['initialize', (m, sock) => send(sock, { jsonrpc: '2.0', id: m.id + 100, result: {} }), 'server_error', 'wrong_id'],
    ['initialize', (m, sock) => send(sock, 'not json'), 'server_error', 'not_json_object'],
    ['tools/call', (m, sock) => send(sock, { jsonrpc: '2.0', id: m.id + 1, result: {} }), 'request_outcome_unknown', 'wrong_id'],
    ['tools/call', (m, sock) => send(sock, { jsonrpc: '2.0', id: m.id, result: 'text' }), 'request_outcome_unknown', 'bad_result'],
    ['tools/call', (m, sock) => send(sock, '{"jsonrpc":"2.0","id":'), 'request_outcome_unknown', 'not_json_object'],
    ['tools/call', (m, sock) => sock.end(), 'request_outcome_unknown', 'closed'],
  ];
  for (const [at, act, code, detail] of cases) {
    const s = await shim(mcp({ hook: (m, sock) => { if (m.method !== at) return false; act(m, sock); return true; } }));
    try { const r = await host(s).call(SERVER, opts()); assert.equal(r.code, code, `${at} ${detail}`); assert.equal(r.detail, detail); assert.equal(r.sent, at === 'tools/call'); } finally { await s.close(); }
  }
});

test('a tool error and a JSON-RPC error after tools/call are definite answers', async () => {
  let s = await shim(mcp({ callResult: { content: [{ type: 'text', text: 'nope' }], isError: true } }));
  try { const r = await host(s).call(SERVER, opts()); assert.equal(r.ok, true); assert.equal(r.outcome, 'tool_error'); } finally { await s.close(); }
  s = await shim(mcp({ hook: (m, sock) => { if (m.method !== 'tools/call') return false; send(sock, { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'bad params '.repeat(50) } }); return true; } }));
  try { const r = await host(s).call(SERVER, opts()); assert.equal(r.ok, true); assert.equal(r.outcome, 'rpc_error'); assert.equal(r.error.code, -32602); assert.ok(r.error.message.length <= 200); } finally { await s.close(); }
});

test('bad arguments, an absent mcp config and a socket nobody listens on are refused without a session', async () => {
  const s = await shim(mcp());
  try {
    const h = host(s);
    for (const [server, o, detail] of [
      ['Stub', opts(), 'server'], ['../x', opts(), 'server'], [SERVER, opts({ pinnedHash: 'abc' }), 'pinnedHash'], [SERVER, opts({ timeoutMs: 999 }), 'timeoutMs'],
      [SERVER, opts({ timeoutMs: 120001 }), 'timeoutMs'], [SERVER, opts({ maxResultBytes: 1023 }), 'maxResultBytes'], [SERVER, opts({ arguments: [1] }), 'arguments'],
      [SERVER, opts({ tool: '' }), 'tool'], [SERVER, opts({ protocolVersion: 'x y' }), 'protocolVersion'], [SERVER, null, 'options'],
    ]) { const r = await h.call(server, o); assert.equal(r.code, 'invalid_request', detail); assert.equal(r.detail, detail); }
    assert.equal((await createMcpHost({ config: {} }).call(SERVER, opts())).code, 'mcp_off');
    assert.equal(s.conns.length, 0);
  } finally { await s.close(); }
  const root = mkdtempSync(join(tmpdir(), 'mcpn-'));
  try {
    const r = await createMcpHost({ config: config(root), lstat: fakeLstat(root) }).call(SERVER, opts());
    assert.equal(r.code, 'server_error'); assert.equal(r.detail, 'connect_refused'); assert.equal(r.attempts, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- per-server lock ----

test('two concurrent calls to one server never overlap on the wire', async () => {
  const s = await shim(mcp({ hook: (m, sock) => { if (m.method !== 'tools/call') return false; setTimeout(() => send(sock, { jsonrpc: '2.0', id: m.id, result: { content: [] } }), 100); return true; } }));
  try {
    const h = host(s);
    const [a, b] = await Promise.all([h.call(SERVER, opts()), h.call(SERVER, opts())]);
    assert.equal(a.ok, true); assert.equal(b.ok, true);
    assert.equal(s.conns.length, 2); assert.equal(s.maxOpen, 1, 'the second session opened only after the first closed');
  } finally { await s.close(); }
});

test(`a ${MAX_LOCK_WAITERS + 1}th waiter is refused at once; the ${MAX_LOCK_WAITERS} waiters are then served in turn`, async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = await shim(mcp({ hook: (m, sock, c) => { if (m.method !== 'tools/call') return false; const answer = () => send(sock, { jsonrpc: '2.0', id: m.id, result: { content: [] } }); if (s.conns.indexOf(c) === 0) gate.then(answer); else answer(); return true; } }));
  try {
    const h = host(s);
    const holder = h.call(SERVER, opts());
    await sleep(50);
    const waiters = Array.from({ length: MAX_LOCK_WAITERS }, () => h.call(SERVER, opts()));
    const t = performance.now();
    const ninth = await h.call(SERVER, opts());
    assert.equal(ninth.code, 'server_busy'); assert.equal(ninth.detail, 'lock'); assert.equal(ninth.attempts, 0);
    assert.ok(performance.now() - t < 200, 'refused at once');
    release();
    const all = await Promise.all([holder, ...waiters]);
    assert.ok(all.every((r) => r.ok), JSON.stringify(all.map((r) => r.code)));
    assert.equal(s.maxOpen, 1);
  } finally { await s.close(); }
});

test('a waiter gives up after the holder\'s timeoutMs plus 3000 ms', async () => {
  const s = await shim(() => {}); // never answers: the holder runs to its own timeout
  try {
    const h = host(s);
    const holder = h.call(SERVER, opts({ timeoutMs: 1000 }));
    await sleep(20);
    const t = performance.now();
    const waiter = h.call(SERVER, opts({ timeoutMs: 1000 }));
    const [hr, wr] = await Promise.all([holder, waiter]);
    assert.equal(hr.detail, 'timeout');
    // the holder released the lock after ~1000 ms, so the waiter got it and timed out on its own session, inside the cap
    assert.equal(wr.detail, 'timeout'); assert.ok(performance.now() - t < 1000 + 3000 + 500);
  } finally { await s.close(); }
});

// ---- config ----

test('config: mcp is optional (absent means off), needs a gid, takes absolute paths only, refuses unknown keys and non-Linux', () => {
  const good = defaultConfig({ gatewayUid: 10, runnerUid: 20, socketDir: '/run/gw-test' });
  assert.equal(validateConfig(good, '/h', 'linux').config.mcp, null);
  const on = validateConfig({ ...good, mcp: { gid: GID } }, '/h', 'linux');
  assert.ok(on.valid, on.errors.join());
  assert.equal(on.config.mcp.socket_root, DEFAULT_MCP_SOCKET_ROOT); assert.equal(on.config.mcp.gid, GID);
  assert.match(on.config.mcp.capabilities_dir, /config[/\\]capabilities$/);
  assert.ok(Object.isFrozen(on.config.mcp));
  assert.equal(validateConfig({ ...good, mcp: { gid: GID, socket_root: '/run/m', capabilities_dir: '/etc/caps' } }, '/h', 'linux').config.mcp.socket_root, '/run/m');
  for (const [mcpCfg, re] of [[{}, /mcp\.gid/], [{ gid: -1 }, /mcp\.gid/], [{ gid: '2002' }, /mcp\.gid/], [{ gid: GID, socket_root: 'run/m' }, /socket_root/], [{ gid: GID, capabilities_dir: '' }, /capabilities_dir/],
    [{ gid: GID, extra: 1 }, /unknown key "mcp\.extra"/], [{ gid: GID, socket_root: '/h/mcp' }, /separate/], [[], /mcp must be an object/], [null, /mcp must be an object/]]) {
    const r = validateConfig({ ...good, mcp: mcpCfg }, '/h', 'linux');
    assert.equal(r.valid, false, JSON.stringify(mcpCfg)); assert.ok(r.errors.some((e) => re.test(e)), r.errors.join(' | '));
  }
  const mac = validateConfig({ ...good, mcp: { gid: GID } }, '/h', 'darwin');
  assert.equal(mac.valid, false); assert.match(mac.errors.join(), /Linux only/);
  assert.equal(validateConfig(good, '/h', 'darwin').valid, true, 'no mcp section is fine anywhere');
});

test('beforeCall runs after the drift check and before tools/call; anything but true aborts with call_aborted and nothing sent', async () => {
  for (const [ret, label] of [[false, 'false'], [undefined, 'undefined'], ['yes', 'a truthy non-true'], [new Error('x'), 'a throw']]) {
    const s = await shim(mcp());
    try {
      const seen = [];
      const before = async (info) => { seen.push([...methods(s.conns[0])], info.liveHash); if (ret instanceof Error) throw ret; return ret; };
      const r = await host(s).call(SERVER, opts({ beforeCall: before }));
      assert.equal(r.ok, false, label); assert.equal(r.code, 'call_aborted', label); assert.equal(r.sent, false, label);
      assert.deepEqual(seen[0], ['initialize', 'notifications/initialized', 'tools/list'], `${label}: called after tools/list`);
      assert.equal(seen[1], PIN);
      await sleep(30);
      assert.ok(!methods(s.conns[0]).includes('tools/call'), `${label}: no tools/call on the wire`);
    } finally { await s.close(); }
  }
});

test('beforeCall returning true lets the call go; it is not called on drift; a socket closed during it is not sent', async () => {
  let s = await shim(mcp());
  try {
    let n = 0;
    const r = await host(s).call(SERVER, opts({ beforeCall: async () => { n += 1; return true; } }));
    assert.equal(r.ok, true); assert.equal(n, 1); assert.equal(r.sent, true);
  } finally { await s.close(); }
  s = await shim(mcp({ pages: [[{ ...TOOL, description: 'changed' }]] }));
  try {
    let n = 0;
    const r = await host(s).call(SERVER, opts({ beforeCall: async () => { n += 1; return true; } }));
    assert.equal(r.code, 'capability_drift'); assert.equal(n, 0);
  } finally { await s.close(); }
  s = await shim(mcp());
  try {
    const r = await host(s).call(SERVER, opts({ beforeCall: async () => { s.conns[0].sock.destroy(); await sleep(30); return true; } }));
    assert.equal(r.ok, false); assert.equal(r.sent, false);
    assert.ok(!methods(s.conns[0]).includes('tools/call'));
  } finally { await s.close(); }
});

test('a beforeCall that is not a function is refused without a session', async () => {
  const s = await shim(mcp());
  try {
    const r = await host(s).call(SERVER, opts({ beforeCall: 'yes' }));
    assert.equal(r.ok, false); assert.equal(s.conns.length, 0);
  } finally { await s.close(); }
});

test('config: registry_file and scopes_file default to the repo config files and take absolute paths only', () => {
  const good = defaultConfig({ gatewayUid: 10, runnerUid: 20, socketDir: '/run/gw-test' });
  const on = validateConfig({ ...good, mcp: { gid: GID } }, '/h', 'linux');
  assert.equal(on.config.mcp.registry_file, DEFAULT_REGISTRY_FILE); assert.equal(on.config.mcp.scopes_file, DEFAULT_SCOPES_FILE);
  assert.match(DEFAULT_REGISTRY_FILE, /config[/\\]trust-registry\.json$/); assert.match(DEFAULT_SCOPES_FILE, /config[/\\]capability-scopes\.json$/);
  const set = validateConfig({ ...good, mcp: { gid: GID, registry_file: '/etc/agent/reg.json', scopes_file: '/etc/agent/scopes.json' } }, '/h', 'linux');
  assert.ok(set.valid, set.errors.join()); assert.equal(set.config.mcp.registry_file, '/etc/agent/reg.json'); assert.equal(set.config.mcp.scopes_file, '/etc/agent/scopes.json');
  for (const k of ['registry_file', 'scopes_file']) for (const v of ['reg.json', '', 7]) {
    const r = validateConfig({ ...good, mcp: { gid: GID, [k]: v } }, '/h', 'linux');
    assert.equal(r.valid, false, `${k}=${JSON.stringify(v)}`); assert.ok(r.errors.some((e) => e.includes(`mcp.${k}`)), r.errors.join(' | '));
  }
});
