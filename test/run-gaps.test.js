import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { runTask, EXIT } from '../src/run/loop.js';
import { makeEnv, newTask, startFakeGateway, writeReply, finalReply, goodDecision, baseDeps } from './run-fake-gateway.test.js';

// Runs one task against a fake gateway; the gateway is closed even when an assertion fails.
async function withWorld(script, body, id = 'gap-task') {
  const env = makeEnv();
  const t = newTask(env, id);
  const gw = await startFakeGateway(env, { modelCall: [writeReply(t.target), finalReply()], ...script });
  try {
    await body({ env, t, gw, run: (deps = {}) => runTask({ task: t.dir, config: env.config, deps: baseDeps(deps) }) });
  } finally { await gw.close(); env.cleanup(); }
}

test('gap 1: an eligible decision with only 6 checks is not exit 0', async () => {
  const six = goodDecision();
  six.checks = six.checks.slice(0, 6);
  await withWorld({ requestMerge: six }, async ({ gw, run }) => {
    const r = await run();
    assert.equal(r.exit, EXIT.FAILED);
    assert.equal(r.report.stop.code, 'not_eligible');
    const ends = gw.calls.filter((c) => c.method === 'endRun');
    assert.equal(ends.length, 1);
    assert.notEqual(ends[0].params.outcome, 'ok');
  });
});

test('gap 2: a partial doctor result is refused before any gateway call', async () => {
  await withWorld({}, async ({ gw, run }) => {
    const r = await run({ doctor: async () => ({ ok: true, partial: true }) });
    assert.equal(r.exit, EXIT.REFUSED);
    assert.equal(r.report.stop.code, 'doctor_failed');
    assert.equal(gw.calls.length, 0);
  });
});

// A real git, except that the raw diff used by the pre-push check is rewritten.
const realGit = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const gitWithRaw = (rewrite) => (args, cwd) => {
  const out = realGit(args, cwd);
  return args.includes('--raw') ? rewrite(out) : out;
};

test('gap 3: the pre-push check refuses a changed mode, a symlink and an extra raw entry', async () => {
  const cases = {
    mode_100755: (out) => out.replace(' 100644 ', ' 100755 '),
    symlink_120000: (out) => out.replace(' 100644 ', ' 120000 '),
    two_raw_entries: (out) => `${out}\n${out}`,
  };
  for (const [name, rewrite] of Object.entries(cases)) {
    await withWorld({}, async ({ gw, run }) => {
      const r = await run({ git: gitWithRaw(rewrite) });
      assert.equal(r.exit, EXIT.FAILED, name);
      assert.equal(r.report.stop.code, 'prepush_scope_failed', name);
      assert.equal(gw.count('pushBranch'), 0, name);
    }, `gap-${name.replace(/_/g, '-')}`);
  }
});

test('gap 3 control: the unchanged raw diff passes the pre-push check', async () => {
  await withWorld({}, async ({ gw, run }) => {
    const r = await run({ git: gitWithRaw((out) => out) });
    assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop));
    assert.equal(gw.count('pushBranch'), 1);
  });
});
