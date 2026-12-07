import { test } from 'node:test';
import assert from 'node:assert/strict';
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
