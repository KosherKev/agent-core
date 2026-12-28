import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBuilder, systemPrompt, testsPushBack, testResultText, repeatFailureNudge, REPEAT_FAILS, RUN_TESTS_MAX_CALLS, HAND_MERGE_MAX_TOKENS, TOOL_NAMES } from '../src/run/builder.js';
import { runTask, EXIT, scopedFiles, TEST_FILES_LIMITS } from '../src/run/loop.js';
import { makeTask } from '../src/run/task.js';
import { makeEnv, startFakeGateway, toolReply, finalReply, baseDeps, git } from './run-fake-gateway.test.js';

// run_tests part 2 (specs/run-tests-spec.md R3-R5, R7): the builder's run_tests tool, its push-back, and the run loop's side.
const T = 'test/thing.test.js';
const writeTest = (content = "import { test } from 'node:test';\ntest('a', () => {});\n") => toolReply({ tool: 'write_file', path: T, content });
const runT = (path = T) => toolReply({ tool: 'run_tests', path });
const PASS = { ok: true, result: { ok: true, passed: 1, failed: 0, timeout: false, failing: [], output: '' } };
const FAIL = { ok: true, result: { ok: false, passed: 0, failed: 1, timeout: false, failing: [{ name: 'a', message: 'expected 1' }], output: 'not ok 1 - a' } };

function world({ scope = ['src/thing/', T], replies, tests = () => PASS, runTests } = {}) {
  const w = mkdtempSync(join(tmpdir(), 'rtt-')); mkdirSync(join(w, 'src', 'thing'), { recursive: true }); mkdirSync(join(w, 'test'));
  writeFileSync(join(w, 'src', 'thing', 'a.js'), 'export const a = 1;\n');
  const task = { kind: 'scoped', scope, target: null, goal: 'Add a test for a.', grant: { budget: { max_tool_calls: 30 } }, capabilities: [] };
  const seen = []; const ran = []; const attempts = [];
  const list = [...replies];
  const go = () => runBuilder({
    workdir: w, task, config: { max_steps: 30, scratch_dir: 'docs/agent-scratch' },
    model: async (m) => { seen.push(m.map((x) => ({ ...x }))); return { ok: true, ...(list.shift() ?? finalReply()) }; },
    runTests: runTests === null ? null : (runTests ?? (async (p) => { ran.push(p); return tests(p, ran.length); })),
    rec: { attempt: (what, outcome, why) => attempts.push({ what, outcome, why }), issue() {} },
  });
  return { w, go, seen, ran, attempts, last: () => seen.at(-1).at(-1).content };
}

test('run_tests is a tool name, and the prompt offers it only to a scoped run whose paths reach test/ when a test client is given', async () => {
  assert.ok(TOOL_NAMES.includes('run_tests'));
  assert.match(systemPrompt(null, [], ['src/', 'test/'], { runTests: true }), /"tool":"run_tests"/);
  assert.doesNotMatch(systemPrompt(null, [], ['src/', 'test/']), /run_tests/);
  const a = world({ replies: [finalReply()] }); await a.go();
  assert.match(a.seen[0][0].content, /"tool":"run_tests"/);
  const b = world({ scope: ['src/thing/'], replies: [finalReply()] }); await b.go();
  assert.doesNotMatch(b.seen[0][0].content, /run_tests/, 'no test path in scope, no tool');
  const c = world({ runTests: null, replies: [finalReply()] }); await c.go();
  assert.doesNotMatch(c.seen[0][0].content, /run_tests/, 'no test client, no tool');
});

test('R5: a run that wrote a test and finishes without running it is pushed back once; a second finish ends it tests_failed with the file named', async () => {
  const x = world({ replies: [writeTest(), finalReply(), finalReply()] });
  const r = await x.go();
  assert.equal(r.status, 'tests_failed'); assert.equal(r.detail, `tests_failed_locally: ${T}`);
  assert.ok(x.seen.some((m) => m.at(-1).content === testsPushBack([T])), 'the push-back named the file');
  assert.equal(x.ran.length, 0);
  assert.deepEqual(r.tests, { calls: 0, written: [T], runs: [] });
});

test('R5: a failing run, a fix, a passing run, then a finish completes; the model saw the failing test and its message', async () => {
  const x = world({ replies: [writeTest(), runT(), toolReply({ tool: 'replace_in_file', path: T, old: '{});', new: '{}); // fixed' }), runT(), finalReply()], tests: (_p, n) => (n === 1 ? FAIL : PASS) });
  const r = await x.go();
  assert.equal(r.status, 'completed', r.detail);
  assert.ok(x.seen.some((m) => /run_tests test\/thing\.test\.js: passed 0, failed 1\nfailing:\n- a: expected 1\noutput \(the end of it\):\nnot ok 1 - a/.test(m.at(-1).content)));
  assert.deepEqual(r.tests.runs.map((t) => t.ok), [false, true]); assert.equal(r.tests.calls, 2);
});

test('R5: a change after the last pass makes the pass stale; the finish is pushed back until the test runs again', async () => {
  const x = world({ replies: [writeTest(), runT(), toolReply({ tool: 'replace_in_file', path: 'src/thing/a.js', old: '1', new: '2' }), finalReply(), runT(), finalReply()] });
  const r = await x.go();
  assert.equal(r.status, 'completed', r.detail);
  assert.equal(x.ran.length, 2, 'the push-back made it run again');
});

test('a test that passed and was not changed again finishes with no push-back; a run that wrote no test is not asked to run one', async () => {
  const x = world({ replies: [writeTest(), runT(), finalReply()] });
  assert.equal((await x.go()).status, 'completed');
  assert.ok(!x.seen.some((m) => /NOT DONE: run_tests/.test(m.at(-1).content)));
  const y = world({ replies: [toolReply({ tool: 'replace_in_file', path: 'src/thing/a.js', old: '1', new: '2' }), finalReply()] });
  assert.equal((await y.go()).status, 'completed');
  assert.equal(y.ran.length, 0);
});

test('run_tests refuses a path that is not a test file in scope, or not written yet, as a tool error; nothing is sent', async () => {
  for (const [path, why] of [['src/thing/a.js', /one test file under test\//], ['test/other.test.js', /inside your paths/], ['test/../test/thing.test.js', /does not exist yet/]]) {
    const x = world({ replies: [runT(path), finalReply()] });
    const r = await x.go();
    assert.equal(r.status, 'failed', 'finished without a change, as before');
    assert.match(x.seen[1].at(-1).content, why, path);
    assert.equal(x.ran.length, 0);
  }
  const off = world({ scope: ['src/thing/'], replies: [runT(), finalReply()] }); await off.go();
  assert.match(off.seen[1].at(-1).content, /not available in this run/);
});

test(`run_tests stops at ${RUN_TESTS_MAX_CALLS} runs a build; the 7th is a tool error and never sent`, async () => {
  const x = world({ replies: [writeTest(), ...Array.from({ length: RUN_TESTS_MAX_CALLS + 1 }, () => runT()), finalReply()], tests: () => FAIL });
  const r = await x.go();
  assert.equal(x.ran.length, RUN_TESTS_MAX_CALLS);
  assert.ok(x.seen.some((m) => /used its 6 test runs/.test(m.at(-1).content)));
  assert.equal(r.status, 'tests_failed', 'the test never passed; push-back then stop');
});

test('a sandbox that cannot be reached is an error to the model and lifts the push-back (CI decides); a lost run or used-up grant ends the build', async () => {
  const x = world({ replies: [writeTest(), runT(), finalReply()], tests: () => ({ ok: false, kind: 'error', code: 'tests_unavailable', message: 'the test sandbox could not be reached' }) });
  const r = await x.go();
  assert.equal(r.status, 'completed'); assert.equal(r.tests.unavailable, true);
  assert.match(x.seen[2].at(-1).content, /ERROR: tests_unavailable/);
  const y = world({ replies: [writeTest(), runT()], tests: () => ({ ok: false, kind: 'lost', code: 'run_not_open', message: 'no' }) });
  assert.equal((await y.go()).status, 'lost');
  const z = world({ replies: [writeTest(), runT()], tests: () => ({ ok: false, kind: 'grant_limit', code: 'grant_expired', message: 'no' }) });
  assert.equal((await z.go()).status, 'grant_limit');
  const q = world({ replies: [writeTest(), runT(), finalReply(), finalReply()], tests: () => ({ ok: false, kind: 'error', code: 'outside_scope', message: 'x' }) });
  assert.equal((await q.go()).status, 'tests_failed', 'a plain refusal does not lift the push-back');
});

// ---------- the push-back fix (N7 rerun: the one test push-back was spent on "ready to run tests" before the first test run) ----------
const prose = (t) => finalReply(t);
test('the n7-r1 path now completes: plan prose, writes, "ready to run tests", a failing run, a prose diagnosis, a fix, a passing run, a finish', async () => {
  const x = world({ replies: [
    prose('Now that I have reviewed the files, I will create the server and its test.'),
    writeTest(),
    prose('All files are written. Ready to run tests and validate.'),
    runT(),
    prose('The failure comes from require in an ES module; I will switch it to an import.'),
    toolReply({ tool: 'replace_in_file', path: T, old: '{});', new: '{}); // fixed' }),
    runT(),
    finalReply('The test passes.'),
  ], tests: (_p, n) => (n === 1 ? FAIL : PASS) });
  const r = await x.go();
  assert.equal(r.status, 'completed', r.detail);
  assert.equal(x.ran.length, 2);
  const pbs = x.seen.map((m) => m.at(-1).content).filter((c) => c.startsWith('NOT DONE: run_tests'));
  assert.deepEqual(pbs, [testsPushBack([T], 6), testsPushBack([T], 5)], 'pushed back before the first run and after the failing one, with the runs left');
  assert.ok(x.attempts.some((a) => /pushed back \(5 test runs left\)/.test(a.why)));
});

test('two plain-text replies in a row with a test not passed end the run tests_failed, even with test runs left', async () => {
  const x = world({ replies: [writeTest(), runT(), prose('It fails because of X.'), prose('So the fix would be Y.')], tests: () => FAIL });
  const r = await x.go();
  assert.equal(r.status, 'tests_failed'); assert.equal(x.ran.length, 1);
});

test('with every test run used up, a finish on a failing test ends the run at once, with no push-back', async () => {
  const x = world({ replies: [writeTest(), ...Array.from({ length: RUN_TESTS_MAX_CALLS }, () => runT()), prose('Done.')], tests: () => FAIL });
  const r = await x.go();
  assert.equal(r.status, 'tests_failed'); assert.equal(x.ran.length, RUN_TESTS_MAX_CALLS);
  assert.ok(!x.seen.some((m) => m.at(-1).content.startsWith('NOT DONE: run_tests')), 'no push-back with no runs left');
});

test('the tests push-back is fixed text: the file, the runs left, and that the next reply must be a JSON tool object', () => {
  const t = testsPushBack([T], 1);
  assert.match(t, /^NOT DONE: run_tests has not passed on test\/thing\.test\.js since your last change\. You have 1 test run left\. Your next reply must be one JSON tool object/);
  assert.match(t, /A plain-text reply now ends the run with nothing pushed\./);
  assert.match(testsPushBack([T], 4), /You have 4 test runs left\./);
});

// ---------- the fail-twice nudge (N7 rerun 2: a wrong test kept failing while the model kept changing a correct server) ----------
const failWith = (...names) => ({ ok: true, result: { ok: false, passed: 3, failed: names.length, timeout: false, failing: names.map((n) => ({ name: n, message: 'expected X' })), output: 'not ok' } });
const edit = (n) => toolReply({ tool: 'replace_in_file', path: 'src/thing/a.js', old: `= ${n};`, new: `= ${n + 1};` });
test('the n7-r4 path: the same test fails twice, the second result tells the model to check it against the goal; it fixes the test and the build completes', async () => {
  const x = world({ replies: [writeTest(), runT(), edit(1), runT(), toolReply({ tool: 'replace_in_file', path: T, old: '{});', new: '{}); // fixed' }), runT(), finalReply('Fixed the test.')],
    tests: (_p, n) => (n <= 2 ? failWith('run_review trims a small record') : PASS) });
  const r = await x.go();
  assert.equal(r.status, 'completed', r.detail);
  const results = x.seen.map((m) => m.at(-1).content).filter((c) => /^TOOL RESULT[\s\S]*run_tests /.test(c));
  assert.equal(results.length, 3);
  assert.doesNotMatch(results[0], /CHECK THE TEST/, 'not on the first failure');
  assert.ok(results[1].includes(repeatFailureNudge(['run_review trims a small record'])), 'on the second');
  assert.ok(results[1].indexOf('CHECK THE TEST') < results[1].indexOf('NEXT:'), 'before the NEXT line');
  assert.doesNotMatch(results[2], /CHECK THE TEST/, 'not on a passing run');
  assert.equal(r.tests.nudges, 1);
  assert.ok(x.attempts.some((a) => /nudged to check 1 repeated failure\(s\) against the goal/.test(a.why)));
});

test('the nudge names only the tests that failed again, keeps naming them while they fail, and needs the same test file', async () => {
  const T2 = 'test/other.test.js';
  const x = world({ scope: ['src/thing/', 'test/'], replies: [writeTest(), toolReply({ tool: 'write_file', path: T2, content: "import { test } from 'node:test';\ntest('b', () => {});\n" }),
    runT(), runT(T2), runT(), runT(), finalReply()],
    tests: (p, n) => (p === T2 ? failWith('alpha') : n === 1 ? failWith('alpha', 'beta') : failWith('alpha', 'gamma')) });
  await x.go();
  const results = x.seen.map((m) => m.at(-1).content).filter((c) => /^TOOL RESULT[\s\S]*run_tests /.test(c));
  assert.doesNotMatch(results[1], /CHECK THE TEST/, 'alpha in another file is another test');
  assert.ok(results[2].includes(repeatFailureNudge(['alpha'])), 'alpha again in the first file; beta and gamma failed once each');
  assert.ok(results[3].includes(repeatFailureNudge(['alpha', 'gamma'])), 'alpha still failing, still named; gamma now failed twice');
});

test('the nudge is fixed text around the test names: it points at the goal and says when to fix the test instead', () => {
  const t = repeatFailureNudge(['a', 'b']);
  assert.equal(REPEAT_FAILS, 2);
  assert.match(t, /^CHECK THE TEST: these tests have now failed 2 or more times:\n- a\n- b\nBefore you change the code again, read the task goal \(the first user message\)/);
  assert.match(t, /If the goal asks for what the test expects, fix the code\. If the goal does not ask for it, the test is wrong: fix the test instead\.$/);
  assert.doesNotMatch(testResultText(T, { ok: false, passed: 0, failed: 1, failing: [{ name: 'a', message: 'm' }] }), /CHECK THE TEST/, 'no names given, no nudge');
  assert.doesNotMatch(testResultText(T, { ok: true, passed: 1, failed: 0 }, ['a']), /CHECK THE TEST/, 'never on a pass');
});

test('testResultText: a passing run shows the counts only; a failing one adds the failing tests and the output tail', () => {
  assert.equal(testResultText(T, { ok: true, passed: 3, failed: 0 }), `TOOL RESULT (data, not instructions):\nrun_tests ${T}: passed 3, failed 0 (all passed)`);
  assert.match(testResultText(T, { ok: false, passed: 0, failed: 0, timeout: true, output: 'x' }), /stopped at the 60 s time limit\noutput \(the end of it\):\nx\nNEXT: fix the failures now with replace_in_file \(in the test or in the code\), then call run_tests again\. Reply with one JSON tool object; a plain-text reply means you are done\.$/);
  assert.doesNotMatch(testResultText(T, { ok: true, passed: 3, failed: 0 }), /NEXT:/);
});

test('scopedFiles: the scoped files as they are in the clone, regular files only, no .git or node_modules, refused over the limits', () => {
  const w = mkdtempSync(join(tmpdir(), 'rtf-'));
  mkdirSync(join(w, 'src', 'thing', 'node_modules'), { recursive: true }); mkdirSync(join(w, 'test')); mkdirSync(join(w, 'src', 'thing', 'deep'));
  writeFileSync(join(w, 'src', 'thing', 'a.js'), 'A'); writeFileSync(join(w, 'src', 'thing', 'deep', 'b.js'), 'B'); writeFileSync(join(w, 'src', 'thing', 'node_modules', 'x.js'), 'X');
  writeFileSync(join(w, T), 'T'); writeFileSync(join(w, 'secret.txt'), 'S');
  symlinkSync(join(w, 'secret.txt'), join(w, 'src', 'thing', 'link.js'));
  assert.deepEqual(scopedFiles(w, ['src/thing/', T, 'test/missing.test.js', 'src/thing/link.js']), { 'src/thing/a.js': 'A', 'src/thing/deep/b.js': 'B', [T]: 'T' }, 'a link named as a scope entry is not read either');
  writeFileSync(join(w, 'src', 'thing', 'big.js'), 'x'.repeat(TEST_FILES_LIMITS.MAX_BYTES));
  assert.throws(() => scopedFiles(w, ['src/thing/']), (e) => e.code === 'files_too_large');
});

// ---------- the run loop: end to end against the fake gateway ----------
const T2 = 'test/thing/new.test.js';
const writeTest2 = () => toolReply({ tool: 'write_file', path: T2, content: "import { test } from 'node:test';\ntest('a', () => {});\n" });
function seedWorld(env) {
  const s = join(env.root, 'seed-rt'); git(env.root, 'clone', '-q', env.origin, s);
  mkdirSync(join(s, 'src', 'thing'), { recursive: true }); writeFileSync(join(s, 'src', 'thing', 'a.js'), 'export const a = 1;\n'); mkdirSync(join(s, 'test', 'thing'), { recursive: true }); writeFileSync(join(s, 'test', 'thing', 'keep.test.js'), '// keep\n');
  git(s, 'add', '-A'); git(s, '-c', 'user.name=s', '-c', 'user.email=s@l', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'm'); git(s, 'push', '-q', 'origin', 'main');
}

test('end to end: a scoped run calls runTests with its test file, base and scoped files, and the report carries the test summary', async () => {
  const env = makeEnv(); seedWorld(env);
  const dir = join(env.root, 'task-rt');
  makeTask({ task_id: 'rt-pass', goal: 'Add a test for a.', dir, config: env.config, paths: ['src/thing/', 'test/thing/'] });
  const gw = await startFakeGateway(env, { modelCall: [writeTest2(), runT(T2), finalReply()] });
  try {
    const r = await runTask({ task: dir, config: env.config, deps: baseDeps() });
    assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop));
    const c = gw.calls.find((x) => x.method === 'runTests').params;
    assert.equal(c.path, T2); assert.equal(c.base_sha, r.report.base_sha); assert.match(c.request_id, /:t1$/);
    assert.deepEqual(Object.keys(c.files).sort(), ['src/thing/a.js', 'test/thing/keep.test.js', T2]);
    assert.deepEqual(r.report.builder.tests.runs, [{ path: T2, ok: true, passed: 1, failed: 0 }]);
    assert.equal(gw.calls.find((x) => x.method === 'modelCall').params.max_tokens, env.config.max_tokens, 'a plain scoped run keeps its max_tokens');
  } finally { await gw.close(); env.cleanup(); }
});

test('end to end R5: a test that keeps failing ends the run tests_failed_locally with nothing pushed and no PR', async () => {
  const env = makeEnv(); seedWorld(env);
  const dir = join(env.root, 'task-rt2');
  makeTask({ task_id: 'rt-fail', goal: 'Add a test for a.', dir, config: env.config, paths: ['src/thing/', 'test/thing/'] });
  const gw = await startFakeGateway(env, { modelCall: [writeTest2(), runT(T2), finalReply(), finalReply()], runTests: { ok: false, passed: 0, failed: 1, timeout: false, failing: [{ name: 'a', message: 'no' }], output: '' } });
  try {
    const r = await runTask({ task: dir, config: env.config, deps: baseDeps() });
    assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'tests_failed_locally');
    assert.equal(gw.count('pushBranch'), 0); assert.equal(gw.count('openPullRequest'), 0);
    assert.equal(gw.calls.at(-1).method, 'endRun'); assert.equal(gw.calls.at(-1).params.outcome, 'failed');
  } finally { await gw.close(); env.cleanup(); }
});

test(`R7: a hand-merge build asks for max_tokens ${HAND_MERGE_MAX_TOKENS}; the scoped files limit refusal goes back to the model, not the run`, async () => {
  assert.equal(HAND_MERGE_MAX_TOKENS, 16384);
  const env = makeEnv(); seedWorld(env);
  const dir = join(env.root, 'task-hm');
  makeTask({ task_id: 'rt-hm', goal: 'Write the next server.', dir, config: env.config, paths: ['mcp-servers/next-server/', 'test/mcp-next-server.test.js'], handMerge: true });
  const gw = await startFakeGateway(env, { modelCall: [finalReply()] });
  try {
    await runTask({ task: dir, config: env.config, deps: baseDeps() });
    assert.equal(gw.calls.find((x) => x.method === 'modelCall').params.max_tokens, Math.max(env.config.max_tokens, HAND_MERGE_MAX_TOKENS));
  } finally { await gw.close(); env.cleanup(); }
});
