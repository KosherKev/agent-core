import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exportRuns, recordOf, MAX_REPORT_BYTES } from '../src/run/runexport.js';

// The runs export for run-history (N7, specs/first-real-round-trip-spec.md T2): what goes in, what never does, the order and the caps.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'runexport-')));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const dirs = () => { const d = join(tmp, `d${++n}`); const reports = join(d, 'reports'); const tasks = join(d, 'tasks'); mkdirSync(reports, { recursive: true }); mkdirSync(tasks); return { d, reports, tasks }; };
const SHA = 'b'.repeat(40);
const report = (i, extra = {}) => ({
  run_id: `run-t-${i}`, task_id: `t-2026122${i % 10}-000000`, outcome: 'blocked', exit: 3, started_at: `2026-12-2${i % 10}T10:00:0${i % 10}.000Z`, ended_at: '2026-12-25T10:05:00.000Z',
  goal_sha256: 'c'.repeat(64), base_sha: SHA, head_sha: SHA, changed_files: ['M docs/x.md'],
  stop: { code: 'overseer_block', detail: 'the overseer blocked the change' },
  review: { verdict: 'block', reasons: ['the diff edits a file the goal did not name'] },
  decisions: [{ mode: 'live', eligible: false, would_merge: false, failing: ['overseer'], failing_detail: [{ name: 'overseer', detail: 'block' }] }], final_decision: 0,
  builder: { status: 'done', steps: 7, tool_calls: 9, capability_calls: { 'repo-history.recent_commits': 2 } },
  calls: [{ method: 'modelCall', prompt: 'SYSTEM PROMPT TEXT', reply: 'MODEL REPLY TEXT' }], notes: ['a note'],
  ...extra,
});

test('recordOf keeps what a run ended as and why, and nothing else', () => {
  const r = recordOf(report(1, { merge: { merged: true, pr: 12, merge_commit_sha: SHA, prev_main_sha: SHA } }), 'the goal');
  assert.deepEqual(Object.keys(r).sort(), ['capability_calls', 'decisions', 'exit', 'extension_request', 'failing', 'goal', 'hand_merge', 'merge_error', 'merge_outcome', 'merge_sha', 'merged', 'outcome', 'pr', 'review', 'run_id', 'started_at', 'stop', 'task_id'].sort());
  assert.equal(r.pr, 12); assert.equal(r.merged, true); assert.equal(r.merge_sha, SHA); assert.equal(r.merge_outcome, null);
  assert.deepEqual(r.review, { verdict: 'block', reasons: ['the diff edits a file the goal did not name'] });
  assert.deepEqual(r.failing, [{ name: 'overseer', detail: 'block' }]);
  assert.deepEqual(r.capability_calls, { 'repo-history.recent_commits': 2 });
  const s = JSON.stringify(r);
  for (const no of ['SYSTEM PROMPT', 'MODEL REPLY', 'docs/x.md', 'c'.repeat(64), 'a note', 'tool_calls']) assert.ok(!s.includes(no), `no ${no}`);
});

test('recordOf: a refused merge, a hand merge and an extension request', () => {
  const a = recordOf(report(2, { merge: { merged: false, pr: 149, outcome: 'merge_failed', error: 'http_405' } }));
  assert.equal(a.pr, 149); assert.equal(a.merged, false); assert.equal(a.merge_outcome, 'merge_failed'); assert.equal(a.merge_error, 'http_405');
  const b = recordOf(report(3, { hand_merge: { pr: 140 }, extension_request: { missing_capability: 'x', why: 'SECRET WHY TEXT' } }));
  assert.equal(b.pr, 140); assert.equal(b.hand_merge, true); assert.equal(b.extension_request, true); assert.ok(!JSON.stringify(b).includes('SECRET WHY'));
});

test('recordOf cleans every string: key shapes, local paths, length, at most 5 reasons', () => {
  const keys = ['sk-or-v1-abcdefghijklmnop', 'ghp_' + 'A'.repeat(36), 'github_pat_' + 'B'.repeat(40), 'xai-' + 'C'.repeat(40), 'sk-' + 'D'.repeat(40), 'Bearer abcdefghijkl'];
  const r = recordOf(report(4, {
    stop: { code: 'provider_error', detail: `failed with ${keys.join(' ')} at /home/agentrun/real/work/x and /opt/agent-core-n6/src/a.js ${'x'.repeat(500)}` },
    review: { verdict: 'block', reasons: ['one', 'two', 'three', 'four', 'five', 'six', 'y'.repeat(900)] },
  }), 'g'.repeat(900));
  const s = JSON.stringify(r);
  for (const k of keys) assert.ok(!s.includes(k), `no ${k.slice(0, 12)}`);
  assert.ok(!s.includes('/home/agentrun') && !s.includes('/opt/agent-core'));
  assert.ok(r.stop.detail.length <= 200); assert.equal(r.review.reasons.length, 5); assert.deepEqual(r.review.reasons, ['one', 'two', 'three', 'four', 'five']);
  assert.ok(r.goal.length <= 900); // goalOf cuts to 200; recordOf takes what it is given
});

test('exportRuns: newest first, goals from task.json, caps on runs and bytes', () => {
  const { reports, tasks } = dirs();
  for (const i of [1, 5, 3]) {
    writeFileSync(join(reports, `run-t-${i}.json`), JSON.stringify(report(i)));
    mkdirSync(join(tasks, `t-2026122${i}-000000`)); writeFileSync(join(tasks, `t-2026122${i}-000000`, 'task.json'), JSON.stringify({ goal: `goal ${i} ${'z'.repeat(400)}` }));
  }
  const x = exportRuns({ reportsDir: reports, tasksDir: tasks });
  const lines = x.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(x.count, 3); assert.equal(x.skipped, 0);
  assert.deepEqual(lines.map((l) => l.run_id), ['run-t-5', 'run-t-3', 'run-t-1']);
  assert.ok(lines[0].goal.startsWith('goal 5 ')); assert.equal(lines[0].goal.length, 200);
  assert.deepEqual(exportRuns({ reportsDir: reports, tasksDir: tasks, maxRuns: 2 }).text.trim().split('\n').map((l) => JSON.parse(l).run_id), ['run-t-5', 'run-t-3']);
  const one = Buffer.byteLength(x.text.split('\n')[0] + '\n');
  const capped = exportRuns({ reportsDir: reports, tasksDir: tasks, maxBytes: one + 10 });
  assert.equal(capped.count, 1); assert.ok(Buffer.byteLength(capped.text) <= one + 10);
});

test('exportRuns skips a link, a non-JSON report, an oversized report and a report with no start time; a linked task.json gives no goal', () => {
  const { d, reports, tasks } = dirs();
  writeFileSync(join(reports, 'good.json'), JSON.stringify(report(7)));
  writeFileSync(join(d, 'outside.json'), JSON.stringify(report(8))); symlinkSync(join(d, 'outside.json'), join(reports, 'link.json'));
  writeFileSync(join(reports, 'bad.json'), '{not json');
  writeFileSync(join(reports, 'big.json'), JSON.stringify(report(9, { notes: ['n'.repeat(MAX_REPORT_BYTES)] })));
  writeFileSync(join(reports, 'nostart.json'), JSON.stringify({ ...report(6), started_at: null }));
  writeFileSync(join(reports, 'notes.txt'), 'not a report');
  mkdirSync(join(tasks, 't-20261227-000000')); writeFileSync(join(d, 'goal.json'), JSON.stringify({ goal: 'LINKED GOAL' })); symlinkSync(join(d, 'goal.json'), join(tasks, 't-20261227-000000', 'task.json'));
  const x = exportRuns({ reportsDir: reports, tasksDir: tasks });
  assert.equal(x.count, 1); assert.equal(x.skipped, 4);
  const r = JSON.parse(x.text); assert.equal(r.run_id, 'run-t-7'); assert.equal(r.goal, null);
});

test('exportRuns: a missing reports folder gives an empty export, not a throw', () => {
  assert.deepEqual(exportRuns({ reportsDir: join(tmp, 'none') }), { text: '', count: 0, skipped: 0 });
});
