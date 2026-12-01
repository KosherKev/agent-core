import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeScenario, check as chk, MERGE_SHA, TOKEN, goodWorld } from './gateway-fake-github.js';
import { main, EXIT, USAGE } from '../src/gateway/cli.js';
import { GithubError } from '../src/gateway/github.js';

const REPO = 'acme/widgets';
const OVCFG = { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] };
const liveS = (o = {}) => { const { tempOpts, ...rest } = o; return mergeScenario({ mode: 'live', overseerCfg: OVCFG, tempOpts: { live_repos: [REPO], ...tempOpts }, ...rest }); };
const puts = (s) => s.fake.requests.filter((q) => q.method === 'PUT');
const mergeCall = (s, id = 'r1') => s.call('requestMerge', { run_id: id });
const cli = async (s, argv, { github = { getPull: async () => ({ state: 'open' }) } } = {}) => {
  const out = []; const err = [];
  const code = await main(argv, { env: { AGENT_HOME: s.t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => s.config.identities.gateway_uid, ping: async () => null, github } });
  return { code, out: out.join('\n'), err: err.join('\n') };
};
async function unknownOutcome() {
  const world = goodWorld(); world.mergeApplies = false;
  const s = await liveS({ world });
  assert.equal((await mergeCall(s)).error.code, 'merge_unconfirmed');
  return s;
}
const resolveArgs = (...extra) => ['merge:resolve', 'r1', ...extra, '--note', 'checked'];
const resolutions = (s) => s.lines().filter((l) => l.kind === 'merge_resolution');
const gh = (pr) => ({ getPull: async () => pr });

// ---------- 1. verify the sha ----------
test('merge:resolve --merged: GitHub says merged with the same sha -> written with sha_verified:true; the report says verified', async () => {
  const s = await unknownOutcome();
  try {
    const r = await cli(s, resolveArgs('--merged', '--sha', MERGE_SHA), { github: gh({ state: 'closed', merged: true, merge_commit_sha: MERGE_SHA }) });
    assert.equal(r.code, EXIT.OK, r.err);
    assert.equal(resolutions(s).length, 1); assert.equal(resolutions(s)[0].sha_verified, true); assert.equal(resolutions(s)[0].merge_commit_sha, MERGE_SHA);
    assert.match((await cli(s, ['merge:report'])).out, new RegExp(`merge_commit_sha ${MERGE_SHA} \\(operator-supplied, verified\\)`));
  } finally { await s.close(); }
});
test('merge:resolve --merged: the sha differs, the PR is not merged, or GitHub errors or times out -> refused, nothing written', async () => {
  const s = await unknownOutcome();
  try {
    const before = JSON.stringify(s.lines());
    const other = 'e'.repeat(40);
    const cases = [
      [gh({ state: 'closed', merged: true, merge_commit_sha: other }), /sha differs/],
      [gh({ state: 'open', merged: false, merge_commit_sha: null }), /NOT merged/],
      [{ getPull: async () => { throw new GithubError('http_500'); } }, /could not read the pull request/],
      [{ getPull: async () => { throw new GithubError('timeout'); } }, /could not read the pull request/],
      [{ getPull: async () => { throw new Error(`boom ${TOKEN}`); } }, /could not read the pull request/],
    ];
    for (const [github, re] of cases) {
      const r = await cli(s, resolveArgs('--merged', '--sha', MERGE_SHA), { github });
      assert.equal(r.code, EXIT.FAILED); assert.match(r.err, re); assert.ok(!r.err.includes(TOKEN) && !r.out.includes(TOKEN), 'no token');
      assert.equal(JSON.stringify(s.lines()), before, 'nothing written');
    }
  } finally { await s.close(); }
});
test('merge:resolve --merged --unverified: no GitHub read, written with sha_verified:false, reported UNVERIFIED; --unverified is only for --merged; --not-merged is unchanged', async () => {
  const s = await unknownOutcome();
  try {
    let reads = 0;
    const github = { getPull: async () => { reads += 1; throw new Error('must not be called'); } };
    assert.equal((await cli(s, resolveArgs('--not-merged', '--unverified'), { github })).code, EXIT.USAGE);
    assert.equal(resolutions(s).length, 0);
    const r = await cli(s, resolveArgs('--merged', '--sha', MERGE_SHA, '--unverified'), { github });
    assert.equal(r.code, EXIT.OK, r.err); assert.equal(reads, 0);
    assert.equal(resolutions(s)[0].sha_verified, false);
    assert.match((await cli(s, ['merge:report'])).out, /\(operator-supplied, UNVERIFIED\)/);
  } finally { await s.close(); }
  const t = await unknownOutcome();
  try {
    assert.equal((await cli(t, resolveArgs('--not-merged'), { github: { getPull: async () => { throw new Error('no read for --not-merged'); } } })).code, EXIT.OK);
    assert.equal(resolutions(t)[0].merged, false); assert.equal(resolutions(t)[0].sha_verified, undefined);
  } finally { await t.close(); }
});

// ---------- 2 and 3. config_mode and would_merge ----------
const lineOf = (s) => s.lines().find((l) => l.kind === 'requestMerge');
test('decision lines carry config_mode in off, dry_run and live; mode keeps its meaning', async () => {
  for (const mode of ['off', 'dry_run', 'live']) {
    const s = await (mode === 'live' ? liveS() : mergeScenario({ mode, overseerCfg: OVCFG }));
    try { await mergeCall(s); assert.equal(lineOf(s).config_mode, mode); assert.equal(lineOf(s).mode, mode); } finally { await s.close(); }
  }
  const s = await liveS({ tempOpts: { live_repos: ['other/repo'] } });
  try { await mergeCall(s); assert.equal(lineOf(s).config_mode, 'live'); assert.equal(lineOf(s).mode, 'dry_run'); } finally { await s.close(); }
});
test('a live-hold refusal line says config_mode live (and mode dry_run, with the hold reason)', async () => {
  const s = await liveS();
  try {
    await cli(s, ['merge:hold', 'pause']);
    assert.equal((await mergeCall(s)).error.code, 'merge_hold');
    const l = lineOf(s); assert.equal(l.config_mode, 'live'); assert.equal(l.mode, 'dry_run'); assert.equal(l.hold, 'pause'); assert.equal(l.would_merge, false);
  } finally { await s.close(); }
});
test('would_merge: true for an eligible live decision on a listed repo with no hold, logged and returned; false in dry_run, off, an unlisted repo and an ineligible decision', async () => {
  const s = await liveS();
  try { const r = await mergeCall(s); assert.equal(r.result.would_merge, true); assert.equal(lineOf(s).would_merge, true); assert.equal(r.result.merge.merged, true); assert.equal(puts(s).length, 1); } finally { await s.close(); }
  for (const mode of ['dry_run', 'off']) {
    const d = await mergeScenario({ mode, overseerCfg: OVCFG });
    try { const r = await mergeCall(d); assert.equal(r.result.would_merge, false, mode); assert.equal(lineOf(d).would_merge, false); } finally { await d.close(); }
  }
  const u = await liveS({ tempOpts: { live_repos: ['other/repo'] } });
  try { const r = await mergeCall(u); assert.equal(r.result.eligible, true); assert.equal(r.result.would_merge, false); assert.equal(lineOf(u).would_merge, false); assert.equal(puts(u).length, 0); } finally { await u.close(); }
  const n = await liveS({ reviewed: false });
  try { const r = await mergeCall(n); assert.equal(r.result.eligible, false); assert.equal(r.result.would_merge, false); assert.equal(lineOf(n).would_merge, false); } finally { await n.close(); }
});

// ---------- 4. no duplicate report row ----------
test('merge:report: a run with an openPullRequest line, a held requestMerge and a merging requestMerge is one LIVE MERGE row plus one row per decision, and the two decision rows differ', async () => {
  const s = await liveS();
  try {
    assert.equal((await s.call('openPullRequest', { run_id: 'r1' })).ok, true);
    await cli(s, ['merge:hold', 'pause']); assert.equal((await mergeCall(s)).error.code, 'merge_hold'); await cli(s, ['merge:release']);
    assert.equal((await mergeCall(s)).result.merge.merged, true);
    const out = (await cli(s, ['merge:report'])).out.split('\n');
    const decisions = out.filter((l) => /^r1 +PR #7 +eligible/.test(l));
    assert.equal(decisions.length, 2, out.join('\n')); assert.notEqual(decisions[0], decisions[1], 'two decisions must not print as identical rows');
    assert.match(decisions[0], /config_mode live +HOLD: pause/); assert.doesNotMatch(decisions[1], /HOLD|config_mode/);
    assert.equal(out.filter((l) => /^LIVE MERGE: run r1 /.test(l)).length, 1);
    assert.equal(out.filter((l) => /openPullRequest/.test(l)).length, 0);
  } finally { await s.close(); }
});

// ---------- 5 and 6. help and revoke text ----------
test('usage: merge:hold says live requestMerge calls are refused with merge_hold; revoke and resolve lines are accurate', () => {
  assert.match(USAGE, /merge:hold \[reason\] +\(gateway user only\) stop all live merging now \(creates merge\.hold; live requestMerge calls are then refused with merge_hold\)/);
  assert.doesNotMatch(USAGE, /behave as dry_run/);
  assert.match(USAGE, /merge:resolve <run_id> \(--merged --sha <40 hex> \[--unverified\] \| --not-merged\)/);
  assert.match(USAGE, /grant revoke <hash> .*new runs and the calls of an open run are then refused \(grant_revoked\)/);
  assert.doesNotMatch(USAGE, /keeps running/);
});
