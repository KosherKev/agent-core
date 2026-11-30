import { lstatSync, openSync, closeSync, writeSync, fsyncSync, renameSync, unlinkSync, readdirSync, constants as fsc, fstatSync, readSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

/**
 * Gateway-side approved grants. A grant is approved when the gateway user has put its canonical text in the approved-grants directory
 * (`grants_dir`, inside AGENT_HOME, so the runner cannot enter it) under the name `<sha256 of that text>.json`. `check` fails closed:
 * an unreadable, unexpected or ambiguous state means "not approved". This file imports node: modules only.
 */

export const MAX_GRANT_FILE_BYTES = 64 * 1024;
export const MAX_DEPTH = 20;
const HASH = /^[0-9a-f]{64}$/;
const FILE = /^([0-9a-f]{64})\.json$/;

/** Deterministic JSON text: object keys sorted at every level. Throws on anything JSON cannot hold exactly. */
export function canonicalize(value) {
  const walk = (v, depth) => {
    if (depth > MAX_DEPTH) throw new TypeError(`value is nested deeper than ${MAX_DEPTH}`);
    if (v === null) return 'null';
    switch (typeof v) {
      case 'string': return JSON.stringify(v);
      case 'boolean': return v ? 'true' : 'false';
      case 'number': if (!Number.isFinite(v)) throw new TypeError('number is not finite'); return JSON.stringify(v);
      case 'object': {
        if (Array.isArray(v)) {
          const parts = [];
          for (let i = 0; i < v.length; i += 1) { if (!(i in v)) throw new TypeError('array has a hole'); parts.push(walk(v[i], depth + 1)); }
          return `[${parts.join(',')}]`;
        }
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) throw new TypeError('value is not a plain object');
        if (Object.getOwnPropertySymbols(v).length) throw new TypeError('object has a symbol key');
        return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${walk(v[k], depth + 1)}`).join(',')}}`;
      }
      default: throw new TypeError(`${typeof v} cannot be canonicalized`); // undefined, function, symbol, bigint
    }
  };
  return walk(value, 0);
}

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
/** sha256 hex of the UTF-8 canonical text. */
export const grantHash = (grant) => sha(canonicalize(grant));

const realStat = (p) => lstatSync(p);
const gatewayUid = () => (typeof process.getuid === 'function' ? process.getuid() : -1);

/** Open without following a final symlink, check it is a regular file within the size cap, read it. Throws on anything else. */
function realReadFile(path) {
  const fd = openSync(path, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > MAX_GRANT_FILE_BYTES) throw new Error('too large');
    const buf = Buffer.alloc(MAX_GRANT_FILE_BYTES + 1);
    let n = 0;
    for (;;) { const r = readSync(fd, buf, n, buf.length - n, null); if (r === 0) break; n += r; if (n > MAX_GRANT_FILE_BYTES) throw new Error('too large'); }
    return buf.subarray(0, n).toString('utf8');
  } finally { closeSync(fd); }
}

const oct = (m) => (m & 0o777).toString(8).padStart(3, '0');
const isDir = (st) => typeof st?.isDirectory === 'function' && st.isDirectory() && !st.isSymbolicLink();
const isFile = (st) => typeof st?.isFile === 'function' && st.isFile() && !st.isSymbolicLink();

/** Why the grants directory is not acceptable, or null. */
function dirProblem(dir, { stat, getuid }) {
  let st;
  try { st = stat(dir); } catch (e) { return `the grants directory cannot be inspected (${e?.code ?? 'error'})`; }
  if (!isDir(st)) return 'the grants directory is not a plain directory (a symbolic link or another type is refused)';
  if (st.uid !== getuid()) return `the grants directory is owned by uid ${st.uid}, not the gateway uid ${getuid()}`;
  if ((st.mode & 0o077) !== 0) return `the grants directory mode is ${oct(st.mode)}; group and other must have no access (use 700)`;
  return null;
}

/** Read one approval file by hash with every check. Returns { ok:true, grant, text } or { ok:false, reason }. */
function readApproval(dir, hash, { stat, readFile, getuid }) {
  const file = join(dir, `${hash}.json`);
  let st;
  try { st = stat(file); } catch (e) { return { ok: false, reason: e?.code === 'ENOENT' ? 'no approval file for this grant' : `the approval file cannot be inspected (${e?.code ?? 'error'})` }; }
  if (!isFile(st)) return { ok: false, reason: 'the approval is not a regular file (a symbolic link or another type is refused)' };
  if (st.uid !== getuid()) return { ok: false, reason: `the approval file is owned by uid ${st.uid}, not the gateway uid ${getuid()}` };
  if ((st.mode & 0o077) !== 0) return { ok: false, reason: `the approval file mode is ${oct(st.mode)}; group and other must have no access` };
  if (!Number.isSafeInteger(st.size) || st.size > MAX_GRANT_FILE_BYTES) return { ok: false, reason: 'the approval file is larger than 64 KiB' };
  try {
    const text = readFile(file);
    if (typeof text !== 'string') return { ok: false, reason: 'the approval file could not be read as text' };
    const grant = JSON.parse(text);
    if (sha(canonicalize(grant)) !== hash) return { ok: false, reason: 'the approval file content does not match its name' };
    return { ok: true, grant };
  } catch { return { ok: false, reason: 'the approval file is unreadable or not valid JSON' }; }
}

/**
 * The gateway's approval check. deps are injectable for tests: { stat (lstat-like), readFile(path) -> text, getuid }.
 * check(grant) -> { ok:true, hash } | { ok:false, reason }. Never throws.
 */
export function createApprovedGrants(dir, { stat = realStat, readFile = realReadFile, getuid = gatewayUid } = {}) {
  const deps = { stat, readFile, getuid };
  return {
    check(grant) {
      try {
        const hash = grantHash(grant);
        const bad = dirProblem(dir, deps);
        if (bad) return { ok: false, reason: bad };
        const a = readApproval(dir, hash, deps);
        if (!a.ok) return { ok: false, reason: a.reason };
        if (grantHash(a.grant) !== hash) return { ok: false, reason: 'the approved grant differs from this grant' };
        return { ok: true, hash };
      } catch { return { ok: false, reason: 'the approval state could not be checked' }; }
    },
  };
}

function fsyncDir(dir) { const fd = openSync(dir, fsc.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); } }

/** Every approval in the directory: [{ hash, ok, grant?, reason? }], sorted by hash. Throws if the directory itself is not acceptable. */
export function listApproved(dir, deps = {}) {
  const d = { stat: deps.stat ?? realStat, readFile: deps.readFile ?? realReadFile, getuid: deps.getuid ?? gatewayUid };
  const bad = dirProblem(dir, d);
  if (bad) throw new Error(bad);
  const names = (deps.readdir ?? readdirSync)(dir);
  const out = [];
  for (const n of [...names].sort()) {
    const m = FILE.exec(n);
    if (!m) continue; // temp files and anything else are not approvals
    const a = readApproval(dir, m[1], d);
    out.push(a.ok ? { hash: m[1], ok: true, grant: a.grant } : { hash: m[1], ok: false, reason: a.reason });
  }
  return out;
}

/**
 * Whether this grant may be approved now. { ok:true, hash, already } or { ok:false, reason }. Refuses an expired grant, a grant
 * whose task_id already has a DIFFERENT approved grant, and any state it cannot read (an unreadable approval could hide a duplicate).
 */
export function preflightApprove({ dir, grant, now = Date.now() }, deps = {}) {
  let hash;
  try { hash = grantHash(grant); } catch (e) { return { ok: false, reason: `the grant cannot be canonicalized (${e.message})` }; }
  const exp = Date.parse(grant?.expires_at);
  if (!Number.isFinite(exp)) return { ok: false, reason: 'expires_at is not a valid date-time' };
  if (exp <= now) return { ok: false, reason: `the grant is already expired (${grant.expires_at})` };
  let all;
  try { all = listApproved(dir, deps); } catch (e) { return { ok: false, reason: e.message }; }
  const broken = all.find((a) => !a.ok && a.hash !== hash);
  if (broken) return { ok: false, reason: `approval ${broken.hash.slice(0, 12)} cannot be read (${broken.reason}); revoke it first, because it could hide a second grant for the same task` };
  const other = all.find((a) => a.ok && a.hash !== hash && a.grant?.task_id === grant.task_id);
  if (other) return { ok: false, reason: `task ${JSON.stringify(grant.task_id).slice(0, 80)} already has a different approved grant (${other.hash.slice(0, 12)}); revoke it first (one grant per task)` };
  const same = all.find((a) => a.hash === hash);
  return { ok: true, hash, already: same?.ok === true };
}

/**
 * Approve a grant: write its canonical text to a temp file (exclusive create, 0600) in the same directory, fsync it, rename it to
 * `<hash>.json`, fsync the directory. Approving an identical, already approved grant is a no-op success ({ created:false }).
 */
export function approveGrant({ dir, grant, now = Date.now() }, deps = {}) {
  const pre = preflightApprove({ dir, grant, now }, deps);
  if (!pre.ok) throw new Error(pre.reason);
  if (pre.already) return { hash: pre.hash, created: false };
  const text = canonicalize(grant);
  if (Buffer.byteLength(text, 'utf8') > MAX_GRANT_FILE_BYTES) throw new Error('the grant is larger than 64 KiB');
  const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
  const fd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL, 0o600);
  try {
    try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, join(dir, `${pre.hash}.json`));
  } catch (e) { try { unlinkSync(tmp); } catch { /* already gone */ } throw e; }
  fsyncDir(dir);
  return { hash: pre.hash, created: true };
}

/** Delete one approval by its full hash. Blocks new runs only; it never touches a run that is already open. */
export function revokeGrant(dir, hash, deps = {}) {
  if (typeof hash !== 'string' || !HASH.test(hash)) throw new Error('a grant hash is 64 lowercase hex characters');
  const d = { stat: deps.stat ?? realStat, getuid: deps.getuid ?? gatewayUid };
  const bad = dirProblem(dir, d);
  if (bad) throw new Error(bad);
  try { (deps.unlink ?? unlinkSync)(join(dir, `${hash}.json`)); } catch (e) { throw new Error(e?.code === 'ENOENT' ? 'no approved grant has this hash' : `cannot delete the approval (${e?.code ?? 'error'})`); }
  fsyncDir(dir);
  return { hash };
}

/* ---- task spec files: `<grants_dir>/<grant hash>.spec.md`, a sibling of the approval file (not part of the grant hash) ---- */

export const MAX_SPEC_BYTES = 20_000;
const SPEC_FILE = /^([0-9a-f]{64})\.spec\.md$/;
export const specPath = (dir, hash) => join(dir, `${hash}.spec.md`);

/** Why these bytes are not an acceptable spec (size 1..20000, valid UTF-8, no NUL), or null. */
export function specBytesProblem(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 1) return 'the spec file is empty';
  if (buf.length > MAX_SPEC_BYTES) return `the spec file is larger than ${MAX_SPEC_BYTES} bytes`;
  if (buf.includes(0)) return 'the spec file contains a NUL byte';
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return 'the spec file is not valid UTF-8'; }
  return null;
}

/** Read a spec file named by the gateway user: lstat must show a regular file (no symlink). Returns { buf, sha256, bytes }; throws with a plain reason. */
export function readSpecSource(path, { stat = realStat } = {}) {
  let st;
  try { st = stat(path); } catch { throw new Error('the spec file cannot be inspected'); }
  if (!isFile(st)) throw new Error('the spec file must be a regular file (a symbolic link or another type is refused)');
  if (st.size < 1 || st.size > MAX_SPEC_BYTES) throw new Error(`the spec file must be 1 to ${MAX_SPEC_BYTES} bytes`);
  const fd = openSync(path, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  let buf;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_SPEC_BYTES) throw new Error('the spec file must be a regular file of at most 20000 bytes');
    buf = Buffer.alloc(fst.size);
    let n = 0;
    while (n < buf.length) { const r = readSync(fd, buf, n, buf.length - n, null); if (r === 0) break; n += r; }
    buf = buf.subarray(0, n);
  } finally { closeSync(fd); }
  const bad = specBytesProblem(buf);
  if (bad) throw new Error(bad);
  return { buf, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
}

/** The stored spec for a grant hash as { sha256, bytes }, or null when there is none or it cannot be read as a plain file. For `agent grant`. */
export function storedSpecInfo(dir, hash, { stat = realStat } = {}) {
  try {
    const st = stat(specPath(dir, hash));
    if (!isFile(st)) return null;
    const r = readSpecSource(specPath(dir, hash), { stat });
    return { sha256: r.sha256, bytes: r.bytes };
  } catch { return null; }
}

/** Write the spec: temp file in the same directory (exclusive, 0600), fsync, rename to `<hash>.spec.md`, fsync the directory. */
export function writeSpec(dir, hash, buf) {
  const bad = specBytesProblem(buf);
  if (bad) throw new Error(bad);
  const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
  const fd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL, 0o600);
  try {
    try { writeSync(fd, buf); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, specPath(dir, hash));
  } catch (e) { try { unlinkSync(tmp); } catch { /* already gone */ } throw e; }
  fsyncDir(dir);
}

/** Spec files whose approval file does not exist: the hashes. */
export function orphanSpecs(dir, approvedHashes, deps = {}) {
  return (deps.readdir ?? readdirSync)(dir).map((n) => SPEC_FILE.exec(n)?.[1]).filter((h) => h && !approvedHashes.has(h)).sort();
}

/** Remove the spec file of a hash; returns true if one was removed, false if there was none. Throws on any other error. */
export function removeSpec(dir, hash, deps = {}) {
  try { (deps.unlink ?? unlinkSync)(specPath(dir, hash)); } catch (e) { if (e?.code === 'ENOENT') return false; throw e; }
  fsyncDir(dir);
  return true;
}
