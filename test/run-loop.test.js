import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTask, EXIT } from '../src/run/loop.js';
import { makeEnv, newTask, startFakeGateway, writeReply, finalReply, toolReply, goodDecision, decisionWith, baseDeps, readJson, existsSync, readFileSync, join, writeFileSync } from './run-fake-gateway.test.js';

const happyModel = (target) => [writeReply(target), finalReply()];
async function world(script = {}, id = 'demo-task', extra = {}) {
  const env = makeEnv(extra);
  const t = newTask(env, id);
  const gw = await startFakeGateway(env, { modelCall: happyModel(t.target), ...script });
  const done = async () => { await gw.close(); env.cleanup(); };
  return { env, t, gw, done, run: (deps = {}) => runTask({ task: t.dir, config: env.config, deps: baseDeps(deps) }) };
}
const collapse = (m) => m.filter((x, i, a) => x !== 'journalAppend' || a[i - 1] !== 'journalAppend');

test('T1 happy path: the calls come in order, both reports are written, exit 0', async () => {
  const w = await world();
  const r = await w.run();
  assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop));
  const m = collapse(w.gw.methods());
  const first = (name) => m.indexOf(name);
  assert.deepEqual(['ping', 'openRun', 'journalAppend', 'modelCall'].map(first), [0, 1, 2, 3]);
  const order = ['modelCall', 'pushBranch', 'openPullRequest', 'requestReview', 'requestMerge'].map((n) => w.gw.methods().lastIndexOf(n));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(w.gw.count('modelCall'), 2);
  const tail = w.gw.methods().slice(-2);
  assert.deepEqual(tail, ['journalAppend', 'endRun']);
  assert.equal(w.gw.calls.at(-1).params.outcome, 'ok');
  assert.ok(existsSync(r.files.json) && existsSync(r.files.text));
  assert.equal(readJson(r.files.json).exit, 0);
  assert.match(readFileSync(r.files.text, 'utf8'), /outcome: ok/);
  assert.equal(r.report.goal_sha256.length, 64);
  assert.equal(w.gw.calls.find((c) => c.method === 'pushBranch').params.repo, 'KosherKev/agent-core');
  assert.equal(w.gw.calls.find((c) => c.method === 'pushBranch').params.branch, 'task/demo-task');
  assert.ok(!existsSync(join(w.env.workdir_root, 'agent-run.lock')));
  await w.done();
});

test('T2 no requestMerge before a requestReview that approved', async () => {
  const w = await world();
  await w.run();
  const m = w.gw.methods();
  assert.ok(m.indexOf('requestReview') > 0 && m.indexOf('requestReview') < m.indexOf('requestMerge'));
  await w.done();
});

test('T3 the builder fails on malformed replies: nothing is pushed, endRun failed, exit 1', async () => {
  const bad = { message: { content: '{"tool":"nope"' }, finish_reason: 'stop' };
  const w = await world({ modelCall: [bad, bad, bad, bad] });
  const r = await w.run();
  assert.equal(r.exit, EXIT.FAILED);
  assert.equal(w.gw.count('pushBranch'), 0);
  assert.equal(w.gw.calls.at(-1).method, 'endRun');
  assert.equal(w.gw.calls.at(-1).params.outcome, 'failed');
  assert.ok(existsSync(r.files.json));
  await w.done();
});

test('T4 a write outside the scope is refused, and a stray file in the worktree stops the push', async () => {
  const out = await world({ modelCall: [toolReply({ tool: 'write_file', path: 'README.md', content: 'changed' }), finalReply()] });
  const r1 = await out.run();
  assert.equal(r1.exit, EXIT.FAILED);
  assert.equal(out.gw.count('pushBranch'), 0);
  assert.equal(out.gw.calls.at(-1).params.outcome, 'refused');
  await out.done();
  // The model does its job, but a second file appears in the worktree anyway: the pre-push check refuses.
  const env = makeEnv(); const t = newTask(env, 'stray-task');
  let n = 0;
  const gw = await startFakeGateway(env, { modelCall: (p) => { n += 1; if (n === 1) { writeFileSync(join(env.workdir_root, p.run_id, 'stray.txt'), 'x'); return writeReply(t.target); } return finalReply(); } });
  const r = await runTask({ task: t.dir, config: env.config, deps: baseDeps() });
  assert.equal(r.exit, EXIT.FAILED);
  assert.equal(r.report.stop.code, 'prepush_scope_failed');
  assert.equal(gw.count('pushBranch'), 0);
  await gw.close(); env.cleanup();
});

test('T5 the overseer blocks: one review, no merge request, endRun blocked, report names review:clear, exit 3', async () => {
  const w = await world({ requestReview: { verdict: 'block', reasons: ['out of scope'] } });
  const r = await w.run();
  assert.equal(r.exit, EXIT.BLOCKED);
  assert.equal(w.gw.count('requestReview'), 1);
  assert.equal(w.gw.count('requestMerge'), 0);
  assert.equal(w.gw.calls.at(-1).params.outcome, 'blocked');
  assert.match(readFileSync(r.files.text, 'utf8'), /agent review:clear/);
  await w.done();
});

test('T6 merge_hold: one requestMerge, the report says HOLD, exit 3', async () => {
  const w = await world({ requestMerge: { error: { code: 'merge_hold', message: 'hold' } } });
  const r = await w.run();
  assert.equal(r.exit, EXIT.BLOCKED);
  assert.equal(w.gw.count('requestMerge'), 1);
  assert.match(readFileSync(r.files.text, 'utf8'), /HOLD/);
  await w.done();
});

test('T7 daily_cap_reached: one requestMerge, exit 3', async () => {
  const w = await world({ requestMerge: { error: { code: 'daily_cap_reached', message: 'cap' } } });
  const r = await w.run();
  assert.equal(r.exit, EXIT.BLOCKED);
  assert.equal(w.gw.count('requestMerge'), 1);
  await w.done();
});

test('T8 the gateway closes on pushBranch or on requestMerge: one call of that verb, no later verb, exit 5', async () => {
  const a = await world({ pushBranch: 'close' });
  const r1 = await a.run();
  assert.equal(r1.exit, EXIT.UNKNOWN);
  assert.equal(a.gw.count('pushBranch'), 1);
  assert.equal(a.gw.methods().at(-1), 'pushBranch');
  await a.done();
  const b = await world({ requestMerge: 'close' });
  const r2 = await b.run();
  assert.equal(r2.exit, EXIT.UNKNOWN);
  assert.equal(b.gw.count('requestMerge'), 1);
  assert.equal(b.gw.methods().at(-1), 'requestMerge');
  assert.match(readFileSync(r2.files.text, 'utf8'), /merge:report/);
  await b.done();
});

test('T9 a modelCall transport error is retried once with the same request_id; a second error fails the build', async () => {
  const t0 = { calls: 0 };
  const w = await world({ modelCall: (p) => { t0.calls += 1; return t0.calls === 1 ? 'close' : t0.calls === 2 ? writeReply('docs/agent-scratch/demo-task.txt') : finalReply(); } });
  const r = await w.run();
  assert.equal(r.exit, EXIT.OK);
  const ids = w.gw.calls.filter((c) => c.method === 'modelCall').map((c) => c.params.request_id);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
  await w.done();
  const f = await world({ modelCall: 'close' });
  const r2 = await f.run();
  assert.equal(r2.exit, EXIT.FAILED);
  assert.equal(f.gw.count('modelCall'), 2);
  assert.equal(f.gw.count('pushBranch'), 0);
  await f.done();
});

test('T10 a grant limit during the build: no push, exit 4', async () => {
  for (const code of ['budget', 'tool_calls', 'grant_expired']) {
    const w = await world({ modelCall: { error: { code, message: 'limit' } } });
    const r = await w.run();
    assert.equal(r.exit, EXIT.GRANT_LIMIT, code);
    assert.equal(w.gw.count('pushBranch'), 0);
    await w.done();
  }
});

// ---- live mode (the exit-6 fix): polled like a dry run; one merge attempt at most; a confirmed merge exits 0
const MSHA = 'c'.repeat(40); const PREV = 'd'.repeat(40);
const livePending = decisionWith({ checks: 'not_completed: tests', up_to_date: 'current with main; GitHub reports blocked by rules (usually the required checks: see checks)' }, { mode: 'live', pr: { number: 7 } });
const liveMerged = goodDecision({ mode: 'live', would_merge: true, pr: { number: 7 }, merge: { merged: true, merge_commit_sha: MSHA, prev_main_sha: PREV } });
/** Run a world and always close it; `guard` fails the test if requestMerge is called again after an answer that attempted a merge. */
async function liveRun(requestMerge, check, deps = {}, extra = { ci_wait_first_s: 90, ci_poll_s: 60 }) {
  let attempted = false; let after = 0;
  const seq = Array.isArray(requestMerge) ? [...requestMerge] : [requestMerge];
  const w = await world({ requestMerge: () => {
    if (attempted) after += 1;
    const out = seq.length > 1 ? seq.shift() : seq[0];
    if ((out && typeof out === 'object' && (out.merge !== undefined || out.error?.code === 'merge_unconfirmed'))) attempted = true;
    return out;
  } }, 'demo-task', extra);
  const waits = [];
  try {
    const r = await w.run({ sleep: async (ms) => { waits.push(ms); }, ...deps });
    assert.equal(after, 0, 'requestMerge was called again after a merge attempt');
    await check(r, w, waits);
  } finally { await w.done(); }
}

test('T11 live: pending, pending, then merged -> 3 decisions, polled like dry run, exit 0 outcome merged, endRun ok, LIVE MERGE first', async () => {
  await liveRun([livePending, livePending, liveMerged], (r, w, waits) => {
    assert.equal(r.exit, EXIT.OK, JSON.stringify(r.report.stop));
    assert.equal(r.outcome, 'merged');
    assert.equal(w.gw.count('requestMerge'), 3);
    assert.equal(r.report.decisions.length, 3);
    assert.deepEqual(r.report.decisions.map((d) => d.mode), ['live', 'live', 'live']);
    assert.deepEqual(r.report.merge, { merged: true, pr: 7, merge_commit_sha: MSHA, prev_main_sha: PREV });
    assert.equal(w.gw.calls.at(-1).method, 'endRun');
    assert.equal(w.gw.calls.at(-1).params.outcome, 'ok');
    assert.equal(waits.filter((ms) => ms === 90000).length, 1, 'one ci_wait_first_s wait before the first decision');
    assert.equal(waits.filter((ms) => ms === 60000).length, 2, 'two ci_poll_s waits between the three decisions');
    const text = readFileSync(r.files.text, 'utf8');
    assert.equal(text.split('\n')[0], `LIVE MERGE: PR 7 merged as ${MSHA} (main before ${PREV})`);
    assert.ok(!text.includes('LIVE MODE SEEN'));
  });
});

test('T11b live: merged on the first decision -> one requestMerge, exit 0; a recorded result (already_recorded) counts the same', async () => {
  await liveRun(liveMerged, (r, w) => { assert.equal(r.exit, EXIT.OK); assert.equal(w.gw.count('requestMerge'), 1); });
  await liveRun(goodDecision({ mode: 'live', merge: { merged: true, merge_commit_sha: MSHA, prev_main_sha: PREV, already_recorded: true } }), (r) => assert.equal(r.exit, EXIT.OK));
});

test('T11c live: merge_failed (GitHub refused) -> one call, exit 1, never asked again, endRun failed', async () => {
  await liveRun(goodDecision({ mode: 'live', would_merge: true, merge: { merged: false, outcome: 'merge_failed', error: 'http_405' } }), (r, w) => {
    assert.equal(r.exit, EXIT.FAILED);
    assert.equal(r.report.stop.code, 'merge_failed');
    assert.match(r.report.stop.detail, /http_405/);
    assert.equal(w.gw.count('requestMerge'), 1);
    assert.equal(w.gw.calls.at(-1).params.outcome, 'failed');
    assert.ok(readFileSync(r.files.text, 'utf8').startsWith('LIVE MERGE NOT DONE: merge_failed (http_405) on PR 1'));
  });
});

test('T11d merge_unconfirmed -> exit 5, merge report needed, no endRun, requestMerge is the last gateway call', async () => {
  await liveRun([livePending, { error: { code: 'merge_unconfirmed', message: 'sent but not confirmed' } }], (r, w) => {
    assert.equal(r.exit, EXIT.UNKNOWN);
    assert.equal(r.report.stop.code, 'merge_unconfirmed');
    assert.equal(r.report.needs_merge_report, true);
    assert.equal(w.gw.count('endRun'), 0);
    assert.equal(w.gw.methods().at(-1), 'requestMerge');
    assert.equal(w.gw.count('requestMerge'), 2);
    const text = readFileSync(r.files.text, 'utf8');
    assert.ok(text.startsWith('LIVE MERGE NOT DONE: merge_unconfirmed'));
    assert.match(text, /agent merge:report/);
  });
});

test('T11e the gateway drops the connection on a live requestMerge after two pending answers -> exit 5, no further call', async () => {
  await liveRun([livePending, livePending, 'close'], (r, w) => {
    assert.equal(r.exit, EXIT.UNKNOWN);
    assert.equal(r.report.needs_merge_report, true);
    assert.equal(w.gw.count('requestMerge'), 3);
    assert.equal(w.gw.methods().at(-1), 'requestMerge');
  });
});

test('T11f an eligible live decision without a merge result, or a merge answer of unknown shape -> exit 5, nothing more sent', async () => {
  for (const bad of [goodDecision({ mode: 'live', would_merge: true }), goodDecision({ mode: 'live', merge: { merged: 'maybe' } }), goodDecision({ mode: 'live', merge: { merged: true } }), goodDecision({ mode: 'live', merge: null })]) {
    await liveRun(bad, (r, w) => {
      assert.equal(r.exit, EXIT.UNKNOWN, JSON.stringify(bad.merge));
      assert.equal(r.report.stop.code, 'merge_outcome_unclear');
      assert.equal(w.gw.count('requestMerge'), 1);
      assert.equal(w.gw.count('endRun'), 0);
    });
  }
});

test('T11g busy and decision_changed (no merge call made) are asked again within the six decisions', async () => {
  await liveRun([{ error: { code: 'busy', message: 'another merge' } }, { error: { code: 'decision_changed', message: 'facts moved' } }, liveMerged], (r, w) => {
    assert.equal(r.exit, EXIT.OK);
    assert.equal(w.gw.count('requestMerge'), 3);
    assert.equal(r.report.notes.filter((n) => /no merge call was made/.test(n)).length, 2);
  });
  await liveRun({ error: { code: 'busy', message: 'another merge' } }, (r, w) => {
    assert.equal(r.exit, EXIT.FAILED);
    assert.equal(r.report.stop.code, 'ci_timeout');
    assert.equal(r.report.stop.detail, 'the merge decision did not settle in time');
    assert.equal(w.gw.count('requestMerge'), 6);
  });
});

test('T11h already_merged mid-run -> one call, exit 1, the note names merge:report', async () => {
  await liveRun({ error: { code: 'already_merged', message: 'the pull request is already merged or closed; no merge call was made' } }, (r, w) => {
    assert.equal(r.exit, EXIT.FAILED);
    assert.equal(r.report.stop.code, 'already_merged');
    assert.ok(r.report.notes.some((n) => /merge:report/.test(n)));
    assert.equal(w.gw.count('requestMerge'), 1);
    assert.equal(w.gw.calls.at(-1).params.outcome, 'failed');
  });
});

test('T11i live: pending six times -> ci_timeout after exactly 6 calls; a non-pending failure stops after one', async () => {
  await liveRun(livePending, (r, w) => { assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'ci_timeout'); assert.equal(w.gw.count('requestMerge'), 6); });
  await liveRun(decisionWith({ locked_paths: 'locked: src/gateway/merge.js' }, { mode: 'live' }), (r, w) => {
    assert.equal(r.exit, EXIT.FAILED); assert.equal(r.report.stop.code, 'not_eligible'); assert.equal(w.gw.count('requestMerge'), 1);
  });
});

test('T11j merge_hold and daily_cap_reached in live mode stay exit 3 after pending answers', async () => {
  await liveRun([livePending, { error: { code: 'merge_hold', message: 'hold' } }], (r, w) => { assert.equal(r.exit, EXIT.BLOCKED); assert.equal(r.report.hold, true); assert.equal(w.gw.count('requestMerge'), 2); });
  await liveRun([livePending, { error: { code: 'daily_cap_reached', message: 'cap' } }], (r) => assert.equal(r.exit, EXIT.BLOCKED));
});

test('T12 CI pending: at most 6 requestMerge calls then ci_timeout; a non-CI failure stops after one', async () => {
  const pending = decisionWith({ checks: 'not_completed: tests', up_to_date: 'current with main; GitHub reports blocked by rules (usually the required checks: see checks)' });
  const waits = [];
  const w = await world({ requestMerge: pending });
  const r = await w.run({ sleep: async (ms) => { waits.push(ms); } });
  assert.equal(r.exit, EXIT.FAILED);
  assert.equal(r.report.stop.code, 'ci_timeout');
  assert.equal(w.gw.count('requestMerge'), 6);
  await w.done();
  const x = await world({ requestMerge: decisionWith({ risk_tier: 'highest tier high is never merged by the gateway' }) });
  const r2 = await x.run();
  assert.equal(r2.exit, EXIT.FAILED);
  assert.equal(x.gw.count('requestMerge'), 1);
  await x.done();
  const y = await world({ requestMerge: [pending, pending, goodDecision()] });
  const r3 = await y.run();
  assert.equal(r3.exit, EXIT.OK);
  assert.equal(y.gw.count('requestMerge'), 3);
  assert.equal(r3.report.decisions.length, 3);
  assert.equal(r3.report.final_decision, 2);
  await y.done();
  const z = await world({ requestMerge: decisionWith({ checks: 'required_check_missing_or_not_successful: tests; failing: tests (failure)' }) });
  const r4 = await z.run();
  assert.equal(z.gw.count('requestMerge'), 1);
  assert.equal(r4.exit, EXIT.FAILED);
  await z.done();
});

test('T12b a failed or empty pull request lookup is asked again like pending CI; real PR problems stop after one call', async () => {
  const noPr = decisionWith({ pr: 'no_open_pr', up_to_date: 'no_pr', checks: 'not_completed: tests' });
  const w = await world({ requestMerge: [noPr, goodDecision()] });
  const r = await w.run({ sleep: async () => {} });
  assert.equal(r.exit, EXIT.OK);
  assert.equal(w.gw.count('requestMerge'), 2);
  assert.equal(r.report.decisions.length, 2);
  assert.equal(r.report.final_decision, 1);
  await w.done();
  const gh = decisionWith({ pr: 'pulls_http_502', up_to_date: 'no_pr', checks: 'not_completed: tests' });
  const x = await world({ requestMerge: [gh, gh, goodDecision()] });
  const r2 = await x.run({ sleep: async () => {} });
  assert.equal(r2.exit, EXIT.OK);
  assert.equal(x.gw.count('requestMerge'), 3);
  await x.done();
  const always = await world({ requestMerge: decisionWith({ pr: 'no_open_pr', up_to_date: 'no_pr', checks: 'not_completed: tests' }) });
  const r3 = await always.run({ sleep: async () => {} });
  assert.equal(r3.exit, EXIT.FAILED);
  assert.equal(r3.report.stop.code, 'ci_timeout');
  assert.match(r3.report.stop.detail, /pull request lookup/);
  assert.equal(always.gw.count('requestMerge'), 6);
  await always.done();
  for (const bad of ['more_than_one_open_pr', 'draft_or_unknown', 'head_sha_differs_from_the_pushed_head', 'base_is_not_the_default_branch', 'head_repo_differs_or_unknown', 'head_branch_differs', 'draft_or_unknown, head_sha_differs_from_the_pushed_head', 'no_open_pr, head_sha_differs_from_the_pushed_head']) {
    const y = await world({ requestMerge: decisionWith({ pr: bad, up_to_date: 'no_pr', checks: 'not_completed: tests' }) });
    const r4 = await y.run({ sleep: async () => {} });
    assert.equal(r4.exit, EXIT.FAILED, bad);
    assert.equal(r4.report.stop.code, 'not_eligible', bad);
    assert.equal(y.gw.count('requestMerge'), 1, bad);
    await y.done();
  }
  // a pr failure alone with other real failures is still final
  const z = await world({ requestMerge: decisionWith({ pr: 'no_open_pr', up_to_date: 'no_pr', checks: 'not_completed: tests', locked_paths: 'touches a locked path' }) });
  const r5 = await z.run({ sleep: async () => {} });
  assert.equal(r5.report.stop.code, 'not_eligible');
  assert.equal(z.gw.count('requestMerge'), 1);
  await z.done();
});

test('T12c each failed check\'s detail is recorded in the run report, cleaned to one printable line', async () => {
  const w = await world({ requestMerge: decisionWith({ pr: 'pulls_http_502\nsecond line \u00e9', up_to_date: 'no_pr', checks: 'x'.repeat(500) }) });
  const r = await w.run({ sleep: async () => {} });
  const d = r.report.decisions[0];
  assert.deepEqual(d.failing, ['pr', 'up_to_date', 'checks']);
  assert.equal(d.failing_detail.length, 3);
  assert.equal(d.failing_detail[0].name, 'pr');
  assert.equal(d.failing_detail[0].detail, 'pulls_http_502 second line ?');
  assert.equal(d.failing_detail[2].detail.length, 160);
  const text = readFileSync(r.files.text, 'utf8');
  assert.match(text, /\n {2}- pr: pulls_http_502 second line \?\n/);
  assert.match(text, /\n {2}- up_to_date: no_pr\n/);
  await w.done();
});

test('T17 two runs in a row: two reports, two endRun(ok), nothing shared', async () => {
  const env = makeEnv();
  const a = newTask(env, 'first-task'); const b = newTask(env, 'second-task');
  let call = 0;
  const gw = await startFakeGateway(env, { modelCall: (p) => { call += 1; const tgt = p.run_id.includes('first-task') ? a.target : b.target; return call % 2 === 1 ? writeReply(tgt) : finalReply(); } });
  let tick = 1000;
  const r1 = await runTask({ task: a.dir, config: env.config, deps: baseDeps({ now: () => (tick += 1000) }) });
  const r2 = await runTask({ task: b.dir, config: env.config, deps: baseDeps({ now: () => (tick += 1000) }) });
  assert.equal(r1.exit, 0); assert.equal(r2.exit, 0);
  assert.notEqual(r1.report.run_id, r2.report.run_id);
  assert.notEqual(r1.files.json, r2.files.json);
  assert.equal(gw.calls.filter((c) => c.method === 'endRun' && c.params.outcome === 'ok').length, 2);
  assert.ok(!existsSync(join(env.workdir_root, 'agent-run.lock')));
  await gw.close(); env.cleanup();
});

test('T20 review bounds', async () => {
  const waits = [];
  const approve = await world();
  await approve.run();
  assert.equal(approve.gw.count('requestReview'), 1);
  await approve.done();
  const block = await world({ requestReview: { verdict: 'block', reasons: ['no'] } });
  await block.run();
  assert.equal(block.gw.count('requestReview'), 1);
  await block.done();
  const un = await world({ requestReview: [{ error: { code: 'overseer_unavailable', message: 'down' } }, { verdict: 'approve', reasons: ['fine'] }] });
  const r1 = await un.run({ sleep: async (ms) => { waits.push(ms); } });
  assert.equal(un.gw.count('requestReview'), 2);
  assert.equal(r1.exit, EXIT.OK);
  assert.ok(waits.includes(0));
  await un.done();
  const two = await world({ requestReview: { error: { code: 'overseer_rate_limited', message: 'slow' } } });
  const r2 = await two.run();
  assert.equal(two.gw.count('requestReview'), 2);
  assert.equal(r2.exit, EXIT.FAILED);
  assert.equal(two.gw.count('requestMerge'), 0);
  await two.done();
  const cap = await world({ requestReview: { error: { code: 'review_cap', message: 'cap' } } });
  const r3 = await cap.run();
  assert.equal(cap.gw.count('requestReview'), 1);
  assert.equal(r3.exit, EXIT.FAILED);
  assert.match(readFileSync(r3.files.text, 'utf8'), /review:clear/);
  await cap.done();
  for (const code of ['overseer_cap_reached', 'same_vendor', 'runner_vendor_unknown', 'no_price', 'overseer_not_configured', 'credential']) {
    const w = await world({ requestReview: { error: { code, message: 'x' } } });
    const r = await w.run();
    assert.equal(w.gw.count('requestReview'), 1, code);
    assert.equal(r.exit, EXIT.FAILED, code);
    await w.done();
  }
});

test('the gateway losing the run is exit 5 and the loop sends nothing more', async () => {
  const w = await world({ modelCall: { error: { code: 'run_not_open', message: 'gone' } } });
  const r = await w.run();
  assert.equal(r.exit, EXIT.UNKNOWN);
  assert.equal(w.gw.methods().at(-1), 'modelCall');
  await w.done();
});

test('merge_outcome_unknown is exit 5 and names merge:resolve', async () => {
  const w = await world({ requestMerge: { error: { code: 'merge_outcome_unknown', message: 'an earlier merge' } } });
  const r = await w.run();
  assert.equal(r.exit, EXIT.UNKNOWN);
  assert.match(readFileSync(r.files.text, 'utf8'), /merge:resolve/);
  await w.done();
});
