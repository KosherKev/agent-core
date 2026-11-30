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
