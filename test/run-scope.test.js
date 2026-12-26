import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTask, EXIT } from '../src/run/loop.js';
import { makeTask, checkTask } from '../src/run/task.js';
import { makeRunConfig } from '../src/run/config.js';
import { makeToolbox, runBuilder, ScopeError, parseReply, hiddenWindows, noChangePushBack } from '../src/run/builder.js';
import { makeRedactor } from '../src/builder-redact.js';
import { checkScopeEntries, checkChanges, installTables, lockedEntries, entryTier, parseRaw, jsModes } from '../src/run/scope.js';
import { makeEnv, startFakeGateway, toolReply, finalReply, baseDeps, git } from './run-fake-gateway.test.js';

// Widen what a run may change (specs/widen-runs-spec.md, BOARD N4): scope entries, scoped tasks, the builder's scoped tools, the pre-push
// check and the parse checks with one retry.
const tables = installTables();
const ctx = { ...tables, locked: lockedEntries(), scratchDir: 'docs/agent-scratch', ceiling: ['low', 'medium'] };

test('scope entries: files and dir/ prefixes in docs, src and test pass with their tiers; locked, agent-read, scratch, high, root and malformed are refused', () => {
  assert.deepEqual(checkScopeEntries(['docs/merge-runbook.md'], ctx), { ok: true, tiers: ['low'] });
  assert.deepEqual(checkScopeEntries(['src/knowledge/scrub.js', 'test/knowledge-scrub.test.js'], ctx), { ok: true, tiers: ['medium'] });
  assert.deepEqual(checkScopeEntries(['docs/', 'src/knowledge/'], ctx), { ok: true, tiers: ['low', 'medium'] });
  const refused = {
    '.github/x.yml': 'scope_locked', 'deploy/': 'scope_locked', 'src/run/': 'scope_locked', 'src/gateway/api.js': 'scope_locked', 'config/': 'scope_locked',
    'README.md': 'scope_agent_read', 'docs/adr/': 'scope_agent_read', 'src/x/AGENTS.md': 'scope_agent_read', 'LOG.md': 'scope_agent_read',
    'docs/agent-scratch/': 'scope_scratch', 'docs/agent-scratch/x.txt': 'scope_scratch',
    'self-model.json': 'scope_tier', 'examples/': 'scope_tier',
    '.': 'scope_invalid', '../x': 'scope_invalid', 'docs//x': 'scope_invalid', '/docs/x.md': 'scope_invalid', 'docs/a b.md': 'scope_invalid', 'docs/*.md': 'scope_invalid',
  };
  for (const [e, code] of Object.entries(refused)) { const r = checkScopeEntries([e], ctx); assert.equal(r.ok, false, e); assert.ok(r.reason.startsWith(`${code}:`), `${e}: ${r.reason}`); }
  assert.equal(checkScopeEntries([], ctx).ok, false);
  assert.equal(checkScopeEntries(Array.from({ length: 11 }, (_, i) => `docs/f${i}.md`), ctx).ok, false);
  assert.equal(checkScopeEntries(['docs/a.md', 'docs/a.md'], ctx).ok, false);
  assert.match(checkScopeEntries(['src/knowledge/'], { ...ctx, ceiling: ['low'] }).reason, /above the run config/);
  // a directory takes the highest tier of any risk rule under it
  assert.equal(entryTier({ default: 'high', rules: [{ prefix: 'docs', segs: ['docs'], tier: 'low' }, { prefix: 'docs/pay', segs: ['docs', 'pay'], tier: 'payments' }] }, 'docs/'), 'payments');
});

test('makeTask with paths: the grant carries the paths and their tiers; checkTask accepts it, refuses changed tiers and a refused path; the default is still a scratch task', () => {
  const config = makeRunConfig();
  const dir = join(mkdtempSync(join(tmpdir(), 'scoped-')), 't');
  makeTask({ task_id: 'code-fix', goal: 'Fix it.', dir, config, paths: ['src/knowledge/scrub.js', 'test/knowledge-scrub.test.js'] });
  const doc = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'));
  assert.deepEqual(doc.grant.scope.paths, ['src/knowledge/scrub.js', 'test/knowledge-scrub.test.js']);
  assert.deepEqual(doc.grant.allowed_risk_tiers, ['medium']);
  const c = checkTask(doc, config);
  assert.equal(c.ok, true, c.reason); assert.equal(c.task.kind, 'scoped'); assert.equal(c.task.target, null); assert.deepEqual(c.task.scope, doc.grant.scope.paths);
  const t2 = JSON.parse(JSON.stringify(doc)); t2.grant.allowed_risk_tiers = ['low', 'medium'];
  assert.match(checkTask(t2, config).reason, /^task_tiers_invalid/);
  const t3 = JSON.parse(JSON.stringify(doc)); t3.grant.scope.paths = ['src/run/loop.js'];
  assert.match(checkTask(t3, config).reason, /^task_scope_locked/);
  assert.throws(() => makeTask({ task_id: 'bad-one', goal: 'x', dir: join(dir, '..', 'b'), config, paths: ['README.md'] }), /scope_agent_read/);
  assert.equal(existsSync(join(dir, '..', 'b')), false, 'nothing written for a refused path');
  const sdir = join(dir, '..', 's');
  makeTask({ task_id: 'scratch-one', goal: 'x', dir: sdir, config });
  const s = JSON.parse(readFileSync(join(sdir, 'task.json'), 'utf8'));
  assert.deepEqual(s.grant.scope.paths, ['docs/agent-scratch/scratch-one.txt']); assert.deepEqual(s.grant.allowed_risk_tiers, ['low']);
  assert.equal(checkTask(s, config).task.kind, 'scratch');
});

test('the pre-push check: add and modify only, at most 10 files and 100 KB, inside the scope by the gateway matcher, not locked, not scratch, text only', () => {
  const base = { bytes: 100, binary: [], scope: ['docs/', 'src/knowledge/scrub.js'], locked: ctx.locked, scratchDir: 'docs/agent-scratch' };
  const ch = (status, path, newMode = '100644') => ({ status, path, newMode });
  assert.equal(checkChanges({ ...base, changes: [ch('M', 'docs/a.md'), ch('A', 'docs/new/b.md'), ch('M', 'src/knowledge/scrub.js')] }).ok, true);
  const no = (o, re) => { const r = checkChanges({ ...base, ...o }); assert.equal(r.ok, false); assert.match(r.detail, re); };
  no({ changes: [ch('D', 'docs/a.md')] }, /deleted/);
  no({ changes: [ch('T', 'docs/a.md')] }, /type T/);
  no({ changes: [ch('A', 'docs/l', '120000')] }, /not a regular file/);
  no({ changes: [ch('M', 'src/knowledge/rank.js')] }, /outside the scope/);
  no({ changes: [ch('M', 'docsx/a.md')] }, /outside the scope/);
  no({ changes: [ch('A', 'docs/agent-scratch/x.txt')] }, /scratch folder/);
  no({ changes: [ch('M', 'docs/PLAYBOOK.md')] }, /locked/);
  no({ changes: [ch('A', 'docs/img.png')], binary: ['docs/img.png'] }, /not a text file/);
  no({ changes: Array.from({ length: 11 }, (_, i) => ch('A', `docs/f${i}.md`)) }, /11 files/);
  no({ changes: [ch('M', 'docs/a.md')], bytes: 100_001 }, /100001 bytes/);
  no({ changes: [] }, /no file/);
  assert.deepEqual(parseRaw(':100644 100644 aaa bbb M\0docs/a.md\0:000000 100644 000 ccc A\0docs/b c.md\0'), [{ status: 'M', oldMode: '100644', newMode: '100644', path: 'docs/a.md' }, { status: 'A', oldMode: '000000', newMode: '100644', path: 'docs/b c.md' }]);
  assert.throws(() => parseRaw('garbage\0x\0'));
});

test('scoped toolbox: writes and replaces only inside the scope, never in the scratch folder; replace needs exactly one match; read_file by lines', () => {
  const w = mkdtempSync(join(tmpdir(), 'tb-'));
  mkdirSync(join(w, 'docs', 'agent-scratch'), { recursive: true }); mkdirSync(join(w, 'src'));
  writeFileSync(join(w, 'docs', 'a.md'), 'one\ntwo\ntwo\nthree\n'); writeFileSync(join(w, 'src', 'x.js'), 'x\n'); writeFileSync(join(w, 'docs', 'agent-scratch', 'other.txt'), 'o\n');
  const tb = makeToolbox({ workdir: w, scope: ['docs/'], scratchDir: 'docs/agent-scratch' });
  assert.match(tb.replace_in_file('docs/a.md', 'one', 'ONE'), /replaced 1/);
  assert.equal(readFileSync(join(w, 'docs', 'a.md'), 'utf8'), 'ONE\ntwo\ntwo\nthree\n');
  assert.throws(() => tb.replace_in_file('docs/a.md', 'two', 'TWO'), /occurs 2 times/);
  assert.throws(() => tb.replace_in_file('docs/a.md', 'nine', 'x'), /does not occur/);
  assert.throws(() => tb.replace_in_file('docs/new.md', 'a', 'b'), /does not exist/);
  assert.equal(readFileSync(join(w, 'docs', 'a.md'), 'utf8'), 'ONE\ntwo\ntwo\nthree\n', 'a refused replace changes nothing');
  assert.equal(tb.replace_in_file('docs/a.md', 'three', '$&$1'), 'replaced 1 occurrence in docs/a.md (17 bytes now)', '$ patterns in the new text are literal');
  assert.match(tb.write_file('docs/sub/new.md', 'new\n'), /wrote docs\/sub\/new.md/);
  assert.throws(() => tb.write_file('src/x.js', 'y'), ScopeError);
  assert.throws(() => tb.replace_in_file('src/x.js', 'x', 'y'), ScopeError);
  assert.throws(() => tb.write_file('docs/agent-scratch/mine.txt', 'y'), ScopeError);
  assert.throws(() => tb.read_file('docs/agent-scratch/other.txt'), /another task scratch file/);
  assert.equal(tb.read_file('docs/a.md', 2, 2), '2: two\n3: two\n(lines 2-3 of 5)');
  assert.throws(() => tb.read_file('docs/a.md', 1, 401), /max_lines/);
  symlinkSync(join(w, 'src', 'x.js'), join(w, 'docs', 'link.js'));
  assert.throws(() => tb.replace_in_file('docs/link.js', 'x', 'y'));
  // a scratch run has no replace
  const sb = makeToolbox({ workdir: w, target: 'docs/agent-scratch/mine.txt', scratchDir: 'docs/agent-scratch' });
  assert.throws(() => sb.replace_in_file('docs/agent-scratch/mine.txt', 'a', 'b'), /not available/);
  assert.equal(parseReply('{"tool":"replace_in_file","path":"docs/a.md","old":"","new":"x"}').malformed, 'replace_in_file needs "old" (non-empty text) and "new" (text)');
  assert.equal(parseReply('{"tool":"read_file","path":"docs/a.md","start_line":"2"}').malformed, 'start_line and max_lines must be whole numbers');
});

test('the parse check hook: a failure goes back to the model once; a second failure ends the build; a pass completes', async () => {
  const w = mkdtempSync(join(tmpdir(), 'ck-')); mkdirSync(join(w, 'docs'));
  writeFileSync(join(w, 'docs', 'a.md'), 'a\n');
  const task = { kind: 'scoped', scope: ['docs/'], target: null, goal: 'g', grant: { budget: { max_tool_calls: 10 } }, capabilities: [] };
  const config = { max_steps: 10, scratch_dir: 'docs/agent-scratch' };
  const replies = (n) => { const out = [toolReply({ tool: 'replace_in_file', path: 'docs/a.md', old: 'a', new: 'b' })]; for (let i = 0; i < n; i += 1) out.push(finalReply()); return out; };
  const fake = (list) => { const seen = []; return { seen, model: async (m) => { seen.push(m.at(-1).content); return { ok: true, ...list.shift() }; } }; };
  let calls = 0;
  const f1 = fake(replies(2));
  const r1 = await runBuilder({ workdir: w, task, config, model: f1.model, check: async () => (++calls === 1 ? 'docs/a.md: bad' : null) });
  assert.equal(r1.status, 'completed'); assert.match(f1.seen.at(-1), /^CHECK FAILED/);
  writeFileSync(join(w, 'docs', 'a.md'), 'a\n');
  const f2 = fake(replies(2));
  const r2 = await runBuilder({ workdir: w, task, config, model: f2.model, check: async () => 'x.js: does not parse' });
  assert.equal(r2.status, 'failed'); assert.match(r2.detail, /^checks_failed: x.js: does not parse/);
});

test('jsModes: the extension names the parse; a .js file follows the nearest package.json type; with none, either parse', () => {
  const w = mkdtempSync(join(tmpdir(), 'jm-'));
  assert.deepEqual(jsModes('a/b.mjs', w), ['.mjs']); assert.deepEqual(jsModes('a/b.cjs', w), ['.cjs']);
  assert.deepEqual(jsModes('a/b.js', w), ['.cjs', '.mjs']);
  writeFileSync(join(w, 'package.json'), '{"type":"module"}'); assert.deepEqual(jsModes('a/b.js', w), ['.mjs']);
  mkdirSync(join(w, 'a')); writeFileSync(join(w, 'a', 'package.json'), '{}'); assert.deepEqual(jsModes('a/b.js', w), ['.cjs']);
});

// ---- end to end with the fake gateway: a scoped task through the real loop ----
function seed(env, files) {
  const s = join(env.root, 'seed2');
  git(env.root, 'clone', '-q', env.origin, s);
  for (const [p, text] of Object.entries(files)) { mkdirSync(join(s, p, '..'), { recursive: true }); writeFileSync(join(s, p), text); }
  git(s, 'add', '-A'); git(s, '-c', 'user.name=seed', '-c', 'user.email=seed@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'more');
  git(s, 'push', '-q', 'origin', 'main');
}
async function scopedWorld(paths, modelReplies, files = { 'docs/notes.md': 'alpha\nbeta\n', 'src/knowledge/x.js': 'export const x = 1;\n', 'src/knowledge/data.json': '{"a":1}\n' }) {
  const env = makeEnv(); seed(env, files);
  const dir = join(env.root, 'task-scoped');
  makeTask({ task_id: 'scoped-task', goal: 'Change beta to gamma.', dir, config: env.config, paths });
  const gw = await startFakeGateway(env, { modelCall: modelReplies });
  return { env, gw, dir, run: () => runTask({ task: dir, config: env.config, deps: baseDeps() }), done: async () => { await gw.close(); env.cleanup(); } };
}

test('end to end: a scoped docs edit is pushed with only that file; the report lists it', async () => {
  const w = await scopedWorld(['docs/notes.md'], [toolReply({ tool: 'read_file', path: 'docs/notes.md' }), toolReply({ tool: 'replace_in_file', path: 'docs/notes.md', old: 'beta', new: 'gamma' }), finalReply()]);
  try {
    const r = await w.run();
    assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop));
    assert.equal(w.gw.count('pushBranch'), 1);
    assert.deepEqual(r.report.changed_files, ['M docs/notes.md']);
    assert.match(readFileSync(r.files.text, 'utf8'), /^changed: M docs\/notes\.md$/m);
    const open = w.gw.calls.find((c) => c.method === 'openRun').params.grant;
    assert.deepEqual(open.scope.paths, ['docs/notes.md']); assert.deepEqual(open.allowed_risk_tiers, ['low']);
  } finally { await w.done(); }
});

test('end to end: a JS file that will not parse goes back once, then the run fails with nothing pushed; a fixed one is pushed', async () => {
  const bad = toolReply({ tool: 'replace_in_file', path: 'src/knowledge/x.js', old: '= 1;', new: '= (1;' });
  const w = await scopedWorld(['src/knowledge/'], [bad, finalReply(), finalReply()]);
  try {
    const r = await w.run();
    assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'build_failed'); assert.match(r.report.stop.detail, /checks_failed: src\/knowledge\/x.js: does not parse/);
    assert.equal(w.gw.count('pushBranch'), 0);
    const user = w.gw.calls.filter((c) => c.method === 'modelCall').map((c) => c.params.messages.at(-1).content);
    assert.ok(user.some((m) => m.startsWith('CHECK FAILED')), 'the model was told once');
  } finally { await w.done(); }
  const fix = toolReply({ tool: 'replace_in_file', path: 'src/knowledge/x.js', old: '= (1;', new: '= 2;' });
  const w2 = await scopedWorld(['src/knowledge/'], [bad, finalReply(), fix, finalReply()]);
  try {
    const r = await w2.run();
    assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop)); assert.deepEqual(r.report.changed_files, ['M src/knowledge/x.js']);
  } finally { await w2.done(); }
  const badJson = toolReply({ tool: 'write_file', path: 'src/knowledge/new.json', content: '{"a":' });
  const w3 = await scopedWorld(['src/knowledge/'], [badJson, finalReply(), finalReply()]);
  try { const r = await w3.run(); assert.match(r.report.stop.detail, /new.json: not valid JSON/); assert.equal(w3.gw.count('pushBranch'), 0); } finally { await w3.done(); }
});

test('end to end: refused before openRun when a path is missing on main; a write outside the scope ends the run with nothing pushed', async () => {
  const w = await scopedWorld(['docs/nope.md'], [finalReply()]);
  try {
    const r = await w.run();
    assert.equal(r.exit, EXIT.REFUSED); assert.equal(r.report.stop.code, 'scope_missing'); assert.equal(w.gw.methods().includes('openRun'), false);
  } finally { await w.done(); }
  const w2 = await scopedWorld(['docs/notes.md'], [toolReply({ tool: 'write_file', path: 'docs/other.md', content: 'x' }), finalReply()]);
  try {
    const r = await w2.run();
    assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'write_outside_scope'); assert.equal(w2.gw.count('pushBranch'), 0);
  } finally { await w2.done(); }
  const w3 = await scopedWorld(['docs/'], [finalReply()]);
  try {
    const r = await w3.run();
    assert.equal(r.exit, EXIT.FAILED); assert.match(r.report.stop.detail, /finished_without_changing_a_file/); assert.equal(w3.gw.count('pushBranch'), 0);
  } finally { await w3.done(); }
});

test('scoped write_file only creates new files; a scratch run still rewrites its own file', () => {
  const w = mkdtempSync(join(tmpdir(), 'wf-')); mkdirSync(join(w, 'docs', 'agent-scratch'), { recursive: true });
  writeFileSync(join(w, 'docs', 'a.md'), 'keep\n');
  const tb = makeToolbox({ workdir: w, scope: ['docs/'], scratchDir: 'docs/agent-scratch' });
  assert.throws(() => tb.write_file('docs/a.md', 'gone\n'), /already exists; change it with replace_in_file/);
  assert.equal(readFileSync(join(w, 'docs', 'a.md'), 'utf8'), 'keep\n');
  symlinkSync('nowhere', join(w, 'docs', 'dangling.md'));
  assert.throws(() => tb.write_file('docs/dangling.md', 'x'));
  assert.match(tb.write_file('docs/b.md', 'new\n'), /wrote docs\/b.md/);
  assert.throws(() => tb.write_file('docs/b.md', 'again\n'), /already exists/);
  const sb = makeToolbox({ workdir: w, target: 'docs/agent-scratch/t.txt', scratchDir: 'docs/agent-scratch' });
  sb.write_file('docs/agent-scratch/t.txt', 'one\n'); sb.write_file('docs/agent-scratch/t.txt', 'two\n');
  assert.equal(readFileSync(join(w, 'docs', 'agent-scratch', 't.txt'), 'utf8'), 'two\n');
});

test('a hidden line is never written back; new text that only says [REDACTED] is fine; old text with [REDACTED] gets a hint', () => {
  const w = mkdtempSync(join(tmpdir(), 'hd-')); mkdirSync(join(w, 'test'));
  const real = "const cases = [FAKE_TOKEN, 'Bearer abcdefghijklmnop', 'password=hunter2'];\nassert.ok(out.includes('[REDACTED]'));\n// end\n";
  writeFileSync(join(w, 'test', 's.test.js'), real);
  const redact = makeRedactor(null);
  assert.deepEqual(hiddenWindows(real, redact), ["FAKE_TOKEN, 'Bearer [REDACTED]', 'password=hunter2"]);
  const tb = makeToolbox({ workdir: w, scope: ['test/'], redact });
  // the W4 failure: the line as the model saw it, put back with the new test
  assert.throws(() => tb.replace_in_file('test/s.test.js', '// end\n', "const cases = [FAKE_TOKEN, 'Bearer [REDACTED]', 'password=hunter2'];\n// end\n"), /copies a line whose secret-like part was hidden/);
  assert.throws(() => tb.replace_in_file('test/s.test.js', "'Bearer [REDACTED]'", "'Bearer x'"), /shown to you as \[REDACTED\].*avoids those lines/);
  assert.equal(readFileSync(join(w, 'test', 's.test.js'), 'utf8'), real, 'nothing changed');
  // a new test whose expected output is [REDACTED] (what W4 needs) goes through
  tb.replace_in_file('test/s.test.js', '// end\n', "assert.equal(scrub('sk_live_abc12345'), '[REDACTED]');\nassert.equal(scrub('x Bearer abcdefghij y'), 'x Bearer [REDACTED] y');\n// end\n");
  assert.match(readFileSync(join(w, 'test', 's.test.js'), 'utf8'), /'Bearer abcdefghijklmnop'/, 'the hidden line is intact');
});

test('end to end, the W4 case: a whole-file rewrite of an existing test is refused, the model falls back to replace_in_file, the hidden line stays', async () => {
  const testFile = "import x from 'y';\nconst cases = ['Bearer abcdefghijklmnop'];\nconst s = 'c\u00e9d\u2014e';\n// end\n";
  const rewrite = toolReply({ tool: 'write_file', path: 'test/s.test.js', content: "import x from 'y';\nconst cases = ['Bearer [REDACTED]'];\nconst s = 'c\\u00E9d\\u2014e';\n// more\n" });
  const add = toolReply({ tool: 'replace_in_file', path: 'test/s.test.js', old: '// end\n', new: "// end\nconst more = '[REDACTED]';\n" });
  const read = toolReply({ tool: 'read_file', path: 'test/s.test.js' });
  const w = await scopedWorld(['test/s.test.js'], [read, rewrite, add, toolReply({ tool: 'run_tests', path: 'test/s.test.js' }), finalReply()], { 'test/s.test.js': testFile });
  try {
    const r = await w.run();
    assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop));
    const toModel = w.gw.calls.filter((c) => c.method === 'modelCall').map((c) => c.params.messages.at(-1).content);
    assert.ok(toModel.some((m) => /already exists; change it with replace_in_file/.test(m)), 'the model was told');
    assert.ok(toModel.some((m) => m.includes("['Bearer [REDACTED]']")), 'the read showed the line redacted, as before');
    assert.deepEqual(r.report.changed_files, ['M test/s.test.js']);
    const committed = git(join(w.env.workdir_root, r.report.run_id), 'show', 'HEAD:test/s.test.js');
    assert.equal(committed, `${testFile}const more = '[REDACTED]';`.trim(), 'only the added line; the Bearer line and the accents are as they were');
  } finally { await w.done(); }
});

test('runBuilder hands its own redactor to the tools: a line hidden by the run secret is not written back either', async () => {
  const w = mkdtempSync(join(tmpdir(), 'rs-')); mkdirSync(join(w, 'docs'));
  writeFileSync(join(w, 'docs', 'a.md'), "key = 'zq-run-secret-77'; tail of line\n// end\n");
  const task = { kind: 'scoped', scope: ['docs/'], target: null, goal: 'g', grant: { budget: { max_tool_calls: 10 } }, capabilities: [] };
  const seen = [];
  const list = [toolReply({ tool: 'replace_in_file', path: 'docs/a.md', old: '// end\n', new: "key = '[REDACTED]'; tail of line\n// end\n" }), finalReply(), finalReply()];
  const r = await runBuilder({ workdir: w, task, config: { max_steps: 5, scratch_dir: 'docs/agent-scratch' }, redact: makeRedactor('zq-run-secret-77'), model: async (m) => { seen.push(m.at(-1).content); return { ok: true, ...list.shift() }; } });
  assert.match(seen[1], /copies a line whose secret-like part was hidden/);
  assert.equal(r.status, 'failed'); assert.equal(r.detail, 'finished_without_changing_a_file');
});

// ---------- the no-change push-back (N5 e2b: "I will now create the files" ended the run) ----------
const pbTask = (over = {}) => ({ kind: 'scoped', scope: ['docs/'], target: null, goal: 'Write docs/new.md saying hello.', grant: { budget: { max_tool_calls: 10 } }, capabilities: [], ...over });
async function drive(task, replies, cfg = {}) {
  const w = mkdtempSync(join(tmpdir(), 'pb-')); mkdirSync(join(w, 'docs'));
  const seen = []; const attempts = [];
  const r = await runBuilder({ workdir: w, task, config: { max_steps: 8, scratch_dir: 'docs/agent-scratch', ...cfg }, rec: { attempt: (...a) => attempts.push(a), issue() {} }, model: async (m) => { seen.push(m.map((x) => ({ ...x }))); const n = replies.shift(); if (!n) throw new Error('no more replies'); return { ok: true, ...n }; } });
  return { r, w, seen, attempts };
}

test('push-back: a narration-only final answer is pushed back, then the writes happen and the build completes (the e2b case)', async () => {
  const { r, w, seen, attempts } = await drive(pbTask(), [finalReply('I will now create the files for the server.'), toolReply({ tool: 'write_file', path: 'docs/new.md', content: 'hello\n' }), finalReply('Wrote docs/new.md.')]);
  assert.equal(r.status, 'completed'); assert.equal(r.wrote, true); assert.equal(readFileSync(join(w, 'docs', 'new.md'), 'utf8'), 'hello\n');
  const after = seen[1];
  assert.deepEqual(after.slice(-2).map((x) => x.role), ['assistant', 'user']);
  assert.equal(after.at(-2).content, 'I will now create the files for the server.');
  assert.equal(after.at(-1).content, noChangePushBack(['docs/'], null));
  assert.match(after.at(-1).content, /^NOT DONE: no file has been changed yet, and two plain-text replies in a row end the run\./);
  assert.match(after.at(-1).content, /write_file to create a new file, or replace_in_file to change an existing one/);
  assert.ok(attempts.some(([t, o, why]) => /final answer with no file changed/.test(t) && o === 'failed' && /pushed back \(use the write tools\)/.test(why)));
  assert.equal(r.steps, 3);
});

test('two plain-text replies in a row with nothing written fail as before, with the same detail', async () => {
  const { r, seen } = await drive(pbTask(), [finalReply('I will now create the files.'), finalReply('Done, the files are created.')]);
  assert.equal(r.status, 'failed'); assert.equal(r.detail, 'finished_without_changing_a_file'); assert.equal(r.wrote, false);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].filter((x) => x.role === 'user' && x.content.startsWith('NOT DONE:')).length, 1);
});

test('push-back in a scratch (one-file) run names the one file; the detail of a second empty finish is unchanged', async () => {
  const task = { kind: 'scratch', target: 'docs/agent-scratch/t1.md', goal: 'g', grant: { budget: { max_tool_calls: 10 } }, capabilities: [] };
  const { r, seen } = await drive(task, [finalReply('ok'), finalReply('ok again')]);
  assert.equal(r.status, 'failed'); assert.equal(r.detail, 'finished_without_writing_the_scoped_file');
  assert.match(seen[1].at(-1).content, /Use write_file to write docs\/agent-scratch\/t1\.md\./);
});

test('push-back leaves request_capability alone: after the push-back a request still ends the build as needs_capability', async () => {
  const req = { tool: 'request_capability', missing_capability: 'repo-history', why: 'The task needs commit dates and no tool shows git history.', proposed_approach: 'A read-only tool that lists commits on main.', scopes_wanted: ['repo:read:history'], undo_plan: { reversal_steps: ['Remove its registry entries.'] } };
  const { r } = await drive(pbTask(), [finalReply('I cannot see the history.'), toolReply(req)]);
  assert.equal(r.status, 'needs_capability'); assert.equal(r.request.missing_capability, 'repo-history');
  const direct = await drive(pbTask(), [toolReply(req)]);
  assert.equal(direct.r.status, 'needs_capability'); assert.equal(direct.r.steps, 1, 'no push-back when the first reply is a request');
});

test('a plain-text reply after a tool call is pushed back again: plan, read, plan again, then the write completes the build', async () => {
  const { r, seen } = await drive(pbTask(), [finalReply('I will read first.'), toolReply({ tool: 'list_dir', path: 'docs/' }), finalReply('Now I will write it.'), toolReply({ tool: 'write_file', path: 'docs/new.md', content: 'hello\n' }), finalReply('Wrote it.')]);
  assert.equal(r.status, 'completed', r.detail);
  assert.equal(seen.filter((m) => m.at(-1).content === noChangePushBack(['docs/'], null)).length, 2, 'pushed back twice, never two in a row');
});

test('push-back text is fixed: nothing from the goal or the model reply is echoed into it', () => {
  const t = noChangePushBack(['docs/', 'src/x.js'], null);
  assert.ok(!t.includes('docs/') && !t.includes('src/x.js'));
  assert.match(noChangePushBack(null, 'docs/agent-scratch/a.md'), /write docs\/agent-scratch\/a\.md/);
  assert.match(t, /request_capability/);
});

test('push-back after a write does not happen: a run that wrote and then finishes goes to the checks as before', async () => {
  const { r, seen } = await drive(pbTask(), [toolReply({ tool: 'write_file', path: 'docs/new.md', content: 'x\n' }), finalReply('done')]);
  assert.equal(r.status, 'completed'); assert.equal(seen.length, 2);
  assert.ok(!seen.flat().some((x) => typeof x.content === 'string' && x.content.startsWith('NOT DONE:')));
});
