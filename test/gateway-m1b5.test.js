import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempHome } from './gateway-helpers.js';
import { validateConfig, defaultConfig } from '../src/gateway/config.js';
import { startGateway, main, EXIT } from '../src/gateway/cli.js';
import { mergeScenario, check as chk, MERGE_SHA, goodWorld } from './gateway-fake-github.js';
import { holdPath, scanMerges } from '../src/gateway/mergelog.js';

const REPO = 'acme/widgets';
const OVCFG = { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] };
const liveS = (o = {}) => { const { tempOpts, ...rest } = o; return mergeScenario({ mode: 'live', overseerCfg: OVCFG, tempOpts: { live_repos: [REPO], ...tempOpts }, ...rest }); };
const puts = (s) => s.fake.requests.filter((q) => q.method === 'PUT');
const kinds = (s) => s.lines().map((l) => l.kind);
const mergeCall = (s, id = 'r1') => s.call('requestMerge', { run_id: id });
const cli = async (s, argv, { uid = s.config.identities.gateway_uid } = {}) => {
  const out = []; const err = [];
  const code = await main(argv, { env: { AGENT_HOME: s.t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => uid, ping: async () => null, github: { getPull: async () => ({ state: 'open' }) } } });
  return { code, out: out.join('\n'), err: err.join('\n') };
};

// ---------- 1. hold is a refusal in live mode ----------
test('hold: live + hold file refuses merge_hold, logs the decision line with the hold reason, writes no attempt and makes no merge call', async () => {
  const s = await liveS();
  try {
    assert.equal((await cli(s, ['merge:hold', 'maintenance window'])).code, EXIT.OK);
    const r = await mergeCall(s);
    assert.equal(r.ok, false); assert.equal(r.error.code, 'merge_hold'); assert.equal(r.error.message, 'merging is on hold (merge.hold exists); refusing');
    assert.deepEqual(kinds(s), ['requestMerge']); assert.equal(s.lines()[0].hold, 'maintenance window');
    assert.equal(puts(s).length, 0);
    await cli(s, ['merge:release']);
    const ok = await mergeCall(s); assert.equal(ok.ok, true); assert.equal(ok.result.merge.merged, true);
  } finally { await s.close(); }
});

test('hold: dry_run and off ignore the hold file exactly as before', async () => {
  for (const mode of ['dry_run', 'off']) {
    const s = await mergeScenario({ mode, overseerCfg: OVCFG });
    try {
      const { writeHold } = await import('../src/gateway/mergelog.js');
      writeHold(s.config.home, { reason: 'x', ts: new Date().toISOString() });
      const r = await mergeCall(s); assert.equal(r.ok, true, mode); assert.equal(r.result.mode, mode); assert.equal(r.result.hold, undefined); assert.equal(puts(s).length, 0);
    } finally { await s.close(); }
  }
});

// ---------- 2. honest run detail ----------
test('run detail: live says live', async () => {
  const s = await liveS();
  try { const r = await mergeCall(s); assert.equal(chk(r, 'run').detail, 'open, grant valid, within budget, live'); } finally { await s.close(); }
});
test('run detail: dry_run says dry_run', async () => {
  const s = await mergeScenario({ mode: 'dry_run', overseerCfg: OVCFG });
  try { const r = await mergeCall(s); assert.equal(chk(r, 'run').detail, 'open, grant valid, within budget, dry_run'); } finally { await s.close(); }
});
test('run detail: off is unchanged', async () => {
  const s = await mergeScenario({ mode: 'off', overseerCfg: OVCFG });
  try { const r = await mergeCall(s); assert.equal(chk(r, 'run').ok, false); assert.equal(chk(r, 'run').detail, 'merge_mode_off'); } finally { await s.close(); }
});

// ---------- 3. resolve records the sha ----------
async function unknownOutcome() {
  const world = goodWorld(); world.mergeApplies = false;
  const s = await liveS({ world });
  const r = await mergeCall(s); assert.equal(r.error.code, 'merge_unconfirmed');
  return s;
}
test('merge:resolve: --merged needs a 40 lowercase hex --sha, --not-merged takes none; every bad form is a usage error that writes nothing', async () => {
  const s = await unknownOutcome();
  try {
    const before = JSON.stringify(s.lines());
    const bad = [['--merged'], ['--merged', '--sha', 'abc1234'], ['--merged', '--sha', MERGE_SHA.toUpperCase()], ['--merged', '--sha', `${MERGE_SHA}0`], ['--merged', '--sha', '--note', 'x'], ['--not-merged', '--sha', MERGE_SHA]];
    for (const f of bad) { const r = await cli(s, ['merge:resolve', 'r1', ...f, '--note', 'x']); assert.equal(r.code, EXIT.USAGE, f.join(' ')); }
    assert.equal(JSON.stringify(s.lines()), before, 'nothing was written');
    const good = await cli(s, ['merge:resolve', 'r1', '--merged', '--sha', MERGE_SHA, '--unverified', '--note', 'merged on GitHub']);
    assert.equal(good.code, EXIT.OK, good.err);
    const res = s.lines().find((l) => l.kind === 'merge_resolution');
    assert.equal(res.merge_commit_sha, MERGE_SHA); assert.equal(res.resolved_by, 'operator'); assert.equal(res.merged, true);
    const rep = await cli(s, ['merge:report']);
    assert.match(rep.out, new RegExp(`merge_commit_sha ${MERGE_SHA} \\(operator-supplied, UNVERIFIED\\)`));
    assert.doesNotMatch(rep.out, /resolved by operator\)/);
  } finally { await s.close(); }
});
test('merge:resolve --not-merged without a sha still works and carries no sha', async () => {
  const s = await unknownOutcome();
  try {
    assert.equal((await cli(s, ['merge:resolve', 'r1', '--not-merged', '--note', 'not merged'])).code, EXIT.OK);
    const res = s.lines().find((l) => l.kind === 'merge_resolution'); assert.equal(res.merged, false); assert.equal(res.merge_commit_sha, undefined); assert.equal(res.resolved_by, 'operator');
  } finally { await s.close(); }
});

// ---------- 4. overseer free ids ----------
const rawWith = (overseer) => ({ ...defaultConfig({ gatewayUid: 1, runnerUid: 2, socketDir: '/run/x' }), providers: { mockprov: { base_url: 'http://127.0.0.1:9/v1' } }, overseer });
const FREE = { provider: 'mockprov', model: 'acme/model-1:free', runner_vendors: ['anthropic'] };
test('config: a :free overseer model is refused unless allow_free_model is true; absent and false are refused, true is as before', () => {
  for (const extra of [{}, { allow_free_model: false }]) {
    const v = validateConfig(rawWith({ ...FREE, ...extra }), '/tmp/h'); assert.equal(v.valid, false);
    assert.match(v.errors.join(), /overseer\.allow_free_model must be true to use a free model id/); assert.match(v.errors.join(), /zero cost against the monthly cap/);
  }
  const ok = validateConfig(rawWith({ ...FREE, allow_free_model: true }), '/tmp/h'); assert.equal(ok.valid, true, ok.errors?.join()); assert.equal(ok.config.overseer.allow_free_model, true);
  const paid = validateConfig(rawWith({ ...FREE, model: 'acme/model-1' }), '/tmp/h'); assert.equal(paid.valid, true); assert.equal(paid.config.overseer.allow_free_model, false);
  assert.match(validateConfig(rawWith({ ...FREE, allow_free_model: 'yes' }), '/tmp/h').errors.join(), /allow_free_model must be true or false/);
});
test('status prints the free-model line only when allow_free_model is true', async () => {
  const on = await mergeScenario({ mode: 'dry_run', overseerCfg: { ...OVCFG, model: 'acme/m:free', allow_free_model: true } });
  const off = await mergeScenario({ mode: 'dry_run', overseerCfg: OVCFG });
  try {
    assert.match((await cli(on, ['status'])).out, /^overseer allow_free_model: true/m);
    assert.doesNotMatch((await cli(off, ['status'])).out, /allow_free_model/);
  } finally { await on.close(); await off.close(); }
});

// ---------- 5. config prefix ----------
test('config: no error message carries a doubled "config invalid:" prefix, in the loader or at startup', async () => {
  const cases = [undefined, 'x', [], ['Bad'], ['a', 'a']].map((rv) => rawWith({ provider: 'mockprov', model: 'm', ...(rv === undefined ? {} : { runner_vendors: rv }) }));
  cases.push(rawWith({ ...FREE }), rawWith({ provider: 'nope', model: 'm', runner_vendors: ['a'] }));
  for (const raw of cases) for (const e of validateConfig(raw, '/tmp/h').errors) assert.ok(!e.includes('config invalid: config invalid:'), e);
  const t = tempHome({ overseer: { provider: 'mockprov', model: 'm' } });
  await assert.rejects(startGateway({ home: t.home }), (e) => { assert.ok(!e.message.includes('config invalid: config invalid:'), e.message); assert.match(e.message, /^config invalid: overseer\.runner_vendors is required/); return true; });
});

// ---------- 6. .gitignore ----------
test('.gitignore ignores node_modules without a trailing slash (so a symlink is ignored too)', () => {
  const lines = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.gitignore'), 'utf8').split('\n').map((l) => l.trim());
  assert.ok(lines.includes('node_modules')); assert.ok(!lines.includes('node_modules/'));
});
