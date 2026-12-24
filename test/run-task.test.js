import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTask, EXIT } from '../src/run/loop.js';
import { makeTask, loadTask, checkTask } from '../src/run/task.js';
import { makeRunConfig, loadRunConfig } from '../src/run/config.js';
import { makeEnv, newTask, startFakeGateway, baseDeps, writeReply, finalReply } from './run-fake-gateway.test.js';

const clone = (o) => JSON.parse(JSON.stringify(o));

test('makeTask writes task.json, grant.json and a spec.txt equal to the goal, with the default grant', () => {
  const env = makeEnv();
  const goal = 'Line one.\nLine two with unicode: café.';
  const dir = join(mkdtempSync(join(tmpdir(), 'mt-')), 't');
  const r = makeTask({ task_id: 'abc-def', goal, dir, config: env.config, now: () => Date.UTC(2026, 11, 7, 9, 0, 0) });
  assert.equal(readFileSync(join(dir, 'spec.txt'), 'utf8'), goal);
  const g = JSON.parse(readFileSync(join(dir, 'grant.json'), 'utf8'));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8')).grant, g);
  assert.deepEqual(g.scope, { repos: ['KosherKev/agent-core'], paths: ['docs/agent-scratch/abc-def.txt'] });
  assert.deepEqual(g.budget, { max_usd: 0.25, max_tool_calls: 40 });
  assert.equal(g.expires_at, '2026-12-07T11:00:00.000Z');
  assert.deepEqual(g.allowed_risk_tiers, ['low']);
  assert.equal(r.goal_sha256.length, 64);
  assert.equal(loadTask(dir, env.config).ok, true);
  env.cleanup();
});

test('T13 each task rule, broken once, is refused before openRun', async () => {
  const env = makeEnv();
  const t = newTask(env, 'rule-task');
  const gw = await startFakeGateway(env, {});
  const base = t.doc;
  const cases = {
    other_repo: (d) => { d.repo = 'github.com/KosherKev/other'; },
    scope_repos: (d) => { d.grant.scope.repos = ['KosherKev/agent-core', 'KosherKev/other']; },
    scope_paths_root: (d) => { d.grant.scope.paths = ['.']; },
    scope_paths_locked: (d) => { d.grant.scope.paths = ['.github/']; },
    scope_paths_agent_read: (d) => { d.grant.scope.paths = ['README.md']; },
    scope_paths_high: (d) => { d.grant.scope.paths = ['self-model.json']; },
    scope_tiers_wrong: (d) => { d.grant.scope.paths = ['docs/']; d.grant.allowed_risk_tiers = ['medium']; },
    scope_paths_two: (d) => { d.grant.scope.paths.push('docs/agent-scratch/x.txt'); },
    scope_paths_other_file: (d) => { d.grant.scope.paths = ['docs/agent-scratch/another.txt']; },
    branch: (d) => { d.branch = 'task/other'; },
    tiers: (d) => { d.grant.allowed_risk_tiers = ['low', 'medium']; },
    task_id_bad: (d) => { d.grant.task_id = 'Bad_ID'; d.branch = 'task/Bad_ID'; d.grant.scope.paths = ['docs/agent-scratch/Bad_ID.txt']; },
    task_id_short: (d) => { d.grant.task_id = 'ab'; d.branch = 'task/ab'; d.grant.scope.paths = ['docs/agent-scratch/ab.txt']; },
    no_grant: (d) => { delete d.grant; d.grant_ref = 'rule-task'; },
    schema: (d) => { d.goal = '   '; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const d = clone(base); mutate(d);
    const r = await runTask({ task: d, config: env.config, deps: baseDeps() });
    assert.equal(r.exit, EXIT.REFUSED, name);
    assert.equal(r.outcome, 'refused', name);
  }
  assert.equal(gw.calls.length, 0, 'no gateway call for any refused task');
  // target already on main
  const exists = newTask(env, 'other-task');
  const r = await runTask({ task: exists.dir, config: env.config, deps: baseDeps() });
  assert.equal(r.exit, EXIT.REFUSED);
  assert.equal(r.report.stop.code, 'target_exists');
  assert.equal(gw.methods().includes('openRun'), false);
  // spec.txt that differs from the goal
  const m = newTask(env, 'spec-task');
  writeFileSync(join(m.dir, 'spec.txt'), 'something else');
  const r2 = await runTask({ task: m.dir, config: env.config, deps: baseDeps() });
  assert.equal(r2.exit, EXIT.REFUSED);
  assert.equal(r2.report.stop.code, 'task_spec_mismatch');
  assert.equal(gw.methods().includes('openRun'), false);
  await gw.close(); env.cleanup();
});

test('a missing or failing doctor, an unreachable gateway and an unapproved grant are refused with exit 2', async () => {
  const env = makeEnv();
  const t = newTask(env, 'gate-task');
  assert.equal((await runTask({ task: t.dir, config: env.config, deps: {} })).exit, EXIT.REFUSED);
  assert.equal((await runTask({ task: t.dir, config: env.config, deps: { doctor: async () => ({ ok: false }) } })).report.stop.code, 'doctor_failed');
  assert.equal((await runTask({ task: t.dir, config: env.config, deps: { doctor: async () => ({ ok: true, partial: true }) } })).exit, EXIT.REFUSED);
  const none = await runTask({ task: t.dir, config: env.config, deps: baseDeps() });
  assert.equal(none.report.stop.code, 'gateway_unreachable');
  const gw = await startFakeGateway(env, { openRun: { error: { code: 'grant_not_approved', message: 'not approved' } } });
  const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps() });
  assert.equal(r.exit, EXIT.REFUSED);
  assert.equal(r.report.stop.code, 'grant_not_approved');
  assert.equal(gw.count('modelCall'), 0);
  assert.equal(gw.count('endRun'), 0);
  await gw.close(); env.cleanup();
});

test('a ping answer from another instance than the discovery file is refused', async () => {
  const env = makeEnv();
  const t = newTask(env, 'inst-task');
  const gw = await startFakeGateway(env, { ping: { instance_id: 'b'.repeat(32) } });
  const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps() });
  assert.equal(r.report.stop.code, 'gateway_unreachable');
  assert.equal(gw.count('openRun'), 0);
  await gw.close(); env.cleanup();
});

test('run config: defaults come from config, unknown keys and bad values are refused, a file overrides', () => {
  const c = makeRunConfig();
  assert.equal(c.provider, 'groq'); assert.equal(c.model, 'openai/gpt-oss-120b');
  assert.equal(c.review_retry_s, 120); assert.equal(c.ci_wait_first_s, 90); assert.equal(c.ci_poll_s, 60); assert.equal(c.ci_max_decisions, 6); assert.equal(c.max_steps, 30);
  assert.throws(() => makeRunConfig({ nope: 1 }), /unknown key/);
  assert.throws(() => makeRunConfig({ max_steps: 0 }), /max_steps/);
  assert.throws(() => makeRunConfig({ provider: '' }), /provider/);
  const l = loadRunConfig({ AGENT_RUN_CONFIG: 'f', AGENT_SOCKET_DIR: 's', AGENT_HOME: 'h' }, () => JSON.stringify({ model: 'm1' }));
  assert.equal(l.model, 'm1'); assert.equal(l.socket_dir, 's'); assert.ok(l.workdir_root.startsWith('h'));
  assert.throws(() => loadRunConfig({ AGENT_RUN_CONFIG: 'f' }, () => 'not json'), /not readable JSON/);
});

test('checkTask accepts exactly the made task', () => {
  const env = makeEnv();
  const t = newTask(env, 'fine-task');
  assert.equal(checkTask(t.doc, env.config).ok, true);
  assert.equal(checkTask(null, env.config).ok, false);
  env.cleanup();
});
