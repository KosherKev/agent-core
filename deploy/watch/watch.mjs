// watch.mjs: out-of-band alert watcher for the agent-core gateway. Zero dependencies, Node 22, ASCII only.
// The m67 watcher (v6 with the dead-man ping) that ran on servermac, brought into the repo with Linux defaults (VM service spec 4).
// Reads <runs_dir>/*.reviews.jsonl and *.merges.jsonl (READ ONLY), sends fixed-template ntfy messages. Never writes the runs dir.
// Message text is built ONLY from: a fixed template, ids that pass a strict regex, integers, and words from fixed lists. No log text is ever copied.
import { readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync, appendFileSync, openSync, closeSync, unlinkSync, lstatSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import http from 'node:http';
import https from 'node:https';

const SELF = fileURLToPath(import.meta.url);
export const VERSION = createHash('sha256').update(readFileSync(SELF)).digest('hex').slice(0, 8);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const safeId = (s) => (typeof s === 'string' && ID.test(s) ? s : `invalid-${sha(String(s)).slice(0, 8)}`);
const FINAL = /^[A-Za-z0-9 =._-]{1,220}$/; // every message must match this or it is replaced by a fixed violation notice
const ERR_CLASS = /^(http_4\d\d|rate_limited)$/;
// the error words api.js writes on a failed review, plus http_<status> from the provider status; anything else is 'other'
const REASONS = ['cap_reached', 'spend_unreadable', 'provider_error', 'unreachable_or_timeout', 'rate_limited'];
const reasonWord = (s) => (typeof s === 'string' && (REASONS.includes(s) || /^http_[1-5]\d\d$/.test(s)) ? s : 'other');
const yn = (b) => (b ? 'yes' : 'no');
const cap = (n) => (Number.isSafeInteger(n) && n >= 0 ? Math.min(n, 99999) : 0);

// ---- templates: the whole whitelist of what can reach the phone ----
export const T = {
  block: (e) => `BLOCK run=${safeId(e.run)} task=${safeId(e.task)} verdict=block reasons=${cap(e.n)} key=${e.key.slice(0, 8)}`,
  odd: (e) => `ODD_VERDICT run=${safeId(e.run)} task=${safeId(e.task)} reasons=${cap(e.n)} key=${e.key.slice(0, 8)}`,
  failed: (e) => `MERGE_FAILED run=${safeId(e.run)} error=${ERR_CLASS.test(e.cls) ? e.cls : 'other'} key=${e.key.slice(0, 8)}`,
  unknown: (e) => `MERGE_UNKNOWN run=${safeId(e.run)} what=${e.what === 'merge_unconfirmed' ? 'merge_unconfirmed' : 'attempt_no_result'} hold=${yn(e.hold)} do_not_retry_resolve_by_hand key=${e.key.slice(0, 8)}`,
  revfail: (e) => `REVIEW_FAILED run=${safeId(e.run)} task=${safeId(e.task)} reason=${reasonWord(e.reason)} key=${e.key.slice(0, 8)}`,
  merged: (e) => `MERGED run=${safeId(e.run)} pr=${cap(e.pr)} key=${e.key.slice(0, 8)}`,
  gwdown: (e) => `GATEWAY_DOWN last_pid=${cap(e.pid)} checks=${cap(e.n)} key=${e.key.slice(0, 8)}`,
  gwchgsum: (e) => `GATEWAY_CHANGED old_pid=${cap(e.old)} new_pid=${cap(e.new)} restarts=${cap(e.n)} key=${e.key.slice(0, 8)}`,
  gwchanged: (e) => `GATEWAY_CHANGED old_pid=${cap(e.old)} new_pid=${cap(e.new)} key=${e.key.slice(0, 8)}`,
  gwup: (e) => `GATEWAY_UP pid=${cap(e.pid)} key=${e.key.slice(0, 8)}`,
  parse: (e) => `WATCH_PARSE_ERROR file=${safeId(e.run)} key=${e.key.slice(0, 8)}`,
  backlog: (e) => `BACKLOG held_blocks=${cap(e.b)} held_failed=${cap(e.f)} held_unknown=${cap(e.u)} held_merged=${cap(e.m)} held_review_failed=${cap(e.r)} see=agent_merge_report`,
  started: (e) => `STARTED baselined=${cap(e.n)} ver=${VERSION}`,
  alive: (e) => `ALIVE date=${/^\d{4}-\d\d-\d\d$/.test(e.date) ? e.date : 'bad'} late=${yn(e.late)} files=${cap(e.files)} blocks=${cap(e.b)} failed=${cap(e.f)} unknown=${cap(e.u)} merged=${cap(e.m)} review_failed=${cap(e.r)} unresolved=${cap(e.open)} hold=${yn(e.hold)} gateway=${['up', 'down'].includes(e.gw) ? e.gw : 'unknown'} ntfy_failures=${cap(e.nf)} ver=${VERSION}`,
  error: (e) => `WATCH_ERROR class=${['EACCES', 'ENOENT', 'EIO', 'TOPIC', 'STATE'].includes(e.cls) ? e.cls : 'OTHER'}`,
};
const PRIO = { gwdown: 5, gwchanged: 4, gwchgsum: 4, gwup: 3, revfail: 5, merged: 3, block: 5, odd: 4, failed: 5, unknown: 5, parse: 3, backlog: 4, started: 3, alive: 2, error: 4 };
export function render(kind, e) {
  let m; try { m = T[kind](e); } catch { m = 'TEMPLATE_ERROR'; }
  return FINAL.test(m) ? m : 'TEMPLATE_VIOLATION';
}

// ---- reading events (pure; the only inputs are file name, file text and the clock) ----
export function eventsFromFile(name, text, nowMs, graceMs, taskByRun) {
  const ev = []; const base = name.replace(/\.(reviews|merges)\.jsonl$/, ''); const run = safeId(base);
  const segs = text.split('\n'); if (!text.endsWith('\n')) segs.pop(); // a final line without its newline is a partial write: wait for it
  const lines = segs.filter(Boolean);
  const isReview = name.endsWith('.reviews.jsonl');
  let task = taskByRun.get(base) ?? 'unknown'; let pend = null; let openUnk = null; let open = 0;
  const key = (line) => sha(`${name}\0${line}`).slice(0, 16);
  for (const line of lines) {
    let e; try { e = JSON.parse(line); } catch { e = null; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { ev.push({ type: 'parse', run, key: key(line) }); continue; }
    if (isReview) {
      if (typeof e.branch === 'string' && e.branch.startsWith('task/')) { task = safeId(e.branch.slice(5)); taskByRun.set(base, task); }
      const n = Array.isArray(e.reasons) ? e.reasons.length : 0;
      if (e.verdict === undefined && typeof e.error === 'string') { ev.push({ type: 'revfail', run, task, reason: e.error, key: key(line) }); continue; }
      if (e.verdict === 'block') ev.push({ type: 'block', run, task, n, key: key(line) });
      else if (e.verdict !== undefined && e.verdict !== 'approve') ev.push({ type: 'odd', run, task, n, key: key(line) });
      continue;
    }
    if (e.kind === 'merge_attempt') {
      if (pend) { ev.push({ type: 'unknown', run, what: 'attempt_no_result', key: pend.key }); open += 1; }
      pend = { key: key(line), ts: Date.parse(e.ts), pr: e.pr };
    } else if (e.kind === 'merge_result') {
      const prNo = pend?.pr; pend = null;
      if (e.merged === true) ev.push({ type: 'merged', run, pr: prNo, key: key(line) });
      else {
        if (e.outcome === 'merge_unconfirmed') { openUnk = { type: 'unknown', run, what: 'merge_unconfirmed', key: key(line) }; ev.push(openUnk); }
        else ev.push({ type: 'failed', run, cls: typeof e.error === 'string' ? e.error : 'other', key: key(line) });
      }
    } else if (e.kind === 'merge_resolution') { pend = null; openUnk = null; }
  }
  // replay accounting for "unresolved": an open merge_unconfirmed, or an attempt with no result older than the grace
  if (openUnk) open += 1;
  if (pend) {
    const aged = Number.isFinite(pend.ts) ? nowMs - pend.ts > graceMs : true;
    if (aged) { ev.push({ type: 'unknown', run, what: 'attempt_no_result', key: pend.key }); open += 1; }
  }
  // resolutions clear the earlier attempt_no_result events from "open" only for the last attempt; older unknowns stay counted (conservative)
  return { ev, open: isReview ? 0 : open, task: taskByRun.get(base) };
}

// ---- sending ----
function post(urlStr, body, prio, { allowHttpLocal }, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(urlStr); } catch { return reject(Object.assign(new Error('bad_url'), { code: 'TOPIC' })); }
    const okHttps = u.protocol === 'https:'; const okLocal = allowHttpLocal && u.protocol === 'http:' && u.hostname === '127.0.0.1';
    if (!okHttps && !okLocal) return reject(Object.assign(new Error('bad_scheme'), { code: 'TOPIC' }));
    const mod = okHttps ? https : http;
    const req = mod.request(u, { method: 'POST', timeout: timeoutMs, headers: { 'Content-Type': 'text/plain', 'Title': 'agent-core watcher', 'Priority': String(prio), 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (e) => reject(e));
    req.end(body);
  });
}

/** A plain GET ping to an external dead-man-switch service (e.g. Healthchecks.io). Fire and forget: never throws, resolves true only on a 2xx. */
function pingDeadman(urlStr, { allowHttpLocal } = {}, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let u; try { u = new URL(urlStr); } catch { return resolve(false); }
    const okHttps = u.protocol === 'https:'; const okLocal = allowHttpLocal && u.protocol === 'http:' && u.hostname === '127.0.0.1';
    if (!okHttps && !okLocal) return resolve(false);
    const mod = okHttps ? https : http;
    const req = mod.request(u, { method: 'GET', timeout: timeoutMs }, (res) => { res.resume(); res.on('end', () => resolve(String(res.statusCode)[0] === '2')); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

const readState = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return e?.code === 'ENOENT' ? null : 'bad'; } };
function saveState(f, st) { const tmp = `${f}.tmp`; writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 }); renameSync(tmp, f); }

// ---- gateway state. The gateway writes gateway.pid as "<pid>\n" and removes it on every exit it can run code on. A file that is not exactly that is 'unknown' (a partial write is never read as a pid).
export function observeGateway(homeDir, kill = process.kill.bind(process)) {
  let text; try { text = readFileSync(join(homeDir, 'gateway.pid'), 'utf8'); } catch (e) { return { s: e?.code === 'ENOENT' ? 'missing' : 'unknown' }; }
  if (!/^[0-9]{1,7}\n$/.test(text) || Number(text) <= 0) return { s: 'unknown' };
  const pid = Number(text);
  try { kill(pid, 0); return { s: 'up', pid }; } catch (e) { return e?.code === 'EPERM' ? { s: 'up', pid } : { s: e?.code === 'ESRCH' ? 'down' : 'unknown' }; }
}
const gwNorm = (g) => { const n = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : 0); const p = (x) => (Number.isSafeInteger(x) && x > 0 ? x : null); const f = (x) => (Number.isFinite(x) ? x : null); return { last_up: p(g?.last_up), streak: n(g?.streak), since: f(g?.since), count: n(g?.count), sent_ms: f(g?.sent_ms), down_sent: g?.down_sent === true, chg: p(g?.chg?.old) && p(g?.chg?.new) ? { old: g.chg.old, new: g.chg.new, t: f(g.chg.t) ?? 0 } : null, win: f(g?.win), hold: p(g?.hold?.old) && p(g?.hold?.new) && n(g?.hold?.n) > 0 ? { old: g.hold.old, new: g.hold.new, n: g.hold.n } : null, up_due: p(g?.up_due?.pid) ? { pid: g.up_due.pid, t: f(g.up_due.t) ?? 0 } : null }; };

/** One cycle. Returns { sent: [messages actually delivered], failed: n }. Nothing in the runs dir is written. */
export async function runCycle(o) {
  const now = o.now ?? Date.now; const grace = o.graceMs ?? 300000; const hook = o.hooks ?? {};
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  const stFile = join(o.stateDir, 'state.json'); const failLog = join(o.stateDir, 'failures.log');
  const out = { sent: [], failed: 0 };
  const note = (s) => { try { appendFileSync(failLog, `${new Date(now()).toISOString()} ${s}\n`, { mode: 0o600 }); } catch { /* nothing else to do */ } };
  let topic = null;
  if (!o.outbox) { try { topic = readFileSync(o.topicFile, 'utf8').split('\n')[0].trim(); } catch { /* handled below */ } }
  const send = async (kind, e) => {
    const msg = render(kind, e);
    if (o.outbox) {
      // outbox mode (egress allowlist spec, E4): no network here; a root sender delivers each line to ntfy
      try { appendFileSync(o.outbox, `${PRIO[kind] ?? 3} ${msg}\n`, { mode: 0o600 }); } catch (err) { note(`FAILED outbox ${String(err?.code ?? 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 20)} ${msg.split(' ')[0]}`); out.failed += 1; return false; }
      out.sent.push(msg); return true;
    }
    if (!topic) { note('FAILED topic file missing or empty'); out.failed += 1; return false; }
    try {
      const code = await post(topic, msg, PRIO[kind] ?? 3, { allowHttpLocal: o.allowHttpLocal === true });
      if (String(code)[0] !== '2') { note(`FAILED http ${code} ${msg.split(' ')[0]}`); out.failed += 1; return false; }
    } catch (err) { note(`FAILED ${String(err?.code ?? 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 20)} ${msg.split(' ')[0]}`); out.failed += 1; return false; }
    out.sent.push(msg); return true;
  };
  // WATCH_ERROR throttle: at most one per class per hour, kept in its own tiny file so it survives a missing or corrupt state.json
  const errFile = join(o.stateDir, 'err.json');
  const sendErr = async (cls) => {
    let last = {}; try { last = JSON.parse(readFileSync(errFile, 'utf8')); } catch { last = {}; }
    if (!last || typeof last !== 'object' || Array.isArray(last)) last = {};
    const age = now() - Number(last[cls]);
    if (Number.isFinite(age) && age >= 0 && age < 3600000) return;
    if (await send('error', { cls })) { last[cls] = now(); try { const tmp = `${errFile}.tmp`; writeFileSync(tmp, JSON.stringify(last), { mode: 0o600 }); renameSync(tmp, errFile); } catch { note('err.json not writable'); } }
  };
  let st = readState(stFile);
  if (st === 'bad') { note('state file unreadable'); await sendErr('STATE'); return out; }
  // scan: reviews first (task ids), then merges
  let names;
  try { names = readdirSync(o.runsDir).filter((n) => /\.(reviews|merges)\.jsonl$/.test(n)).sort((a, b) => (a.endsWith('.reviews.jsonl') === b.endsWith('.reviews.jsonl') ? a.localeCompare(b) : a.endsWith('.reviews.jsonl') ? -1 : 1)); }
  catch (e) {
    const cls = ['EACCES', 'ENOENT', 'EIO'].includes(e?.code) ? e.code : 'OTHER';
    await sendErr(cls);
    return out;
  }
  const taskByRun = new Map(); const all = []; let open = 0;
  for (const n of names) {
    let text; try { text = readFileSync(join(o.runsDir, n), 'utf8'); } catch (e) { note(`unreadable file class ${e?.code ?? 'error'}`); continue; }
    const r = eventsFromFile(n, text, now(), grace, taskByRun); all.push(...r.ev); open += r.open;
  }
  const hold = (() => { try { lstatSync(join(o.homeDir, 'merge.hold')); return true; } catch (e) { return e?.code !== 'ENOENT'; } })();
  const gw = (() => { let pid = NaN; try { pid = Number(readFileSync(join(o.homeDir, 'gateway.pid'), 'utf8').trim()); } catch { return 'unknown'; } if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown'; try { process.kill(pid, 0); return 'up'; } catch (e) { return e?.code === 'EPERM' ? 'up' : 'down'; } })();
  // first run: baseline everything that already exists, tell the phone once, alert on nothing historical
  if (!st) {
    st = { v: 1, sent: Object.fromEntries(all.map((e) => [e.key, now()])), alive_date: null, c: { b: 0, f: 0, u: 0, m: 0, r: 0, nf: 0 }, start_pending: true, baselined: all.length };
    saveState(stFile, st);
  }
  // gateway observation: a missing or malformed field in an old state.json is a silent baseline; 'unknown' changes nothing
  const ob = observeGateway(o.homeDir, o.kill);
  // external dead-man switch: one more outbound ping, independent of the phone's ntfy topic and the daily ALIVE cadence.
  // Only on a tick where the gateway itself was just confirmed up (never on down or unknown), and at most once per o.deadmanIntervalMs.
  // A missing file or a failed ping is logged, never fatal, and never retried early (no local backlog, no catch-up).
  if (o.deadmanFile || o.outbox) {
    const dmIntervalMs = o.deadmanIntervalMs ?? 3600000;
    const lastDm = Number.isFinite(st.dm_ms) ? st.dm_ms : 0;
    if (ob.s === 'up' && now() - lastDm >= dmIntervalMs && o.outbox) {
      // outbox mode: the root sender turns this line into the gateway-up ping
      try { appendFileSync(o.outbox, 'PING\n', { mode: 0o600 }); st.dm_ms = now(); saveState(stFile, st); } catch { note('FAILED outbox ping'); }
    } else if (ob.s === 'up' && now() - lastDm >= dmIntervalMs) {
      let dmUrl = null; try { dmUrl = readFileSync(o.deadmanFile, 'utf8').split('\n')[0].trim(); } catch { /* handled below */ }
      if (dmUrl) {
        const ok = await pingDeadman(dmUrl, { allowHttpLocal: o.allowHttpLocal === true });
        if (ok) { st.dm_ms = now(); saveState(stFile, st); } else { note('FAILED deadman ping'); }
      } else { note('FAILED deadman file missing or empty'); }
    }
  }
  const g = (st.gw = gwNorm(st.gw && typeof st.gw === 'object' ? st.gw : { last_up: ob.s === 'up' ? ob.pid : null }));
  if (ob.s === 'up') {
    if (g.last_up !== null && ob.pid !== g.last_up) {
      if (g.chg) g.chg = { old: g.chg.old, new: ob.pid, t: now() };
      else if (g.win !== null && (g.hold || now() - g.win < 600000)) g.hold = { old: g.hold ? g.hold.old : g.last_up, new: ob.pid, n: (g.hold ? g.hold.n : 0) + 1 };
      else g.chg = { old: g.last_up, new: ob.pid, t: now() };
    }
    g.last_up = ob.pid; g.streak = 0; g.since = null; g.sent_ms = null; g.count = 0;
    if (g.down_sent) g.up_due = { pid: ob.pid, t: now() };
  } else if (ob.s !== 'unknown' && g.last_up !== null) { if (g.streak === 0) g.since = now(); g.streak += 1; }
  if (st.start_pending) { if (await send('started', { n: st.baselined })) { st.start_pending = false; saveState(stFile, st); } else st.c.nf += 1; }
  // events not yet delivered; stop at the first send failure so order and retries are simple
  const todo = all.filter((e) => !(e.key in st.sent));
  const individual = todo.length > 10 ? todo.slice(0, 9) : todo; const held = todo.length > 10 ? todo.slice(9) : [];
  for (const e of individual) {
    if (!(await send(e.type, { ...e, hold }))) { st.c.nf += 1; saveState(stFile, st); return out; }
    hook.afterSendBeforeSave?.(e);
    st.sent[e.key] = now(); if (e.type === 'block' || e.type === 'odd') st.c.b += 1; else if (e.type === 'failed') st.c.f += 1; else if (e.type === 'unknown') st.c.u += 1; else if (e.type === 'merged') st.c.m = (st.c.m ?? 0) + 1; else if (e.type === 'revfail') st.c.r = (st.c.r ?? 0) + 1;
    saveState(stFile, st);
  }
  if (held.length) {
    const c = { b: held.filter((e) => e.type === 'block' || e.type === 'odd').length, f: held.filter((e) => e.type === 'failed').length, u: held.filter((e) => e.type === 'unknown').length, m: held.filter((e) => e.type === 'merged').length, r: held.filter((e) => e.type === 'revfail').length };
    if (await send('backlog', c)) { for (const e of held) st.sent[e.key] = now(); st.c.b += c.b; st.c.f += c.f; st.c.u += c.u; st.c.m = (st.c.m ?? 0) + c.m; st.c.r = (st.c.r ?? 0) + c.r; saveState(stFile, st); } else { st.c.nf += 1; saveState(stFile, st); return out; }
  }
  // gateway alerts: UP, then CHANGED, then DOWN; each is retried every cycle until it is sent; a failure ends the cycle like an event failure
  const gk = (...a) => sha(a.join('\0')).slice(0, 16);
  if (g.up_due) { if (await send('gwup', { pid: g.up_due.pid, key: gk('up', g.up_due.pid, g.up_due.t) })) { g.up_due = null; g.down_sent = false; saveState(stFile, st); } else { st.c.nf += 1; saveState(stFile, st); return out; } }
  if (g.chg) { if (await send('gwchanged', { old: g.chg.old, new: g.chg.new, key: gk('chg', g.chg.old, g.chg.new, g.chg.t) })) { g.chg = null; g.win = now(); saveState(stFile, st); } else { st.c.nf += 1; saveState(stFile, st); return out; } }
  if (!g.chg && g.win !== null && now() - g.win >= 600000) {
    if (!g.hold) { g.win = null; saveState(stFile, st); }
    else if (await send('gwchgsum', { old: g.hold.old, new: g.hold.new, n: g.hold.n, key: gk('chgsum', g.hold.old, g.hold.new, g.hold.n, g.win) })) { g.hold = null; g.win = now(); saveState(stFile, st); } else { st.c.nf += 1; saveState(stFile, st); return out; }
  }
  if (ob.s !== 'up' && ob.s !== 'unknown' && g.last_up !== null && g.streak >= 2 && (g.sent_ms === null || now() - g.sent_ms >= 3600000)) {
    if (await send('gwdown', { pid: g.last_up, n: g.streak, key: gk('down', g.since, g.count) })) { g.sent_ms = now(); g.down_sent = true; g.count += 1; saveState(stFile, st); } else { st.c.nf += 1; saveState(stFile, st); return out; }
  }
  saveState(stFile, st); // persists the observation even when nothing was sent
  // the daily line: once per UTC date, at or after the fixed hour, late=yes when sent more than an hour after it
  const d = new Date(now()); const date = d.toISOString().slice(0, 10); const hr = d.getUTCHours() + d.getUTCMinutes() / 60;
  const aliveHour = o.aliveHourUtc ?? 8;
  if (st.alive_date !== date && hr >= aliveHour) {
    const e = { date, late: hr >= aliveHour + 1, files: names.length, b: st.c.b, f: st.c.f, u: st.c.u, m: st.c.m ?? 0, r: st.c.r ?? 0, open, hold, gw, nf: st.c.nf };
    if (await send('alive', e)) { st.alive_date = date; st.c = { b: 0, f: 0, u: 0, m: 0, r: 0, nf: 0 }; saveState(stFile, st); } else { st.c.nf += 1; saveState(stFile, st); }
  }
  return out;
}

/** The options main() uses, from the environment. Linux defaults: the VM gateway home, systemd's StateDirectory, files under /etc/agent-core.
 * WATCH_OUTBOX set: outbox mode (the unit's mode since the egress allowlist): no topic or ping file is read, nothing is sent from here. */
export function optionsFromEnv(env) {
  const home = env.WATCH_HOME ?? '/var/lib/agent-gateway/agent-home';
  const o = { runsDir: env.WATCH_RUNS_DIR ?? join(home, 'runs'), homeDir: home, stateDir: env.WATCH_STATE_DIR ?? env.STATE_DIRECTORY ?? '/var/lib/agent-watch', aliveHourUtc: Number(env.WATCH_ALIVE_HOUR_UTC ?? 8) };
  if (env.WATCH_OUTBOX) {
    // outbox mode: the watcher has no network; messages and gateway-up pings go to this file for the root sender
    o.outbox = env.WATCH_OUTBOX; o.deadmanIntervalMs = Number(env.WATCH_DEADMAN_INTERVAL_MS ?? 300000);
    return o;
  }
  o.topicFile = env.WATCH_TOPIC_FILE ?? '/etc/agent-core/ntfy-topic';
  const dm = env.WATCH_DEADMAN_FILE ?? '/etc/agent-core/hc-gateway-up';
  if (dm !== '') { o.deadmanFile = dm; o.deadmanIntervalMs = Number(env.WATCH_DEADMAN_INTERVAL_MS ?? 300000); }
  return o;
}

// ---- main loop (not used by the tests) ----
async function main() {
  const o = optionsFromEnv(process.env);
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  const lock = join(o.stateDir, 'lock');
  try { closeSync(openSync(lock, 'wx', 0o600)); writeFileSync(lock, String(process.pid)); }
  catch { let pid = 0; try { pid = Number(readFileSync(lock, 'utf8')); } catch { /* none */ } let alive = false; try { process.kill(pid, 0); alive = pid > 0; } catch { /* dead */ }
    // after a reboot the old pid may belong to some other process: on Linux it counts only if that process is a watcher
    if (alive) { try { alive = readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('watch.mjs'); } catch (e) { alive = e?.code !== 'ENOENT' || !process.platform.startsWith('linux'); } }
    if (alive) { console.error('another watcher is running; exiting'); process.exit(2); } writeFileSync(lock, String(process.pid)); }
  const bye = () => { try { unlinkSync(lock); } catch { /* ok */ } process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
  const once = process.argv.includes('--once');
  for (;;) {
    let r; try { r = await runCycle(o); } catch (e) { console.error(`cycle error class ${e?.code ?? 'error'}`); r = { sent: [], failed: 1 }; }
    console.log(`cycle sent=${r.sent.length} failed=${r.failed}`);
    if (once) { try { unlinkSync(lock); } catch { /* ok */ } process.exit(r.failed ? 1 : 0); }
    await new Promise((res) => setTimeout(res, Number(process.env.WATCH_INTERVAL_MS ?? 30000)));
  }
}
// Node gives import.meta.url as the real path, so compare with the real path of argv[1]: the unit runs this file through the
// /opt/agent-core-current symlink, where a plain comparison is false and main() never ran (VM proof V4, 2026-12-21).
const isMain = () => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (process.argv[1] && isMain()) main();
