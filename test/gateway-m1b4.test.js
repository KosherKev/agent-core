import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempHome } from './gateway-helpers.js';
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
