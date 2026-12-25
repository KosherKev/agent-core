// agent-core test sandbox (specs/run-tests-spec.md R1-R4). systemd starts one copy per connection on /run/agent-test/test.sock
// (agent-test.socket, Accept=yes), as uid 2040 (agenttest), with no network, no view of the gateway, the runner or /etc/agent-core,
// and a private /tmp (agent-test@.service). stdin and stdout are the connection: one JSON request line in, one JSON result line out.
//
// Request: { base_sha: <40 hex> | null, path: "test/<...>.test.js", files: { "<repo path>": "<content>", ... } }
//   The tree is `git archive <base_sha>` of the root-owned mirror (AGENT_TEST_MIRROR), or empty when base_sha is null (the probes),
//   with the files laid over it and node_modules linked read-only from the install (AGENT_TEST_NODE_MODULES).
// Result: { ok, passed, failed, timeout, failing: [{ name, message }], output, ms } or { error: <code>, message }.
// Only `node --test <path>` runs: no other command, flag, npm script or glob. The caller (the gateway) checks the task's scope.
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, lstatSync, realpathSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const LIMITS = Object.freeze({ REQUEST_BYTES: 600_000, FILES_BYTES: 400_000, MAX_FILES: 50, TIMEOUT_MS: 60_000, OUTPUT_CHARS: 6000, FAILING_KEPT: 20, MESSAGE_CHARS: 200, ARCHIVE_BYTES: 64 * 1024 * 1024 });
const SEG = /^[A-Za-z0-9._-]{1,100}$/;
export const TEST_PATH = /^test\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.test\.(?:js|mjs)$/;
const SHA = /^[0-9a-f]{40}$/;

/** A repo-relative file path: plain segments only (no '.', '..', empty, .git or node_modules segment), at most 300 characters. */
export function safePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 300) return false;
  const segs = p.split('/');
  return segs.every((s) => SEG.test(s) && s !== '.' && s !== '..' && s !== '.git' && s !== 'node_modules');
}

/** Check a parsed request. Returns { ok: true, req } or { ok: false, code, message }. */
export function validateRequest(r) {
  const no = (code, message) => ({ ok: false, code, message });
  if (!r || typeof r !== 'object' || Array.isArray(r)) return no('bad_request', 'the request must be a JSON object');
  const keys = Object.keys(r);
  if (!keys.every((k) => k === 'base_sha' || k === 'path' || k === 'files')) return no('bad_request', 'unknown key in the request');
  if (!(r.base_sha === null || (typeof r.base_sha === 'string' && SHA.test(r.base_sha)))) return no('bad_request', 'base_sha must be 40 lowercase hex or null');
  if (typeof r.path !== 'string' || !TEST_PATH.test(r.path) || !safePath(r.path)) return no('not_a_test_file', 'path must be a test file under test/ ending in .test.js or .test.mjs');
  if (!r.files || typeof r.files !== 'object' || Array.isArray(r.files)) return no('bad_request', 'files must be an object');
  const names = Object.keys(r.files);
  if (names.length === 0 || names.length > LIMITS.MAX_FILES) return no('bad_request', `files must hold 1 to ${LIMITS.MAX_FILES} entries`);
  let bytes = 0;
  for (const n of names) {
    if (!safePath(n)) return no('bad_path', 'a file path is not a plain repository path');
    if (typeof r.files[n] !== 'string') return no('bad_request', 'each file content must be a string');
    bytes += Buffer.byteLength(r.files[n], 'utf8');
  }
  if (bytes > LIMITS.FILES_BYTES) return no('files_too_large', `the files are over ${LIMITS.FILES_BYTES} bytes`);
  if (r.base_sha === null && !names.includes(r.path)) return no('bad_request', 'with no base_sha, the test file must be among the files');
  return { ok: true, req: r };
}

/** Counts and failing tests from node --test TAP output. */
export function parseTap(text) {
  const lines = String(text ?? '').split('\n');
  const num = (k) => { const m = lines.map((l) => l.match(new RegExp(`^# ${k} (\\d+)$`))).find(Boolean); return m ? Number(m[1]) : null; };
  const failing = [];
  for (let i = 0; i < lines.length && failing.length < LIMITS.FAILING_KEPT; i += 1) {
    const m = lines[i].match(/^\s*not ok \d+ - (.*)$/);
    if (!m) continue;
    let message = '';
    for (let j = i + 1; j < lines.length && j < i + 40; j += 1) {
      if (/^\s*(?:not ok|ok) \d+ - /.test(lines[j]) || /^\s*# Subtest:/.test(lines[j])) break;
      const e = lines[j].match(/^\s*error: (.*)$/);
      if (e) {
        if (e[1] === '|-' || e[1] === '|') {
          // a block: its indented lines, blank ones dropped, up to the next key at the error's own indent
          const ind = lines[j].match(/^\s*/)[0].length; const parts = [];
          for (let k = j + 1; k < lines.length && parts.length < 6; k += 1) {
            if (lines[k].trim() && lines[k].match(/^\s*/)[0].length <= ind) break;
            if (lines[k].trim()) parts.push(lines[k].trim());
          }
          message = parts.join(' ');
        } else message = e[1].replace(/^'(.*)'$/, '$1');
        break;
      }
    }
    if (/^\d+ subtests? failed$/.test(message)) continue; // the parent of a failing subtest adds nothing
    failing.push({ name: m[1].slice(0, LIMITS.MESSAGE_CHARS), message: message.slice(0, LIMITS.MESSAGE_CHARS) });
  }
  return { passed: num('pass'), failed: num('fail'), failing };
}

/** The output the caller sees: local paths replaced, only printable ASCII, at most OUTPUT_CHARS (the tail, which holds the summary). */
export function trimOutput(text, tree) {
  let s = String(text ?? '');
  if (tree) s = s.split(tree).join('<tree>');
  s = s.replace(/(?:\/home|\/root|\/var\/lib|\/etc|\/opt|\/run)\/[^\s"'`),;]*/g, '<path>').replace(/[^\x09\x0a\x20-\x7e]/g, '?');
  return s.length > LIMITS.OUTPUT_CHARS ? `...${s.slice(-(LIMITS.OUTPUT_CHARS - 3))}` : s;
}

/** Lay the files over the tree. A path whose parent is not a plain directory inside the tree, or that is a link, is replaced or refused. */
function writeFiles(tree, files) {
  const real = realpathSync(tree);
  for (const [p, content] of Object.entries(files)) {
    const abs = join(real, p);
    mkdirSync(dirname(abs), { recursive: true });
    const parent = realpathSync(dirname(abs));
    if (parent !== real && !parent.startsWith(`${real}/`)) throw Object.assign(new Error('a file path leaves the tree'), { code: 'bad_path' });
    try { if (lstatSync(abs).isSymbolicLink() || !lstatSync(abs).isFile()) rmSync(abs, { recursive: true, force: true }); } catch { /* not there */ }
    writeFileSync(abs, content, { mode: 0o600 });
  }
}

/** Run one checked request. deps: { mirror, nodeModules, node, tmpRoot, timeoutMs, git, tar } (paths and limits; the tests pass their own). */
export function runRequest(req, { mirror = process.env.AGENT_TEST_MIRROR || '/var/lib/agent-task/main.git', nodeModules = process.env.AGENT_TEST_NODE_MODULES || '/opt/agent-core-current/node_modules', node = process.execPath, tmpRoot = tmpdir(), timeoutMs = LIMITS.TIMEOUT_MS, git = '/usr/bin/git', tar = '/usr/bin/tar' } = {}) {
  const started = Date.now();
  const tree = mkdtempSync(join(tmpRoot, 'tree-'));
  const done = (out) => { try { rmSync(tree, { recursive: true, force: true }); } catch { /* the private /tmp goes away anyway */ } return out; };
  try {
    if (req.base_sha) {
      const a = spawnSync(git, ['-c', 'safe.directory=*', '--git-dir', mirror, 'archive', '--format=tar', req.base_sha], { maxBuffer: LIMITS.ARCHIVE_BYTES, timeout: 30_000 });
      if (a.status !== 0 || !a.stdout?.length) return Promise.resolve(done({ error: 'base_unknown', message: 'the base commit is not in the mirror' }));
      const x = spawnSync(tar, ['-x', '-C', tree], { input: a.stdout, timeout: 30_000 });
      if (x.status !== 0) return Promise.resolve(done({ error: 'internal', message: 'the base commit could not be unpacked' }));
    }
    writeFiles(tree, req.files);
    if (nodeModules && existsSync(nodeModules) && !existsSync(join(tree, 'node_modules'))) symlinkSync(nodeModules, join(tree, 'node_modules'));
  } catch (e) {
    return Promise.resolve(done({ error: e?.code === 'bad_path' ? 'bad_path' : 'internal', message: e?.code === 'bad_path' ? 'a file path leaves the tree' : 'the tree could not be built' }));
  }
  return new Promise((resolve) => {
    let out = ''; let timedOut = false;
    const child = spawn(node, ['--test', '--test-reporter=tap', req.path], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: tree, TMPDIR: tree, NODE_ENV: 'test' } });
    const add = (b) => { if (out.length < 4 * 1024 * 1024) out += b.toString('utf8'); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(done({ error: 'internal', message: 'node could not be started' })); });
    child.on('close', () => {
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is gone */ }
      const t = parseTap(out);
      const passed = t.passed ?? 0; const failed = timedOut ? Math.max(t.failed ?? 0, 1) : (t.failed ?? (t.passed === null ? 1 : 0));
      resolve(done({ ok: !timedOut && failed === 0 && passed >= 1, passed, failed, timeout: timedOut, failing: t.failing, output: trimOutput(out, tree), ms: Date.now() - started }));
    });
  });
}

/** Read one request line from the connection (at most REQUEST_BYTES), answer one result line, exit. */
async function main() {
  const reply = (o) => process.stdout.write(`${JSON.stringify(o)}\n`, () => process.exit(0));
  let buf = Buffer.alloc(0);
  const line = await new Promise((resolve) => {
    const idle = setTimeout(() => resolve(null), 10_000);
    process.stdin.on('data', (b) => {
      buf = Buffer.concat([buf, b]);
      const nl = buf.indexOf(10);
      if (nl >= 0) { clearTimeout(idle); resolve(buf.subarray(0, nl).toString('utf8')); }
      else if (buf.length > LIMITS.REQUEST_BYTES) { clearTimeout(idle); resolve(false); }
    });
    process.stdin.on('end', () => { clearTimeout(idle); resolve(buf.length ? buf.toString('utf8') : null); });
  });
  if (line === false) return reply({ error: 'request_too_large', message: `the request is over ${LIMITS.REQUEST_BYTES} bytes` });
  if (line === null) return reply({ error: 'bad_request', message: 'no request line' });
  let r; try { r = JSON.parse(line); } catch { return reply({ error: 'bad_request', message: 'the request is not JSON' }); }
  const v = validateRequest(r);
  if (!v.ok) return reply({ error: v.code, message: v.message });
  reply(await runRequest(v.req));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
