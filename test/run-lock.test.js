import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runTask, EXIT } from '../src/run/loop.js';
import { makeEnv, newTask, startFakeGateway, writeReply, finalReply, baseDeps, mkdirSync } from './run-fake-gateway.test.js';

const lockPath = (env) => join(env.workdir_root, 'agent-run.lock');
const plant = (env, o) => { mkdirSync(env.workdir_root, { recursive: true }); writeFileSync(lockPath(env), typeof o === 'string' ? o : JSON.stringify(o) + '\n'); };

test('T19 a second run while the first holds the lock is refused with run_locked and makes no gateway call', async () => {
  const env = makeEnv();
  const a = newTask(env, 'first-task'); const b = newTask(env, 'second-task');
  let release; const gate = new Promise((r) => { release = r; });
  let entered; const inside = new Promise((r) => { entered = r; });
  const gw = await startFakeGateway(env, { openRun: async () => { entered(); await gate; return {}; }, modelCall: [writeReply(a.target), finalReply()] });
  const first = runTask({ task: a.dir, config: env.config, deps: baseDeps({ now: () => 1_700_000_000_000 }) });
  await inside;
  const before = gw.calls.length;
  const second = await runTask({ task: b.dir, config: env.config, deps: baseDeps({ now: () => 1_700_000_100_000 }) });
  assert.equal(second.exit, EXIT.REFUSED);
  assert.equal(second.report.stop.code, 'run_locked');
  assert.match(second.report.stop.detail, /run-first-task-/);
  assert.equal(gw.calls.length, before, 'zero gateway calls from the second run');
  assert.ok(existsSync(lockPath(env)), 'the first run still holds its lock');
  release();
  const r1 = await first;
  assert.equal(r1.exit, EXIT.OK);
  assert.ok(!existsSync(lockPath(env)), 'the lock is gone after a normal end');
  await gw.close(); env.cleanup();
});

test('T19 a dead holder is replaced and named; a live holder older than a day is still refused; a malformed lock is refused and kept', async () => {
  const env = makeEnv();
  const t = newTask(env, 'lock-task');
  const gw = await startFakeGateway(env, { modelCall: [writeReply(t.target), finalReply()] });
  plant(env, { pid: 999999, run_id: 'run-dead-20260101T000000', started_at: '2026-01-01T00:00:00.000Z', task_id: 'dead' });
  const dead = await runTask({ task: t.dir, config: env.config, deps: baseDeps({ pidAlive: () => false }) });
  assert.equal(dead.exit, EXIT.OK);
  assert.equal(dead.report.lock_takeover.run_id, 'run-dead-20260101T000000');
  assert.match(readFileSync(dead.files.text, 'utf8'), /run-dead-20260101T000000/);
  assert.ok(!existsSync(lockPath(env)));

  const calls = gw.calls.length;
  plant(env, { pid: process.pid, run_id: 'run-old-20200101T000000', started_at: '2020-01-01T00:00:00.000Z', task_id: 'old' });
  const live = await runTask({ task: t.dir, config: env.config, deps: baseDeps({ now: () => Date.UTC(2026, 11, 7) }) });
  assert.equal(live.exit, EXIT.REFUSED);
  assert.equal(live.report.stop.code, 'run_locked');
  assert.ok(existsSync(lockPath(env)), 'a held lock is never taken over, however old');

  for (const bad of ['not json', '{"pid":"x"}', JSON.stringify({ pid: 5 })]) {
    plant(env, bad);
    const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps() });
    assert.equal(r.exit, EXIT.REFUSED);
    assert.equal(r.report.stop.code, 'run_lock_unreadable');
    assert.equal(readFileSync(lockPath(env), 'utf8').trim(), bad.trim(), 'a malformed lock is not removed');
  }
  assert.equal(gw.calls.length, calls, 'no gateway call from any refused run');
  await gw.close(); env.cleanup();
});

test('T19 the lock is gone after a failed run, and a run never removes a lock holding another run id', async () => {
  const env = makeEnv();
  const t = newTask(env, 'fail-task');
  const other = { pid: process.pid, run_id: 'run-someone-else-20260101T000000', started_at: new Date().toISOString(), task_id: 'else' };
  let swap = false;
  const gw = await startFakeGateway(env, { modelCall: () => { if (swap) writeFileSync(lockPath(env), JSON.stringify(other) + '\n'); return { error: { code: 'credential', message: 'no key' } }; } });
  const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps() });
  assert.equal(r.exit, EXIT.FAILED);
  assert.ok(!existsSync(lockPath(env)), 'the lock is gone after a failed run');
  swap = true;
  await runTask({ task: t.dir, config: env.config, deps: baseDeps({ now: () => Date.now() + 5000 }) });
  assert.equal(JSON.parse(readFileSync(lockPath(env), 'utf8')).run_id, other.run_id, 'another run id lock is left alone');
  await gw.close(); env.cleanup();
});
