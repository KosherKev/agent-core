import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync, existsSync, statSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempHome, writeSpecFor } from './gateway-helpers.js';
import { validateConfig, defaultConfig } from '../src/gateway/config.js';
import { startGateway } from '../src/gateway/cli.js';

const REPO = 'acme/widgets';
const OVS = { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] };
const LIVE = { merge_mode: 'live', live_repos: [REPO] };

// ---------- 1. config ----------
const rawWith = (github, overseer, providers) => ({ ...defaultConfig({ gatewayUid: 1, runnerUid: 2, socketDir: '/run/x' }), providers: providers ?? { mockprov: { base_url: 'http://127.0.0.1:9/v1' } }, ...(github ? { github } : {}), ...(overseer ? { overseer } : {}) });
const errs = (raw) => validateConfig(raw, '/tmp/h').errors;

test('config: live without live_repos, with an empty list, or without a valid overseer section each refuse with their own message', () => {
  assert.match(errs(rawWith({ merge_mode: 'live' }, OVS)).join(), /"live" requires github\.live_repos/);
  assert.match(errs(rawWith({ merge_mode: 'live', live_repos: [] }, OVS)).join(), /"live" requires github\.live_repos/);
  const noOv = errs(rawWith(LIVE, undefined)).join(); assert.match(noOv, /"live" requires a valid overseer section/);
  for (const bad of [{ provider: 'mockprov', model: 'm' }, { model: 'm', runner_vendors: ['anthropic'] }, { provider: 'mockprov', runner_vendors: ['anthropic'] }, { provider: 'mockprov', model: 'm', runner_vendors: [] }, { provider: 'mockprov', model: 'm', runner_vendors: ['A'] }]) {
    assert.match(errs(rawWith(LIVE, bad)).join(), /"live" requires a valid overseer section/, JSON.stringify(bad));
  }
  const ok = validateConfig(rawWith(LIVE, OVS), '/tmp/h'); assert.equal(ok.valid, true, ok.errors.join());
  assert.equal(ok.config.github.merge_mode, 'live'); assert.deepEqual([...ok.config.github.live_repos], [REPO]); assert.equal(ok.config.github.max_merges_per_day, 3);
});

test('config: a malformed live_repos entry is refused by index (the value is not echoed); duplicates, non-arrays and a bad cap too', () => {
  const secret = 'ghp_SHOULDNOTAPPEAR0123456789';
  for (const bad of [[secret], [REPO, 'no-slash'], [REPO, '../x/y'], [REPO, 'a/b/c'], [5], [REPO, ''], 'acme/widgets', { a: 1 }]) {
    const e = errs(rawWith({ merge_mode: 'dry_run', live_repos: bad })).join();
    assert.match(e, /github\.live_repos/, JSON.stringify(bad)); assert.ok(!e.includes(secret) && !e.includes('no-slash') && !e.includes('..'), e);
  }
  assert.match(errs(rawWith({ live_repos: [REPO, REPO] })).join(), /duplicate/);
  assert.match(errs(rawWith({ live_repos: [REPO, 'bad'] })).join(), /entry 1 must be owner\/repo/);
  for (const bad of [0, 21, 1.5, '3', null]) assert.match(errs(rawWith({ max_merges_per_day: bad })).join(), /max_merges_per_day must be an integer from 1 to 20/, String(bad));
  for (const good of [1, 3, 20]) assert.equal(validateConfig(rawWith({ max_merges_per_day: good }), '/tmp/h').config.github.max_merges_per_day, good);
});

test('config: off and dry_run behave as before (live_repos is allowed and ignored there); defaults are an empty list and a cap of 3', () => {
  for (const m of ['off', 'dry_run']) { const v = validateConfig(rawWith({ merge_mode: m }), '/tmp/h'); assert.equal(v.valid, true); assert.deepEqual([...v.config.github.live_repos], []); assert.equal(v.config.github.max_merges_per_day, 3); }
  assert.equal(validateConfig(rawWith({ merge_mode: 'dry_run', live_repos: [REPO] }), '/tmp/h').valid, true);
  assert.equal(validateConfig(rawWith(undefined), '/tmp/h').config.github.merge_mode, 'off');
  assert.match(errs(rawWith({ merge_mode: 'yes' })).join(), /must be "off", "dry_run" or "live"/);
});

const prices = (models) => { const f = join(mkdtempSync(join(tmpdir(), 'gw-prices-')), 'prices.json'); writeFileSync(f, JSON.stringify({ schema_version: '1', models })); return f; };
const PRICED = () => prices({ 'mockprov|m': { input_micro_per_mtok: 1, output_micro_per_mtok: 1 } });
const startLive = async ({ token = true, priceFile = PRICED(), riskFile, github = LIVE, overseer = OVS } = {}) => {
  const t = tempHome({ github, overseer, ...(token ? { githubToken: 'ghp_FAKEtokenFAKEtoken0123456789' } : {}) });
  return startGateway({ home: t.home, priceFile, ...(riskFile ? { riskFile } : {}) });
};

test('startup: live needs a GitHub token, a price entry for the overseer model and a valid risk table; each refuses with its own message; a complete setup starts', async () => {
  await assert.rejects(startLive({ token: false }), /requires a GitHub token in the credentials file/);
  await assert.rejects(startLive({ priceFile: prices({}) }), /requires a price entry for the overseer model/);
  const badRisk = join(mkdtempSync(join(tmpdir(), 'gw-risk-')), 'risk.json'); writeFileSync(badRisk, '{"version":2}');
  await assert.rejects(startLive({ riskFile: badRisk }), /risk table unusable/);
  await assert.rejects(startLive({ github: { merge_mode: 'live' } }), /requires github\.live_repos/);
  await assert.rejects(startLive({ overseer: null }), /requires a valid overseer section/);
  const { gw } = await startLive(); await gw.stop();
});

test('startup: off and dry_run start exactly as before, with no overseer and no live_repos', async () => {
  for (const m of ['off', 'dry_run']) {
    const t = tempHome({ github: { merge_mode: m } });
    const { gw } = await startGateway({ home: t.home }); await gw.stop();
  }
});

// ---------- 7. monotonic deadline ----------
import { mergeScenario, check as chk } from './gateway-fake-github.js';

const T0 = Date.parse('2026-11-30T10:00:00Z'); const H = 3600_000; const NS = 1_000_000n;
const OVCFG = { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] };
async function monoScenario() {
  const clock = { t: T0 }; const mono = { t: 5_000_000_000n };
  const s = await mergeScenario({ clock, mono, overseerCfg: OVCFG, grantOver: { expires_at: new Date(T0 + 2 * H).toISOString() } });
  const step = (wallMs, monoMs) => { clock.t += wallMs; mono.t += BigInt(monoMs) * NS; };
  // one probe per method; true when the call was refused because the grant expired
  const probe = async () => {
    const expiredErr = (r) => r.ok === false && (r.error.code === 'grant_expired' || /expired/.test(r.error.message));
    const push = await s.call('pushBranch', { run_id: 'r1', repo: 'acme/widgets', branch: 'task/t1', bundle_b64: 'AAAA' });
    const pr = await s.call('openPullRequest', { run_id: 'r1' });
    const rev = await s.call('requestReview', { run_id: 'r1' });
    const mrg = await s.call('requestMerge', { run_id: 'r1' });
    return { pushBranch: expiredErr(push), openPullRequest: expiredErr(pr), requestReview: expiredErr(rev), requestMerge: mrg.ok && /grant_expired/.test(chk(mrg, 'run').detail), raw: { push, pr, rev, mrg } };
  };
  return { ...s, clock, mono, step, probe };
}
const none = { pushBranch: false, openPullRequest: false, requestReview: false, requestMerge: false };
const all = { pushBranch: true, openPullRequest: true, requestReview: true, requestMerge: true };
const flags = (p) => ({ pushBranch: p.pushBranch, openPullRequest: p.openPullRequest, requestReview: p.requestReview, requestMerge: p.requestMerge });

test('monotonic deadline: a normal run works until expiry on all four methods; at expiry all four are refused as expired', async () => {
  const s = await monoScenario();
  try {
    assert.deepEqual(flags(await s.probe()), none);
    s.step(H, H); assert.deepEqual(flags(await s.probe()), none, 'one hour in, one hour left');
    s.step(H + 1000, H + 1000); assert.deepEqual(flags(await s.probe()), all);
  } finally { await s.close(); }
});

test('monotonic deadline: a wall clock stepped BACK 1 h or 1 s does not make an expired run valid (the wall test alone would pass)', async () => {
  for (const [elapsed, back] of [[2 * H + 1000, H], [2 * H + 500, 1000]]) {
    const s = await monoScenario();
    try {
      s.step(elapsed, elapsed); // really a little over 2 h later: expired
      s.clock.t -= back; // the wall clock steps backwards
      assert.ok(s.clock.t < T0 + 2 * H, 'the wall clock now says the grant is still valid');
      assert.deepEqual(flags(await s.probe()), all, `back ${back}`);
    } finally { await s.close(); }
  }
});

test('monotonic deadline: control: the same wall time with the monotonic clock NOT advanced is still valid, so the refusal above comes from the monotonic deadline', async () => {
  const s = await monoScenario();
  try {
    s.step(H, 1000); // the wall clock says 1 h later, the process says 1 s later: valid on both
    assert.deepEqual(flags(await s.probe()), none);
  } finally { await s.close(); }
});

test('monotonic deadline: a wall clock stepped FORWARD past expiry ends the run on all four methods (fail closed)', async () => {
  const s = await monoScenario();
  try {
    s.step(3 * H, 1000);
    assert.deepEqual(flags(await s.probe()), all);
  } finally { await s.close(); }
});

test('monotonic deadline: an openRun with a grant that has hours left stores a deadline that a backward step cannot move; the stub really steps the clock the code sees', async () => {
  const s = await monoScenario();
  try {
    const before = (await s.call('requestMerge', { run_id: 'r1' })).result;
    s.clock.t -= 1000 * H; // far into the past
    s.mono.t += 3n * BigInt(H) * NS; // 3 h really pass
    const after = (await s.call('requestMerge', { run_id: 'r1' })).result;
    assert.equal(chk({ result: before }, 'run').ok, true);
    assert.equal(chk({ result: after }, 'run').ok, false); assert.match(chk({ result: after }, 'run').detail, /grant_expired/);
  } finally { await s.close(); }
});

// ---------- 2-6. the live merge ----------
import { MERGE_SHA, HEAD, TIP, TOKEN, goodWorld } from './gateway-fake-github.js';
import { mergeTitle } from '../src/gateway/merge.js';
import { readHold, writeHold, removeHold, scanMerges, countForDay, dayKey, holdPath } from '../src/gateway/mergelog.js';

const liveS = (o = {}) => { const { tempOpts, ...rest } = o; return mergeScenario({ mode: 'live', overseerCfg: OVCFG, tempOpts: { live_repos: [REPO], ...tempOpts }, ...rest }); };
const puts = (s) => s.fake.requests.filter((q) => q.method === 'PUT');
const kinds = (s) => s.lines().map((l) => l.kind);
const mergeCall = (s, id = 'r1') => s.call('requestMerge', { run_id: as(s, id) });
const TEMPLATE = (sha, taskId, runId) => JSON.stringify({ sha, merge_method: 'merge', commit_title: `Merge task ${taskId} (run ${runId})` });

test('live: a confirmed merge makes exactly one PUT with the exact body, records attempt then result, marks the run merged, and a second call makes no request at all', async () => {
  let attemptSeenAtPut = null; let s;
  s = await liveS({ override: (req) => { if (req.method === 'PUT') attemptSeenAtPut = existsSync(s.merges) && readFileSync(s.merges, 'utf8').includes('"kind":"merge_attempt"'); } });
  try {
    const r = await mergeCall(s);
    assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.result.mode, 'live'); assert.equal(r.result.eligible, true);
    assert.deepEqual(r.result.merge, { merged: true, merge_commit_sha: MERGE_SHA, prev_main_sha: TIP });
    assert.equal(puts(s).length, 1); assert.equal(puts(s)[0].body, TEMPLATE(HEAD, 't1', 'r1')); assert.equal(puts(s)[0].pathname, '/repos/acme/widgets/pulls/7/merge');
    assert.equal(attemptSeenAtPut, true, 'the attempt line was on disk before the PUT arrived');
    assert.deepEqual(kinds(s), ['requestMerge', 'merge_attempt', 'merge_result']);
    const [, att, res] = s.lines();
    assert.deepEqual({ run_id: att.run_id, repo: att.repo, pr: att.pr, head_sha: att.head_sha, prev_main_sha: att.prev_main_sha }, { run_id: 'r1', repo: REPO, pr: 7, head_sha: HEAD, prev_main_sha: TIP });
    assert.equal(res.merged, true); assert.equal(res.merge_commit_sha, MERGE_SHA); assert.equal(res.prev_main_sha, TIP); assert.equal(typeof res.ts, 'string');
    assert.equal(statSync(s.merges).mode & 0o777, 0o600);
    const before = s.fake.requests.length;
    const again = await mergeCall(s);
    assert.equal(again.ok, true); assert.equal(again.result.merge.merged, true); assert.equal(again.result.merge.merge_commit_sha, MERGE_SHA); assert.equal(again.result.merge.already_recorded, true);
    assert.equal(s.fake.requests.length, before, 'no GitHub request of any kind'); assert.equal(puts(s).length, 1); assert.equal(kinds(s).length, 3);
    // the body holds nothing but the template: no commit_message, no runner field
    assert.deepEqual(Object.keys(JSON.parse(puts(s)[0].body)), ['sha', 'merge_method', 'commit_title']);
  } finally { await s.close(); }
});

test('live: GitHub refusing the merge (405, 409, 422, 403, 404) is recorded as merged:false with an error class only, the run is not marked merged, nothing is retried, no hold', async () => {
  for (const [status, cls] of [[405, 'http_405'], [409, 'http_409'], [422, 'http_422'], [403, 'rate_limited'], [404, 'http_404']]) {
    const s = await liveS({ override: (req) => (req.method === 'PUT' ? { status, body: { message: 'SECRET BODY TEXT the gateway must never log' } } : undefined) });
    try {
      const r = await mergeCall(s);
      assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(r.result.merge, { merged: false, outcome: 'merge_failed', error: cls });
      assert.equal(puts(s).length, 1, 'one PUT, no retry');
      const res = s.lines().find((l) => l.kind === 'merge_result'); assert.equal(res.merged, false); assert.equal(res.error, cls); assert.equal('outcome' in res, false);
      assert.ok(!readFileSync(s.merges, 'utf8').includes('SECRET BODY'), 'a response body is never logged');
      assert.equal(readHold(s.config.home), null);
      assert.equal(scanMerges(s.config.runs_dir).pending.length, 0);
    } finally { await s.close(); }
  }
});

test('live: a network error and a timeout leave the outcome unknown: result merged:false merge_unconfirmed, the hold file, no retry', async () => {
  for (const [name, o, extra] of [['network', { destroy: true }, {}], ['timeout', { delay: 3000, status: 200, body: {} }, { ghTimeoutMs: 300 }]]) {
    const s = await liveS({ override: (req) => (req.method === 'PUT' ? o : undefined), ...extra });
    try {
      const r = await mergeCall(s);
      assert.equal(r.ok, false); assert.equal(r.error.code, 'merge_unconfirmed', name);
      assert.equal(puts(s).length, 1);
      const res = s.lines().find((l) => l.kind === 'merge_result'); assert.equal(res.merged, false); assert.equal(res.outcome, 'merge_unconfirmed'); assert.equal(res.error, name);
      assert.equal(readHold(s.config.home)?.reason, 'merge_unconfirmed');
      assert.equal(statSync(holdPath(s.config.home)).mode & 0o777, 0o600);
    } finally { await s.close(); }
  }
});

test('live: 200 but the PR does not read as merged, or the merge commit\'s first parent is not the tip seen before the call: merge_unconfirmed and the hold file', async () => {
  for (const [name, patch] of [['not merged', (w) => { w.mergeApplies = false; }], ['first parent differs', (w) => { w.mergeParent = 'e'.repeat(40); }]]) {
    const world = goodWorld(); patch(world);
    const s = await liveS({ world });
    try {
      const r = await mergeCall(s);
      assert.equal(r.ok, false, name); assert.equal(r.error.code, 'merge_unconfirmed', name);
      const res = s.lines().find((l) => l.kind === 'merge_result'); assert.equal(res.merged, false); assert.equal(res.outcome, 'merge_unconfirmed');
      assert.equal(readHold(s.config.home)?.reason, 'merge_unconfirmed', name);
      // and the next call, on this run, is refused without any further PUT
      const next = await mergeCall(s); assert.equal(next.ok, false); assert.equal(next.error.code, 'merge_hold');
      assert.equal(puts(s).length, 1);
    } finally { await s.close(); }
  }
});

test('live: a PR that is already merged when first read is refused already_merged with no PUT', async () => {
  const world = goodWorld(); world.pr = { ...world.pr, merged: true };
  const s = await liveS({ world });
  try {
    const r = await mergeCall(s); assert.equal(r.ok, false); assert.equal(r.error.code, 'already_merged');
    assert.equal(puts(s).length, 0); assert.deepEqual(kinds(s), ['requestMerge']);
  } finally { await s.close(); }
});

test('live: when the second evaluation differs from the first, the call is refused decision_changed with no attempt line and no PUT', async () => {
  const world = goodWorld(); let checkRunCalls = 0;
  const s = await liveS({ world, override: (req) => { if (req.method === 'GET' && /check-runs/.test(req.url) && ++checkRunCalls === 2) return { body: { total_count: 1, check_runs: [{ id: 1, name: 'tests', status: 'completed', conclusion: 'failure', head_sha: HEAD, app: { id: 15368 } }] } }; } });
  try {
    const r = await mergeCall(s); assert.equal(r.ok, false); assert.equal(r.error.code, 'decision_changed');
    assert.equal(puts(s).length, 0); assert.deepEqual(kinds(s), ['requestMerge']);
  } finally { await s.close(); }
});

test('live: a head that moved between the evaluations (a different PR head or default tip) is decision_changed', async () => {
  for (const what of ['tip', 'pr']) {
    const world = goodWorld(); let n = 0;
    const s = await liveS({ world, override: (req) => {
      if (req.method !== 'GET') return undefined;
      if (what === 'tip' && /\/branches\//.test(req.url) && ++n === 2) return { body: { commit: { sha: 'f'.repeat(40) } } };
      if (what === 'pr' && /\/pulls\/7$/.test(req.url) && ++n === 2) return { body: { ...world.pr, head: { ...world.pr.head, sha: 'f'.repeat(40) } } };
      return undefined;
    } });
    try { const r = await mergeCall(s); assert.equal(r.ok, false, what); assert.equal(r.error.code, 'decision_changed', what); assert.equal(puts(s).length, 0); } finally { await s.close(); }
  }
});

test('live: a dry run decision that is not eligible is returned as before: no attempt, no PUT', async () => {
  const world = goodWorld(); world.pr = { ...world.pr, mergeable_state: 'dirty' };
  const s = await liveS({ world });
  try { const r = await mergeCall(s); assert.equal(r.ok, true); assert.equal(r.result.eligible, false); assert.equal(r.result.mode, 'live'); assert.equal(puts(s).length, 0); assert.deepEqual(kinds(s), ['requestMerge']); } finally { await s.close(); }
});

test('live: a repo that is not in live_repos is a dry run only; off and dry_run never reach a PUT', async () => {
  const a = await liveS({ tempOpts: { live_repos: ['other/repo'] } });
  try { const r = await mergeCall(a); assert.equal(r.ok, true); assert.equal(r.result.mode, 'dry_run'); assert.equal(r.result.eligible, true); assert.equal(r.result.would_merge, false); assert.equal(puts(a).length, 0); assert.deepEqual(kinds(a), ['requestMerge']); } finally { await a.close(); }
  const b = await mergeScenario({ mode: 'dry_run', overseerCfg: OVCFG, tempOpts: { live_repos: [REPO] } });
  try { const r = await mergeCall(b); assert.equal(r.result.mode, 'dry_run'); assert.equal(puts(b).length, 0); } finally { await b.close(); }
});

test('live: the body is byte for byte the template for a table of run ids and task ids, and holds no field from the runner; the title cannot be broken', async () => {
  for (const [runId, taskId] of [['r1', 't1'], ['a.b_c:d-e', 'task.x-1'], ['RUN-000.1', 'T_9'], ['x'.repeat(100), 'y'.repeat(60)], ['9', '0']]) {
    const s = await liveS({ runId, taskId });
    try {
      const r = await mergeCall(s, runId); assert.equal(r.ok, true, `${runId} ${JSON.stringify(r)}`); assert.equal(r.result.merge.merged, true);
      assert.equal(puts(s).length, 1); assert.equal(puts(s)[0].body, TEMPLATE(HEAD, taskId, runId));
      const body = JSON.parse(puts(s)[0].body); assert.deepEqual(Object.keys(body), ['sha', 'merge_method', 'commit_title']); assert.equal(body.merge_method, 'merge');
    } finally { await s.close(); }
  }
  // characters outside the pattern (a task id is any string in the grant) never reach the title unchanged
  for (const bad of ['a"b', 'a\nb', 'a)b (run x', 'ab‮', 'a b', '<script>', 'x'.repeat(500)]) {
    const t = mergeTitle(bad, 'r1'); assert.match(t, /^Merge task [A-Za-z0-9._:?-]{1,100} \(run r1\)$/, JSON.stringify(t)); assert.ok(!/[\n"<> ]/.test(t.replace(/^Merge task | \(run r1\)$/g, '')));
  }
  const t2 = mergeTitle('t', 'a.b_c:d-e'); assert.equal(t2, 'Merge task t (run a.b_c:d-e)');
});

// ---------- helpers for the next tests ----------
import { join as pjoin } from 'node:path';
import { main, EXIT, USAGE } from '../src/gateway/cli.js';
import { recordMerge } from '../src/gateway/merge.js';

/**
 * A second run on the same gateway. One run per grant (2026-12-22): it gets its own task and grant (task id `<t1>-<id>`), with the same
 * spec, push record and approving review as r1 except for the branch. `as(s, id)` points the fake PR at that run's branch before a call.
 */
async function addRun(s, id) {
  const taskId = `${s.grant.task_id}-${id}`;
  const grant = { ...s.grant, task_id: taskId };
  writeSpecFor(s.config, grant, 'Write docs/a.md saying hello.');
  const o = await s.call('openRun', { run_id: id, grant }); assert.equal(o.ok, true, JSON.stringify(o));
  const fn = id.replace(/:/g, '_');
  for (const [from, to] of [[s.pushes, `${fn}.pushes.jsonl`], [s.reviews, `${fn}.reviews.jsonl`]]) {
    const j = JSON.parse(readFileSync(from, 'utf8').split('\n')[0]); j.run_id = id; j.branch = `task/${taskId}`;
    writeFileSync(pjoin(s.config.runs_dir, to), `${JSON.stringify(j)}\n`, { mode: 0o600 });
  }
  (s.branches ??= { r1: `task/${s.grant.task_id}` })[id] = `task/${taskId}`;
}
/** Point the fake GitHub PR at the branch of run `id` (r1 by default), then make the merge call for that run. */
const as = (s, id = 'r1') => { if (s.branches) s.world.pr = { ...s.world.pr, head: { ...s.world.pr.head, ref: s.branches[id] } }; return id; };
const cli = async (s, argv, { uid = s.config.identities.gateway_uid, now } = {}) => {
  const out = []; const err = [];
  const code = await main(argv, { env: { AGENT_HOME: s.t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => uid, ping: async () => null, github: { getPull: async () => ({ state: 'open' }) }, ...(now ? { now } : {}) } });
  return { code, out: out.join('\n'), err: err.join('\n') };
};
const failResult = { record: (dir, id, rec) => { if (rec.kind === 'merge_result') throw new Error('disk gone'); return recordMerge(dir, id, rec); } };

// ---------- crash safety ----------
test('crash safety: a failure after the attempt line and before the result line leaves an attempt with no result; the report flags it; the next call (any run) is refused; release needs a resolution (or --force)', async () => {
  const world = goodWorld(); world.mergeApplies = false;
  const s = await liveS({ world, mergeDeps: failResult });
  try {
    await addRun(s, 'r2');
    const r = await mergeCall(s); assert.equal(r.ok, false); assert.equal(r.error.code, 'internal');
    assert.equal(puts(s).length, 1); assert.deepEqual(kinds(s), ['requestMerge', 'merge_attempt']);
    assert.equal(scanMerges(s.config.runs_dir).pending.length, 1);
    const rep = await cli(s, ['merge:report']); assert.match(rep.out, /^\*\*\* UNKNOWN MERGE OUTCOME: run r1 /m);
    const again = await mergeCall(s); assert.equal(again.ok, false); assert.equal(again.error.code, 'merge_outcome_unknown');
    const other = await mergeCall(s, 'r2'); assert.equal(other.ok, false); assert.equal(other.error.code, 'merge_outcome_unknown');
    assert.equal(puts(s).length, 1, 'no further PUT from either run');
    // release: refused until the outcome is resolved; --force overrides
    assert.equal((await cli(s, ['merge:hold', 'crash'])).code, EXIT.OK);
    const rel = await cli(s, ['merge:release']); assert.equal(rel.code, EXIT.FAILED); assert.match(rel.err, /unknown outcome/); assert.match(rel.err, /r1/); assert.ok(readHold(s.config.home));
    const res = await cli(s, ['merge:resolve', 'r1', '--not-merged', '--note', 'checked GitHub: not merged']); assert.equal(res.code, EXIT.OK, res.err);
    assert.equal(statSync(s.merges).mode & 0o777, 0o600);
    assert.equal(kinds(s).at(-1), 'merge_resolution'); assert.equal(s.lines().at(-1).merged, false);
    assert.equal(scanMerges(s.config.runs_dir).pending.length, 0);
    const ok = await cli(s, ['merge:release']); assert.equal(ok.code, EXIT.OK); assert.equal(readHold(s.config.home), null);
    // --force releases while unresolved outcomes remain, and they still block merging
    const w2 = await liveS({ world: Object.assign(goodWorld(), { mergeApplies: false }), mergeDeps: failResult });
    try {
      await mergeCall(w2); await cli(w2, ['merge:hold']);
      const force = await cli(w2, ['merge:release', '--force']); assert.equal(force.code, EXIT.OK); assert.equal(readHold(w2.config.home), null); assert.match(force.out, /still block/);
      assert.equal((await mergeCall(w2)).error.code, 'merge_outcome_unknown');
    } finally { await w2.close(); }
  } finally { await s.close(); }
});

test('crash safety: an unknown outcome resolved as merged counts as a merge (and a merge_unconfirmed result needs a resolution before release)', async () => {
  const world = goodWorld(); world.mergeApplies = false;
  const s = await liveS({ world });
  try {
    const r = await mergeCall(s); assert.equal(r.error.code, 'merge_unconfirmed');
    assert.ok(readHold(s.config.home));
    assert.equal((await cli(s, ['merge:release'])).code, EXIT.FAILED, 'a merge_unconfirmed result is unresolved');
    assert.equal((await cli(s, ['merge:resolve', 'r1', '--merged', '--sha', MERGE_SHA, '--unverified', '--note', 'merged by hand on GitHub'])).code, EXIT.OK);
    assert.equal(countForDay(scanMerges(s.config.runs_dir), dayKey(Date.now())), 1);
    assert.equal((await cli(s, ['merge:release'])).code, EXIT.OK);
  } finally { await s.close(); }
});

test('merge:resolve: argument and state errors; gateway user only; nothing to resolve is refused', async () => {
  const s = await liveS();
  try {
    for (const argv of [['merge:resolve'], ['merge:resolve', 'r1'], ['merge:resolve', 'r1', '--merged'], ['merge:resolve', 'r1', '--merged', '--not-merged', '--note', 'x'], ['merge:resolve', 'r1', '--merged', '--sha', MERGE_SHA, '--note', ''], ['merge:resolve', '../x', '--merged', '--sha', MERGE_SHA, '--note', 'x'], ['merge:resolve', 'r1', '--merged', '--sha', MERGE_SHA, '--note', 'x', '--extra']]) assert.equal((await cli(s, argv)).code, EXIT.USAGE, argv.join(' '));
    const none = await cli(s, ['merge:resolve', 'r1', '--merged', '--sha', MERGE_SHA, '--note', 'x']); assert.equal(none.code, EXIT.FAILED); assert.match(none.err, /nothing to resolve/);
    for (const c of ['merge:hold', 'merge:release', 'merge:report']) { const r = await cli(s, [c], { uid: s.config.identities.gateway_uid + 1 }); assert.equal(r.code, EXIT.FAILED, c); assert.match(r.err, /only the gateway user/); }
    assert.equal(readHold(s.config.home), null);
    assert.match(USAGE, /merge:hold/); assert.match(USAGE, /merge:release \[--force\]/); assert.match(USAGE, /merge:resolve <run_id>/);
  } finally { await s.close(); }
});

// ---------- cap ----------
const seedMerge = (s, ts, id = 'old1') => appendFileSync(pjoin(s.config.runs_dir, `${id}.merges.jsonl`), [{ kind: 'merge_attempt', run_id: id, repo: REPO, pr: 1, head_sha: HEAD, prev_main_sha: TIP, ts }, { kind: 'merge_result', run_id: id, merged: true, merge_commit_sha: MERGE_SHA, prev_main_sha: TIP, ts }].map((l) => JSON.stringify(l)).join('\n') + '\n', { mode: 0o600 });

test('cap: exactly at the cap the call finishes, the next is refused daily_cap_reached; the day rolls over at UTC midnight', async () => {
  const clock = { t: Date.parse('2026-11-30T23:59:00Z') };
  const world = goodWorld();
  const s = await liveS({ world, clock, overseerCfg: { ...OVCFG, review_ttl_seconds: 86400 }, tempOpts: { max_merges_per_day: 2 } });
  try {
    await addRun(s, 'r2');
    seedMerge(s, '2026-11-30T08:00:00.000Z'); seedMerge(s, '2026-11-29T08:00:00.000Z', 'old0'); // yesterday does not count
    const a = await mergeCall(s); assert.equal(a.ok, true, JSON.stringify(a)); assert.equal(a.result.merge.merged, true, 'seeded 1 + this one = the cap exactly, and it finishes');
    world.pr = { ...goodWorld().pr, head: { ...world.pr.head } }; // the next PR reads as open again
    const b = await mergeCall(s, 'r2'); assert.equal(b.ok, false); assert.equal(b.error.code, 'daily_cap_reached');
    assert.equal(puts(s).length, 1);
    clock.t = Date.parse('2026-12-01T00:01:00Z'); // after UTC midnight
    const c = await mergeCall(s, 'r2'); assert.equal(c.ok, true, JSON.stringify(c)); assert.equal(c.result.merge.merged, true); assert.equal(puts(s).length, 2);
  } finally { await s.close(); }
});

test('cap: countForDay counts confirmed merges and attempts with no result on that UTC day, nothing from other days; a not-merged resolution does not count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-cap-'));
  const L = (o) => `${JSON.stringify(o)}\n`;
  writeFileSync(join(dir, 'a.merges.jsonl'), L({ kind: 'merge_attempt', run_id: 'a', ts: '2026-11-30T01:00:00.000Z' }) + L({ kind: 'merge_result', run_id: 'a', merged: true, ts: '2026-11-30T01:00:01.000Z' }) + L({ kind: 'requestMerge', run_id: 'a', ts: '2026-11-30T01:00:01.000Z' }));
  writeFileSync(join(dir, 'b.merges.jsonl'), L({ kind: 'merge_attempt', run_id: 'b', ts: '2026-11-30T02:00:00.000Z' }));
  writeFileSync(join(dir, 'c.merges.jsonl'), L({ kind: 'merge_attempt', run_id: 'c', ts: '2026-11-30T03:00:00.000Z' }) + L({ kind: 'merge_resolution', run_id: 'c', merged: false, note: 'n', ts: '2026-11-30T04:00:00.000Z' }));
  writeFileSync(join(dir, 'd.merges.jsonl'), L({ kind: 'merge_attempt', run_id: 'd', ts: '2026-11-29T23:59:59.999Z' }) + L({ kind: 'merge_result', run_id: 'd', merged: true, ts: '2026-11-29T23:59:59.999Z' }) + L({ kind: 'merge_attempt', run_id: 'd', ts: '2026-12-01T00:00:00.000Z' }));
  const scan = scanMerges(dir);
  assert.equal(countForDay(scan, '2026-11-30'), 2, 'one confirmed + one unresolved attempt');
  assert.equal(countForDay(scan, '2026-11-29'), 1); assert.equal(countForDay(scan, '2026-12-01'), 1);
  assert.deepEqual(scan.pending.map((a) => a.run_id).sort(), ['b', 'd']);
  writeFileSync(join(dir, 'e.merges.jsonl'), 'not json\n'); assert.throws(() => scanMerges(dir));
});

// ---------- global lock ----------
test('global lock: a second live call while one is in flight is busy with no PUT of its own; the lock is released after a thrown error', async () => {
  const world = goodWorld(); world.mergeApplies = false;
  const s = await liveS({ world, override: (req) => (req.method === 'PUT' ? { delay: 700, body: { sha: MERGE_SHA, merged: true } } : undefined) });
  try {
    await addRun(s, 'r2');
    const first = mergeCall(s);
    for (let i = 0; i < 200 && !puts(s).length; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(puts(s).length, 1, 'the first call is at its PUT');
    const second = await mergeCall(s, 'r2'); assert.equal(second.ok, false); assert.equal(second.error.code, 'busy'); assert.match(second.error.message, /another live merge/);
    assert.equal(puts(s).length, 1);
    await first;
  } finally { await s.close(); }
  let boom = true;
  const t = await liveS({ mergeDeps: { hooks: { afterAttempt: () => { if (boom) { boom = false; throw new Error('boom'); } } } } });
  try {
    await addRun(t, 'r2');
    const x = await mergeCall(t); assert.equal(x.ok, false); assert.equal(x.error.code, 'internal');
    const y = await mergeCall(t, 'r2'); assert.notEqual(y.error.code, 'busy', 'the lock was released'); assert.equal(y.error.code, 'merge_outcome_unknown');
    assert.equal(puts(t).length, 0, 'the throw came before any PUT');
  } finally { await t.close(); }
});

// ---------- hold file ----------
test('hold file: present means live refuses merge_hold (decision line logged, no PUT); merge:release removes it; merge:hold creates it 0600; garbage in the file still holds', async () => {
  const s = await liveS();
  try {
    assert.equal((await cli(s, ['merge:hold', 'maintenance window'])).code, EXIT.OK);
    assert.equal(statSync(holdPath(s.config.home)).mode & 0o777, 0o600); assert.equal(readHold(s.config.home).reason, 'maintenance window');
    const held = await mergeCall(s); assert.equal(held.ok, false); assert.equal(held.error.code, 'merge_hold'); assert.equal(s.lines()[0].hold, 'maintenance window');
    assert.equal(puts(s).length, 0); assert.deepEqual(kinds(s), ['requestMerge']);
    assert.match((await cli(s, ['merge:hold', 'again'])).out, /already on hold/);
    const rel = await cli(s, ['merge:release']); assert.equal(rel.code, EXIT.OK); assert.equal(existsSync(holdPath(s.config.home)), false);
    assert.match((await cli(s, ['merge:release'])).out, /nothing to release/);
    writeFileSync(holdPath(s.config.home), 'garbage', { mode: 0o600 });
    const g = await mergeCall(s); assert.equal(g.error.code, 'merge_hold'); assert.equal(puts(s).length, 0); removeHold(s.config.home);
    const live = await mergeCall(s); assert.equal(live.ok, true); assert.equal(live.result.mode, 'live'); assert.equal(live.result.merge.merged, true); assert.equal(puts(s).length, 1);
  } finally { await s.close(); }
});

// ---------- report and status ----------
test('merge:report lists live merges with both shas, unknown outcomes prominently and the hold state; status shows live_repos, today against the cap and the hold', async () => {
  const s = await liveS({ tempOpts: { max_merges_per_day: 5 } });
  try {
    const r = await mergeCall(s); assert.equal(r.result.merge.merged, true);
    await cli(s, ['merge:hold', 'checking']);
    const rep = await cli(s, ['merge:report']);
    assert.match(rep.out, new RegExp(`^LIVE MERGE: run r1 +acme/widgets PR 7 +merge_commit_sha ${MERGE_SHA} +prev_main_sha ${TIP}`, 'm'));
    assert.match(rep.out, /^merge hold: ON \(checking/m);
    const st = await cli(s, ['status']);
    assert.match(st.out, /^merge_mode: live$/m); assert.match(st.out, /^merge live_repos: acme\/widgets$/m); assert.match(st.out, /^merge today \(UTC\): 1 of 5$/m); assert.match(st.out, /^merge hold: ON \(checking/m);
    for (const secret of [TOKEN]) assert.ok(!st.out.includes(secret) && !rep.out.includes(secret));
    await cli(s, ['merge:release']);
    assert.match((await cli(s, ['status'])).out, /^merge hold: none$/m);
  } finally { await s.close(); }
  // dry_run homes print nothing new in status
  const d = await mergeScenario({ mode: 'dry_run', overseerCfg: OVCFG });
  try { const st = await cli(d, ['status']); assert.ok(!/live_repos|merge today|merge hold/.test(st.out)); } finally { await d.close(); }
});

test('hold file: one that appears while the first evaluation is running still stops the merge (refused merge_hold, no attempt, no PUT)', async () => {
  let s; let done = false;
  s = await liveS({ override: (req) => { if (!done && req.method === 'GET' && /\/branches\//.test(req.url)) { done = true; writeHold(s.config.home, { reason: 'late hold', ts: new Date().toISOString() }); } } });
  try {
    const r = await mergeCall(s); assert.equal(r.ok, false); assert.equal(r.error.code, 'merge_hold');
    assert.equal(puts(s).length, 0); assert.deepEqual(kinds(s), ['requestMerge']);
  } finally { await s.close(); }
});
