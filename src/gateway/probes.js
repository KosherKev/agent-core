import { readFileSync, readdirSync, readlinkSync, existsSync, statSync, openSync, closeSync, unlinkSync, lstatSync, fstatSync, readSync, writeSync, fsyncSync, fchmodSync, renameSync, realpathSync, constants as FS } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { REPO_ROOT } from '../self-model.js';
import { request, pingBounded } from './client.js';
import { loadConfig } from './config.js';
import { realStat, findSymlinkComponent } from './layout.js';
import { resolveGroup, resolveUser, processInfo, processStart } from './sys.js';
import { ATTEST_DIR, ATTEST_FILE, MAX_FILE_BYTES, selfIntegrityProblems, writeAttestationFile } from './attest.js';
import { readDiscovery } from './discovery.js';
import { runToolAsync, ToolError } from './tools.js';
import { detectGitVersion } from './push.js';

/** What one attempt at touching a protected path came to: 'denied' (the kernel said no), 'missing', 'allowed', or 'error:<code>'. */
const verdictOf = (e) => (e?.code === 'EACCES' || e?.code === 'EPERM' ? 'denied' : e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? 'missing' : `error:${e?.code ?? 'unknown'}`);

/** Real probes. Doctor takes this same shape, so tests inject a fake for each. Each does the real thing as the identity running doctor. */
export function realProbes({ pingTimeoutMs = 5000 } = {}) {
  return {
    uid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
    /** `git --version` as [major, minor], or null when the trusted git is missing or answers oddly. */
    gitVersion: () => detectGitVersion(),
    readConfig: (home) => loadConfig(home),
    stat: realStat,
    /** Walk a path component by component with lstat: { ok, link } (link is the first symlink that is not an allowed system one, or null). */
    symlinkComponent: (path) => findSymlinkComponent(path),
    resolveGroup,
    resolveUser,
    /** The gateway's discovery file as a validated object, or null (missing, unreadable or malformed). */
    readDiscovery,
    /** The real handshake over the socket (through client.js). Rejects when the server refuses, closes or stays silent. */
    ping: (socketPath) => request(socketPath, 'ping', {}, { timeoutMs: pingTimeoutMs }),
    tryRead(path) { try { closeSync(openSync(path, 'r')); return 'allowed'; } catch (e) { return verdictOf(e); } },
    tryList(path) { try { readdirSync(path); return 'allowed'; } catch (e) { return verdictOf(e); } },
    tryCreate(dir) {
      const f = join(dir, `.doctor-probe-${process.pid}-${randomBytes(4).toString('hex')}`);
      try { closeSync(openSync(f, 'wx', 0o600)); try { unlinkSync(f); } catch { /* best effort */ } return 'allowed'; } catch (e) { return verdictOf(e); }
    },
    readPid(path) { try { const n = Number(readFileSync(path, 'utf8').trim()); return Number.isSafeInteger(n) && n > 0 ? n : null; } catch { return null; } },
    processInfo,
    /** The live start time of a pid (collapsed `ps -o lstart=` text) or null. */
    processStart,
    /** Milliseconds since the epoch; the attestation clock. */
    now: () => Date.now(),
    /** The root attestation file as the descriptor sees it (see attest.js verifyAttestation), or { ok:false, code }. Never throws. */
    readAttestation: () => readAttestationFile(),
    /** TCP listening sockets of the gateway: an array, or null when they cannot be determined (doctor then fails closed). */
    tcpListeners: (info, opts) => tcpListeners(info, opts),
    peerDecision: null, // no real peer-uid probe exists (Node has no SO_PEERCRED); a fake-driven test supplies one
    lockedChecksum: () => lockedChecksum(REPO_ROOT),
  };
}

const parseTcpTable = (text) => text.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c.length > 9 && c[3] === '0A');

/**
 * Linux: read the pid's socket inodes from /proc/<pid>/fd and match them against /proc/net/tcp*. When the fds are not readable
 * (doctor runs as another user) fall back to every listening socket owned by the gateway uid, which is stricter, never looser.
 * Elsewhere: lsof, which only sees processes of the same user (or root); otherwise null.
 */
function tcpListeners(info, { gatewayUid, onRefusal } = {}) {
  if (!info) return null;
  if (existsSync('/proc/net/tcp')) {
    const tables = ['/proc/net/tcp', '/proc/net/tcp6'].filter((f) => existsSync(f)).map((f) => parseTcpTable(readFileSync(f, 'utf8')));
    try {
      const inodes = new Set();
      for (const fd of readdirSync(`/proc/${info.pid}/fd`)) { try { const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${info.pid}/fd/${fd}`)); if (m) inodes.add(m[1]); } catch { /* fd closed */ } }
      return tables.flat().filter((c) => inodes.has(c[9])).map((c) => c[1]);
    } catch { /* cannot read another user's fds */ }
    if (!Number.isSafeInteger(gatewayUid)) return null;
    return tables.flat().filter((c) => Number(c[7]) === gatewayUid).map((c) => c[1]);
  }
  const me = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (me !== 0 && info.uid !== me) return null; // lsof would show nothing for another user's process; that is not "no listeners"
  return runToolAsync('lsof', ['-nP', '-a', '-p', String(info.pid), '-iTCP', '-sTCP:LISTEN', '-Fn']).then(({ err, out }) => {
    if (err instanceof ToolError) onRefusal?.(err.message);
    if (err && err.code !== 1) return null; // lsof exits 1 when nothing matches; a refused tool or any other failure is "cannot tell" (doctor fails closed)
    return String(out).split('\n').filter((l) => l.startsWith('n'));
  });
}

/** sha256 over the listed locked paths: path names and file bytes in sorted order. Throws if the list is missing. */
export function lockedChecksum(root) {
  const list = readFileSync(join(root, '.github', 'locked-paths.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const files = [];
  const walk = (rel) => {
    const abs = resolve(root, rel);
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (st.isDirectory()) { for (const n of readdirSync(abs).sort()) walk(`${rel.replace(/\/$/, '')}/${n}`); } else files.push(rel);
  };
  for (const p of list) walk(p);
  const h = createHash('sha256');
  for (const f of [...new Set(files)].sort()) { h.update(f + '\0'); h.update(readFileSync(join(root, f))); h.update('\0'); }
  return { sha256: h.digest('hex'), files: new Set(files).size };
}

const statShape = (st) => ({ dev: st.dev, ino: st.ino, uid: st.uid, gid: st.gid, mode: st.mode & 0o7777, size: st.size, nlink: st.nlink, isFile: st.isFile(), isDir: st.isDirectory(), isSymlink: st.isSymbolicLink(), isSocket: st.isSocket() });

/** The attestation file and every directory down to it: lstat of each directory, then open with O_NOFOLLOW, fstat of the descriptor and a bounded read. */
function readAttestationFile() {
  try {
    const dirs = ['/', '/opt', ATTEST_DIR].map((p) => ({ path: p, ...statShape(lstatSync(p)) }));
    let fd = null;
    try {
      fd = openSync(ATTEST_FILE, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
      const file = statShape(fstatSync(fd));
      const pathStat = statShape(lstatSync(ATTEST_FILE));
      const buf = Buffer.alloc(MAX_FILE_BYTES + 1); let n = 0;
      if (file.isFile) for (;;) { const r = readSync(fd, buf, n, buf.length - n, null); if (r <= 0) break; n += r; if (n >= buf.length) break; }
      return { ok: true, dirs, file, pathStat, text: buf.subarray(0, n).toString('utf8') };
    } finally { if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } } }
  } catch (e) { return { ok: false, code: e?.code ?? 'error' }; }
}

/** Everything the root attest job (attest.js attestOnce) touches, as real effects. Each is bounded; none prints. */
export function realAttestDeps() {
  const fs = {
    open: (path, flags) => openSync(path, flags),
    fstat: (fd) => statShape(fstatSync(fd)),
    lstat: (path) => statShape(lstatSync(path)),
    read: (fd, max) => { const buf = Buffer.alloc(max); let n = 0; while (n < max) { const r = readSync(fd, buf, n, max - n, null); if (r <= 0) break; n += r; } return buf.subarray(0, n); },
    close: (fd) => closeSync(fd),
  };
  return {
    platform: process.platform,
    uid: () => (typeof process.getuid === 'function' ? process.getuid() : -1),
    selfIntegrity: () => selfIntegrityProblems({
      paths: [['bin/agent', join(REPO_ROOT, 'bin', 'agent')], ['repository', REPO_ROOT], ['node', process.execPath]],
      lstat: (p) => statShape(lstatSync(p)), realpath: (p) => realpathSync(p),
    }),
    resolveUser,
    fs,
    symlinkComponent: (p) => findSymlinkComponent(p),
    ping: (socketPath, opts) => pingBounded(socketPath, opts),
    processInfo,
    processStart,
    lsof: async (pid) => {
      const { err, out } = await runToolAsync('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { maxBuffer: 65536 });
      if (err && err.code !== 1) return { ok: false, count: null };
      const lines = String(out).split('\n').filter(Boolean);
      if (lines.some((l) => !/^[pfn]/.test(l))) return { ok: false, count: null };
      return { ok: true, count: lines.filter((l) => l.startsWith('n')).length };
    },
    now: () => Date.now(),
    setTimeout, clearTimeout,
    write: (doc) => {
      if (!lstatSync(ATTEST_DIR).isDirectory()) throw new Error('no attest dir');
      writeAttestationFile({ openSync, writeSync, fsyncSync, fchmodSync, closeSync, renameSync, unlinkSync }, doc, { token: randomBytes(4).toString('hex') });
    },
    remove: () => { try { unlinkSync(ATTEST_FILE); return 'removed'; } catch (e) { if (e?.code === 'ENOENT') return 'none'; throw e; } },
  };
}
