import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGithubClient, endpointAllowed, ALLOWED, GithubError, API_VERSION, USER_AGENT } from '../src/gateway/github.js';
import { loadRiskTable, parseRiskTable, tierOf, highestTier, DEFAULT_RISK_FILE } from '../src/gateway/risk.js';
import { startFakeGithub, goodWorld, TOKEN, TIP, HEAD, mergeScenario } from './gateway-fake-github.js';
import { mergeReportCommand, EXIT, USAGE } from '../src/gateway/cli.js';
import { tempHome } from './gateway-helpers.js';
import { loadCredentials } from '../src/gateway/credentials.js';

const cfgFor = (url) => ({ github: { api_base: url } });
const creds = (token = TOKEN) => ({ githubToken: () => token });

test('the client sends the fixed headers and the token only as a Bearer header', async () => {
  const w = goodWorld(); const f = await startFakeGithub(w);
  try {
    const c = createGithubClient({ config: cfgFor(f.url), credentials: creds() });
    await c.getRepo('acme/widgets');
    const h = f.requests[0].headers;
    assert.equal(h.authorization, `Bearer ${TOKEN}`); assert.equal(h.accept, 'application/vnd.github+json'); assert.equal(h['x-github-api-version'], API_VERSION); assert.equal(h['user-agent'], USER_AGENT);
    assert.ok(!f.requests[0].path.includes(TOKEN));
  } finally { await f.close(); }
});

test('the allowlist: exactly eight reads (N6 added one commit read), one POST (open a PR) and one PUT (merge a PR); PATCH, DELETE and every other path are unreachable', async () => {
  assert.equal(ALLOWED.length, 10); assert.equal(ALLOWED.filter(([m]) => m === 'POST').length, 1); assert.equal(ALLOWED.filter(([m]) => m === 'PUT').length, 1); assert.equal(ALLOWED.filter(([m]) => m === 'GET').length, 8);
  const sha = 'a'.repeat(40);
  const ok = [['GET', '/repos/o/r'], ['GET', '/repos/o/r/branches/main'], ['GET', '/repos/o/r/pulls?state=open&head=o%3Atask%2Ft1&per_page=100'], ['GET', '/repos/o/r/pulls/7'], ['GET', `/repos/o/r/commits/${sha}/check-runs?per_page=100`], ['GET', `/repos/o/r/commits/${sha}`], ['GET', `/repos/o/r/compare/${sha}...${sha}`], ['GET', `/repos/o/r/contents/.github/locked-paths.txt?ref=${sha}`], ['POST', '/repos/o/r/pulls'], ['PUT', '/repos/o/r/pulls/7/merge']];
  for (const [m, p] of ok) assert.equal(endpointAllowed(m, p), true, `${m} ${p}`);
  const bad = [['PUT', '/repos/o/r/pulls/7/merge/'], ['PUT', '/repos/o/r/pulls/x/merge'], ['PUT', '/repos/o/r/pulls/7/merge?x=1'], ['PUT', '/repos/o/r/pulls/7'], ['PUT', '/repos/o/r/pulls/7/update-branch'], ['PUT', '/repos/o/r/pulls/1234567890/merge'], ['DELETE', '/repos/o/r/pulls/7/merge'], ['PATCH', '/repos/o/r/pulls/7/merge'], ['POST', '/repos/o/r/pulls/7/merge'], ['GET', '/repos/o/r/pulls/7/merge'], ['PATCH', '/repos/o/r/pulls/7'], ['DELETE', '/repos/o/r/git/refs/heads/main'], ['DELETE', '/repos/o/r'], ['PATCH', '/repos/o/r'], ['POST', '/repos/o/r/pulls/7'], ['POST', '/repos/o/r/issues'], ['POST', '/repos/o/r/pulls/7/comments'], ['GET', '/user'], ['GET', '/repos/o/r/contents/src/x.js?ref=' + sha], ['GET', '/repos/o/r/git/refs'], ['POST', '/repos/o/r/merges'], ['PUT', '/repos/o/r/pulls'], ['GET', '/repos/o/r/pulls/7/../8'], ['GET', '/repos/o/r/pulls/7?x=1'], ['GET', 'https://evil.example/repos/o/r'], ['GET', `/repos/o/r/commits/${sha}/pulls`], ['GET', `/repos/o/r/commits/${sha}?x=1`], ['GET', '/repos/o/r/commits/main'], ['POST', `/repos/o/r/commits/${sha}`]];
  for (const [m, p] of bad) assert.equal(endpointAllowed(m, p), false, `${m} ${p}`);
  // the client object has no patch, delete, revert or branch-deletion method; the one merge method is mergePull
  const c = createGithubClient({ config: cfgFor('http://127.0.0.1:9'), credentials: creds() });
  assert.deepEqual(Object.keys(c).sort(), ['compare', 'createPull', 'getBranchTip', 'getCheckRuns', 'getCommit', 'getLockedPathsFile', 'getPull', 'getRepo', 'listOpenPulls', 'mergePull'].sort());
  assert.ok(Object.isFrozen(c));
  // no module-level export or code path can send anything else
  const src = readFileSync(new URL('../src/gateway/github.js', import.meta.url), 'utf8');
  assert.deepEqual([...new Set([...src.matchAll(/request\('([A-Z]+)'/g)].map((m) => m[1]))].sort(), ['GET', 'POST', 'PUT']);
  assert.ok(!/['"`](PATCH|DELETE)['"`]/.test(src));
  assert.deepEqual([...src.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\/merge/g)].length, 2, 'the merge path appears exactly in the allowlist and in mergePull');
});

test('arguments are validated before any request: a bad repo, sha, branch or number never reaches the wire', async () => {
  const f = await startFakeGithub(goodWorld());
  try {
    const c = createGithubClient({ config: cfgFor(f.url), credentials: creds() });
    for (const fn of [() => c.getRepo('a/b/c'), () => c.getRepo('../x'), () => c.getRepo('a b/c'), () => c.getPull('o/r', 0), () => c.getPull('o/r', '7'), () => c.getCheckRuns('o/r', 'zz'), () => c.compare('o/r', 'a'.repeat(40), 'x'), () => c.getBranchTip('o/r', '../main'), () => c.listOpenPulls('o/r', 'o/x', 'b'), () => c.getLockedPathsFile('o/r', 'main'), () => c.createPull('o/r', { title: 1 })]) {
      await assert.rejects(Promise.resolve().then(fn), (e) => e instanceof GithubError && e.kind === 'bad_argument');
    }
    assert.equal(f.requests.length, 0);
  } finally { await f.close(); }
});

for (const [name, ov, kind] of [
  ['a 500', () => ({ status: 500, body: { message: 'secret detail' } }), 'http_500'],
  ['a 404', () => ({ status: 404, body: {} }), 'http_404'],
  ['a 403', () => ({ status: 403, body: {} }), 'rate_limited'],
  ['a 429', () => ({ status: 429, body: {} }), 'rate_limited'],
  ['a 301', () => ({ status: 301, headers: { location: '/x' }, body: {} }), 'redirect'],
  ['a 307', () => ({ status: 307, headers: { location: 'https://evil.example' }, body: {} }), 'redirect'],
  ['an oversize body', () => ({ raw: `{"a":"${'x'.repeat(1100000)}"}` }), 'too_large'],
  ['bad JSON', () => ({ raw: 'nope' }), 'bad_json'],
  ['a JSON scalar', () => ({ raw: '5' }), 'bad_json'],
  ['an empty body', () => ({ raw: '' }), 'bad_json'],
]) test(`the client turns ${name} into the class ${kind} with no body in the error`, async () => {
  const f = await startFakeGithub(goodWorld(), { override: ov });
  try {
    const c = createGithubClient({ config: cfgFor(f.url), credentials: creds() });
    const e = await c.getRepo('acme/widgets').catch((x) => x);
    assert.ok(e instanceof GithubError); assert.equal(e.kind, kind);
    assert.ok(!/secret detail|evil\.example|\/x/.test(`${e.message}${JSON.stringify(e)}`));
    assert.ok(!(`${e.message}${e.stack}`).includes(TOKEN));
    assert.equal(f.requests.length, 1, 'a redirect is never followed');
  } finally { await f.close(); }
});
test('the client times out (class timeout) and refuses with no token configured (class no_token, no request sent)', async () => {
  const f = await startFakeGithub(goodWorld(), { override: () => ({ body: {}, delay: 500 }) });
  try {
    const c = createGithubClient({ config: cfgFor(f.url), credentials: creds(), timeoutMs: 100 });
    assert.equal((await c.getRepo('acme/widgets').catch((x) => x)).kind, 'timeout');
    const n = createGithubClient({ config: cfgFor(f.url), credentials: creds(null) });
    const before = f.requests.length;
    assert.equal((await n.getRepo('acme/widgets').catch((x) => x)).kind, 'no_token'); assert.equal(f.requests.length, before);
    const dead = createGithubClient({ config: cfgFor('http://127.0.0.1:1'), credentials: creds() });
    assert.equal((await dead.getRepo('acme/widgets').catch((x) => x)).kind, 'network');
  } finally { await f.close(); }
});
test('github.js uses node:https (and node:http only for a loopback base) and has no merge, shell or listener code', () => {
  const src = readFileSync(new URL('../src/gateway/github.js', import.meta.url), 'utf8');
  assert.match(src, /from 'node:https'/);
  assert.ok(!/child_process|createServer|\.listen\(|fetch\(|redirect: ?'follow'/.test(src));
  assert.ok(!/\/Users\/|\/home\//.test(src));
});

// ---------- risk table ----------
test('config/risk-tiers.json: the installed table has the agreed rules and loads', () => {
  const raw = JSON.parse(readFileSync(DEFAULT_RISK_FILE, 'utf8'));
  assert.deepEqual(raw, { version: 1, default: 'high', rules: [{ prefix: 'docs/', tier: 'low' }, { prefix: 'LOG.md', tier: 'low' }, { prefix: 'README.md', tier: 'low' }, { prefix: 'src/', tier: 'medium' }, { prefix: 'test/', tier: 'medium' }] });
  const { table, error } = loadRiskTable(); assert.equal(error, null); assert.ok(table);
  for (const [p, t] of [['docs/a.md', 'low'], ['docs/x/y.md', 'low'], ['LOG.md', 'low'], ['README.md', 'low'], ['src/a.js', 'medium'], ['test/a.test.js', 'medium'], ['package.json', 'high'], ['.github/x', 'high'], ['scripts/x', 'high'], ['docsx/a.md', 'high'], ['Docs/a.md', 'high'], ['src', 'medium'], ['LOG.md.bak', 'high'], ['README.md/x', 'low'], ['srcx/a', 'high'], ['config/x', 'high']]) assert.equal(tierOf(table, p), t, p);
  assert.equal(highestTier(['low', 'medium']), 'medium'); assert.equal(highestTier(['low', 'high', 'medium']), 'high'); assert.equal(highestTier(['payments', 'high']), 'payments'); assert.equal(highestTier(['low']), 'low');
});
test('the risk table is validated on load: unknown shapes, tiers, versions and missing files are refused; first match wins', () => {
  const good = { version: 1, default: 'high', rules: [{ prefix: 'docs/x/', tier: 'high' }, { prefix: 'docs/', tier: 'low' }] };
  assert.equal(tierOf(parseRiskTable(good).table, 'docs/x/a.md'), 'high'); assert.equal(tierOf(parseRiskTable(good).table, 'docs/a.md'), 'low');
  for (const bad of [null, [], 'x', { ...good, version: 2 }, { ...good, default: 'extreme' }, { ...good, rules: 'x' }, { ...good, rules: [{ prefix: 'a', tier: 'nope' }] }, { ...good, rules: [{ prefix: '', tier: 'low' }] }, { ...good, rules: [{ prefix: '/', tier: 'low' }] }, { ...good, rules: [{ prefix: 'a', tier: 'low', extra: 1 }] }, { ...good, rules: [null] }, { ...good, extra: 1 }, { default: 'high', rules: [] }]) assert.equal(parseRiskTable(bad).table, null, JSON.stringify(bad));
  assert.ok(loadRiskTable('/nonexistent/risk.json').error);
  const d = mkdtempSync(join(tmpdir(), 'risk-')); writeFileSync(join(d, 'r.json'), '{nope'); assert.ok(loadRiskTable(join(d, 'r.json')).error);
});

// ---------- merge:report ----------
async function reportScenario() {
  const w = goodWorld();
  const s = await mergeScenario({ world: w });
  await s.call('requestMerge', { run_id: 'r1' });
  w.checks.check_runs[1].conclusion = 'failure'; await s.call('requestMerge', { run_id: 'r1' });
  return { s, w };
}
const runReport = async (s, deps = {}) => { const out = []; const err = []; const code = await mergeReportCommand([], { home: s.t.home, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => s.config.identities.gateway_uid, ...deps } }); return { code, out, err }; };
test('merge:report: one line per decision; judges each run\'s final decision only; GitHub failures print state unknown', async () => {
  const { s, w } = await reportScenario();
  try {
    const mk = (state, merged, by) => ({ getPull: async () => ({ state, merged, merged_by: by ? { login: by } : null }) });
    // r1: eligible, then not eligible after a check failed. Closed unmerged agrees with the final verdict: no disagreement.
    let r = await runReport(s, { github: mk('closed', false) });
    assert.equal(r.code, EXIT.OK); assert.equal(r.out.length, 2, r.out.join('\n'));
    assert.match(r.out[0], /^r1 +PR #7 +eligible yes +failed: none +overseer approved +closed unmerged +earlier decision \(not judged\)$/);
    assert.match(r.out[1], /eligible no +failed: checks +overseer approved +closed unmerged$/);
    assert.ok(r.out.every((l) => !/DISAGREE|disagreement/.test(l)));
    r = await runReport(s, { github: mk('closed', true, 'kevin') });
    assert.match(r.out[1], /merged by kevin +DISAGREE: merged though not eligible/); assert.doesNotMatch(r.out[0], /DISAGREE/);
    assert.match(r.out[0], /earlier decision \(not judged\)$/); assert.match(r.out[2], /^1 disagreement/);
    r = await runReport(s, { github: mk('open') }); assert.ok(r.out.every((l) => !/DISAGREE/.test(l)));
    r = await runReport(s, { github: { getPull: async () => { throw new GithubError('http_500'); } } });
    assert.ok(r.out.slice(0, 2).every((l) => /state unknown( +earlier decision \(not judged\))?$/.test(l)));
    r = await runReport(s, { github: { getPull: async () => ({ state: 'weird' }) } }); assert.ok(r.out.slice(0, 2).every((l) => /state unknown( +earlier decision \(not judged\))?$/.test(l)));
  } finally { await s.close(); }
});
// Decision lines written straight into the runs directory, as the gateway writes them (one requestMerge line per decision).
const decLine = (run_id, pr, eligible, failed = []) => JSON.stringify({ ts: '2026-12-22T00:00:00.000Z', kind: 'requestMerge', run_id, mode: 'live', config_mode: 'live', repo: 'o/r', branch: `task/${run_id}`, pr,
  checks: ['run', 'pr', 'up_to_date', 'checks', 'locked_paths', 'risk_tier', 'context_paths', 'overseer'].map((name) => ({ name, ok: !failed.includes(name), detail: failed.includes(name) ? 'not_completed: tests' : 'ok' })), eligible, would_merge: eligible });
test('merge:report: a polled run is judged on its last line; single-decision runs as before; each run on its own; a line with no run_id alone', async () => {
  const s = await mergeScenario({ world: goodWorld() });
  try {
    const dir = s.config.runs_dir;
    writeFileSync(join(dir, 'a-polled.merges.jsonl'), [decLine('a-polled', 11, false, ['up_to_date', 'checks']), decLine('a-polled', 11, false, ['checks']), decLine('a-polled', 11, true)].join('\n') + '\n', { mode: 0o600 });
    writeFileSync(join(dir, 'b-single.merges.jsonl'), decLine('b-single', 12, false, ['locked_paths']) + '\n', { mode: 0o600 });
    writeFileSync(join(dir, 'c-single.merges.jsonl'), decLine('c-single', 13, true) + '\n', { mode: 0o600 });
    const noId = JSON.parse(decLine('x', 14, true)); delete noId.run_id;
    writeFileSync(join(dir, 'd-noid.merges.jsonl'), [JSON.stringify(noId), JSON.stringify(noId)].join('\n') + '\n', { mode: 0o600 });
    const fate = (byPr) => ({ getPull: async (_repo, n) => byPr[n] });
    const merged = { state: 'closed', merged: true, merged_by: { login: 'KosherBot' } };
    const closed = { state: 'closed', merged: false };
    // a-polled merged: its two pending lines are earlier, not judged; the final eligible line agrees. b-single merged though not
    // eligible: flagged as before. c-single closed though eligible: flagged as before. The two run_id-less lines are judged alone.
    let r = await runReport(s, { github: fate({ 11: merged, 12: merged, 13: closed, 14: closed }) });
    const line = (re) => r.out.filter((l) => re.test(l));
    assert.equal(line(/^a-polled/).length, 3);
    assert.equal(line(/^a-polled.*earlier decision \(not judged\)$/).length, 2);
    assert.match(line(/^a-polled/)[2], /eligible yes +failed: none +overseer approved +merged by KosherBot$/);
    assert.match(line(/^b-single/)[0], /merged by KosherBot +DISAGREE: merged though not eligible$/);
    assert.match(line(/^c-single/)[0], /closed unmerged +DISAGREE: eligible but the PR was closed unmerged$/);
    assert.equal(line(/PR #14 .*DISAGREE: eligible but the PR was closed unmerged$/).length, 2, 'lines with no run_id are each judged');
    assert.match(r.out.at(-1), /^4 disagreement\(s\)$/);
    // a-polled closed unmerged instead: its final line was eligible, so it is flagged once, on that line only.
    r = await runReport(s, { github: fate({ 11: closed, 12: merged, 13: closed, 14: closed }) });
    assert.equal(r.out.filter((l) => /^a-polled.*DISAGREE/.test(l)).length, 1);
    assert.match(r.out.filter((l) => /^a-polled/.test(l))[2], /DISAGREE: eligible but the PR was closed unmerged$/);
    // GitHub unreachable: no verdicts at all, earlier lines still tagged.
    r = await runReport(s, { github: { getPull: async () => { throw new GithubError('http_500'); } } });
    assert.ok(r.out.every((l) => !/DISAGREE|disagreement/.test(l)));
    assert.equal(r.out.filter((l) => /state unknown +earlier decision \(not judged\)$/.test(l)).length, 2);
  } finally { await s.close(); }
});
test('merge:report: gateway user only; with no GitHub access rows print state unknown; usage lists it; arguments refused', async () => {
  const { s } = await reportScenario();
  try {
    const r = await runReport(s, { getuid: () => s.config.identities.gateway_uid + 1, github: { getPull: async () => ({}) } });
    assert.equal(r.code, EXIT.FAILED); assert.match(r.err[0], /only the gateway user/);
    const noGh = await runReport(s, { github: null });
    assert.equal(noGh.code, EXIT.OK);
    assert.match(USAGE, /merge:report/);
    const extra = await mergeReportCommand(['x'], { home: s.t.home, io: { out() {}, err() {} }, deps: {} }); assert.equal(extra, EXIT.USAGE);
  } finally { await s.close(); }
});
