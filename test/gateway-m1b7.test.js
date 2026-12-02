import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeScenario, goodWorld, startFakeGithub, check, TOKEN, HEAD, TIP, REPO, FUTURE } from './gateway-fake-github.js';
import { tempHome, makeGrant, approveAllIn, writeSpecFor, startMock, chatOk, FREE_MODEL } from './gateway-helpers.js';
import { createGatewayApi } from '../src/gateway/api.js';
import { createFileLedgerStore } from '../src/gateway/store.js';
import { createRunStore } from '../src/gateway/runs.js';
import { loadCredentials } from '../src/gateway/credentials.js';
import { createSpendSink, parsePriceTable } from '../src/grant/index.js';
import { parseVerdict, readReviews } from '../src/gateway/overseer.js';

// ---------- 1. approve needs real reasons ----------
const approve = (reasons) => JSON.stringify(reasons === undefined ? { verdict: 'approve' } : { verdict: 'approve', reasons });
const NR = { verdict: 'block', reasons: ['approve_without_reason'], unparseable: true };

test('parseVerdict: an approve with 1 or 5 usable reasons is valid (200 characters is allowed)', () => {
  assert.deepEqual(parseVerdict(approve(['fine'])), { verdict: 'approve', reasons: ['fine'] });
  assert.deepEqual(parseVerdict(approve(['1', '2', '3', '4', '5'])), { verdict: 'approve', reasons: ['1', '2', '3', '4', '5'] });
  assert.equal(parseVerdict(approve(['x'.repeat(200)])).verdict, 'approve');
});
test('parseVerdict: an approve with 0 reasons, 6 reasons, a 201-character reason, a blank reason, a non-string reason or no reasons field is block approve_without_reason', () => {
  for (const r of [[], ['1', '2', '3', '4', '5', '6'], ['x'.repeat(201)], [' \t\n'], [''], ['ok', '  '], [5], ['ok', null], undefined]) assert.deepEqual(parseVerdict(approve(r)), NR, JSON.stringify(r));
  assert.deepEqual(parseVerdict('{"verdict":"approve","reasons":"fine"}').reasons, ['unparseable'], 'a non-array reasons field is still unparseable');
});
test('parseVerdict: a block with the same malformed reasons stays a block with today\'s lenient handling', () => {
  for (const r of [[], ['1', '2', '3', '4', '5', '6'], ['x'.repeat(201)], [' '], [5]]) { const v = parseVerdict(JSON.stringify({ verdict: 'block', reasons: r })); assert.equal(v.verdict, 'block'); assert.notEqual(v.reasons[0], 'approve_without_reason'); assert.equal(v.unparseable, undefined); }
  assert.deepEqual(parseVerdict('{"verdict":"block"}'), { verdict: 'block', reasons: [] });
  assert.deepEqual(parseVerdict('{"verdict":"block","reasons":["no"]}'), { verdict: 'block', reasons: ['no'] });
});

const PRICES = parsePriceTable({ schema_version: '1', models: { 'ovp|ov-model': { input_micro_per_mtok: 1_000_000, output_micro_per_mtok: 1_000_000 } } });
async function reviewScenario(handler, calls) {
  const mock = await startMock(() => { calls.n += 1; return handler(); });
  const world = goodWorld(); world.compare = { files: [{ filename: 'docs/a.md', status: 'added', patch: '@@ -0,0 +1 @@\n+hello\n' }] };
  const fake = await startFakeGithub(world);
  const t = tempHome({ github: { api_base: fake.url, merge_mode: 'dry_run' }, githubToken: TOKEN, overseer: { provider: 'ovp', model: 'ov-model', runner_vendors: ['anthropic'] }, extraProviders: { ovp: { base_url: mock.url, key: 'sk-ov-SECRETKEY-for-tests-0123456789abcdef' } } });
  const credentials = loadCredentials(t.config.credentials_file);
  const api = createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials, priceTable: PRICES, approvals: approveAllIn(t.config), makeSink: (id) => createSpendSink(join(t.config.runs_dir, `${id}.spend.jsonl`), (x) => x) });
  let n = 0; const call = (method, params) => api.handle({ id: ++n, method, params });
  const grant = makeGrant({ task_id: 't1', scope: { repos: [REPO], paths: ['docs/', 'src/'] }, allowed_risk_tiers: ['low', 'medium'], expires_at: FUTURE });
  assert.equal((await call('openRun', { run_id: 'r1', grant })).ok, true);
  assert.equal((await call('reserve', { run_id: 'r1', provider: 'mockprov', model: FREE_MODEL, input: [{ role: 'user', content: 'x' }] })).ok, true);
  writeSpecFor(t.config, grant, 'Write docs/a.md saying hello.');
  writeFileSync(join(t.config.runs_dir, 'r1.pushes.jsonl'), `${JSON.stringify({ ts: '2026-11-29T00:00:00.000Z', run_id: 'r1', repo: REPO, branch: 'task/t1', head_sha: HEAD, base_sha: TIP, changed_paths: ['docs/a.md'], bundle_sha256: 'f'.repeat(64) })}\n`, { mode: 0o600 });
  return { call, t, close: async () => { await mock.close(); await fake.close(); } };
}
test('an approve without a reason is recorded and counted like an unparseable one: block line, overseer check blocked, one model call (no retry), not eligible', async () => {
  for (const reply of [approve([]), approve(['x'.repeat(201)]), approve(undefined)]) {
    const calls = { n: 0 };
    const s = await reviewScenario(() => chatOk(reply, { prompt_tokens: 100, completion_tokens: 10 }), calls);
    try {
      const r = await s.call('requestReview', { run_id: 'r1' });
      assert.equal(r.ok, true); assert.deepEqual(r.result, { verdict: 'block', reasons: ['approve_without_reason'] });
      const line = readReviews(s.t.config.runs_dir, 'r1').at(-1); assert.equal(line.verdict, 'block'); assert.deepEqual(line.reasons, ['approve_without_reason']);
      const m = await s.call('requestMerge', { run_id: 'r1' }); assert.equal(check(m, 'overseer').detail, 'blocked'); assert.equal(m.result.eligible, false);
      assert.equal(calls.n, 1, 'no retry');
    } finally { await s.close(); }
  }
});

// ---------- 2. up_to_date for blocked ----------
const upToDate = async (patch) => { const w = goodWorld(); patch(w); const s = await mergeScenario({ world: w, overseerCfg: { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] } }); try { return check(await s.call('requestMerge', { run_id: 'r1' }), 'up_to_date'); } finally { await s.close(); } };
test('up_to_date: base equal to the tip with mergeable_state blocked is ok:false with the honest detail', async () => {
  const c = await upToDate((w) => { w.pr.mergeable_state = 'blocked'; });
  assert.equal(c.ok, false); assert.equal(c.detail, 'current with main; GitHub reports blocked by rules (usually the required checks: see checks)');
});
test('up_to_date: every other state keeps its detail (clean, has_hooks and unstable pass; behind, dirty, unknown, a missing state and an odd one refuse as before)', async () => {
  for (const [state, ok, detail] of [['clean', true, 'clean'], ['has_hooks', true, 'has_hooks'], ['unstable', true, 'unstable'], ['behind', false, 'behind main'], ['dirty', false, 'conflicts'], ['unknown', false, 'retry'], [undefined, false, 'retry'], ['draft', false, 'unrecognized_state']]) {
    const c = await upToDate((w) => { if (state === undefined) delete w.pr.mergeable_state; else w.pr.mergeable_state = state; });
    assert.equal(c.ok, ok, String(state)); assert.equal(c.detail, detail, String(state));
  }
  const behind = await upToDate((w) => { w.pr.base = { ...w.pr.base, sha: 'c'.repeat(40) }; w.pr.mergeable_state = 'blocked'; });
  assert.equal(behind.ok, false); assert.equal(behind.detail, 'behind main', 'a base behind the tip is still behind main, whatever the state');
});

// ---------- 3. run-mode wording ----------
const runDetail = async (mode, tempOpts) => { const s = await mergeScenario({ mode, overseerCfg: { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] }, tempOpts }); try { const r = await s.call('requestMerge', { run_id: 'r1' }); return { detail: check(r, 'run').detail, line: s.lines().find((l) => l.kind === 'requestMerge') }; } finally { await s.close(); } };
test('run detail: live and listed says live; live configured but the repo not listed says dry_run (live configured, repo not listed); dry_run and off unchanged', async () => {
  const live = await runDetail('live', { live_repos: [REPO] }); assert.equal(live.detail, 'open, grant valid, within budget, live'); assert.equal(live.line.mode, 'live');
  const unlisted = await runDetail('live', { live_repos: ['other/repo'] });
  assert.equal(unlisted.detail, 'open, grant valid, within budget, dry_run (live configured, repo not listed)');
  assert.equal(unlisted.line.mode, 'dry_run'); assert.equal(unlisted.line.config_mode, 'live', 'the decision line fields keep their meaning');
  assert.equal((await runDetail('dry_run')).detail, 'open, grant valid, within budget, dry_run');
  assert.equal((await runDetail('off')).detail, 'merge_mode_off');
});
