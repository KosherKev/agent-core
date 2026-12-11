import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runTask, EXIT } from '../src/run/loop.js';
import { sanitize, reportText } from '../src/run/report.js';
import { makeEnv, newTask, startFakeGateway, baseDeps, writeReply, finalReply } from './run-fake-gateway.test.js';

const SECRET = `fake-secret-${'q7'.repeat(12)}`;
const KEYSHAPE = 'sk-or-abcdefgh12345678';

test('T16 the report text and JSON are ASCII only, with no dash, key, token or local path', async () => {
  const env = makeEnv();
  const t = newTask(env, 'rep-task');
  const bad = `refused — key ${KEYSHAPE} and ${SECRET} Bearer abcdefghijklmnop at ${env.workdir_root}/x and /Users/someone/work/file.js café – end`;
  const gw = await startFakeGateway(env, { modelCall: [writeReply(t.target), finalReply()], requestReview: { error: { code: 'credential', message: bad } } });
  const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps({ secret: SECRET }) });
  assert.equal(r.exit, EXIT.FAILED);
  for (const f of [r.files.json, r.files.text]) {
    const text = readFileSync(f, 'utf8');
    assert.ok(/^[\x09\x0a\x20-\x7e]*$/.test(text), `${f} is ASCII only`);
    assert.ok(!/[–—]/.test(text));
    for (const bit of [KEYSHAPE, SECRET, 'abcdefghijklmnop', env.workdir_root, env.socket_dir, '/Users/someone', env.root]) assert.ok(!text.includes(bit), `report leaks ${bit.slice(0, 12)}`);
    assert.ok(text.includes('REDACTED'), 'the redactor ran');
  }
  await gw.close(); env.cleanup();
});

test('sanitize folds dashes, drops non-ASCII, removes known paths and key shapes', () => {
  assert.equal(sanitize('a — b – c'), 'a - b - c');
  assert.equal(sanitize('café'), 'caf?');
  assert.equal(sanitize('see /home/user/x/y.txt now'), 'see <path> now');
  assert.equal(sanitize('in /opt/thing/abc here', { paths: ['/opt/thing'] }).includes('/opt/thing'), false);
  assert.ok(!sanitize(`k ${KEYSHAPE}`).includes(KEYSHAPE));
});

test('the text report opens with LIVE MODE SEEN only when live mode was seen, and lists the decisions', () => {
  const base = { run_id: 'r', task_id: 't', outcome: 'ok', exit: 0, calls: [{ method: 'ping' }], decisions: [{ mode: 'dry_run', eligible: true, would_merge: false, failing: [] }], final_decision: 0, notes: [] };
  assert.ok(!reportText(base).startsWith('LIVE MODE SEEN'));
  assert.ok(reportText({ ...base, live_mode_seen: true }).startsWith('LIVE MODE SEEN'));
  assert.match(reportText(base), /decision 1 \(final\)/);
});

test('the text report lists each failed check with its detail under its decision, and old decisions without details still print', () => {
  const base = { run_id: 'r', task_id: 't', outcome: 'failed', exit: 1, calls: [{ method: 'ping' }], final_decision: 0, notes: [] };
  const withDetail = reportText({ ...base, decisions: [{ mode: 'dry_run', eligible: false, would_merge: false, failing: ['pr'], failing_detail: [{ name: 'pr', detail: 'no_open_pr' }] }] });
  assert.match(withDetail, /failing: pr\n {2}- pr: no_open_pr\n/);
  const without = reportText({ ...base, decisions: [{ mode: 'dry_run', eligible: false, would_merge: false, failing: ['pr'] }] });
  assert.match(without, /failing: pr\n/);
  assert.ok(!without.includes('  - '));
});
