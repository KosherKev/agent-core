import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, lstatSync, writeFileSync, unlinkSync, appendFileSync, chmodSync, openSync, closeSync, fsyncSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runGit } from './tools.js';

/**
 * pushBranch: take a git bundle from the runner for an open run and push `task/<task_id>` to the remote with a token only the gateway holds.
 * The runner is never trusted: the bundle is verified, fetched into a gateway-owned bare inbox repo (plumbing only, no checkout, hooks off),
 * checked against the run's approved grant, and only then pushed, never forced. This file imports node: modules only and runs git with
 * execFile (through tools.js, by the trusted absolute path of git, an argument array, never a shell). The token is passed only through the environment (GIT_CONFIG_COUNT / KEY / VALUE), never in argv or a URL.
 */

export class PushError extends Error { constructor(code, message) { super(message); this.name = 'PushError'; this.code = code; } }
const refuse = (code, message) => new PushError(code, message);

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BUNDLE_REF = /^refs\/heads\/[A-Za-z0-9._\/-]{1,200}$/;
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const LOCAL_TIMEOUT_MS = 60_000;
const NET_TIMEOUT_MS = 120_000;
const SMALL_OUT = 256 * 1024;
const DIFF_OUT = 8 * 1024 * 1024;
export const MIN_GIT = [2, 31]; // GIT_CONFIG_COUNT (token through the environment) needs git 2.31

/** The PATH the git child gets: fixed, so a planted helper earlier on the gateway's own PATH cannot be picked up. Git adds its own exec-path in front. */
export const GIT_PATH = '/usr/bin:/bin';
/** `git --version` as [major, minor], or null when git is missing, refused or answers oddly. */
export async function detectGitVersion(exec = runGit) {
  const r = await exec(['--version'], { env: { PATH: GIT_PATH, LC_ALL: 'C' }, timeout: 10_000, maxBuffer: 4096 });
  const m = /git version (\d+)\.(\d+)/.exec(r.stdout ?? '');
  return r.code === 0 && m ? [Number(m[1]), Number(m[2])] : null;
}

/** The literal-prefix convention of ADR 0004: segments, `.` and empty dropped, NFC, case-sensitive; ``, `.`, `*`, `**` mean every path. */
const normScope = (p) => String(p).normalize('NFC').split('/').filter((x) => x !== '' && x !== '.');
export function pathInScope(path, scopePaths) {
  const segs = String(path).normalize('NFC').split('/');
  return scopePaths.some((entry) => {
    const raw = String(entry).trim();
    if (raw === '' || raw === '.' || raw === './' || raw === '*' || raw === '**') return true;
    const e = normScope(raw);
    return e.length > 0 && e.length <= segs.length && e.every((x, i) => x === segs[i]);
  });
}
const isGitSegment = (seg) => { const s = seg.normalize('NFC').toLowerCase().replace(/[ .]+$/, ''); return s === '.git' || s.startsWith('git~'); };
/** Why a changed path may never be pushed (whatever the grant says), or null. */
export function forbiddenPath(path) {
  if (typeof path !== 'string' || !path) return 'an empty path';
  if (/[\0-\x1f\x7f]/.test(path)) return 'a control character';
  if (path.includes('\\')) return 'a backslash';
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return 'an absolute path';
  const segs = path.split('/');
  if (segs.some((s) => s === '' || s === '..' || s === '.')) return 'an empty, "." or ".." segment';
  if (segs.some(isGitSegment)) return 'a .git component';
  if (segs[0].normalize('NFC').toLowerCase() === '.github') return 'a .github path (workflow changes are human-only)';
  return null;
}
const lockedMatch = (path, entries) => entries.some((e) => (e.endsWith('/') ? path.startsWith(e) : path === e || path.startsWith(`${e}/`)));

/** Parse `git diff --raw -z --no-renames`: [{ oldMode, newMode, status, path }]. Throws on anything unexpected. */
export function parseRawDiff(text) {
  const out = []; const parts = text.split('\0');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  for (let i = 0; i < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(parts[i] ?? '');
    const path = parts[i + 1];
    if (!m || typeof path !== 'string') throw new Error('unexpected diff output');
    out.push({ oldMode: m[1], newMode: m[2], status: m[5], path });
  }
  return out;
}

/**
 * createPusher({ config, credentials, redact, log, now, exec, getuid, git })
 * `exec(args, { cwd, env, timeout, maxBuffer }) -> { code, stdout, stderr, killed, spawnError }` is injectable for tests; the default is runGit from tools.js.
 */
export function createPusher({ config, credentials, redact = (x) => x, log = () => {}, now = Date.now, exec = runGit, getuid = () => (typeof process.getuid === 'function' ? process.getuid() : -1) }) {
  const gh = config.github;
  const base = gh.remote_base;
  const isHttps = base.startsWith('https://');
  const token = credentials?.githubToken?.() ?? null;
  const scrub = (text) => String(redact(String(text))).split(config.home).join('<agent-home>').replace(/\s+/g, ' ').trim().slice(0, 300);

  /** The environment every git call gets: nothing inherited except PATH. */
  const envFor = ({ network }) => {
    const env = {
      PATH: GIT_PATH, HOME: config.inbox_dir, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ASKPASS: 'true', GIT_NO_REPLACE_OBJECTS: '1',
    };
    if (network && token && isHttps) {
      // The token goes only through the environment: git reads GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n as `-c` config, so argv never holds it.
      const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
      Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${base}.extraheader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}` });
    }
    return env;
  };
  const hardening = (hooksDir, { allowFile = false } = {}) => ['-c', `core.hooksPath=${hooksDir}`, '-c', 'protocol.allow=never', '-c', `protocol.${isHttps ? 'https' : 'file'}.allow=always`, ...(allowFile && isHttps ? ['-c', 'protocol.file.allow=always'] : []), '-c', 'transfer.fsckObjects=true', '-c', 'fetch.fsckObjects=true', '-c', 'receive.fsckObjects=true', '-c', 'submodule.recurse=false', '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'core.symlinks=false'];

  const dirOk = (dir) => { try { const st = lstatSync(dir); return st.isDirectory() && !st.isSymbolicLink() && st.uid === getuid() && (st.mode & 0o077) === 0; } catch { return false; } };

  /** Run one git command. Returns stdout; throws PushError(remote_failed or the given code) on a bad exit. */
  async function run(ctx, args, { network = false, big = false, failCode = 'push_remote_failed', okCodes = [0], allowFile = false } = {}) {
    const full = [...hardening(ctx.hooksDir, { allowFile }), ...args];
    const r = await exec(full, { cwd: ctx.repoDir, env: envFor({ network }), timeout: network ? NET_TIMEOUT_MS : LOCAL_TIMEOUT_MS, maxBuffer: big ? DIFF_OUT : SMALL_OUT });
    if (r.spawnError === 'ENOENT') throw refuse('push_not_allowed', 'git is not installed on the gateway host; refusing');
    if (r.killed) throw refuse(failCode, `git ${args[0]} timed out or produced too much output; refusing`);
    if (!okCodes.includes(r.code)) { log(`git ${args[0]} failed (exit ${r.code}): ${scrub(r.stderr)}`); throw Object.assign(refuse(failCode, `git ${args[0]} failed (exit ${r.code}): ${scrub(r.stderr)}`), { exitCode: r.code }); }
    return r;
  }

  function ensureInbox(repo) {
    if (!dirOk(config.inbox_dir)) {
      log(`pushBranch refused: the inbox directory is missing or unsafe: ${config.inbox_dir} (create it as the gateway user, mode 0700)`);
      throw refuse('push_not_allowed', 'the gateway inbox directory is missing on the gateway; refusing');
    }
    const hooksDir = join(config.inbox_dir, '.empty-hooks'); const tmpDir = join(config.inbox_dir, '.incoming');
    for (const d of [hooksDir, tmpDir]) { if (!existsSync(d)) mkdirSync(d, { mode: 0o700 }); chmodSync(d, 0o700); }
    const repoDir = join(config.inbox_dir, `${repo.replace('/', '@')}.git`);
    return { hooksDir, tmpDir, repoDir };
  }
  async function ensureRepo(ctx) {
    if (!existsSync(ctx.repoDir)) {
      mkdirSync(ctx.repoDir, { mode: 0o700 }); chmodSync(ctx.repoDir, 0o700);
      const r = await exec(['init', '--bare', '--quiet', `--template=${ctx.hooksDir}`, ctx.repoDir], { env: envFor({ network: false }), timeout: LOCAL_TIMEOUT_MS, maxBuffer: SMALL_OUT });
      if (r.spawnError === 'ENOENT') throw refuse('push_not_allowed', 'git is not installed on the gateway host; refusing');
      if (r.code !== 0) throw refuse('push_remote_failed', 'cannot create the inbox repository; refusing');
    }
    if (!dirOk(ctx.repoDir)) throw refuse('push_not_allowed', 'the inbox repository is not a safe directory; refusing');
  }

  /**
   * push({ run_id, grant, repo, branch, bundle_b64 }) -> { pushed, head_sha, base_sha, branch, locked_paths_touched }
   * The caller (api.js) has already established that run_id is an OPEN run and passes the grant that run was opened with.
   */
  async function push({ run_id: runId, grant, repo, branch, bundle_b64: b64 }) {
    // ---- 1. what is allowed, before touching anything ----
    if (typeof repo !== 'string' || !REPO.test(repo)) throw refuse('push_not_allowed', 'repo must be owner/name');
    if (!Array.isArray(grant?.scope?.repos) || !grant.scope.repos.includes(repo)) throw refuse('push_not_allowed', 'repo is not in the grant scope; refusing');
    const taskId = grant.task_id;
    if (typeof taskId !== 'string' || !TASK_ID.test(taskId) || taskId.endsWith('.') || taskId.endsWith('.lock') || taskId.includes('..')) throw refuse('push_not_allowed', 'the grant task_id cannot name a branch; refusing');
    if (branch !== `task/${taskId}`) throw refuse('push_not_allowed', 'branch must be task/<task_id> of the run\'s grant; refusing');
    const exp = Date.parse(grant.expires_at);
    if (!Number.isFinite(exp) || exp <= now()) throw refuse('push_not_allowed', 'the grant has expired; refusing');
    if (isHttps && !token) throw refuse('push_not_allowed', 'no GitHub token is configured on the gateway; refusing');
    if (typeof b64 !== 'string' || !b64) throw refuse('push_bundle_invalid', 'bundle_b64 must be a non-empty base64 string');
    const cap = gh.push_max_bytes;
    if (b64.length > Math.ceil(cap / 3) * 4) throw refuse('push_too_large', `the bundle is larger than the ${cap}-byte limit; refusing`);
    if (b64.length % 4 !== 0 || !B64.test(b64)) throw refuse('push_bundle_invalid', 'bundle_b64 is not valid base64');
    const bytes = Buffer.from(b64, 'base64');
    if (bytes.length > cap) throw refuse('push_too_large', `the bundle is larger than the ${cap}-byte limit; refusing`);
    if (bytes.length === 0) throw refuse('push_bundle_invalid', 'the bundle is empty');
    const bundleSha = createHash('sha256').update(bytes).digest('hex');

    const ctx = ensureInbox(repo);
    const tag = createHash('sha256').update(runId).digest('hex').slice(0, 20); // a ref-safe name for this run
    const privRef = `refs/inbox/${tag}`; const baseRef = `refs/inbox-remote/${tag}/base`; const taskRef = `refs/inbox-remote/${tag}/task`;
    const url = `${base}${repo}`;
    const bundlePath = join(ctx.tmpDir, `${tag}-${randomBytes(6).toString('hex')}.bundle`);
    let wrote = false;
    try {
      await ensureRepo(ctx);
      writeFileSync(bundlePath, bytes, { mode: 0o600, flag: 'wx' }); wrote = true;

      // ---- 2. the bundle's header (no repository state needed) ----
      const heads = await run(ctx, ['bundle', 'list-heads', bundlePath], { failCode: 'push_bundle_invalid' });
      const lines = heads.stdout.split('\n').filter(Boolean);
      const hm = lines.length === 1 ? /^([0-9a-f]+) (\S+)$/.exec(lines[0]) : null;
      if (!hm || !SHA.test(hm[1]) || !BUNDLE_REF.test(hm[2])) throw refuse('push_bundle_invalid', 'the bundle must hold exactly one branch head');
      const [, headSha, bundleRef] = hm;

      // ---- 3. the remote: default branch and the task branch ----
      const ls = await run(ctx, ['ls-remote', '--symref', url, 'HEAD', `refs/heads/${branch}`], { network: true });
      let defaultRef = null; let baseSha = null; let remoteTask = null;
      for (const line of ls.stdout.split('\n').filter(Boolean)) {
        let m = /^ref: (refs\/heads\/\S+)\tHEAD$/.exec(line);
        if (m) { defaultRef = m[1]; continue; }
        m = /^([0-9a-f]+)\t(\S+)$/.exec(line);
        if (!m || !SHA.test(m[1])) throw refuse('push_remote_failed', 'unexpected answer from the remote; refusing');
        if (m[2] === 'HEAD') baseSha = m[1]; else if (m[2] === `refs/heads/${branch}`) remoteTask = m[1];
      }
      if (!defaultRef || !baseSha) throw refuse('push_remote_failed', 'the remote did not report a default branch; refusing');
      const specs = [`+${defaultRef}:${baseRef}`, ...(remoteTask ? [`+refs/heads/${branch}:${taskRef}`] : [])];
      await run(ctx, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', url, ...specs], { network: true });
      const got = (await run(ctx, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`])).stdout.trim();
      if (got !== baseSha) throw refuse('push_remote_failed', 'the remote default branch moved while fetching; try again');

      // ---- 4. verify the bundle against what the gateway now holds, then take it into a private ref ----
      await run(ctx, ['bundle', 'verify', bundlePath], { failCode: 'push_bundle_invalid' });
      await run(ctx, ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', bundlePath, `+${bundleRef}:${privRef}`], { failCode: 'push_bundle_invalid', allowFile: true });
      const head = (await run(ctx, ['rev-parse', '--verify', '--quiet', `${privRef}^{commit}`], { failCode: 'push_bundle_invalid' })).stdout.trim();
      if (head !== headSha) throw refuse('push_bundle_invalid', 'the bundle head does not match its header; refusing');

      // ---- 5. history rules ----
      if (head === baseSha) throw refuse('push_not_allowed', 'the bundle makes no change (its head is the default branch tip); refusing');
      const desc = await run(ctx, ['merge-base', '--is-ancestor', baseSha, head], { okCodes: [0, 1], failCode: 'push_bundle_invalid' });
      if (desc.code !== 0) throw refuse('push_behind_main', 'the bundle is behind main (its head is not a descendant of the default branch tip); rebase it on main');
      if (remoteTask) {
        const ff = await run(ctx, ['merge-base', '--is-ancestor', remoteTask, head], { okCodes: [0, 1], failCode: 'push_bundle_invalid' });
        if (ff.code !== 0) throw refuse('push_not_fast_forward', `the remote ${branch} is not an ancestor of the bundle head; the gateway never rewrites or forces a branch`);
      }

      // ---- 6. what changed ----
      const diff = await run(ctx, ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', baseSha, head], { big: true, failCode: 'push_bundle_invalid' });
      let changes;
      try { changes = parseRawDiff(diff.stdout); } catch { throw refuse('push_bundle_invalid', 'unexpected diff output; refusing'); }
      if (changes.length === 0) throw refuse('push_not_allowed', 'the bundle changes no files; refusing');
      for (const c of changes) {
        const why = forbiddenPath(c.path);
        if (why) throw refuse('push_forbidden_path', `a changed path is not allowed (${why}); refusing`);
        if (!['A', 'M', 'D', 'T'].includes(c.status)) throw refuse('push_forbidden_path', `a changed path has an unsupported change type (${c.status}); refusing`);
        if (c.newMode === '120000' || c.newMode === '160000') throw refuse('push_forbidden_path', 'symbolic links and submodules cannot be pushed; refusing');
      }
      const outside = changes.filter((c) => !pathInScope(c.path, grant.scope.paths ?? []));
      if (outside.length) throw refuse('push_out_of_scope', `${outside.length} changed path(s) are outside the grant's paths (first: ${scrub(outside[0].path).slice(0, 120)}); refusing`);
      const changedPaths = [...new Set(changes.map((c) => c.path))].sort();

      // locked paths at the default tip are reported, not refused (CI and the merge gate handle them)
      let lockedList = [];
      const lt = await run(ctx, ['ls-tree', '--name-only', '-z', baseSha, '--', '.github/locked-paths.txt'], { failCode: 'push_bundle_invalid' });
      if (lt.stdout.includes('.github/locked-paths.txt')) {
        const blob = await run(ctx, ['cat-file', 'blob', `${baseSha}:.github/locked-paths.txt`], { failCode: 'push_bundle_invalid' });
        lockedList = blob.stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      }
      const lockedTouched = changedPaths.filter((p) => lockedMatch(p, lockedList));

      // ---- 7. push, never forced ----
      await run(ctx, ['push', '--quiet', '--no-recurse-submodules', '--no-verify', url, `${privRef}:refs/heads/${branch}`], { network: true });
      const after = await run(ctx, ['ls-remote', url, `refs/heads/${branch}`], { network: true });
      const seen = /^([0-9a-f]+)\t/.exec(after.stdout.split('\n')[0] ?? '')?.[1];
      if (seen !== head) throw refuse('push_remote_failed', 'the remote does not show the pushed head after the push; check the branch by hand');
      return { head_sha: head, base_sha: baseSha, changed_paths: changedPaths, locked_paths_touched: lockedTouched, bundle_sha256: bundleSha };
    } finally {
      if (wrote) { try { unlinkSync(bundlePath); } catch { /* already gone */ } }
      for (const ref of [privRef, baseRef, taskRef]) { try { await exec([...hardening(ctx.hooksDir), 'update-ref', '-d', ref], { cwd: ctx.repoDir, env: envFor({ network: false }), timeout: LOCAL_TIMEOUT_MS, maxBuffer: SMALL_OUT }); } catch { /* best effort */ } }
    }
  }

  /** Append one record to <runs_dir>/<run_id>.pushes.jsonl (created 0600, append-only, flushed). */
  function record(runId, rec) {
    const file = join(config.runs_dir, `${runId.replace(/:/g, '_')}.pushes.jsonl`);
    const existed = existsSync(file);
    appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600, flag: 'a' });
    if (!existed) chmodSync(file, 0o600);
    const fd = openSync(file, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
    return file;
  }

  return Object.freeze({ push, record });
}
