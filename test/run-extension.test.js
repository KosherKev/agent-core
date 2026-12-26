import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTask, EXIT } from '../src/run/loop.js';
import { makeTask, checkTask } from '../src/run/task.js';
import { makeRunConfig } from '../src/run/config.js';
import { checkRequest, parseReply, systemPrompt, runBuilder, REQUEST_LINES } from '../src/run/builder.js';
import { checkScopeInClone } from '../src/run/scope.js';
import { makeEnv, newTask, startFakeGateway, toolReply, finalReply, decisionWith, baseDeps, git } from './run-fake-gateway.test.js';

// Extension requests (N5, specs/extension-requests-spec.md): the builder's request_capability tool, the run that stops on it, and the
// hand-merge task that writes a new MCP server and stops at its pull request.
const REQ = {
  tool: 'request_capability', missing_capability: 'repo-history', why: 'The task needs the date of a commit on main, and no tool shows git history.',
  proposed_approach: 'A read-only server over an export of git log: recent commits and the files of one commit.', scopes_wanted: ['repo:read:history'],
  undo_plan: { reversal_steps: ['Remove its registry entries and stop its unit.'] },
};

test('checkRequest: the v1 extension-request format with the caps; parseReply hands it on; the prompt offers it on every run', () => {
  const ok = checkRequest(REQ);
  assert.deepEqual(ok.request, { schema_version: '1', missing_capability: 'repo-history', why: REQ.why, proposed_approach: REQ.proposed_approach, scopes_wanted: ['repo:read:history'], undo_plan: { reversal_steps: REQ.undo_plan.reversal_steps } });
  assert.equal(checkRequest({ ...REQ, missing_capability: 'repo-history.recent_commits' }).request.missing_capability, 'repo-history.recent_commits');
  const bad = [
    [{ missing_capability: 'Repo History' }, /missing_capability/], [{ missing_capability: 'a.b.c' }, /missing_capability/],
    [{ why: '' }, /why/], [{ why: 'x'.repeat(501) }, /why/], [{ proposed_approach: 'caf\u00e9' }, /proposed_approach/],
    [{ scopes_wanted: 'repo' }, /scopes_wanted/], [{ scopes_wanted: ['a', 'b', 'c', 'd', 'e', 'f'] }, /scopes_wanted/], [{ scopes_wanted: ['Bad Scope'] }, /scopes_wanted/],
    [{ undo_plan: {} }, /extension-request format|undo_plan/], [{ undo_plan: { reversal_steps: [] } }, /reversal_steps/], [{ undo_plan: 'none' }, /undo_plan/],
  ];
  for (const [over, re] of bad) assert.match(checkRequest({ ...REQ, ...over }).malformed ?? '', re, JSON.stringify(over));
  assert.deepEqual(checkRequest({ ...REQ, undo_plan: { button_ref: 'agent capability:remove repo-history' } }).request.undo_plan, { button_ref: 'agent capability:remove repo-history' });
  assert.deepEqual(parseReply(JSON.stringify(REQ)).call.args, ok.request);
  assert.match(parseReply(JSON.stringify({ ...REQ, why: '' })).malformed, /why/);
  for (const p of [systemPrompt('docs/agent-scratch/x.txt'), systemPrompt(null, [], ['docs/'])]) for (const l of REQUEST_LINES) assert.ok(p.split('\n').includes(l));
});

test('runBuilder: a request ends the build with needs_capability and the checked request; a bad one goes back to the model', async () => {
  const w = mkdtempSync(join(tmpdir(), 'rq-'));
  const task = { kind: 'scoped', scope: ['docs/'], target: null, goal: 'g', grant: { budget: { max_tool_calls: 10 } }, capabilities: [] };
  const list = [toolReply({ ...REQ, why: '' }), toolReply(REQ), finalReply()];
  const seen = [];
  const r = await runBuilder({ workdir: w, task, config: { max_steps: 5, scratch_dir: 'docs/agent-scratch' }, model: async (m) => { seen.push(m.at(-1).content); return { ok: true, ...list.shift() }; } });
  assert.equal(r.status, 'needs_capability'); assert.equal(r.request.missing_capability, 'repo-history'); assert.equal(r.tool_calls, 1);
  assert.match(seen[1], /^ERROR: why must be plain text/);
});

test('end to end: a run that files a request stops before any push; the ledger gets an extension-request issue; the report and its text show it', async () => {
  const env = makeEnv(); const t = newTask(env, 'needs-history');
  const gw = await startFakeGateway(env, { modelCall: [toolReply(REQ), finalReply()] });
  try {
    const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps() });
    assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'needs_capability');
    assert.equal(gw.count('pushBranch'), 0); assert.equal(gw.count('openPullRequest'), 0);
    const issue = gw.calls.filter((c) => c.method === 'journalAppend').map((c) => c.params.entry).find((e) => e.kind === 'issue');
    assert.equal(issue.issue_kind, 'extension-request'); assert.equal(issue.category, 'improvement'); assert.match(issue.description, /^extension request: repo-history: The task needs/);
    assert.equal(gw.calls.at(-1).method, 'endRun'); assert.equal(gw.calls.at(-1).params.outcome, 'failed');
    assert.equal(r.report.extension_request.missing_capability, 'repo-history');
    const text = readFileSync(r.files.text, 'utf8');
    assert.match(text, /^request: repo-history: The task needs the date/m); assert.match(text, /^request scopes: repo:read:history$/m); assert.match(text, /^request undo: Remove its registry entries/m);
  } finally { await gw.close(); env.cleanup(); }
});

test('hand-merge tasks: a tier-high path only with handMerge; locked, agent-read and payments-free rules still hold; checkTask takes the high grant', () => {
  const config = makeRunConfig();
  const base = mkdtempSync(join(tmpdir(), 'hm-'));
  const paths = ['mcp-servers/next-server/', 'test/mcp-next-server.test.js'];
  assert.throws(() => makeTask({ task_id: 'no-flag', goal: 'g', dir: join(base, 'a'), config, paths }), /scope_tier: "mcp-servers\/next-server\/" is risk tier high; the gateway never merges it \(a hand-merge task/);
  makeTask({ task_id: 'build-history', goal: 'g', dir: join(base, 'b'), config, paths, handMerge: true });
  const doc = JSON.parse(readFileSync(join(base, 'b', 'task.json'), 'utf8'));
  assert.deepEqual(doc.grant.allowed_risk_tiers, ['medium', 'high']);
  const c = checkTask(doc, config); assert.equal(c.ok, true, c.reason);
  const lowered = JSON.parse(JSON.stringify(doc)); lowered.grant.allowed_risk_tiers = ['medium'];
  assert.match(checkTask(lowered, config).reason, /^task_scope_tier/);
  assert.throws(() => makeTask({ task_id: 'locked-one', goal: 'g', dir: join(base, 'c'), config, paths: ['mcp-servers/docs-search/'], handMerge: true }), /scope_locked/);
  assert.throws(() => makeTask({ task_id: 'locked-two', goal: 'g', dir: join(base, 'c2'), config, paths: ['mcp-servers/repo-history/'], handMerge: true }), /scope_locked/, 'a pinned server is locked');
  assert.throws(() => makeTask({ task_id: 'agent-read', goal: 'g', dir: join(base, 'd'), config, paths: ['mcp-servers/x/README.md'], handMerge: true }), /scope_agent_read/);
  assert.throws(() => makeTask({ task_id: 'no-high', goal: 'g', dir: join(base, 'e'), config, paths: ['docs/'], handMerge: true }), /hand_merge_unneeded/);
  assert.throws(() => makeTask({ task_id: 'no-paths', goal: 'g', dir: join(base, 'f'), config, handMerge: true }), /hand_merge_needs_paths/);
  assert.equal(existsSync(join(base, 'c')) || existsSync(join(base, 'd')) || existsSync(join(base, 'e')), false);
});

test('checkScopeInClone allowMissing: a new folder or file is fine; a symlink or a file in its path is not', () => {
  const w = mkdtempSync(join(tmpdir(), 'am-')); mkdirSync(join(w, 'mcp-servers')); mkdirSync(join(w, 'test'));
  assert.equal(checkScopeInClone(['mcp-servers/next-server/', 'test/mcp-next-server.test.js'], w, []).code, 'scope_missing');
  assert.equal(checkScopeInClone(['mcp-servers/next-server/', 'test/mcp-next-server.test.js'], w, [], { allowMissing: true }).ok, true);
  writeFileSync(join(w, 'afile'), 'x'); symlinkSync(join(w, 'test'), join(w, 'link'));
  assert.equal(checkScopeInClone(['afile/x/'], w, [], { allowMissing: true }).code, 'scope_invalid');
  assert.equal(checkScopeInClone(['link/x.test.js'], w, [], { allowMissing: true }).code, 'scope_invalid');
  assert.equal(checkScopeInClone(['mcp-servers/docs-search/'], w, ['mcp-servers/docs-search/'], { allowMissing: true }).code, 'scope_locked');
});

const HIGH = 'highest tier high is never merged by the gateway';
async function handWorld(merges) {
  const env = makeEnv();
  const s = join(env.root, 'seed2'); git(env.root, 'clone', '-q', env.origin, s);
  mkdirSync(join(s, 'mcp-servers', 'docs-search'), { recursive: true }); mkdirSync(join(s, 'test'));
  writeFileSync(join(s, 'mcp-servers', 'docs-search', 'server.mjs'), 'export const a = 1;\n'); writeFileSync(join(s, 'test', 'keep.test.js'), '// keep\n');
  git(s, 'add', '-A'); git(s, '-c', 'user.name=s', '-c', 'user.email=s@l', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'm'); git(s, 'push', '-q', 'origin', 'main');
  const dir = join(env.root, 'task-hm');
  makeTask({ task_id: 'build-history', goal: 'Write the repo-history server.', dir, config: env.config, paths: ['mcp-servers/next-server/', 'test/mcp-next-server.test.js'], handMerge: true });
  const model = [
    toolReply({ tool: 'write_file', path: 'mcp-servers/next-server/server.mjs', content: "import { readFileSync } from 'node:fs';\nexport const n = 1;\n" }),
    toolReply({ tool: 'write_file', path: 'mcp-servers/next-server/package.json', content: '{"name":"next-server","type":"module"}\n' }),
    toolReply({ tool: 'write_file', path: 'test/mcp-next-server.test.js', content: "import { test } from 'node:test';\ntest('x', () => {});\n" }),
    toolReply({ tool: 'run_tests', path: 'test/mcp-next-server.test.js' }),
    finalReply(),
  ];
  const gw = await startFakeGateway(env, { modelCall: model, requestMerge: merges });
  return { env, gw, run: () => runTask({ task: dir, config: env.config, deps: baseDeps() }), done: async () => { await gw.close(); env.cleanup(); } };
}

test('end to end: a hand-merge build pushes the new server and test, and ends ready_for_hand_merge when only the tier stops the merge', async () => {
  const w = await handWorld([decisionWith({ risk_tier: HIGH, checks: 'not_completed: tests' }), decisionWith({ risk_tier: HIGH })]);
  try {
    const r = await w.run();
    assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop)); assert.equal(r.report.outcome, 'ready_for_hand_merge');
    assert.equal(w.gw.count('requestMerge'), 2, 'CI pending is waited for');
    assert.deepEqual(r.report.changed_files, ['A mcp-servers/next-server/package.json', 'A mcp-servers/next-server/server.mjs', 'A test/mcp-next-server.test.js']);
    assert.equal(w.gw.calls.find((c) => c.method === 'openRun').params.grant.allowed_risk_tiers.includes('high'), true);
    assert.equal(w.gw.calls.at(-1).params.outcome, 'ok');
    assert.match(readFileSync(r.files.text, 'utf8'), /^hand merge: PR 1 passed every check but the tier/m);
  } finally { await w.done(); }
});

test('end to end: a hand-merge build with another failing check is not eligible; a plain task with a tier failure is not eligible either', async () => {
  const w = await handWorld([decisionWith({ risk_tier: HIGH, locked_paths: 'locked: x' })]);
  try { const r = await w.run(); assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'not_eligible'); assert.match(r.report.stop.detail, /locked_paths, risk_tier/); } finally { await w.done(); }
  const env = makeEnv(); const t = newTask(env, 'plain-task');
  const gw = await startFakeGateway(env, { modelCall: [toolReply({ tool: 'write_file', path: t.target, content: 'x\n' }), finalReply()], requestMerge: decisionWith({ risk_tier: HIGH }) });
  try { const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps() }); assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'not_eligible'); } finally { await gw.close(); env.cleanup(); }
});
