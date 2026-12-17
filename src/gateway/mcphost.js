// MCP host client (build spec PR A). The gateway's call_capability method (api.js, PR B) is its one caller.
//
// One call = one fresh MCP session over the server's root-owned Unix socket:
//   trust check -> connect -> initialize (pinned protocol, empty client capabilities) -> notifications/initialized
//   -> tools/list -> definitionHash compare -> tools/call -> close.
// Closing makes the socket-activated shim end the server, so no state carries from one call to the next.
//
// The module writes nothing (no ledger, no log file). It returns what happened, and call_capability decides what to record;
// its optional `beforeCall` runs after the drift check and before tools/call, so the reservation is made on a checked session.
// Node has no SO_PEERCRED, so the file check in checkSocketTrust is the whole defence against a fake socket; it runs
// before EVERY connect, including each busy retry, and refuses before a single byte is sent.

import { connect as netConnect } from 'node:net';
import { lstat as fsLstat } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { definitionHash } from '../capability-v2.js';

export const SERVER_ID = /^[a-z][a-z0-9-]{1,31}$/;
const HASH = /^[0-9a-f]{64}$/;
const PROTOCOL = /^[A-Za-z0-9._-]{1,64}$/;
export const TIMEOUT_MS = Object.freeze([1000, 120000]);
export const MAX_RESULT_BYTES = Object.freeze([1024, 1048576]);

// Busy retry: decided by Kevin 2026-12-16 15:28, limits 15:47.
export const BUSY_WAITS_MS = Object.freeze([100, 200, 400, 800, 1600]);
export const BUSY_JITTER = 0.2;
export const BUSY_CAP_MS = 3000;
const BUSY = Object.freeze({ jsonrpc: '2.0', id: null, error: Object.freeze({ code: -32000, message: 'busy: one session at a time' }) });

export const MAX_LIST_PAGES = 10;
export const MAX_NOTIFICATIONS = 100;
export const LINE_SLACK_BYTES = 64 * 1024;
export const TOTAL_SLACK_BYTES = 1024 * 1024;
export const LOCK_SLACK_MS = 3000;
export const MAX_LOCK_WAITERS = 8;
export const CLOSE_GRACE_MS = 1000;
const CLIENT_INFO = Object.freeze({ name: 'agent-core-gateway', version: '1' });

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const keysAre = (o, ks) => { const k = Object.keys(o); return k.length === ks.length && ks.every((x) => k.includes(x)); };
const intIn = (n, [lo, hi]) => Number.isSafeInteger(n) && n >= lo && n <= hi;

/** True only for the shim's exact busy line (after JSON parse; key order and spacing do not matter, nothing extra may be present). */
export function isBusyRefusal(msg) {
  return isPlain(msg) && keysAre(msg, ['jsonrpc', 'id', 'error']) && msg.jsonrpc === BUSY.jsonrpc && msg.id === null
    && isPlain(msg.error) && keysAre(msg.error, ['code', 'message']) && msg.error.code === BUSY.error.code && msg.error.message === BUSY.error.message;
}

/**
 * The socket trust check (build spec 3.2). Returns null when trusted, else the failing part:
 * root_missing/root_type/root_owner/root_mode, dir_missing/dir_type/dir_owner/dir_mode, sock_missing/sock_type/sock_owner/sock_mode.
 * Owner means uid 0 and, for the server dir and socket, group `gid`. Modes are compared exactly (dir 0750, socket 0660);
 * the root only has to be root-owned and not writable by group or other.
 */
export async function checkSocketTrust({ root, serverId, gid, lstat = fsLstat }) {
  const look = async (p) => { try { return await lstat(p); } catch { return null; } };
  const r = await look(root);
  if (!r) return 'root_missing';
  if (r.isSymbolicLink() || !r.isDirectory()) return 'root_type';
  if (r.uid !== 0) return 'root_owner';
  if (r.mode & 0o022) return 'root_mode';
  const dir = join(root, serverId);
  const d = await look(dir);
  if (!d) return 'dir_missing';
  if (d.isSymbolicLink() || !d.isDirectory()) return 'dir_type';
  if (d.uid !== 0 || d.gid !== gid) return 'dir_owner';
  if ((d.mode & 0o7777) !== 0o750) return 'dir_mode';
  const s = await look(join(dir, 'mcp.sock'));
  if (!s) return 'sock_missing';
  if (s.isSymbolicLink() || !s.isSocket()) return 'sock_type';
  if (s.uid !== 0 || s.gid !== gid) return 'sock_owner';
  if ((s.mode & 0o7777) !== 0o660) return 'sock_mode';
  return null;
}

/** The wait before busy retry n (1-based), with up to +/-20% jitter from random() in [0, 1). */
export function busyWait(n, random = Math.random) {
  const base = BUSY_WAITS_MS[n - 1];
  const r = Math.min(Math.max(Number(random()) || 0, 0), 1);
  return Math.round(base * (1 - BUSY_JITTER + 2 * BUSY_JITTER * r));
}

// Reads newline-delimited lines with a per-line cap, a total cap and a deadline. Never buffers past a cap.
function lineReader(sock, { lineCap, totalCap, deadlineMs }) {
  let buf = Buffer.alloc(0);
  const lines = [];
  let ended = false; let failure = null; let waiter = null; let total = 0;
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
  const fail = (why) => { if (!failure) failure = why; sock.destroy(); wake(); };
  const timer = setTimeout(() => fail('timeout'), Math.max(0, deadlineMs));
  sock.on('data', (chunk) => {
    if (failure) return;
    total += chunk.length;
    if (total > totalCap) return fail('total_cap');
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let i;
    while ((i = buf.indexOf(10)) !== -1) {
      if (i > lineCap) return fail('line_cap');
      lines.push(buf.subarray(0, i));
      buf = buf.subarray(i + 1);
    }
    if (buf.length > lineCap) return fail('line_cap');
    wake();
  });
  const done = () => { ended = true; wake(); };
  sock.on('end', done); sock.on('close', done); sock.on('error', done);
  return {
    async next() {
      for (;;) {
        if (failure) return { fail: failure };
        if (lines.length) {
          const l = lines.shift();
          if (l.length === 0 || (l.length === 1 && l[0] === 13)) continue; // blank line
          return { line: l };
        }
        if (ended) return { end: true, partial: buf.length > 0 };
        await new Promise((r) => { waiter = r; });
      }
    },
    get total() { return total; },
    get failed() { return failure; },
    get ended() { return ended; },
    stop() { clearTimeout(timer); },
  };
}

function parseLine(l) { try { return { msg: JSON.parse(l.toString('utf8')) }; } catch { return { bad: true }; } }

function openSocket(connect, path) {
  return new Promise((resolve) => {
    let sock;
    try { sock = connect(path); } catch { resolve({ fail: 'connect_failed' }); return; }
    const onErr = (e) => { sock.removeListener('connect', onOk); resolve({ fail: e?.code === 'ECONNREFUSED' || e?.code === 'ENOENT' ? 'connect_refused' : 'connect_failed' }); };
    const onOk = () => { sock.removeListener('error', onErr); resolve({ sock }); };
    sock.once('error', onErr);
    sock.once('connect', onOk);
  });
}

/**
 * One session on one connection. Returns { busy: true } for the shim's refusal, otherwise
 * { ok, outcome?, result?, code?, detail?, liveHash, sent }.
 */
async function session({ sock, a, deadlineMs, onServerRequest, meter }) {
  const rd = lineReader(sock, { lineCap: a.maxResultBytes + LINE_SLACK_BYTES, totalCap: 4 * a.maxResultBytes + TOTAL_SLACK_BYTES, deadlineMs });
  let sent = false; let liveHash = null; let notes = 0; let nextId = 1; let first = true;
  sock.on('error', () => {}); // a write to a peer that already closed surfaces here; the reader treats it as the end
  const send = (obj) => { try { sock.write(`${JSON.stringify(obj)}\n`); } catch { /* reader sees the close */ } };
  const bad = (detail) => ({ ok: false, code: sent ? 'request_outcome_unknown' : 'server_error', detail, liveHash, sent });

  // Wait for the response to `id`; answer server requests with -32601 and stop; drop up to 100 notifications.
  const waitFor = async (id) => {
    for (;;) {
      const n = await rd.next();
      if (n.fail) return { err: bad(n.fail) };
      if (n.end) return { err: bad(n.partial ? 'partial_line' : 'closed') };
      const p = parseLine(n.line);
      const wasFirst = first; first = false;
      if (p.bad || !isPlain(p.msg)) return { err: bad('not_json_object') };
      const m = p.msg;
      if (wasFirst && isBusyRefusal(m)) {
        const after = await rd.next();
        if (after.end && !after.partial) return { busy: true };
        return { err: bad('busy_with_extra_data') };
      }
      if (m.jsonrpc !== '2.0') return { err: bad('not_jsonrpc') };
      if (typeof m.method === 'string') {
        if (m.id !== undefined) {
          send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
          try { onServerRequest?.({ method: m.method.slice(0, 100) }); } catch { /* reporting must not change the outcome */ }
          return { err: { ok: false, code: 'capability_input_required', detail: m.method.slice(0, 100), liveHash, sent } };
        }
        if (++notes > MAX_NOTIFICATIONS) return { err: bad('notification_flood') };
        continue;
      }
      if (m.id !== id) return { err: bad('wrong_id') };
      if (m.error !== undefined) {
        if (!isPlain(m.error) || m.result !== undefined) return { err: bad('bad_response') };
        return { rpcError: { code: Number.isSafeInteger(m.error.code) ? m.error.code : null, message: typeof m.error.message === 'string' ? m.error.message.slice(0, 200) : '' } };
      }
      if (!isPlain(m.result)) return { err: bad('bad_result') };
      return { result: m.result };
    }
  };

  try {
    const initId = nextId++;
    send({ jsonrpc: '2.0', id: initId, method: 'initialize', params: { protocolVersion: a.protocolVersion, capabilities: {}, clientInfo: CLIENT_INFO } });
    const init = await waitFor(initId);
    if (init.busy) return { busy: true };
    if (init.err) return init.err;
    if (init.rpcError) return bad('initialize_error');
    if (init.result.protocolVersion !== a.protocolVersion) return { ok: false, code: 'server_protocol_mismatch', liveHash, sent };
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    let def = null; let cursor;
    for (let page = 0; page < MAX_LIST_PAGES && def === null; page++) {
      const id = nextId++;
      send({ jsonrpc: '2.0', id, method: 'tools/list', ...(cursor === undefined ? {} : { params: { cursor } }) });
      const r = await waitFor(id);
      if (r.err) return r.err;
      if (r.rpcError || !Array.isArray(r.result.tools)) return bad('bad_tools_list');
      def = r.result.tools.find((t) => isPlain(t) && t.name === a.tool) ?? null;
      if (def === null) {
        if (typeof r.result.nextCursor !== 'string' || r.result.nextCursor === '') break;
        cursor = r.result.nextCursor;
      }
    }
    if (def === null) return { ok: false, code: 'capability_drift', detail: 'tool_missing', liveHash: null, sent };
    try { liveHash = definitionHash(def); } catch { liveHash = null; }
    if (liveHash === null || liveHash !== a.pinnedHash) return { ok: false, code: 'capability_drift', detail: 'hash_changed', liveHash, sent };

    // The caller's last word before the call is sent (call_capability reserves the call durably here). Anything but `true`
    // ends the session with nothing sent. A session the deadline or the server cut while it waited is server_error, still unsent.
    if (a.beforeCall) {
      let go = false;
      try { go = (await a.beforeCall({ liveHash })) === true; } catch { go = false; }
      if (!go) return { ok: false, code: 'call_aborted', liveHash, sent };
      if (sock.destroyed || rd.failed !== null || rd.ended) return bad(rd.failed ?? 'closed');
    }
    const callId = nextId++;
    sent = true;
    send({ jsonrpc: '2.0', id: callId, method: 'tools/call', params: { name: a.tool, arguments: a.arguments } });
    const r = await waitFor(callId);
    if (r.err) return r.err;
    if (r.rpcError) return { ok: true, outcome: 'rpc_error', error: r.rpcError, liveHash, sent };
    return { ok: true, outcome: r.result.isError === true ? 'tool_error' : 'result', result: r.result, liveHash, sent };
  } finally {
    rd.stop();
    meter.bytes += rd.total;
    // end() lets a queued -32601 answer reach the server before the close; destroy() follows if the peer lingers.
    // Waiting for the close keeps the per-server lock held until this connection is gone, so sessions never overlap.
    if (!sock.closed) {
      await new Promise((resolve) => {
        const t = setTimeout(() => sock.destroy(), CLOSE_GRACE_MS);
        sock.once('close', () => { clearTimeout(t); resolve(); });
        try { sock.end(); } catch { sock.destroy(); }
      });
    }
  }
}

// Check call arguments; returns [args] or [null, detail]. Never echoes values.
function checkArgs(o) {
  if (!isPlain(o)) return [null, 'options'];
  const { protocolVersion, tool, pinnedHash, timeoutMs, maxResultBytes, onServerRequest, beforeCall } = o;
  const args = o.arguments === undefined ? {} : o.arguments;
  if (typeof protocolVersion !== 'string' || !PROTOCOL.test(protocolVersion)) return [null, 'protocolVersion'];
  if (typeof tool !== 'string' || tool.length === 0 || tool.length > 128) return [null, 'tool'];
  if (!isPlain(args)) return [null, 'arguments'];
  if (typeof pinnedHash !== 'string' || !HASH.test(pinnedHash)) return [null, 'pinnedHash'];
  if (!intIn(timeoutMs, TIMEOUT_MS)) return [null, 'timeoutMs'];
  if (!intIn(maxResultBytes, MAX_RESULT_BYTES)) return [null, 'maxResultBytes'];
  if (onServerRequest !== undefined && typeof onServerRequest !== 'function') return [null, 'onServerRequest'];
  if (beforeCall !== undefined && typeof beforeCall !== 'function') return [null, 'beforeCall'];
  return [{ protocolVersion, tool, arguments: args, pinnedHash, timeoutMs, maxResultBytes, onServerRequest, beforeCall }];
}

/**
 * createMcpHost({ config, now, log, connect, lstat, random, sleep }).
 * `connect`, `lstat`, `random` and `sleep` are injectable for tests only; `now` must be a monotonic clock in ms.
 * call(server, opts) never throws and returns { ok: true, outcome, result?, error?, attempts, liveHash, bytes, ms, sent, busyWaits }
 * or { ok: false, code, detail?, attempts, liveHash, bytes, ms, sent, busyWaits }.
 */
export function createMcpHost({ config, now = () => performance.now(), log = () => {}, connect = (p) => netConnect({ path: p }), lstat = fsLstat, random = Math.random, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const mcp = config?.mcp ?? null;
  const locks = new Map(); // server_id -> { holderTimeoutMs, waiters: [{ grant, timer }] }

  function acquire(server, timeoutMs) {
    const l = locks.get(server);
    if (!l) { locks.set(server, { holderTimeoutMs: timeoutMs, waiters: [] }); return Promise.resolve(true); }
    if (l.waiters.length >= MAX_LOCK_WAITERS) return Promise.resolve(false);
    return new Promise((resolve) => {
      const w = { timeoutMs, grant: () => { clearTimeout(w.timer); resolve(true); } };
      w.timer = setTimeout(() => { const i = l.waiters.indexOf(w); if (i !== -1) l.waiters.splice(i, 1); resolve(false); }, l.holderTimeoutMs + LOCK_SLACK_MS);
      l.waiters.push(w);
    });
  }
  function release(server) {
    const l = locks.get(server);
    if (!l) return;
    const w = l.waiters.shift();
    if (!w) { locks.delete(server); return; }
    l.holderTimeoutMs = w.timeoutMs;
    w.grant();
  }

  async function call(server, opts) {
    const t0 = now();
    const base = { attempts: 0, liveHash: null, bytes: 0, sent: false, busyWaits: [] };
    const out = (o) => ({ ...base, ...o, ms: Math.round(now() - t0) });
    if (!mcp) return out({ ok: false, code: 'mcp_off' });
    if (typeof server !== 'string' || !SERVER_ID.test(server)) return out({ ok: false, code: 'invalid_request', detail: 'server' });
    const [a, why] = checkArgs(opts);
    if (!a) return out({ ok: false, code: 'invalid_request', detail: why });
    if (!(await acquire(server, a.timeoutMs))) return out({ ok: false, code: 'server_busy', detail: 'lock' });
    try {
      const start = now();
      const path = join(mcp.socket_root, server, 'mcp.sock');
      let firstRefusal = null;
      for (;;) {
        const part = await checkSocketTrust({ root: mcp.socket_root, serverId: server, gid: mcp.gid, lstat });
        if (part) return out({ ok: false, code: 'server_untrusted', detail: part });
        const left = a.timeoutMs - (now() - start);
        if (left <= 0) return out({ ok: false, code: firstRefusal === null ? 'server_error' : 'server_busy', detail: 'timeout' });
        base.attempts += 1;
        const c = await openSocket(connect, path);
        if (c.fail) return out({ ok: false, code: 'server_error', detail: c.fail });
        const r = await session({ sock: c.sock, a, deadlineMs: left, onServerRequest: a.onServerRequest, meter: base });
        if (!r.busy) { base.liveHash = r.liveHash ?? null; base.sent = r.sent === true; const { liveHash: _l, sent: _s, ...rest } = r; return out(rest); }
        if (firstRefusal === null) firstRefusal = now();
        const n = base.attempts; // retries so far = attempts - 1; this would be retry n
        if (n > BUSY_WAITS_MS.length) return out({ ok: false, code: 'server_busy', detail: 'retries' });
        const wait = busyWait(n, random);
        if (now() - firstRefusal + wait > BUSY_CAP_MS) return out({ ok: false, code: 'server_busy', detail: 'cap' });
        base.busyWaits.push(wait);
        try { log({ event: 'mcp_busy_retry', server, retry: n, wait_ms: wait }); } catch { /* logging must not change the outcome */ }
        await sleep(wait);
      }
    } finally {
      release(server);
    }
  }

  return Object.freeze({ call });
}
