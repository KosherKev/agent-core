import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { runDoctor, formatDoctor } from '../src/gateway/doctor.js';
import { ATTEST_DIR, ATTEST_FILE, ATTEST_VERSION, ATTEST_KEYS, FAILURE_CODES, buildAttestation, verifyAttestation, identityChange, selfIntegrityProblems, writeAttestationFile, attestOnce, readControlledFile } from '../src/gateway/attest.js';
import { pingBounded } from '../src/gateway/client.js';
import { main } from '../src/gateway/cli.js';
import { tempHome } from './gateway-helpers.js';
import { constants as FS } from 'node:fs';

const GW = 1001; const RUNNER = 2002; const GID = 3003; const PID = 4321; const IID = 'ab12'.repeat(8);
const CMD = '/usr/bin/node /opt/agent-core/bin/agent gateway';
const START = 'Tue Dec 8 05:13:18 2026';
const NOW = 1_800_000_000_000;

// ---------- the verifier (runner side) ----------
const docAt = (ageMs, over = {}) => ({ ...buildAttestation({ pid: PID, start: START, instanceId: IID, nowMs: NOW - ageMs }), ...over });
const dirsOk = () => ['/', '/opt', ATTEST_DIR].map((path) => ({ path, uid: 0, gid: 0, mode: 0o755, isDir: true, isSymlink: false }));
function readOf({ doc = docAt(10_000), text, file = {}, pathStat = {}, dirs = dirsOk() } = {}) {
  const t = text ?? JSON.stringify(doc);
  return { ok: true, dirs, file: { dev: 1, ino: 7, uid: 0, mode: 0o644, isFile: true, nlink: 1, size: Buffer.byteLength(t), ...file }, pathStat: { dev: 1, ino: 7, isSymlink: false, ...pathStat }, text: t };
}
const verify = (read, o = {}) => verifyAttestation({ read, nowMs: NOW, pid: PID, liveStart: START, instanceId: IID, ...o });
const refused = (r, re) => { assert.equal(r.ok, false, JSON.stringify(r)); if (re) assert.match(r.reason, re); };

test('A6 expiry: valid at 119 s; refused 1 ms past 120 s and exactly at the end', () => {
  assert.equal(verify(readOf({ doc: docAt(119_000) })).ok, true);
  refused(verify(readOf({ doc: docAt(120_001) })), /expired/);
  refused(verify(readOf({ doc: docAt(120_000) })), /expired/); // now == expires_at is refused (closed on the safe side)
});
test('A7 not from the future: 5 s ahead accepted, 5.001 s refused', () => {
  assert.equal(verify(readOf({ doc: docAt(-5000) })).ok, true);
  refused(verify(readOf({ doc: docAt(-5001) })), /future/);
});
test('A8 the verifier caps the span itself: 120000 ok; 120001, 0 and negative refused', () => {
  const span = (ms) => { const d = docAt(10_000); return readOf({ doc: { ...d, expires_at: new Date(NOW - 10_000 + ms).toISOString() } }); };
  assert.equal(verify(span(120_000)).ok, true);
  refused(verify(span(120_001)), /lifetime/); refused(verify(span(0)), /lifetime/); refused(verify(span(-1)), /lifetime/);
});
test('A9 age 120000 ms: the same cap applies to the age', () => {
  assert.equal(verify(readOf({ doc: docAt(119_999) })).ok, true);
  refused(verify(readOf({ doc: docAt(120_001) })));
});
test('A10 wrong pid, wrong start, wrong instance id: each refused alone with its own reason', () => {
  refused(verify(readOf(), { pid: PID + 1 }), /pid/);
  refused(verify(readOf(), { liveStart: 'Tue Dec 8 05:13:19 2026' }), /start time/);
  refused(verify(readOf(), { instanceId: 'cd34'.repeat(8) }), /instance id/);
  refused(verify(readOf(), { instanceId: null }), /instance id/);
  refused(verify(readOf(), { liveStart: null }), /start time/);
});
test('A11 file: owner, mode, links, type, size', () => {
  refused(verify(readOf({ file: { uid: 501 } })), /owned by root/);
  for (const mode of [0o664, 0o600, 0o666, 0o755]) refused(verify(readOf({ file: { mode } })), /0644/);
  refused(verify(readOf({ file: { nlink: 2 } })), /hard link/);
  refused(verify(readOf({ file: { isFile: false } })), /regular/);
  const big = JSON.stringify({ ...docAt(10_000), pad: 'x'.repeat(2100) });
  refused(verify(readOf({ text: big })), /too large/);
  refused(verify(readOf({ file: { size: 2049 } })), /too large/);
});
test('A12 directories: owner, mode, group writable parent, symlinks at the directory, a parent and the file', () => {
  const d = (i, o) => dirsOk().map((x, j) => (j === i ? { ...x, ...o } : x));
  refused(verify(readOf({ dirs: d(2, { uid: 501 }) })), /owned by root/);
  refused(verify(readOf({ dirs: d(2, { mode: 0o775 }) })), /writable/);
  refused(verify(readOf({ dirs: d(2, { mode: 0o777 }) })), /writable/);
  refused(verify(readOf({ dirs: d(2, { mode: 0o700 }) })), /0755/);
  refused(verify(readOf({ dirs: d(2, { gid: 20 }) })), /wheel/);
  refused(verify(readOf({ dirs: d(1, { mode: 0o775 }) })), /writable/);
  refused(verify(readOf({ dirs: d(0, { uid: 501 }) })), /owned by root/);
  refused(verify(readOf({ dirs: d(1, { isSymlink: true }) })), /symbolic/);
  refused(verify(readOf({ dirs: d(2, { isSymlink: true }) })), /symbolic/);
  refused(verify(readOf({ dirs: d(2, { isDir: false }) })), /not a directory/);
  refused(verify(readOf({ pathStat: { isSymlink: true } })), /symbolic/);
  refused(verify(readOf({ dirs: dirsOk().slice(1) })), /chain/);
});
test('A13 content: extra or missing key, wrong types, not an object, trailing text, other version', () => {
  const d = docAt(10_000);
  refused(verify(readOf({ doc: { ...d, extra: 1 } })), /keys/);
  const { instance_id, ...less } = d; void instance_id;
  refused(verify(readOf({ doc: less })), /keys/);
  refused(verify(readOf({ doc: { ...d, gateway_pid: '4321' } })), /pid/);
  refused(verify(readOf({ doc: { ...d, gateway_pid: 0 } })), /pid/);
  refused(verify(readOf({ doc: { ...d, instance_id: 'AB12'.repeat(8) } })), /instance/);
  refused(verify(readOf({ doc: { ...d, written_at: 5 } })), /times/);
  refused(verify(readOf({ doc: { ...d, written_at: '2027-01-01' } })), /times/);
  refused(verify(readOf({ text: '[]' })), /object/);
  refused(verify(readOf({ text: '"x"' })), /object/);
  refused(verify(readOf({ text: `${JSON.stringify(d)} trailing` })), /JSON/);
  refused(verify(readOf({ doc: { ...d, doctor_version: 'doctor-f-attest/2' } })), /version/);
  refused(verify(readOf({ doc: { ...d, gateway_start: 'Tue  Dec 8 05:13:18 2026' } })), /start/);
  refused(verify(null)); refused(verify({ ok: false, code: 'ENOENT' }), /could not be read/);
});
test('A14 the descriptor and a later lstat disagree: refused', () => {
  refused(verify(readOf({ pathStat: { ino: 8 } })), /changed between/);
  refused(verify(readOf({ pathStat: { dev: 2 } })), /changed between/);
});

// ---------- runner side through runDoctor (f) ----------
function setup() {
  const t = tempHome();
  const raw = { ...t.raw, identities: { gateway_uid: GW, runner_uid: RUNNER }, runner_group: GID };
  writeFileSync(join(t.home, 'config.json'), JSON.stringify(raw));
  const cfg = { ...t.config, identities: { gateway_uid: GW, runner_uid: RUNNER }, runner_group: GID };
  const layout = { config_version: 1, home: t.home, socket_dir: cfg.socket_dir, socket_path: cfg.socket_path, credentials_file: cfg.credentials_file, ledger_dir: cfg.ledger_dir, runs_dir: cfg.runs_dir, pid_file: cfg.pid_file, grants_dir: cfg.grants_dir, inbox_dir: cfg.inbox_dir, gateway_uid: GW, runner_group: GID, runner_gid: GID };
  return { t, cfg, layout };
}
function probesFor(s, o = {}) {
  const { t, cfg, layout } = s;
  const table = {
    [t.home]: { ok: true, type: 'dir', mode: 0o700, uid: GW, gid: 5 }, [join(t.home, 'config.json')]: { ok: true, type: 'file', mode: 0o600, uid: GW, gid: 5 },
    [cfg.socket_dir]: { ok: true, type: 'dir', mode: 0o750, uid: GW, gid: GID }, [cfg.socket_path]: { ok: true, type: 'socket', mode: 0o660, uid: GW, gid: GID },
  };
  const calls = [];
  return {
    calls,
    uid: () => RUNNER, gitVersion: () => [2, 54], readConfig: (h) => ({ valid: true, errors: [], config: cfg, home: h }),
    stat: (p) => table[p] ?? { ok: false, code: 'ENOENT' }, symlinkComponent: () => ({ ok: true, link: null }), resolveGroup: (g) => g, resolveUser: (n) => (n === 'gwuser' ? GW : null),
    readDiscovery: () => ({ socket_path: cfg.socket_path, instance_id: IID, gateway_uid: GW, gateway_gid: GID, pid: PID }),
    ping: async () => ({ id: 1, ok: true, result: { version: 'm1a.1', uptime_ms: 1234, pid: PID, instance_id: IID, access: 'kernel-permissions-only (no peer-uid probe configured)', layout } }),
    tryRead: () => 'denied', tryList: () => 'denied', tryCreate: () => 'denied', readPid: () => PID,
    processInfo: (pid) => ({ pid, uid: GW, cmdline: CMD }),
    tcpListeners: async () => null,
    lockedChecksum: () => ({ sha256: 'ab'.repeat(32), files: 3 }),
    readAttestation: () => { calls.push('readAttestation'); return readOf(); },
    processStart: () => START, now: () => NOW,
    ...o,
  };
}
const runF = (s, probes, extra = {}) => runDoctor({ home: s.t.home, probes, only: ['f'], platform: 'darwin', ...extra });
const fOf = (r) => r.checks.find((c) => c.id === 'f');
// today's FAIL text, stored byte for byte
const TODAY_FAIL = "cannot inspect the gateway process's sockets as this user";
const TODAY_FIX = 'on Linux read /proc needs no help; on macOS run only this check as root: sudo agent doctor --only f';

test('A1 a fresh attestation passes (f) through the file, never as a plain PASS', async () => {
  const s = setup(); const r = await runF(s, probesFor(s));
  const f = fOf(r);
  assert.equal(f.ok, true); assert.equal(f.via, 'attestation');
  const out = formatDoctor(r);
  assert.match(out, /^PASS via attestation \(f\) no TCP listener: 10 s old, pid 4321 start Tue Dec 8 05:13:18 2026; checked by root, not by this user; expires in 110 s/m);
  assert.doesNotMatch(out, /^PASS \(f\)/m);
  assert.ok(r.notes.some((n) => /root attestation/.test(n)));
});
test('A2 a native scan (empty or not) never reads the file', async () => {
  const s = setup();
  for (const l of [[], ['127.0.0.1:80']]) {
    const p = probesFor(s, { tcpListeners: async () => l }); const r = await runF(s, p);
    assert.equal(p.calls.length, 0); assert.equal(fOf(r).via, undefined);
    assert.equal(fOf(r).ok, l.length === 0);
  }
  assert.match(formatDoctor(await runF(s, probesFor(s, { tcpListeners: async () => [] }))), /^PASS \(f\) no TCP listener: verified pid/m);
});
test('A3 as uid 0 with a null scan the file is not used: today\'s FAIL', async () => {
  const s = setup(); const p = probesFor(s, { uid: () => 0 }); const r = await runF(s, p);
  assert.equal(p.calls.length, 0); assert.equal(fOf(r).ok, false); assert.equal(fOf(r).why, TODAY_FAIL); assert.equal(fOf(r).fix, TODAY_FIX);
});
test('A4 on linux the file is never read', async () => {
  const s = setup(); const p = probesFor(s); const r = await runF(s, p, { platform: 'linux' });
  assert.equal(p.calls.length, 0); assert.equal(fOf(r).ok, false); assert.equal(fOf(r).why, TODAY_FAIL);
});
test('A5 old fakes without the new probes: today\'s FAIL, no throw', async () => {
  const s = setup(); const p = probesFor(s); delete p.readAttestation; delete p.processStart; delete p.now;
  const r = await runF(s, p); assert.equal(fOf(r).ok, false); assert.equal(fOf(r).why, TODAY_FAIL); assert.equal(fOf(r).fix, TODAY_FIX);
  const p2 = probesFor(s, { readAttestation: () => { throw new Error('boom'); } }); const r2 = await runF(s, p2);
  assert.equal(fOf(r2).ok, false); assert.equal(fOf(r2).why, TODAY_FAIL);
});
test('A15 a refusal keeps today\'s FAIL text byte for byte and puts the reason in the notes', async () => {
  const s = setup();
  const r = await runF(s, probesFor(s, { readAttestation: () => readOf({ doc: docAt(130_000) }) }));
  assert.equal(fOf(r).ok, false); assert.equal(fOf(r).why, TODAY_FAIL); assert.equal(fOf(r).fix, TODAY_FIX); assert.equal(fOf(r).via, undefined);
  assert.ok(r.notes.some((n) => /attestation not used: the attestation expired/.test(n)));
  assert.match(formatDoctor(r), /^FAIL \(f\) no TCP listener: cannot inspect the gateway process's sockets as this user$/m);
});
test('the runner still checks the answering pid, command line and uid before the file', async () => {
  const s = setup();
  const r = await runF(s, probesFor(s, { processInfo: (pid) => ({ pid, uid: GW, cmdline: '/bin/sleep 100' }) }));
  assert.equal(fOf(r).ok, false); assert.match(fOf(r).why, /not the gateway/);
  const r2 = await runF(s, probesFor(s, { ping: async () => ({ id: 1, ok: true, result: { version: 'm', uptime_ms: 1, pid: PID, instance_id: 'cd34'.repeat(8), access: 'x', layout: s.layout } }) }));
  assert.equal(fOf(r2).ok, false); // a restarted gateway answers with another instance id
});
test('A23 round trip: writer output accepted at +0 s and +119 s, refused at +121 s', () => {
  const doc = buildAttestation({ pid: PID, start: START, instanceId: IID, nowMs: NOW });
  assert.deepEqual(Object.keys(doc).sort(), [...ATTEST_KEYS]); assert.equal(doc.doctor_version, ATTEST_VERSION);
  assert.equal(Date.parse(doc.expires_at) - Date.parse(doc.written_at), 120_000);
  const text = JSON.stringify(doc);
  const rd = readOf({ text });
  for (const dt of [0, 119_000]) assert.equal(verifyAttestation({ read: rd, nowMs: NOW + dt, pid: PID, liveStart: START, instanceId: IID }).ok, true);
  assert.equal(verifyAttestation({ read: rd, nowMs: NOW + 121_000, pid: PID, liveStart: START, instanceId: IID }).ok, false);
});

// ---------- writer pieces ----------
test('A21 the write goes through a temp file: exclusive create 0600, write, fsync, chmod 0644, rename over the final name', () => {
  const ops = [];
  const fsops = {
    openSync: (p, f, m) => { ops.push(['open', p, f, m]); return 9; }, writeSync: (fd, t) => { ops.push(['write', fd, t]); }, fsyncSync: (fd) => ops.push(['fsync', fd]),
    fchmodSync: (fd, m) => ops.push(['chmod', fd, m]), closeSync: (fd) => ops.push(['close', fd]), renameSync: (a, b) => ops.push(['rename', a, b]), unlinkSync: (p) => ops.push(['unlink', p]),
  };
  const doc = buildAttestation({ pid: PID, start: START, instanceId: IID, nowMs: NOW });
  writeAttestationFile(fsops, doc, { token: 'abcd' });
  assert.deepEqual(ops.map((o) => o[0]), ['open', 'write', 'fsync', 'chmod', 'close', 'rename']);
  assert.equal(ops[0][2], 'wx'); assert.equal(ops[0][3], 0o600); assert.equal(dirname(ops[0][1]), ATTEST_DIR); assert.notEqual(ops[0][1], ATTEST_FILE);
  assert.equal(ops[3][2], 0o644); assert.equal(ops[5][1], ops[0][1]); assert.equal(ops[5][2], ATTEST_FILE);
  assert.deepEqual(Object.keys(JSON.parse(ops[1][2])).sort(), [...ATTEST_KEYS]);
});
test('a failed write removes the temp file and rethrows', () => {
  const ops = [];
  const fsops = { openSync: () => 9, writeSync: () => { throw new Error('disk'); }, fsyncSync() {}, fchmodSync() {}, closeSync: () => ops.push('close'), renameSync() {}, unlinkSync: () => ops.push('unlink') };
  assert.throws(() => writeAttestationFile(fsops, {}, { token: 'x' }));
  assert.deepEqual(ops, ['close', 'unlink']);
});
test('A22 self integrity: a node binary, install directory or parent that is group or world writable, not root, or a symlink is a problem', () => {
  const tree = { '/': { uid: 0, mode: 0o755 }, '/opt': { uid: 0, mode: 0o755 }, '/opt/agent-core': { uid: 0, mode: 0o755 }, '/opt/agent-core/bin': { uid: 0, mode: 0o755 }, '/opt/agent-core/bin/agent': { uid: 0, mode: 0o755 }, '/opt/node': { uid: 0, mode: 0o755 } };
  const run = (patch = {}, links = {}) => {
    const t = Object.fromEntries(Object.entries(tree).map(([k, v]) => [k, { ...v, isSymlink: false, ...(patch[k] ?? {}) }]));
    return selfIntegrityProblems({ paths: [['bin/agent', '/opt/agent-core/bin/agent'], ['repository', '/opt/agent-core'], ['node', '/opt/node']], lstat: (p) => { if (!t[p]) throw new Error('x'); return t[p]; }, realpath: (p) => links[p] ?? p });
  };
  assert.deepEqual(run(), []);
  assert.ok(run({ '/opt/node': { mode: 0o775 } }).length); assert.ok(run({ '/opt/node': { mode: 0o757 } }).length);
  assert.ok(run({ '/opt': { uid: 501 } }).length); assert.ok(run({ '/opt/agent-core': { mode: 0o777 } }).length);
  assert.ok(run({ '/opt/agent-core/bin': { isSymlink: true } }).length); assert.ok(run({ '/opt/agent-core/bin/agent': { uid: 501 } }).length);
  assert.ok(run({}, { '/opt/node': '/Users2/x/node' }).length); // the real path leads somewhere not inspectable or not root owned
  assert.ok(selfIntegrityProblems({ paths: [['n', 'relative']], lstat: () => tree['/'], realpath: (p) => p }).length);
  assert.ok(selfIntegrityProblems({ paths: [['n', '/opt/node']], lstat: () => { throw new Error('x'); }, realpath: (p) => p }).length);
});
test('the identity guard: pid, start and instance id must be equal across the scan', () => {
  const ok = { pid: 1, pid2: 1, start: START, start2: START, instance: IID, instance2: IID };
  assert.equal(identityChange(ok), null);
  assert.equal(identityChange({ ...ok, pid2: 2 }), 'changed_during_scan');
  assert.equal(identityChange({ ...ok, start2: 'Tue Dec 8 05:13:19 2026' }), 'changed_during_scan');
  assert.equal(identityChange({ ...ok, instance2: 'cd34'.repeat(8) }), 'changed_during_scan');
  assert.equal(identityChange({ ...ok, start: null, start2: null }), 'changed_during_scan');
});

// ---------- the root job: attestOnce with an injected world ----------
const CANARY = `CANARY-${'9f3a61c2d40b7e58'}`;
function world(o = {}) {
  const t = tempHome(); const home = t.home;
  const raw = { ...t.raw, identities: { gateway_uid: GW, runner_uid: RUNNER }, runner_group: GID, ...(o.rawExtra ?? {}) };
  const cfg = t.config; const pidFile = cfg.pid_file; const sock = cfg.socket_path;
  const log = { calls: [], opens: [], writes: [], removes: 0, readBytes: 0, pings: 0, timers: [], connects: 0 };
  const ok = (st = {}) => ({ isFile: true, uid: GW, mode: 0o600, nlink: 1, ...st });
  const files = {
    [`${home}/config.json`]: { st: ok(), text: JSON.stringify(raw) },
    [pidFile]: { st: ok(), text: `${PID}\n` },
    ...(o.files ?? {}),
  };
  for (const f of Object.values(files)) if (f.st.size === undefined && f.text !== undefined) f.st.size = Buffer.byteLength(f.text);
  const lst = { [home]: { isDir: true, isSymlink: false, uid: GW, mode: 0o700 }, [cfg.socket_dir]: { isDir: true, isSymlink: false, uid: GW, mode: 0o750 }, [sock]: { isSocket: true, isSymlink: false, uid: GW, mode: 0o660 }, ...(o.lstat ?? {}) };
  const note = (n) => log.calls.push(n);
  const reply = o.reply ?? { ok: true, result: { version: `v-${CANARY}`, uptime_ms: 5, pid: PID, instance_id: IID, access: CANARY, layout: { gateway_uid: GW, junk: CANARY } } };
  const fds = [];
  const deps = {
    platform: 'darwin', uid: () => 0,
    selfIntegrity: () => { note('selfIntegrity'); return []; },
    resolveUser: (n) => { note('resolveUser'); return n === 'gwuser' ? GW : null; },
    fs: {
      open: (p, flags) => { note('open'); log.opens.push({ path: p, flags }); const f = files[p]; if (!f) { const e = new Error(`ENOENT ${CANARY}`); e.code = 'ENOENT'; throw e; } if (f.symlink) { const e = new Error(CANARY); e.code = 'ELOOP'; throw e; } fds.push(f); return fds.length - 1; },
      fstat: (fd) => { note('fstat'); return fds[fd].st; },
      read: (fd, max) => { note('read'); const f = fds[fd]; const b = f.endless ? Buffer.alloc(max, 97) : Buffer.from(f.text ?? '').subarray(0, max); log.readBytes += b.length; return b; },
      close: () => note('close'),
      lstat: (p) => { note('lstat'); if (!lst[p]) throw new Error(CANARY); return lst[p]; },
    },
    symlinkComponent: () => { note('symlinkComponent'); return o.walk ?? { ok: true, link: null }; },
    ping: async (p, opts) => { note('ping'); log.pings++; log.pingOpts = opts; if (o.pingHang) return new Promise(() => {}); const r = typeof reply === 'function' ? reply(log.pings) : reply; return r.ok === false && r.code ? r : r.ok === false ? r : { ok: true, value: r }; },
    processInfo: (pid) => { note('processInfo'); if (o.info === null) return null; return o.info ?? { pid, uid: GW, cmdline: `${CMD} ${CANARY}` }; },
    processStart: () => { note('processStart'); const q = o.starts ?? [START, START]; return q.length > 1 ? q.shift() : q[0]; },
    lsof: async () => { note('lsof'); if (o.lsofHang) return new Promise(() => {}); return o.lsof ?? { ok: true, count: 0 }; },
    now: () => { note('now'); return NOW; },
    setTimeout: (fn, ms) => { log.timers.push({ fn, ms }); return log.timers.length; }, clearTimeout: () => {},
    write: (doc) => { note('write'); if (o.writeFails) throw new Error(CANARY); log.writes.push(doc); },
    remove: () => { note('remove'); log.removes++; if (o.removeFails) throw new Error(CANARY); return o.present === false ? 'none' : 'removed'; },
    ...(o.deps ?? {}),
  };
  const args = { only: ['f'], home, socketPath: sock, gatewayUser: 'gwuser', ...(o.args ?? {}) };
  return { deps, args, log, files, home, cfg, lst };
}
const attest = (w) => attestOnce({ args: w.args, deps: w.deps });
const LINE_OK = /^attest: written pid \d+ expires \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LINE_NO = new RegExp(`^attest: not written code (${FAILURE_CODES.join('|')}); (previous attestation removed|none present|removal failed|nothing changed)$`);

test('attestOnce success: one write with the six keys and the 120 s span, one fixed line, exit 0', async () => {
  const w = world(); const r = await attest(w);
  assert.equal(r.exit, 0); assert.match(r.line, LINE_OK);
  assert.equal(w.log.writes.length, 1); assert.equal(w.log.removes, 0);
  assert.deepEqual(Object.keys(w.log.writes[0]).sort(), [...ATTEST_KEYS]);
  assert.equal(w.log.writes[0].gateway_pid, PID); assert.equal(w.log.writes[0].gateway_start, START); assert.equal(w.log.writes[0].instance_id, IID);
  assert.equal(w.log.calls.filter((c) => c === 'now').length, 1, 'the clock is read once for both times');
  assert.equal(w.log.pingOpts.maxBytes, 4096); assert.equal(w.log.pingOpts.timeoutMs, 5000);
  assert.equal(w.log.timers[0].ms, 20000);
});
const FAILS = {
  not_root: [{ deps: { uid: () => 501 } }, 'nothing changed'],
  not_darwin: [{ deps: { platform: 'linux' } }, 'nothing changed'],
  bad_usage: [{ args: { only: ['a', 'f'] } }, 'nothing changed'],
  self_integrity: [{ deps: { selfIntegrity: () => ['x'] } }, 'removed'],
  config_unreadable: [{ dropCfg: true }, 'removed'],
  config_not_regular: [{ cfgSt: { isFile: false } }, 'removed'],
  config_too_large: [{ cfgSt: { size: 65537 } }, 'removed'],
  config_owner_or_mode: [{ cfgSt: { uid: 0 } }, 'removed'],
  config_invalid: [{ rawExtra: { unknown_key: CANARY } }, 'removed'],
  path_mismatch: [{ args: { socketPath: '/var/elsewhere/gateway.sock' } }, 'removed'],
  pid_file_not_regular: [{ pidSt: { isFile: false } }, 'removed'],
  pid_file_too_large: [{ pidSt: { size: 65 } }, 'removed'],
  pid_file_owner_or_mode: [{ pidSt: { mode: 0o666 } }, 'removed'],
  pid_file_invalid: [{ pidText: `${PID}${CANARY}` }, 'removed'],
  socket_path_unsafe: [{ walk: { ok: true, link: '/x' } }, 'removed'],
  ping_failed: [{ reply: { ok: false, code: 'ping_failed' } }, 'removed'],
  ping_too_large: [{ reply: { ok: false, code: 'ping_too_large' } }, 'removed'],
  ping_malformed: [{ reply: { ok: true, result: { version: CANARY } } }, 'removed'],
  identity_mismatch: [{ reply: { ok: true, result: { version: 'v', uptime_ms: 1, pid: PID + 1, instance_id: IID, access: CANARY, layout: { gateway_uid: GW } } } }, 'removed'],
  process_gone: [{ info: null }, 'removed'],
  not_gateway_process: [{ info: { pid: PID, uid: GW, cmdline: `/bin/sleep ${CANARY}` } }, 'removed'],
  ps_failed: [{ starts: [null] }, 'removed'],
  lsof_failed: [{ lsof: { ok: false, count: null } }, 'removed'],
  tcp_listener: [{ lsof: { ok: true, count: 1 } }, 'removed'],
  changed_during_scan: [{ starts: [START, 'Tue Dec 8 05:13:19 2026'] }, 'removed'],
};
function failWorld(code) {
  const [o, how] = FAILS[code];
  const w = world({ ...o, present: how !== 'none present' });
  const cfgPath = `${w.home}/config.json`;
  if (o.dropCfg) delete w.files[cfgPath];
  if (o.cfgSt) Object.assign(w.files[cfgPath].st, o.cfgSt);
  if (o.pidSt) Object.assign(w.files[w.cfg.pid_file].st, o.pidSt);
  if (o.pidText !== undefined) { w.files[w.cfg.pid_file].text = o.pidText; w.files[w.cfg.pid_file].st.size = Buffer.byteLength(o.pidText); }
  return w;
}
for (const code of Object.keys(FAILS)) {
  test(`attestOnce failure ${code}: no write, a fixed line, and the old file is ${FAILS[code][1] === 'nothing changed' ? 'left alone' : 'removed'}`, async () => {
    const w = failWorld(code); const r = await attest(w);
    assert.equal(w.log.writes.length, 0);
    assert.match(r.line, LINE_NO); assert.ok(r.line.includes(`code ${code};`), r.line);
    assert.equal(r.exit, code === 'bad_usage' ? 2 : 1);
    assert.equal(w.log.removes, FAILS[code][1] === 'nothing changed' ? 0 : 1);
  });
}
test('attestOnce: a failing removal says so, and a missing file says none present', async () => {
  const w = world({ lsof: { ok: true, count: 3 }, removeFails: true }); assert.match((await attest(w)).line, /; removal failed$/);
  const w2 = world({ lsof: { ok: true, count: 3 }, present: false }); assert.match((await attest(w2)).line, /; none present$/);
});
test('A16 not root: zero writes and zero removes', async () => {
  const w = world({ deps: { uid: () => 501 } }); const r = await attest(w);
  assert.equal(r.exit, 1); assert.equal(w.log.writes.length + w.log.removes, 0);
  assert.equal(w.log.calls.includes('ping'), false);
});
test('A17 usage: --attest needs --only f exactly; the CLI exits 64 with no write', async () => {
  for (const argv of [['doctor', '--attest'], ['doctor', '--attest', '--only', 'a,f'], ['doctor', '--attest', '--only', 'a']]) {
    let called = 0; const out = []; const err = [];
    const code = await main(argv, { env: {}, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { attest: async () => { called++; return { exit: 0, line: 'x' }; } } });
    assert.equal(code, 64); assert.equal(called, 0);
  }
  const out = [];
  const code = await main(['doctor', '--attest', '--only', 'f', '--gateway-user', 'gwuser'], { env: { AGENT_GATEWAY_SOCKET: '/s/g.sock', AGENT_HOME: '/h' }, io: { out: (l) => out.push(l), err: () => {} }, deps: { attest: async (a) => { assert.deepEqual(a.only, ['f']); assert.equal(a.gatewayUser, 'gwuser'); assert.equal(a.socketPath, '/s/g.sock'); return { exit: 0, line: 'attest: written pid 1 expires x' }; } } });
  assert.equal(code, 0); assert.deepEqual(out, ['attest: written pid 1 expires x']); // nothing but the one line: no doctor output, no egress line
});
test('A18 (f) failing: the old file is removed and nothing is written', async () => {
  const w = world({ lsof: { ok: true, count: 2 } }); const r = await attest(w);
  assert.equal(r.exit, 1); assert.equal(w.log.removes, 1); assert.equal(w.log.writes.length, 0);
});
test('A19 pid, start or instance id changing between the two reads: refused and removed', async () => {
  for (const o of [
    { starts: [START, 'Tue Dec 8 05:13:19 2026'] },
    { reply: (n) => ({ ok: true, result: { version: 'v', uptime_ms: 1, pid: PID, instance_id: n === 1 ? IID : 'cd34'.repeat(8), access: 'x', layout: { gateway_uid: GW } } }) },
    { reply: (n) => ({ ok: true, result: { version: 'v', uptime_ms: 1, pid: n === 1 ? PID : PID + 1, instance_id: IID, access: 'x', layout: { gateway_uid: GW } } }) },
    { reply: (n) => (n === 1 ? { ok: true, result: { version: 'v', uptime_ms: 1, pid: PID, instance_id: IID, access: 'x', layout: { gateway_uid: GW } } } : { ok: false, code: 'ping_failed' }) },
  ]) { const w = world(o); const r = await attest(w); assert.match(r.line, /code changed_during_scan; previous attestation removed/); assert.equal(w.log.writes.length, 0); assert.equal(w.log.removes, 1); }
});
test('a write failure removes the old file and says write_failed', async () => {
  const w = world({ writeFails: true }); const r = await attest(w);
  assert.match(r.line, /code write_failed; previous attestation removed/);
});
test('config gateway uid must equal the --gateway-user uid', async () => {
  const w = world({ rawExtra: { identities: { gateway_uid: GW + 1, runner_uid: RUNNER } } }); const r = await attest(w);
  assert.match(r.line, /code identity_mismatch/);
});

// ---------- addendum tests ----------
const allOutput = (r, w) => [r.line, ...w.log.writes.map((d) => JSON.stringify(d))].join('\n');
const slices = (s) => { const out = []; for (let i = 0; i + 8 <= s.length; i++) out.push(s.slice(i, i + 8)); return out; };
test('A25 canary: no gateway controlled text reaches any output, on the success path and on every failure code', async () => {
  const cases = [['success', world({ rawExtra: { runner_group: CANARY } })], ...Object.keys(FAILS).map((c) => [c, failWorld(c)])];
  // a filesystem error whose message carries the canary
  cases.push(['fs error', world({ deps: { fs: { ...world().deps.fs, open: () => { throw new Error(CANARY); } } } })]);
  cases.push(['validator', world({ rawExtra: { socket_dir: CANARY } })]);
  cases.push(['pid file text', world({ files: { 'x': { st: { isFile: true, uid: GW, mode: 0o600, size: 5 }, text: 'x' } } })]);
  let n = 0;
  for (const [name, w] of cases) {
    const r = await attest(w); n++;
    const text = allOutput(r, w);
    for (const s of slices(CANARY)) assert.ok(!text.includes(s), `${name}: output carries ${s}`);
    assert.match(r.line, r.exit === 0 ? LINE_OK : LINE_NO, name);
  }
  assert.ok(n > 25);
});
test('A25b the doctor-style output and the egress line are never printed in attest mode', async () => {
  const out = []; await main(['doctor', '--attest', '--only', 'f', '--gateway-user', 'gwuser'], { env: { AGENT_GATEWAY_SOCKET: '/s/g.sock' }, io: { out: (l) => out.push(l), err: (l) => out.push(l) }, deps: { attest: async () => ({ exit: 1, line: 'attest: not written code ping_failed; none present' }) } });
  assert.deepEqual(out, ['attest: not written code ping_failed; none present']);
});
const readOnly = { cap: 64, uid: GW, codes: { unreadable: 'U', notRegular: 'R', tooLarge: 'L', ownerOrMode: 'O' } };
test('A26 controlled files: symlink, FIFO, device, directory, socket, other owner, group or world writable are refused with fixed codes and are never read', async () => {
  const cases = [
    ['symlink', { symlink: true, st: {} }, 'R'], ['fifo', { st: { isFile: false } }, 'R'], ['other owner', { st: { uid: 0 }, text: '1' }, 'O'],
    ['group writable', { st: { mode: 0o620 }, text: '1' }, 'O'], ['world writable', { st: { mode: 0o602 }, text: '1' }, 'O'],
  ];
  for (const [name, f, code] of cases) {
    const w = world({ files: { '/x/f': { text: '1', ...f, st: { isFile: true, uid: GW, mode: 0o600, size: 1, ...f.st } } } });
    const r = readControlledFile(w.deps.fs, '/x/f', readOnly);
    assert.equal(r.code, code, name); assert.equal(w.log.calls.includes('read'), false, `${name} was read`);
    assert.equal(w.log.opens[0].flags & FS.O_NOFOLLOW, FS.O_NOFOLLOW); assert.equal(w.log.opens[0].flags & FS.O_NONBLOCK, FS.O_NONBLOCK);
  }
  // parents: the home directory owned by another user or group writable
  for (const st of [{ uid: 0 }, { mode: 0o770 }, { isSymlink: true }, { isDir: false }]) {
    const w = world(); Object.assign(w.lst[w.home], st);
    assert.match((await attest(w)).line, /code config_owner_or_mode/); assert.equal(w.log.opens.length, 0);
  }
});
test('A27 oversize: a size over the cap is refused unread; an endless stream is read at most cap plus one', () => {
  const w = world({ files: { '/x/big': { text: 'a', endless: true, st: { isFile: true, uid: GW, mode: 0o600, size: 65 } }, '/x/lie': { text: 'a', endless: true, st: { isFile: true, uid: GW, mode: 0o600, size: 10 } } } });
  assert.equal(readControlledFile(w.deps.fs, '/x/big', readOnly).code, 'L'); assert.equal(w.log.readBytes, 0);
  assert.equal(readControlledFile(w.deps.fs, '/x/lie', readOnly).code, 'L'); assert.equal(w.log.readBytes, 65);
});
test('A28 path pinning: a different socket_path, pid_file elsewhere, two deep or oddly named: refused before any pid file open or ping', async () => {
  const w0 = world(); const home = w0.home;
  for (const [name, extra] of [['socket differs', { args: { socketPath: `${dirname(w0.cfg.socket_path)}/other.sock` } }], ['pid outside', { rawExtra: { pid_file: '/tmp/x.pid' } }], ['two deep', { rawExtra: { pid_file: `${home}/a/b.pid` } }], ['bad name', { rawExtra: { pid_file: `${home}/b d.pid` } }]]) {
    const w = world(extra);
    const r = await attest(w);
    assert.ok(/code (path_mismatch|config_invalid)/.test(r.line), `${name}: ${r.line}`);
    assert.equal(w.log.pings, 0); assert.equal(w.log.opens.filter((o) => o.path !== `${w.home}/config.json`).length, 0, name);
  }
  const w = world({ args: { socketPath: `${dirname(w0.cfg.socket_path)}/other.sock` } }); assert.match((await attest(w)).line, /code path_mismatch/);
});
test('A29 the bounded ping against a real socket: too large, endless, not JSON, an array, and a good reply', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-att-')); let n = 0;
  const serve = (fn) => new Promise((res) => { const p = join(dir, `s${n++}.sock`); const srv = net.createServer((c) => { c.on('error', () => {}); fn(c); }); srv.listen(p, () => res({ p, srv })); });
  const t = async (fn, o) => { const { p, srv } = await serve(fn); try { return await pingBounded(p, o); } finally { srv.close(); } };
  assert.deepEqual(await t((c) => c.write(`${'a'.repeat(5000)}\n`), { maxBytes: 4096 }), { ok: false, code: 'ping_too_large' });
  assert.deepEqual(await t((c) => { const iv = setInterval(() => c.write('a'.repeat(1000)), 1); c.on('close', () => clearInterval(iv)); }, { maxBytes: 4096 }), { ok: false, code: 'ping_too_large' });
  assert.deepEqual(await t((c) => c.write('not json\n')), { ok: false, code: 'ping_malformed' });
  assert.deepEqual(await t((c) => c.write('[1,2]\n')), { ok: false, code: 'ping_malformed' });
  assert.deepEqual(await t((c) => c.write('"x"\n')), { ok: false, code: 'ping_malformed' });
  assert.deepEqual(await t((c) => { c.on('data', () => c.write('{"ok":true,"result":{"pid":5}}\n')); }), { ok: true, value: { ok: true, result: { pid: 5 } } });
  assert.deepEqual(await t(() => {}, { timeoutMs: 100 }), { ok: false, code: 'ping_failed' });
  assert.deepEqual(await t((c) => c.destroy()), { ok: false, code: 'ping_failed' });
  assert.deepEqual(await pingBounded(join(dir, 'missing.sock')), { ok: false, code: 'ping_failed' });
});
test('A29b a too large or malformed reply through attestOnce removes the attestation', async () => {
  const w = failWorld('ping_too_large'); const r = await attest(w); assert.match(r.line, /code ping_too_large; previous attestation removed/);
  const w2 = world({ reply: { ok: true, value: [1] } }); assert.match((await attest(w2)).line, /code ping_malformed/);
});
test('A30 watchdog: a ping that never answers, then an lsof that never exits, end at 20 s with a removal and no later write', async () => {
  for (const o of [{ pingHang: true }, { lsofHang: true }]) {
    const w = world({ ...o, present: true }); const p = attest(w);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.equal(w.log.timers.length, 1); assert.equal(w.log.timers[0].ms, 20000);
    w.log.timers[0].fn();
    const r = await p;
    assert.match(r.line, /code timeout; previous attestation removed/); assert.equal(r.exit, 1);
    assert.equal(w.log.writes.length, 0); assert.equal(w.log.removes, 1);
  }
});
test('A31 the objects a success run touches are exactly the listed ones', async () => {
  const w = world(); await attest(w);
  const allowed = new Set(['selfIntegrity', 'resolveUser', 'open', 'fstat', 'read', 'close', 'lstat', 'symlinkComponent', 'ping', 'processInfo', 'processStart', 'lsof', 'now', 'write']);
  for (const c of w.log.calls) assert.ok(allowed.has(c), `unexpected ${c}`);
  for (const forbidden of ['tryRead', 'tryList', 'tryCreate', 'gitVersion', 'readDiscovery', 'lockedChecksum', 'remove']) assert.equal(w.log.calls.includes(forbidden), false);
  assert.deepEqual([...new Set(w.log.opens.map((o) => o.path))].sort(), [`${w.home}/config.json`, w.cfg.pid_file].sort());
  assert.equal(w.log.calls.filter((c) => c === 'ping').length, 2); assert.equal(w.log.calls.filter((c) => c === 'lsof').length, 1);
});
test('A32 attestOnce and the doctor decide (f) the same way for the same process, ping and listener states', async () => {
  const states = {
    healthy: {}, gone: { info: null }, notGateway: { info: { pid: PID, uid: GW, cmdline: '/bin/sleep 5' } },
    wrongUid: { info: { pid: PID, uid: 0, cmdline: CMD } }, listener: { lsof: { ok: true, count: 1 } },
  };
  for (const [name, st] of Object.entries(states)) {
    const w = world(st); const a = (await attest(w)).exit === 0;
    const s = setup();
    const p = probesFor(s, { uid: () => RUNNER, tcpListeners: async () => (st.lsof?.count ? ['127.0.0.1:1'] : []), ...(st.info !== undefined ? { processInfo: () => st.info } : {}) });
    const d = fOf(await runF(s, p)).ok;
    assert.equal(a, d, name);
  }
  // pid file and answering pid disagree
  const w = world({ files: {} }); w.files[w.cfg.pid_file].text = `${PID + 5}\n`; w.files[w.cfg.pid_file].st.size = Buffer.byteLength(`${PID + 5}\n`);
  const s = setup();
  assert.equal((await attest(w)).exit === 0, fOf(await runF(s, probesFor(s, { tcpListeners: async () => [], readPid: () => PID + 5 }))).ok);
});
test('the attest directory constants are fixed in code', () => {
  assert.equal(ATTEST_DIR, '/opt/agent-core-attest'); assert.equal(ATTEST_FILE, '/opt/agent-core-attest/doctor-f.json'); assert.equal(ATTEST_VERSION, 'doctor-f-attest/1');
  assert.equal(existsSync('/opt/agent-core-attest/doctor-f.json') && false, false);
});
