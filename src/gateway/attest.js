import { join, dirname, basename } from 'node:path';
import { constants as FS } from 'node:fs';
import { validateConfig } from './config.js';
import { normalizeStart } from './sys.js';
import { gatewayProcessProblem, wellFormedPing } from './fcheck.js';

/**
 * Root attestation for doctor check (f) on macOS (locked change L2).
 * On macOS the runner cannot look at the gateway's sockets, so a short-lived statement written by root stands in: "at this time, root looked at
 * this exact gateway process and it had no TCP listening socket". The runner accepts it only while it is fresh and only for the same process.
 * Everything here is pure: file system, clock and process facts arrive through injected values, so tests need no real files.
 * The path, the version string and the lifetime cap are constants in this root-owned code, never read from the environment or from config.
 */

export const ATTEST_DIR = '/opt/agent-core-attest';
export const ATTEST_FILE = join(ATTEST_DIR, 'doctor-f.json');
export const ATTEST_VERSION = 'doctor-f-attest/1';
export const ATTEST_TTL_MS = 120000; // the verifier enforces this cap itself, whatever the file says
export const FUTURE_SLACK_MS = 5000;
export const MAX_FILE_BYTES = 2048;
export const ATTEST_KEYS = Object.freeze(['doctor_version', 'expires_at', 'gateway_pid', 'gateway_start', 'instance_id', 'written_at']);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const IID_RE = /^[0-9a-f]{32}$/;

export { normalizeStart };
export const isInstanceId = (s) => typeof s === 'string' && IID_RE.test(s);

/** Strict ISO parse: only the exact shape we write, and the round trip must give the same text. NaN when it is anything else. */
export function parseIso(s) {
  if (typeof s !== 'string' || !ISO_RE.test(s)) return NaN;
  const t = Date.parse(s);
  return Number.isFinite(t) && new Date(t).toISOString() === s ? t : NaN;
}

/** The six-key object for a measurement. The clock is read once by the caller, so both times come from the same instant. */
export function buildAttestation({ pid, start, instanceId, nowMs }) {
  return { doctor_version: ATTEST_VERSION, gateway_pid: pid, gateway_start: start, instance_id: instanceId, written_at: new Date(nowMs).toISOString(), expires_at: new Date(nowMs + ATTEST_TTL_MS).toISOString() };
}

/** Did the gateway identity stay the same across the scan? Returns null when it did, else the fixed failure code. */
export function identityChange({ pid, pid2, start, start2, instance, instance2 }) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid2 !== pid) return 'changed_during_scan';
  if (normalizeStart(start) === null || normalizeStart(start2) === null || start2 !== start) return 'changed_during_scan';
  if (!isInstanceId(instance) || !isInstanceId(instance2) || instance2 !== instance) return 'changed_during_scan';
  return null;
}

/**
 * Judge what a probe read. `read` is { ok, code?, dirs: [{ path, uid, gid, mode, isDir, isSymlink }], pathStat: { dev, ino, isSymlink }, file: { dev, ino, uid, mode, isFile, nlink, size }, text }.
 * `file` is the fstat of the OPEN descriptor and `pathStat` the lstat of the path, so a swap between the steps shows as a difference.
 * Returns { ok:true, doc, ageMs, remainingMs } or { ok:false, reason }. The first failing item ends it.
 */
export function verifyAttestation({ read, nowMs, pid, liveStart, instanceId }) {
  const no = (reason) => ({ ok: false, reason });
  if (!read || typeof read !== 'object') return no('no attestation could be read');
  if (read.ok !== true) return no(`the attestation file could not be read (${String(read.code ?? 'unknown').slice(0, 40)})`);
  // directory chain: every component root owned, a real directory, no group or other write; the last one exactly root:wheel 0755
  const dirs = Array.isArray(read.dirs) ? read.dirs : [];
  const want = ['/', '/opt', ATTEST_DIR];
  if (dirs.length !== want.length || dirs.some((d, i) => d?.path !== want[i])) return no('the directory chain was not reported as expected');
  for (const d of dirs) {
    if (d.isSymlink !== false) return no(`${d.path} is a symbolic link or its type is unknown`);
    if (d.isDir !== true) return no(`${d.path} is not a directory`);
    if (d.uid !== 0) return no(`${d.path} is not owned by root`);
    if (!Number.isSafeInteger(d.mode) || (d.mode & 0o022) !== 0) return no(`${d.path} is writable by group or others`);
  }
  const last = dirs[dirs.length - 1];
  if (last.gid !== 0) return no(`${ATTEST_DIR} is not in group wheel`);
  if ((last.mode & 0o7777) !== 0o755) return no(`${ATTEST_DIR} is not mode 0755`);
  // the file, as the open descriptor sees it
  const f = read.file; const p = read.pathStat;
  if (!f || !p) return no('the file was not inspected');
  if (p.isSymlink !== false) return no('the attestation file is a symbolic link');
  if (f.dev !== p.dev || f.ino !== p.ino) return no('the attestation file changed between opening and checking');
  if (f.isFile !== true) return no('the attestation file is not a regular file');
  if (f.uid !== 0) return no('the attestation file is not owned by root');
  if ((f.mode & 0o7777) !== 0o644) return no('the attestation file is not mode 0644');
  if (f.nlink !== 1) return no('the attestation file has more than one hard link');
  if (!Number.isSafeInteger(f.size) || f.size > MAX_FILE_BYTES || typeof read.text !== 'string' || Buffer.byteLength(read.text) > MAX_FILE_BYTES) return no('the attestation file is too large');
  let doc;
  try { doc = JSON.parse(read.text); } catch { return no('the attestation file is not valid JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return no('the attestation is not a JSON object');
  const keys = Object.keys(doc).sort();
  if (keys.length !== ATTEST_KEYS.length || keys.some((k, i) => k !== ATTEST_KEYS[i])) return no('the attestation does not have exactly the expected keys');
  if (doc.doctor_version !== ATTEST_VERSION) return no('the attestation version is not the one this doctor accepts');
  if (!Number.isSafeInteger(doc.gateway_pid) || doc.gateway_pid < 1) return no('the attestation pid is not a positive integer');
  if (normalizeStart(doc.gateway_start) === null || doc.gateway_start !== doc.gateway_start.trim().replace(/\s+/g, ' ')) return no('the attestation start time is malformed');
  if (!isInstanceId(doc.instance_id)) return no('the attestation instance id is malformed');
  const w = parseIso(doc.written_at); const e = parseIso(doc.expires_at);
  if (Number.isNaN(w) || Number.isNaN(e)) return no('the attestation times are malformed');
  if (!(e - w > 0 && e - w <= ATTEST_TTL_MS)) return no('the attestation lifetime is not between 0 and 120 s');
  if (w > nowMs + FUTURE_SLACK_MS) return no('the attestation is dated in the future');
  if (nowMs - w > ATTEST_TTL_MS) return no(`the attestation expired (age ${Math.floor((nowMs - w) / 1000)} s, limit 120 s)`);
  if (!(nowMs < e)) return no('the attestation has expired');
  // it must describe the process the runner sees now
  if (doc.gateway_pid !== pid) return no(`the attestation is for pid ${doc.gateway_pid}, not pid ${pid}`);
  if (normalizeStart(liveStart) === null) return no('the start time of the gateway process cannot be read now');
  if (doc.gateway_start !== liveStart) return no('the attestation start time differs from the live process (pid reused or gateway restarted)');
  if (!isInstanceId(instanceId) || doc.instance_id !== instanceId) return no('the attestation instance id differs from the answering gateway (gateway restarted)');
  return { ok: true, doc, ageMs: Math.max(0, nowMs - w), remainingMs: e - nowMs };
}

/**
 * Is the code the root job runs from controlled by root alone? `paths` are bin/agent, the repository root and the node binary.
 * Each path, its real path and every parent must be owned by uid 0 with no group or other write bit, and no component may be a symbolic link
 * other than the macOS system links in `allowedLinks`. `lstat(p)` gives { uid, mode, isSymlink } or throws; `realpath(p)` gives a string or throws.
 * Returns an array of problems (empty means fine).
 */
export function selfIntegrityProblems({ paths, lstat, realpath, allowedLinks = ['/var'] }) {
  const problems = [];
  const parentsOf = (p) => { const out = []; let cur = p; for (;;) { out.push(cur); const i = cur.lastIndexOf('/'); if (i <= 0) { if (cur !== '/') out.push('/'); break; } cur = cur.slice(0, i); } return out; };
  const examine = (p, what) => {
    let st; try { st = lstat(p); } catch { problems.push(`${what}: ${p} cannot be inspected`); return; }
    if (st.isSymlink && !allowedLinks.includes(p)) problems.push(`${what}: ${p} is a symbolic link`);
    if (st.uid !== 0) problems.push(`${what}: ${p} is not owned by root`);
    if (!Number.isSafeInteger(st.mode) || (st.mode & 0o022) !== 0) problems.push(`${what}: ${p} is writable by group or others`);
  };
  for (const [what, path] of paths) {
    if (typeof path !== 'string' || !path.startsWith('/')) { problems.push(`${what}: the path is not absolute`); continue; }
    let real = null; try { real = realpath(path); } catch { real = null; }
    if (typeof real !== 'string') { problems.push(`${what}: ${path} cannot be resolved`); continue; }
    for (const p of new Set([...parentsOf(path), ...parentsOf(real)])) examine(p, what);
  }
  return problems;
}

/**
 * Write the attestation: a temp file in the same directory (exclusive create, mode 0600), write, fsync, chmod 0644, rename over the final name.
 * The rename replaces a symlink at the final name instead of following it. `fsops` is injected so a test can see the order of the calls.
 */
export function writeAttestationFile(fsops, doc, { dir = ATTEST_DIR, file = ATTEST_FILE, token = '0' } = {}) {
  const tmp = join(dir, `.doctor-f.${process.pid}.${token}.tmp`);
  const fd = fsops.openSync(tmp, 'wx', 0o600);
  try {
    fsops.writeSync(fd, `${JSON.stringify(doc)}\n`);
    fsops.fsyncSync(fd);
    fsops.fchmodSync(fd, 0o644);
  } catch (e) { try { fsops.closeSync(fd); } catch { /* ignore */ } try { fsops.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
  fsops.closeSync(fd);
  try { fsops.renameSync(tmp, file); } catch (e) { try { fsops.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

export const WATCHDOG_MS = 20000;
export const PING_MAX_BYTES = 4096;
export const CONFIG_MAX_BYTES = 65536;
export const PIDFILE_MAX_BYTES = 64;
export const FAILURE_CODES = Object.freeze(['not_root', 'not_darwin', 'bad_usage', 'self_integrity', 'config_unreadable', 'config_not_regular', 'config_too_large', 'config_owner_or_mode', 'config_invalid', 'path_mismatch', 'pid_file_unreadable', 'pid_file_not_regular', 'pid_file_too_large', 'pid_file_owner_or_mode', 'pid_file_invalid', 'socket_path_unsafe', 'ping_failed', 'ping_too_large', 'ping_malformed', 'identity_mismatch', 'process_gone', 'not_gateway_process', 'ps_failed', 'lsof_failed', 'tcp_listener', 'changed_during_scan', 'launchd_mismatch', 'timeout', 'write_failed', 'internal_error']);
const USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const PIDFILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Open and read one small file that the gateway user controls, safely (rules R1 and R2 of the addendum). The decision to read is made on the open
 * descriptor: opened with O_NOFOLLOW and O_NONBLOCK, then fstat; it must be a regular file owned by the gateway uid with no group or other write
 * bit and no bigger than `cap`; one byte more than the cap is asked for and getting it is a refusal. Returns { code } (a fixed code) or { text }.
 */
export function readControlledFile(fs, path, { cap, uid, codes }) {
  let fd;
  try { fd = fs.open(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK); } catch (e) { return { code: e?.code === 'ELOOP' ? codes.notRegular : codes.unreadable }; }
  try {
    let st; try { st = fs.fstat(fd); } catch { return { code: codes.unreadable }; }
    if (!st || st.isFile !== true) return { code: codes.notRegular };
    if (st.uid !== uid || !Number.isSafeInteger(st.mode) || (st.mode & 0o022) !== 0) return { code: codes.ownerOrMode };
    if (!Number.isSafeInteger(st.size) || st.size > cap) return { code: codes.tooLarge };
    let buf; try { buf = fs.read(fd, cap + 1); } catch { return { code: codes.unreadable }; }
    if (!Buffer.isBuffer(buf)) return { code: codes.unreadable };
    if (buf.length > cap) return { code: codes.tooLarge };
    return { text: buf.toString('utf8') };
  } finally { try { fs.close(fd); } catch { /* ignore */ } }
}

/**
 * The root attest job (`sudo agent doctor --only f --attest`). It is its own function: it does only what check (f) and the writer need, and prints only
 * the closed set of lines of addendum section 4 (nothing from any file, ping reply, ps, lsof or error is ever printed: rules R5 and R6).
 * `deps` carries every effect so a test sees all of them. Returns { exit, line }.
 *   args: { only, home, socketPath, gatewayUser } (home and socketPath are the root plist's values, never read from the environment here)
 */
export async function attestOnce({ args, deps }) {
  const untouched = (code, exit = 1) => ({ exit, line: `attest: not written code ${code}; nothing changed` });
  const failed = (code) => {
    let how = 'previous attestation removed';
    try { if (deps.remove() === 'none') how = 'none present'; } catch { how = 'removal failed'; }
    return { exit: 1, line: `attest: not written code ${code}; ${how}` };
  };
  if (!Array.isArray(args?.only) || args.only.length !== 1 || args.only[0] !== 'f' || typeof args.gatewayUser !== 'string' || !USER_RE.test(args.gatewayUser) || typeof args.home !== 'string' || !args.home.startsWith('/') || typeof args.socketPath !== 'string' || !args.socketPath.startsWith('/')) return untouched('bad_usage', 2);
  if (deps.platform !== 'darwin') return untouched('not_darwin');
  if (deps.uid() !== 0) return untouched('not_root');
  try { const p = deps.selfIntegrity(); if (!Array.isArray(p) || p.length) return failed('self_integrity'); } catch { return failed('self_integrity'); }

  const measure = async () => {
    const gw = deps.resolveUser(args.gatewayUser);
    if (!Number.isSafeInteger(gw) || gw < 1) return { code: 'identity_mismatch' };
    const home = args.home.replace(/\/+$/, '');
    // the home directory: a real directory, the gateway user's, not writable by group or others
    let hst; try { hst = deps.fs.lstat(home); } catch { hst = null; }
    if (!hst || hst.isSymlink !== false || hst.isDir !== true || hst.uid !== gw || (hst.mode & 0o022) !== 0) return { code: 'config_owner_or_mode' };
    const cf = readControlledFile(deps.fs, `${home}/config.json`, { cap: CONFIG_MAX_BYTES, uid: gw, codes: { unreadable: 'config_unreadable', notRegular: 'config_not_regular', tooLarge: 'config_too_large', ownerOrMode: 'config_owner_or_mode' } });
    if (cf.code) return { code: cf.code };
    let raw; try { raw = JSON.parse(cf.text); } catch { return { code: 'config_invalid' }; }
    let v; try { v = validateConfig(raw, home); } catch { return { code: 'config_invalid' }; }
    if (!v.valid) return { code: 'config_invalid' }; // the validator's own text is never printed
    const cfg = v.config;
    // R3: paths from config.json are checked against the plist before any open or connect
    if (cfg.socket_path !== args.socketPath || cfg.socket_dir !== dirname(args.socketPath)) return { code: 'path_mismatch' };
    if (dirname(cfg.pid_file) !== home || !PIDFILE_NAME.test(basename(cfg.pid_file))) return { code: 'path_mismatch' };
    if (cfg.identities.gateway_uid !== gw) return { code: 'identity_mismatch' };
    const pf = readControlledFile(deps.fs, cfg.pid_file, { cap: PIDFILE_MAX_BYTES, uid: gw, codes: { unreadable: 'pid_file_unreadable', notRegular: 'pid_file_not_regular', tooLarge: 'pid_file_too_large', ownerOrMode: 'pid_file_owner_or_mode' } });
    if (pf.code) return { code: pf.code };
    if (!/^[0-9]{1,10}\n?$/.test(pf.text)) return { code: 'pid_file_invalid' };
    const filePid = Number(pf.text.trim());
    if (!Number.isSafeInteger(filePid) || filePid < 1) return { code: 'pid_file_invalid' };
    // the socket and the directory on the way to it
    let walk; try { walk = deps.symlinkComponent(cfg.socket_path); } catch { walk = null; }
    if (!walk || walk.ok !== true || walk.link) return { code: 'socket_path_unsafe' };
    let dst; let sst; try { dst = deps.fs.lstat(cfg.socket_dir); sst = deps.fs.lstat(cfg.socket_path); } catch { return { code: 'socket_path_unsafe' }; }
    if (dst.isSymlink !== false || dst.isDir !== true || dst.uid !== gw || (dst.mode & 0o002) !== 0) return { code: 'socket_path_unsafe' };
    if (sst.isSymlink !== false || sst.isSocket !== true || sst.uid !== gw) return { code: 'socket_path_unsafe' };
    const ask = async () => deps.ping(cfg.socket_path, { timeoutMs: 5000, maxBytes: PING_MAX_BYTES });
    const p1 = await ask();
    if (!p1?.ok) return { code: FAILURE_CODES.includes(p1?.code) ? p1.code : 'ping_failed' };
    if (!wellFormedPing(p1.value) || !isInstanceId(p1.value.result.instance_id)) return { code: 'ping_malformed' };
    const r1 = p1.value.result;
    if (r1.pid !== filePid || r1.layout?.gateway_uid !== cfg.identities.gateway_uid) return { code: 'identity_mismatch' };
    // the same decision the doctor makes: is this pid the gateway, as the gateway user
    let infoFailed = false;
    const g = gatewayProcessProblem({ answering: r1.pid, filePid, gw, getInfo: (pid) => { try { return deps.processInfo(pid); } catch { infoFailed = true; return null; } } });
    if (g.problem) return { code: infoFailed ? 'ps_failed' : g.problem.code === 'process_gone' ? 'process_gone' : g.problem.code === 'not_gateway_process' ? 'not_gateway_process' : 'identity_mismatch' };
    const start = deps.processStart(r1.pid);
    if (normalizeStart(start) === null) return { code: 'ps_failed' };
    const l = await deps.lsof(r1.pid);
    if (!l || l.ok !== true || !Number.isSafeInteger(l.count)) return { code: 'lsof_failed' };
    if (l.count > 0) return { code: 'tcp_listener' };
    const start2 = deps.processStart(r1.pid);
    const p2 = await ask();
    if (!p2?.ok || !wellFormedPing(p2.value)) return { code: 'changed_during_scan' };
    const change = identityChange({ pid: r1.pid, pid2: p2.value.result.pid, start, start2, instance: r1.instance_id, instance2: p2.value.result.instance_id });
    if (change) return { code: change };
    return { ok: true, pid: r1.pid, start, instance: r1.instance_id };
  };

  let timer; let result;
  const watchdog = new Promise((resolve) => { timer = deps.setTimeout(() => resolve({ code: 'timeout' }), WATCHDOG_MS); });
  try { result = await Promise.race([measure().catch(() => ({ code: 'internal_error' })), watchdog]); } finally { deps.clearTimeout(timer); }
  if (!result.ok) return failed(FAILURE_CODES.includes(result.code) ? result.code : 'internal_error');
  const nowMs = deps.now(); // read once: both times come from the same instant
  const doc = buildAttestation({ pid: result.pid, start: result.start, instanceId: result.instance, nowMs });
  try { deps.write(doc); } catch { return failed('write_failed'); }
  return { exit: 0, line: `attest: written pid ${result.pid} expires ${doc.expires_at}` };
}
