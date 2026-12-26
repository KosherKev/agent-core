import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, realpathSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { validateRequest, parseTap, trimOutput, runRequest, safePath, LIMITS, TEST_PATH } from '../deploy/test/test-runner.mjs';
import { probes, runProbes, FENCE_TEST, FENCE_COUNT, send, sendOnce, RETRY } from '../deploy/test/probe.mjs';
import { createServer } from 'node:net';

// The run_tests sandbox, PR 1 (specs/run-tests-spec.md R1-R4, proof S0-S1): the per-connection runner, its units, the install
// script and the fence probes. The fence itself (no network, no gateway or runner paths) is systemd's, so it is proved on the VM by
// probe.mjs; here the runner's own checks, the tree it builds, the timeout and the unit directives are checked. Locked.
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = join(repo, 'deploy', 'test', 'test-runner.mjs');
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-')));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
const PASS = "import test from 'node:test';\ntest('passes', () => {});\n";
const FAIL = "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => { assert.equal(1, 2); });\n";
const deps = (extra = {}) => ({ mirror: join(tmp, 'none.git'), nodeModules: join(repo, 'node_modules'), tmpRoot: tmp, timeoutMs: 20_000, ...extra });
const req = (files, path = Object.keys(files)[0], base_sha = null) => ({ base_sha, path, files });

test('validateRequest: shape, test-file path, plain paths, sizes', () => {
  assert.equal(validateRequest(req({ 'test/a.test.js': PASS })).ok, true);
  assert.equal(validateRequest(req({ 'test/sub/a.test.mjs': PASS })).ok, true);
  const code = (r) => validateRequest(r).code;
  assert.equal(code(null), 'bad_request');
  assert.equal(code({ ...req({ 'test/a.test.js': PASS }), extra: 1 }), 'bad_request');
  assert.equal(code(req({ 'test/a.test.js': PASS }, 'test/a.test.js', 'abc')), 'bad_request');
  for (const p of ['src/a.js', 'test/a.js', '../test/a.test.js', 'test/../a.test.js', '/test/a.test.js', 'test//a.test.js', 'test/a.test.js --inspect']) assert.equal(code(req({ 'test/a.test.js': PASS }, p)), 'not_a_test_file', p);
  for (const f of ['test/../../etc/x', '.git/config', 'node_modules/x.js', 'a/./b', '/etc/x', 'a b']) assert.equal(code(req({ 'test/a.test.js': PASS, [f]: 'x' }, 'test/a.test.js')), 'bad_path', f);
  assert.equal(code(req({ 'test/a.test.js': PASS, 'test/big.txt': 'x'.repeat(LIMITS.FILES_BYTES) }, 'test/a.test.js')), 'files_too_large');
  assert.equal(code(req({ 'test/a.test.js': 5 })), 'bad_request');
  assert.equal(code(req({ 'test/b.test.js': PASS }, 'test/a.test.js')), 'bad_request', 'no base: the test must be sent');
  assert.equal(code({ base_sha: null, path: 'test/a.test.js', files: {} }), 'bad_request');
  assert.ok(TEST_PATH.test('test/mcp-run-history.test.js') && safePath('mcp-servers/run-history/server.mjs'));
});

test('parseTap: counts, failing names and messages, a failing parent left out', () => {
  const tap = ['TAP version 13', '# Subtest: one', 'ok 1 - one', '# Subtest: two', 'not ok 2 - two', '  ---', "  error: '1 == 2'", '  ...', '# Subtest: grp', '    # Subtest: inner', '    not ok 1 - inner', '      ---', '      error: |-', '        multi', '', '        line', '      code: x', '      ...', 'not ok 3 - grp', '  ---', "  error: '1 subtest failed'", '  ...', '# pass 1', '# fail 3'].join('\n');
  assert.deepEqual(parseTap(tap), { passed: 1, failed: 3, failing: [{ name: 'two', message: '1 == 2' }, { name: 'inner', message: 'multi line' }] });
  assert.deepEqual(parseTap('garbage'), { passed: null, failed: null, failing: [] });
});

test('trimOutput: the tree and host paths are replaced, non-ASCII dropped, the tail kept', () => {
  const s = trimOutput('at /tmp/tree-x/test/a.test.js:1 and /var/lib/agent-gateway/agent-home/credentials.json and /home/agentrun/x é', '/tmp/tree-x');
  assert.ok(s.includes('<tree>/test/a.test.js') && !s.includes('/var/lib') && !s.includes('/home/') && !s.includes('é'));
  const long = trimOutput('a'.repeat(20_000) + 'END');
  assert.ok(long.length <= LIMITS.OUTPUT_CHARS && long.endsWith('END'));
});

test('runRequest: a passing and a failing test, the tree removed afterwards', async () => {
  const p = await runRequest(req({ 'test/a.test.js': PASS }), deps());
  assert.equal(p.ok, true); assert.equal(p.passed, 1); assert.equal(p.failed, 0); assert.equal(p.timeout, false);
  const f = await runRequest(req({ 'test/b.test.js': FAIL }), deps());
  assert.equal(f.ok, false); assert.equal(f.failed, 1); assert.equal(f.failing.length, 1); assert.equal(f.failing[0].name, 'fails'); assert.match(f.failing[0].message, /1 !== 2/);
  assert.ok(!f.output.includes(tmp), 'no local path in the output');
  assert.deepEqual(spawnSync('find', [tmp, '-maxdepth', '1', '-name', 'tree-*'], { encoding: 'utf8' }).stdout, '', 'no tree left behind');
});

test('runRequest: a test that never ends is killed at the timeout', async () => {
  const t0 = Date.now();
  const r = await runRequest(req({ 'test/loop.test.js': "import test from 'node:test';\ntest('loop', () => { for (;;) {} });\n" }), deps({ timeoutMs: 1500 }));
  assert.equal(r.ok, false); assert.equal(r.timeout, true); assert.ok(r.failed >= 1);
  assert.ok(Date.now() - t0 < 15_000);
});

test('runRequest: a base commit from the mirror, files laid over it, node_modules linked; unknown base refused; a linked folder in the base is not written through', async () => {
  const work = join(tmp, 'work'); const mirror = join(tmp, 'mirror.git'); const outside = join(tmp, 'outside');
  mkdirSync(join(work, 'lib'), { recursive: true }); mkdirSync(outside);
  writeFileSync(join(work, 'lib', 'x.mjs'), 'export const x = 41;\n');
  symlinkSync(outside, join(work, 'escape'));
  const g = (...a) => { const r = spawnSync('git', a, { cwd: work, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  const sha = g('rev-parse', 'HEAD');
  assert.equal(spawnSync('git', ['clone', '-q', '--bare', work, mirror]).status, 0);
  const T = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { x } from '../lib/x.mjs';\nimport Ajv from 'ajv';\ntest('base', () => { assert.equal(x, 42); assert.equal(typeof Ajv, 'function'); });\n";
  const r = await runRequest(req({ 'test/base.test.js': T, 'lib/x.mjs': 'export const x = 42;\n' }, 'test/base.test.js', sha), deps({ mirror }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(await runRequest(req({ 'test/base.test.js': T }, 'test/base.test.js', 'f'.repeat(40)), deps({ mirror })), { error: 'base_unknown', message: 'the base commit is not in the mirror' });
  const e = await runRequest(req({ 'test/a.test.js': PASS, 'escape/planted.txt': 'x' }, 'test/a.test.js', sha), deps({ mirror }));
  assert.equal(e.error, 'bad_path'); assert.ok(!existsSync(join(outside, 'planted.txt')));
});

test('the runner over its stdin and stdout, as systemd gives it the connection: one line in, one line out', async () => {
  const ask = (line) => new Promise((resolve) => {
    const c = spawn(process.execPath, [RUNNER], { env: { PATH: process.env.PATH, AGENT_TEST_NODE_MODULES: join(repo, 'node_modules'), AGENT_TEST_MIRROR: join(tmp, 'none.git'), TMPDIR: tmp } });
    let out = ''; c.stdout.on('data', (b) => { out += b; }); c.on('close', () => resolve(JSON.parse(out.trim())));
    c.stdin.end(line);
  });
  assert.equal((await ask(`${JSON.stringify(req({ 'test/a.test.js': PASS }))}\n`)).ok, true);
  assert.equal((await ask('not json\n')).error, 'bad_request');
  assert.equal((await ask(`${JSON.stringify(req({ 'test/a.test.js': PASS }, 'src/a.js'))}\n`)).error, 'not_a_test_file');
  assert.equal((await ask('x'.repeat(LIMITS.REQUEST_BYTES + 10))).error, 'request_too_large');
});

test('probes: the refusals, a pass and a failure are judged right through the runner; the fence test has its 12 subtests', async () => {
  const transport = async (r) => { const v = validateRequest(r); return v.ok ? runRequest(v.req, deps()) : { error: v.code, message: v.message }; };
  const list = probes({ withTimeout: false }).filter(([n]) => n !== 'the fence');
  for (const [name, r, check] of list) assert.equal(check(await transport(r)), null, name);
  assert.equal((FENCE_TEST.match(/^test\('/gm) ?? []).length, FENCE_COUNT);
  assert.ok(probes({ base: 'a'.repeat(40) }).some(([n]) => n === 'a base commit with node_modules'));
  assert.ok(probes().some(([n]) => n === 'a test that never ends is stopped'));
  const r = await runProbes(async () => ({ error: 'connect', message: 'ENOENT' }), { withTimeout: false });
  assert.equal(r.passed, 0); assert.ok(r.lines.every((l) => l.startsWith('FAIL ')));
});

test('units and install script: the fence directives, one connection at a time, the gateway group only, uid 2040 with its egress check', () => {
  const svc = readFileSync(join(repo, 'deploy', 'test', 'agent-test@.service'), 'utf8');
  for (const d of ['User=agenttest', 'Group=agenttest', 'StandardInput=socket', 'StandardOutput=socket', 'PrivateNetwork=yes', 'RestrictAddressFamilies=AF_UNIX', 'ProtectSystem=strict', 'ProtectHome=yes', 'NoNewPrivileges=yes',
    'TemporaryFileSystem=/run:ro', 'PrivateIPC=yes', 'MemoryMax=512M', 'TasksMax=64', 'RuntimeMaxSec=90', 'Requires=agent-mcp-egress@2040.service', 'CapabilityBoundingSet=', 'SystemCallFilter=@system-service',
    'ExecStart=/opt/agent-core-node /opt/agent-core-current/deploy/test/test-runner.mjs']) assert.ok(svc.split('\n').includes(d), d);
  const inacc = svc.split('\n').find((l) => l.startsWith('InaccessiblePaths='));
  for (const p of ['/var/lib/agent-gateway', '/etc/agent-core', '/var/lib/agent-task/tasks']) assert.ok(inacc.includes(`-${p}`), p);
  assert.ok(!/^ReadWritePaths=/m.test(svc), 'nothing writable outside the temporary file systems');
  const sock = readFileSync(join(repo, 'deploy', 'test', 'agent-test.socket'), 'utf8');
  for (const d of ['ListenStream=/run/agent-test/test.sock', 'SocketUser=root', 'SocketGroup=agentgw-mcp', 'SocketMode=0660', 'Accept=yes', 'MaxConnections=1']) assert.ok(sock.split('\n').includes(d), d);
  assert.match(readFileSync(join(repo, 'deploy', 'test', 'agent-test.tmpfiles.conf'), 'utf8'), /^d \/run\/agent-test 0750 root agentgw-mcp -$/m);
  const sh = join(repo, 'deploy', 'test', 'install-test-service.sh');
  assert.equal(spawnSync('bash', ['-n', sh]).status, 0);
  const s = readFileSync(sh, 'utf8');
  for (const x of ['egress-on "$U"', 'U=2040', 'groupadd -g $U $NAME', 'agentgw-mcp', 'systemctl restart agent-test.socket']) assert.ok(s.includes(x), x);
  assert.ok(!/agent-home|credentials/.test(s), 'the install never touches the gateway home');
});

test('send: a connection systemd closes with no answer (one run at a time) is retried like F2; a partial answer is not; the error code is kept', async () => {
  const sockPath = join(tmp, 'probe.sock'); let n = 0;
  const srv = createServer((c) => { n += 1; if (n <= 2) { c.destroy(); return; } c.on('data', () => c.end(`${JSON.stringify({ ok: true, passed: 1, failed: 0 })}\n`)); });
  await new Promise((r) => srv.listen(sockPath, r));
  try {
    const slept = [];
    const a = await send({ x: 1 }, sockPath, { sleep: async (ms) => { slept.push(ms); } });
    assert.equal(a.ok, true); assert.equal(n, 3); assert.deepEqual(slept, [100, 200]);
  } finally { await new Promise((r) => srv.close(r)); }
  // always refused: stops within the 3 s cap and says why
  const slept = [];
  const b = await send({ x: 1 }, join(tmp, 'none.sock'), { sleep: async (ms) => { slept.push(ms); } });
  assert.equal(b.error, 'connect'); assert.match(b.code, /ENOENT|ECONNREFUSED/);
  assert.equal(b.retries, undefined, 'a missing socket (ENOENT) is not a busy socket: no retry');
  const c = await send({ x: 1 }, 'x', { sleep: async (ms) => { slept.length = 0; }, once: async () => ({ error: 'connect', code: 'ECONNRESET', message: 'ECONNRESET', answered: false }) });
  assert.equal(c.error, 'connect'); assert.ok(c.retries >= 1 && c.retries <= RETRY.RETRIES); assert.match(c.message, /ECONNRESET after \d+ retries/);
  let calls = 0;
  const d = await send({ x: 1 }, 'x', { sleep: async () => {}, once: async () => { calls += 1; return { error: 'connect', code: 'ECONNRESET', message: 'x', answered: true }; } });
  assert.equal(calls, 1, 'part of an answer came: never retried'); assert.equal(d.answered, undefined);
  assert.equal(typeof sendOnce, 'function');
});
