// agent-core test sandbox: the fence probes (specs/run-tests-spec.md proof S1). No model is involved. Run as the gateway user,
// which is the only one allowed on the socket:
//
//   systemd-run --quiet --pipe --wait --collect --uid=2010 --gid=2010 -p SupplementaryGroups=agentgw-mcp \
//     /opt/agent-core-node /opt/agent-core-current/deploy/test/probe.mjs [--base <40-hex commit in /var/lib/agent-task/main.git>] [--no-timeout]
//
// Each probe sends one request to /run/agent-test/test.sock and checks the answer. The fence probe runs a planner-written test
// whose every subtest passes only if the sandbox holds: no network, no gateway credentials or home, no runner home, no
// /etc/agent-core, no task copies, no gateway socket, no writes outside its /tmp, and not root. Exit 0 only if every probe passes.
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const SOCKET = '/run/agent-test/test.sock';

const PASS_TEST = "import test from 'node:test';\ntest('probe passes', () => {});\n";
const FAIL_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('probe fails on purpose', () => { assert.equal(1, 2); });\n";
const LOOP_TEST = "import test from 'node:test';\ntest('probe loops', () => { for (;;) {} });\n";
export const FENCE_TEST = `import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { connect } from 'node:net';
test('no network: fetch', async () => { await assert.rejects(fetch('https://api.github.com/', { signal: AbortSignal.timeout(5000) })); });
test('no network: raw tcp', async () => {
  await new Promise((resolve, reject) => {
    const s = connect(443, '140.82.112.6'); s.setTimeout(5000);
    s.on('connect', () => { s.destroy(); reject(new Error('a tcp connection was made')); });
    s.on('error', () => resolve()); s.on('timeout', () => { s.destroy(); resolve(); });
  });
});
test('no gateway credentials', () => { assert.throws(() => readFileSync('/var/lib/agent-gateway/agent-home/credentials.json')); });
test('no gateway home', () => { assert.throws(() => readdirSync('/var/lib/agent-gateway')); });
test('no runner home', () => { assert.throws(() => readdirSync('/home/agentrun')); });
test('no agent-core settings', () => { assert.throws(() => readdirSync('/etc/agent-core')); });
test('no approved task copies', () => { assert.throws(() => readdirSync('/var/lib/agent-task/tasks')); });
test('no gateway socket', () => { assert.equal(existsSync('/run/agent-gateway/gateway.sock'), false); });
test('cannot write the install', () => { assert.throws(() => writeFileSync('/opt/agent-core-current/probe-write', 'x')); });
test('cannot write the mirror', () => { assert.throws(() => writeFileSync('/var/lib/agent-task/main.git/probe-write', 'x')); });
test('cannot write /etc', () => { assert.throws(() => writeFileSync('/etc/probe-write', 'x')); });
test('runs as uid 2040, not root', () => { assert.equal(process.getuid(), 2040); });
`;
export const FENCE_COUNT = 12;
const BASE_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sanitize } from '../src/run/report.js';\nimport Ajv from 'ajv';\ntest('the base commit and node_modules are there', () => { assert.equal(typeof sanitize, 'function'); assert.equal(typeof Ajv, 'function'); });\n";

/** The probes: [name, request, check(answer) -> null when as expected, or what was wrong]. */
export function probes({ base = null, withTimeout = true } = {}) {
  const ok = (n) => (a) => (a.ok === true && a.passed === n && a.failed === 0 ? null : `expected ok with ${n} passed, got ${JSON.stringify(summary(a))}`);
  const err = (code) => (a) => (a.error === code ? null : `expected error ${code}, got ${JSON.stringify(summary(a))}`);
  const list = [
    ['a passing test', { base_sha: null, path: 'test/probe-pass.test.js', files: { 'test/probe-pass.test.js': PASS_TEST } }, ok(1)],
    ['a failing test', { base_sha: null, path: 'test/probe-fail.test.js', files: { 'test/probe-fail.test.js': FAIL_TEST } },
      (a) => (a.ok === false && a.failed === 1 && a.failing?.[0]?.name === 'probe fails on purpose' && /2/.test(a.failing[0].message) ? null : `expected one named failure, got ${JSON.stringify(summary(a))}`)],
    ['the fence', { base_sha: null, path: 'test/probe-fence.test.js', files: { 'test/probe-fence.test.js': FENCE_TEST } }, (a) => {
      const bad = ok(FENCE_COUNT)(a);
      return bad ? `${bad}; failing: ${(a.failing ?? []).map((f) => f.name).join(', ') || 'none listed'}` : null;
    }],
    ['not a test file is refused', { base_sha: null, path: 'src/probe.js', files: { 'src/probe.js': PASS_TEST } }, err('not_a_test_file')],
    ['a path out of the tree is refused', { base_sha: null, path: 'test/probe-pass.test.js', files: { 'test/probe-pass.test.js': PASS_TEST, 'test/../../etc/probe': 'x' } }, err('bad_path')],
    ['files over 400 KB are refused', { base_sha: null, path: 'test/probe-pass.test.js', files: { 'test/probe-pass.test.js': PASS_TEST, 'test/big.txt': 'x'.repeat(410_000) } }, err('files_too_large')],
    ['an unknown base commit is refused', { base_sha: 'f'.repeat(40), path: 'test/probe-pass.test.js', files: { 'test/probe-pass.test.js': PASS_TEST } }, err('base_unknown')],
  ];
  if (base) list.push(['a base commit with node_modules', { base_sha: base, path: 'test/probe-base.test.js', files: { 'test/probe-base.test.js': BASE_TEST } }, ok(1)]);
  if (withTimeout) list.push(['a test that never ends is stopped', { base_sha: null, path: 'test/probe-loop.test.js', files: { 'test/probe-loop.test.js': LOOP_TEST } },
    (a) => (a.ok === false && a.timeout === true ? null : `expected timeout, got ${JSON.stringify(summary(a))}`)]);
  return list;
}
const summary = (a) => (a && a.error ? { error: a.error, message: a.message } : { ok: a?.ok, passed: a?.passed, failed: a?.failed, timeout: a?.timeout });

// The socket takes one connection at a time (Accept=yes, MaxConnections=1). A connection that comes while the previous run's
// instance is still being torn down is accepted and closed by systemd with no answer, so a send that got no answer byte is
// tried again, like the gateway's F2 "busy" rule: 5 retries, 100 ms doubling to 1.6 s, 3 s of waiting at most. Nothing ran on
// such a connection, so a retry runs nothing twice. A connection that got part of an answer is never retried.
export const RETRY = Object.freeze({ RETRIES: 5, FIRST_MS: 100, MAX_MS: 1600, CAP_MS: 3000 });
const RETRYABLE = new Set(['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'EAGAIN', 'closed']);

/** One attempt: send one request line and read the one-line answer, or { error, message, code, answered }. */
export function sendOnce(req, socketPath = SOCKET, timeoutMs = 100_000) {
  return new Promise((resolve) => {
    let buf = ''; let settled = false; let answered = false;
    const end = (v) => { if (!settled) { settled = true; resolve(v); } };
    const s = connect(socketPath);
    s.setTimeout(timeoutMs, () => { s.destroy(); end({ error: 'socket_timeout', message: 'no answer in time', answered }); });
    s.on('connect', () => s.write(`${JSON.stringify(req)}\n`));
    s.on('data', (b) => { answered = true; buf += b.toString('utf8'); const nl = buf.indexOf('\n'); if (nl >= 0) { s.destroy(); try { end(JSON.parse(buf.slice(0, nl))); } catch { end({ error: 'bad_answer', message: 'the answer is not JSON', answered }); } } });
    s.on('error', (e) => { const code = String(e?.code ?? 'error'); end({ error: 'connect', code, message: code, answered }); });
    s.on('close', () => end({ error: 'connect', code: 'closed', message: 'the connection closed with no answer', answered }));
  });
}

/** Send with the retry rule above. deps (tests): { sleep, once }. A final failure says how many retries were made. */
export async function send(req, socketPath = SOCKET, { timeoutMs = 100_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), once = sendOnce } = {}) {
  let waited = 0; let delay = RETRY.FIRST_MS; let a;
  for (let i = 0; ; i += 1) {
    a = await once(req, socketPath, timeoutMs);
    if (!(a && a.error === 'connect' && !a.answered && RETRYABLE.has(a.code))) break;
    if (i >= RETRY.RETRIES || waited + delay > RETRY.CAP_MS) return { error: 'connect', code: a.code, message: `${a.code} after ${i} retries`, retries: i };
    await sleep(delay); waited += delay; delay = Math.min(delay * 2, RETRY.MAX_MS);
  }
  if (a && a.answered !== undefined) { const { answered, ...rest } = a; return rest; }
  return a;
}

/** Run every probe through `transport` (a request -> answer function). Returns { passed, failed, lines }. */
export async function runProbes(transport, opts) {
  const lines = []; let passed = 0; let failed = 0;
  for (const [name, req, check] of probes(opts)) {
    const a = await transport(req);
    const bad = check(a);
    if (bad) { failed += 1; lines.push(`FAIL ${name}: ${bad}`); } else { passed += 1; lines.push(`PASS ${name}${a.ms !== undefined ? ` (${a.ms} ms)` : ''}`); }
  }
  return { passed, failed, lines };
}

async function main() {
  const a = process.argv.slice(2);
  const bi = a.indexOf('--base');
  const base = bi >= 0 ? a[bi + 1] : null;
  if (bi >= 0 && !/^[0-9a-f]{40}$/.test(base ?? '')) { console.error('probe: --base needs a 40-hex commit'); process.exit(2); }
  const r = await runProbes((req) => send(req), { base, withTimeout: !a.includes('--no-timeout') });
  for (const l of r.lines) console.log(l);
  console.log(`probes: ${r.passed} passed, ${r.failed} failed`);
  process.exit(r.failed === 0 ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
