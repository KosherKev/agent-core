import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { mergeScenario, goodWorld, failed, check, TOKEN, TIP, HEAD, OLD_TIP, REPO } from './gateway-fake-github.js';
import { allFiles } from './gateway-helpers.js';
import { validateConfig, defaultConfig } from '../src/gateway/config.js';
import { evaluate, buildPrBody, prTitle, latestPush } from '../src/gateway/merge.js';
import { METHODS } from '../src/gateway/api.js';

const ALL = ['run', 'pr', 'up_to_date', 'checks', 'locked_paths', 'risk_tier', 'context_paths', 'overseer'];
async function decide(opts) { const s = await mergeScenario(opts); try { return { r: await s.call('requestMerge', { run_id: 'r1' }), s }; } finally { await s.close(); } }
const only = (r, ...names) => assert.deepEqual(failed(r).filter((n) => n !== 'overseer'), names, JSON.stringify(r.result?.checks));

test('requestMerge: a healthy PR is eligible but never would_merge; every check is listed; the overseer check reads the recorded review', async () => {
  const { r, s } = await decide();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.result.eligible, true); assert.equal(r.result.would_merge, false); assert.equal(r.result.mode, 'dry_run');
  assert.deepEqual(r.result.checks.map((c) => c.name), ALL);
  assert.deepEqual(check(r, 'overseer'), { name: 'overseer', ok: true, detail: 'approved' });
  assert.deepEqual(failed(r), []);
  assert.deepEqual(r.result.pr, { number: 7, url: 'https://github.example/acme/widgets/pull/7' });
  // only reads, and only the allowlisted ones, ever reached GitHub; nothing merged
  assert.ok(s.fake.requests.every((q) => q.method === 'GET'));
  assert.ok(!s.fake.requests.some((q) => /merge/.test(q.pathname)));
});

// ---------- b. pr ----------
for (const [name, mutate, detail] of [
  ['no PR', (w) => { w.pulls = []; }, /no_open_pr/],
  ['two PRs', (w) => { w.pulls = [{ number: 7 }, { number: 8 }]; }, /more_than_one_open_pr/],
  ['a draft PR', (w) => { w.pr.draft = true; }, /draft/],
  ['a PR from a fork', (w) => { w.pr.head.repo.full_name = 'evil/widgets'; }, /head_repo_differs/],
  ['a PR whose base is not the default branch', (w) => { w.pr.base.ref = 'dev'; }, /base_is_not_the_default_branch/],
  ['a head that moved after the push', (w) => { w.pr.head.sha = 'd'.repeat(40); }, /head_sha_differs/],
]) test(`requestMerge: ${name} refuses the pr check (and lists every other check)`, async () => {
  const w = goodWorld(); mutate(w);
  const { r } = await decide({ world: w });
  assert.equal(r.ok, true); assert.equal(r.result.eligible, false);
  assert.equal(check(r, 'pr').ok, false); assert.match(check(r, 'pr').detail, detail);
  assert.equal(r.result.checks.length, 8);
});

// ---------- c. up_to_date ----------
for (const [name, mutate, detail, expectFailed] of [
  ['base behind main', (w) => { w.pr.base.sha = OLD_TIP; }, /behind main/, ['up_to_date', 'locked_paths']],
  ['mergeable_state unknown', (w) => { w.pr.mergeable_state = 'unknown'; }, /retry/, ['up_to_date']],
  ['mergeable_state behind', (w) => { w.pr.mergeable_state = 'behind'; }, /behind main/, ['up_to_date']],
  ['mergeable_state dirty', (w) => { w.pr.mergeable_state = 'dirty'; }, /^conflicts$/, ['up_to_date']],
  ['mergeable_state blocked', (w) => { w.pr.mergeable_state = 'blocked'; }, /^current with main; GitHub reports blocked by rules \(usually the required checks: see checks\)$/, ['up_to_date']],
  ['an unrecognized mergeable_state', (w) => { w.pr.mergeable_state = 'weird'; }, /^unrecognized_state$/, ['up_to_date']],
  ['a null mergeable_state', (w) => { w.pr.mergeable_state = null; }, /retry/, ['up_to_date']],
]) test(`requestMerge: ${name} refuses up_to_date`, async () => {
  const w = goodWorld(); mutate(w);
  const { r } = await decide({ world: w });
  assert.equal(r.result.eligible, false); assert.match(check(r, 'up_to_date').detail, detail);
  assert.equal(check(r, 'up_to_date').ok, false);
  if (name !== 'base behind main') only(r, ...expectFailed);
});

// ---------- d. checks ----------
for (const [name, mutate, detail] of [
  ['a red required check', (w) => { w.checks.check_runs[1].conclusion = 'failure'; }, /tests/],
  ['a required check still running', (w) => { w.checks.check_runs[1] = w.run('tests', { status: 'in_progress', conclusion: null }); }, /tests/],
  ['a missing required check', (w) => { w.checks.check_runs.pop(); w.checks.total_count = 1; }, /required_check_missing_or_not_successful: tests/],
  ['a required check from the wrong app', (w) => { w.checks.check_runs[1].app.id = 1; }, /tests/],
  ['an extra failing check', (w) => { w.checks.check_runs.push(w.run('lint', { conclusion: 'failure' })); w.checks.total_count = 3; }, /failing: lint/],
  ['an extra check not completed', (w) => { w.checks.check_runs.push(w.run('lint', { status: 'queued', conclusion: null })); w.checks.total_count = 3; }, /not_completed: lint/],
  ['a check run for another sha', (w) => { w.checks.check_runs[0].head_sha = 'd'.repeat(40); }, /another_sha/],
  ['more than 100 check runs', (w) => { w.checks.total_count = 150; }, /too_many_or_paginated/],
  ['a truncated check-run list', (w) => { w.checks.total_count = 5; }, /too_many_or_paginated/],
]) test(`requestMerge: ${name} refuses the checks check`, async () => {
  const w = goodWorld(); mutate(w);
  const { r } = await decide({ world: w });
  assert.equal(check(r, 'checks').ok, false); assert.match(check(r, 'checks').detail, detail);
  assert.equal(r.result.eligible, false); only(r, 'checks');
});
test('requestMerge: a neutral or skipped extra check does not block', async () => {
  const w = goodWorld(); w.checks.check_runs.push(w.run('docs', { conclusion: 'neutral' }), w.run('x', { conclusion: 'skipped' })); w.checks.total_count = 4;
  const { r } = await decide({ world: w }); assert.equal(r.result.eligible, true);
});

// ---------- e. locked paths and facts_disagree ----------
test('requestMerge: a locked path in the PR refuses locked_paths and names it (case and unicode folded)', async () => {
  const w = goodWorld(); w.compare.files = [{ filename: 'docs/a.md' }, { filename: 'SRC/Gateway/x.js' }];
  const { r } = await decide({ world: w, rec: { changed_paths: ['SRC/Gateway/x.js', 'docs/a.md'] } });
  assert.equal(check(r, 'locked_paths').ok, false); assert.match(check(r, 'locked_paths').detail, /locked: SRC\/Gateway\/x\.js/);
  assert.equal(r.result.eligible, false);
});
test('requestMerge: the locked list comes from the BASE sha, never the PR; a lock added only in the PR changes nothing', async () => {
  const w = goodWorld(); w.lockedText = '# nothing locked here\n';
  const { r, s } = await decide({ world: w });
  assert.equal(check(r, 'locked_paths').ok, true);
});
test('requestMerge: the locked-paths file is read at the PR base sha', async () => {
  const w = goodWorld();
  const s = await mergeScenario({ world: w });
  try { await s.call('requestMerge', { run_id: 'r1' }); const q = s.fake.requests.find((x) => /locked-paths/.test(x.pathname)); assert.equal(q.query.get('ref'), TIP); } finally { await s.close(); }
});
test('requestMerge: a rename counts as both paths', async () => {
  const w = goodWorld(); w.compare.files = [{ filename: 'docs/new.md', previous_filename: 'src/gateway/old.js', status: 'renamed' }];
  const { r } = await decide({ world: w, rec: { changed_paths: ['docs/new.md', 'src/gateway/old.js'] } });
  assert.match(check(r, 'locked_paths').detail, /locked: src\/gateway\/old\.js/);
});
test('requestMerge: when the base is the recorded base, a path set that differs from the record is facts_disagree', async () => {
  const w = goodWorld(); w.compare.files = [{ filename: 'docs/a.md' }, { filename: 'docs/extra.md' }];
  const { r } = await decide({ world: w });
  assert.match(check(r, 'locked_paths').detail, /facts_disagree/); assert.equal(r.result.eligible, false);
  const w2 = goodWorld(); w2.compare.files = [];
  assert.match(check((await decide({ world: w2 })).r, 'locked_paths').detail, /facts_disagree/);
});
test('requestMerge: when the base moved, the path sets are not compared (the PR is refused as behind main instead)', async () => {
  const w = goodWorld(); w.pr.base.sha = OLD_TIP; w.compare.files = [{ filename: 'docs/other.md' }];
  const { r } = await decide({ world: w });
  assert.equal(check(r, 'locked_paths').ok, true); assert.equal(check(r, 'up_to_date').ok, false);
});
test('requestMerge: 300 or more files, or a missing file list, refuses', async () => {
  const w = goodWorld(); w.compare.files = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/f${i}.md` }));
  assert.match(check((await decide({ world: w })).r, 'locked_paths').detail, /too_many_files_or_truncated/);
  const w2 = goodWorld(); delete w2.compare.files;
  assert.match(check((await decide({ world: w2 })).r, 'locked_paths').detail, /no_file_list/);
});
test('requestMerge: a missing locked-paths file refuses (fail closed)', async () => {
  const s = await mergeScenario({ override: (req, url) => (/locked-paths/.test(url.pathname) ? { status: 404, body: { message: 'Not Found' } } : undefined) });
  try { const r = await s.call('requestMerge', { run_id: 'r1' }); assert.match(check(r, 'locked_paths').detail, /locked_paths_file_http_404/); assert.equal(r.result.eligible, false); } finally { await s.close(); }
});

// ---------- f. risk tier ----------
test('requestMerge: tiers come from config/risk-tiers.json: docs low, src medium (allowed by the grant), everything else high', async () => {
  const w = goodWorld(); w.compare.files = [{ filename: 'docs/a.md' }, { filename: 'src/x.js' }];
  let r = (await decide({ world: w, rec: { changed_paths: ['docs/a.md', 'src/x.js'] } })).r;
  assert.equal(check(r, 'risk_tier').ok, true); assert.match(check(r, 'risk_tier').detail, /medium/);
  w.compare.files = [{ filename: 'package.json' }];
  r = (await decide({ world: w, rec: { changed_paths: ['package.json'] } })).r;
  assert.equal(check(r, 'risk_tier').ok, false); assert.match(check(r, 'risk_tier').detail, /high/);
});
test('requestMerge: a tier the grant does not list refuses; high and payments refuse even when the grant lists them', async () => {
  const w = goodWorld(); w.compare.files = [{ filename: 'src/x.js' }];
  let r = (await decide({ world: w, grantOver: { allowed_risk_tiers: ['low'] }, rec: { changed_paths: ['src/x.js'] } })).r;
  assert.match(check(r, 'risk_tier').detail, /not in the grant/); assert.equal(r.result.eligible, false);
  w.compare.files = [{ filename: 'package.json' }];
  r = (await decide({ world: w, grantOver: { allowed_risk_tiers: ['low', 'medium', 'high', 'payments'] }, rec: { changed_paths: ['package.json'] } })).r;
  assert.equal(check(r, 'risk_tier').ok, false); assert.match(check(r, 'risk_tier').detail, /never merged/);
});
test('requestMerge: an empty change refuses the risk check', async () => {
  const w = goodWorld(); w.compare.files = [];
  const { r } = await decide({ world: w, rec: { changed_paths: [] } });
  assert.match(check(r, 'risk_tier').detail, /no_changed_paths/);
});

// ---------- a. run ----------
test('requestMerge: an unknown or ended run is run_not_open; an expired grant fails the run check; off refuses everything without calling GitHub', async () => {
  const s = await mergeScenario({ mode: 'dry_run' });
  try {
    assert.equal((await s.call('requestMerge', { run_id: 'nope' })).error.code, 'run_not_open');
    assert.equal((await s.call('endRun', { run_id: 'r1', outcome: 'ok' })).ok, true);
    assert.equal((await s.call('requestMerge', { run_id: 'r1' })).error.code, 'run_not_open');
  } finally { await s.close(); }
  const off = await mergeScenario({ mode: 'off' });
  try {
    const r = await off.call('requestMerge', { run_id: 'r1' });
    assert.equal(r.ok, true); assert.equal(r.result.eligible, false); assert.match(check(r, 'run').detail, /merge_mode_off/);
    assert.equal(r.result.checks.length, 8); assert.equal(off.fake.requests.length, 0, 'off must not call GitHub');
    assert.equal((await off.call('openPullRequest', { run_id: 'r1' })).error.code, 'merge_off');
  } finally { await off.close(); }
  const clock = { t: Date.now() };
  const exp = await mergeScenario({ clock });
  try {
    clock.t = Date.parse('2100-01-01T00:00:00Z'); // the grant (expires 2099) has expired since the run was opened
    const r = await exp.call('requestMerge', { run_id: 'r1' });
    assert.equal(r.ok, true); assert.equal(r.result.eligible, false); assert.match(check(r, 'run').detail, /grant_expired/);
    assert.equal((await exp.call('openPullRequest', { run_id: 'r1' })).error.code, 'grant_expired');
  } finally { await exp.close(); }
});
test('evaluate (pure): an expired grant or an exceeded budget fails the run check and the decision still lists every check', () => {
  const base = { mode: 'dry_run', rec: null, facts: null, cfg: { required_checks: ['tests'], checks_app_id: 1 }, riskTable: null, grant: {} };
  for (const run of [{ open: true, grant_expired: true, budget_ok: true }, { open: true, grant_expired: false, budget_ok: false }]) {
    const d = evaluate({ ...base, run });
    assert.equal(d.eligible, false); assert.equal(d.would_merge, false); assert.deepEqual(d.checks.map((c) => c.name), ALL); assert.equal(d.checks[0].ok, false);
  }
});

// ---------- no push record, wrong repo ----------
test('requestMerge: no push record, or a record that does not match the grant, refuses every check', async () => {
  let { r } = await decide({ noRecord: true });
  assert.equal(r.ok, true); assert.equal(r.result.eligible, false); assert.equal(r.result.checks.length, 8);
  ({ r } = await decide({ rec: { repo: 'acme/other' } })); assert.equal(r.result.eligible, false);
  ({ r } = await decide({ rec: { branch: 'task/other' } })); assert.equal(r.result.eligible, false);
});
test('latestPush: the LATEST record is used; a malformed last line is no record', async () => {
  const s = await mergeScenario(); try {
    const good = JSON.parse(readFileSync(s.pushes, 'utf8'));
    const { appendFileSync } = await import('node:fs');
    appendFileSync(s.pushes, `${JSON.stringify({ ...good, head_sha: 'e'.repeat(40) })}\n`);
    assert.equal(latestPush(s.config.runs_dir, 'r1').head_sha, 'e'.repeat(40));
    appendFileSync(s.pushes, 'not json\n'); assert.equal(latestPush(s.config.runs_dir, 'r1'), null);
  } finally { await s.close(); }
});

// ---------- GitHub failure classes ----------
for (const [name, ov, klass] of [
  ['a 500', () => ({ status: 500, body: { message: `boom ${TOKEN}` } }), /http_500/],
  ['a 403', () => ({ status: 403, body: { message: 'rate limit' }, headers: { 'x-ratelimit-remaining': '0' } }), /rate_limited/],
  ['a 429', () => ({ status: 429, body: {} }), /rate_limited/],
  ['a redirect', () => ({ status: 302, headers: { location: 'https://evil.example/' }, body: {} }), /redirect/],
  ['an oversize body', () => ({ raw: JSON.stringify({ pad: 'x'.repeat(1.2 * 1024 * 1024) }) }), /too_large/],
  ['bad JSON', () => ({ raw: '{not json' }), /bad_json/],
]) test(`requestMerge: ${name} from GitHub makes the affected checks fail with the class, never a body or the token, and still returns a decision`, async () => {
  const { r, s } = await decide({ override: (req, url) => (/check-runs/.test(url.pathname) ? ov() : undefined) });
  assert.equal(r.ok, true); assert.equal(r.result.eligible, false);
  assert.match(check(r, 'checks').detail, klass); assert.equal(check(r, 'checks').ok, false);
  const text = JSON.stringify(r) + JSON.stringify(s.lines());
  assert.ok(!text.includes(TOKEN) && !text.includes('boom') && !text.includes('evil.example'));
});
test('requestMerge: every GitHub call failing still returns a full decision (eligible false), not an error', async () => {
  const { r } = await decide({ override: () => ({ status: 500, body: {} }) });
  assert.equal(r.ok, true); assert.equal(r.result.eligible, false); assert.equal(r.result.checks.length, 8);
  assert.ok(r.result.checks.filter((c) => c.name !== 'run' && c.name !== 'overseer').every((c) => !c.ok));
});
test('requestMerge: a wrongly shaped answer (not what GitHub documents) refuses instead of guessing', async () => {
  const w = goodWorld(); w.pr = { number: 7, draft: false };
  const { r } = await decide({ world: w }); assert.equal(r.result.eligible, false);
  const w2 = goodWorld(); w2.repo = { nope: 1 };
  assert.equal((await decide({ world: w2 })).r.result.eligible, false);
});

// ---------- the decision log ----------
test('merges.jsonl: one 0600 line per call with every fact used; the token is nowhere on disk or in any output', async () => {
  const s = await mergeScenario();
  try {
    const r1 = await s.call('requestMerge', { run_id: 'r1' }); const r2 = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(statSync(s.merges).mode & 0o777, 0o600);
    const lines = s.lines(); assert.equal(lines.length, 2);
    const e = lines[0];
    assert.equal(e.kind, 'requestMerge'); assert.equal(e.mode, 'dry_run'); assert.equal(e.pr, 7); assert.equal(e.head_sha, HEAD); assert.equal(e.base_sha, TIP); assert.equal(e.default_tip, TIP); assert.equal(e.mergeable_state, 'clean');
    assert.equal(e.eligible, true); assert.equal(e.would_merge, false); assert.deepEqual(e.paths, [{ path: 'docs/a.md', tier: 'low' }]);
    assert.deepEqual(e.check_runs.map((c) => [c.name, c.conclusion, c.app_id]), [['protect-locked-paths', 'success', 15368], ['tests', 'success', 15368]]);
    assert.equal(e.checks.length, 8); assert.ok(typeof e.ts === 'string' && e.run_id === 'r1');
    for (const f of allFiles(s.t.home)) assert.ok(f.path.endsWith('credentials.json') || !f.text.includes(TOKEN.slice(4, 30)), f.path);
    assert.ok(!JSON.stringify([r1, r2, s.m.logs]).includes(TOKEN.slice(4, 30)));
    // the token was sent to GitHub only as a Bearer header
    assert.ok(s.fake.requests.every((q) => q.headers.authorization === `Bearer ${TOKEN}`));
  } finally { await s.close(); }
});
test('merges.jsonl: a failed log write returns an error, not a decision', async () => {
  const s = await mergeScenario();
  try {
    mkdirSync(s.merges); // a directory where the file should be: every append fails
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(r.ok, false); assert.equal(r.error.code, 'merge_log_failed'); assert.equal(r.result, undefined);
  } finally { await s.close(); }
});

// ---------- openPullRequest ----------
test('openPullRequest: creates a non-draft PR with a fixed title and a gateway-built body; the second call finds it (created false)', async () => {
  const w = goodWorld(); w.pulls = [];
  const s = await mergeScenario({ world: w, rec: { changed_paths: ['docs/a.md', 'docs/we`ird\n```\n# x [y](http://evil.example)/z.md'] } });
  try {
    const r = await s.call('openPullRequest', { run_id: 'r1', title: 'EVIL', body: 'EVIL', base: 'x', head: 'x' });
    assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(r.result, { pr: 9, url: 'https://github.example/acme/widgets/pull/9', created: true });
    const c = w.created;
    assert.equal(c.title, 'Task t1 (run r1)'); assert.equal(c.head, 'task/t1'); assert.equal(c.base, 'main'); assert.equal(c.draft, false);
    assert.ok(!JSON.stringify(c).includes('EVIL'));
    assert.match(c.body, new RegExp(`Head: ${HEAD}`)); assert.match(c.body, new RegExp(`Base: ${TIP}`)); assert.match(c.body, /Opened by the agent-core gateway; not reviewed by a human\.$/);
    const inner = c.body.split('```')[1]; // everything inside the single fence
    assert.equal(c.body.split('```').length, 3, 'the fence cannot be closed from inside');
    assert.ok(!/[`\[\]()<>#]/.test(inner.replace(/\n/g, '')), inner);
    assert.ok(inner.includes('docs/we?ird'));
    // idempotent: now a PR exists
    w.pulls = [{ number: 9, html_url: 'https://github.example/acme/widgets/pull/9' }]; w.created = null;
    const r2 = await s.call('openPullRequest', { run_id: 'r1' });
    assert.deepEqual(r2.result, { pr: 9, url: 'https://github.example/acme/widgets/pull/9', created: false }); assert.equal(w.created, null);
    assert.equal(s.fake.requests.filter((q) => q.method === 'POST').length, 1);
    assert.deepEqual(s.lines().map((l) => [l.kind, l.pr, l.created]), [['openPullRequest', 9, true], ['openPullRequest', 9, false]]);
    assert.equal(statSync(s.merges).mode & 0o777, 0o600);
  } finally { await s.close(); }
});
test('openPullRequest: more than one open PR, no push record, a record outside the grant, off mode, an ended run all refuse', async () => {
  const w = goodWorld(); w.pulls = [{ number: 1 }, { number: 2 }];
  let s = await mergeScenario({ world: w });
  try { assert.equal((await s.call('openPullRequest', { run_id: 'r1' })).error.code, 'pr_ambiguous'); assert.equal(s.fake.requests.filter((q) => q.method === 'POST').length, 0); } finally { await s.close(); }
  s = await mergeScenario({ noRecord: true });
  try { assert.equal((await s.call('openPullRequest', { run_id: 'r1' })).error.code, 'no_push'); } finally { await s.close(); }
  s = await mergeScenario({ rec: { repo: 'acme/other' } });
  try { assert.equal((await s.call('openPullRequest', { run_id: 'r1' })).error.code, 'push_not_allowed'); } finally { await s.close(); }
  s = await mergeScenario({ mode: 'off' });
  try { assert.equal((await s.call('openPullRequest', { run_id: 'r1' })).error.code, 'merge_off'); assert.equal(s.fake.requests.length, 0); } finally { await s.close(); }
  s = await mergeScenario();
  try { await s.call('endRun', { run_id: 'r1', outcome: 'ok' }); assert.equal((await s.call('openPullRequest', { run_id: 'r1' })).error.code, 'run_not_open'); } finally { await s.close(); }
});
test('openPullRequest: a GitHub failure is a short class; a failed log write after the PR exists says so', async () => {
  const w = goodWorld(); w.pulls = [];
  let s = await mergeScenario({ world: w, override: (req) => (req.method === 'POST' ? { status: 422, body: { message: `invalid ${TOKEN}` } } : undefined) });
  try { const r = await s.call('openPullRequest', { run_id: 'r1' }); assert.equal(r.error.code, 'github_error'); assert.match(r.error.message, /http_422/); assert.ok(!JSON.stringify(r).includes('invalid')); } finally { await s.close(); }
  const w2 = goodWorld(); w2.pulls = [];
  s = await mergeScenario({ world: w2 });
  try { mkdirSync(s.merges); const r = await s.call('openPullRequest', { run_id: 'r1' }); assert.equal(r.error.code, 'merge_log_failed'); assert.match(r.error.message, /#9/); } finally { await s.close(); }
});

// ---------- body helpers, methods, config ----------
test('buildPrBody caps the path list at 200 and reduces every path to the safe alphabet', () => {
  const paths = Array.from({ length: 250 }, (_, i) => `docs/f${i}.md`);
  const b = buildPrBody({ head_sha: HEAD, base_sha: TIP, changed_paths: paths });
  assert.equal(b.split('\n').filter((l) => l.startsWith('docs/')).length, 200); assert.match(b, /\(50 more paths not shown\)/);
  assert.ok(buildPrBody({ head_sha: HEAD, base_sha: TIP, changed_paths: ['a`b', 'c\\d', 'é', '<x>'] }).includes('a?b\nc?d\n?\n?x?'));
  assert.equal(prTitle('t1', 'r:1'), 'Task t1 (run r:1)');
});
test('METHODS lists openPullRequest and requestMerge, and the server dispatches both', () => {
  assert.ok(METHODS.includes('openPullRequest') && METHODS.includes('requestMerge'));
});
test('config: merge_mode live needs its pieces (see gateway-m1b4); off and dry_run pass; defaults are off, the two required checks and app 15368', () => {
  const home = '/tmp/h'; const mk = (github) => ({ ...defaultConfig({ gatewayUid: 1, runnerUid: 2, socketDir: '/run/x' }), ...(github ? { github } : {}) });
  const v = validateConfig(mk({ merge_mode: 'live' }), home); assert.equal(v.valid, false); assert.match(v.errors.join(), /requires github.live_repos/);
  for (const m of ['off', 'dry_run']) assert.equal(validateConfig(mk({ merge_mode: m }), home).valid, true);
  for (const bad of [{ merge_mode: 'yes' }, { merge_mode: 1 }, { api_base: 'http://api.github.com' }, { api_base: 'https://api.github.com/v3' }, { api_base: 'http://127.0.0.1' }, { api_base: 'https://u:p@x.test' }, { required_checks: [] }, { required_checks: ['a', 'a'] }, { required_checks: ['a\nb'] }, { required_checks: 'tests' }, { checks_app_id: 0 }, { checks_app_id: 1.5 }]) assert.equal(validateConfig(mk(bad), home).valid, false, JSON.stringify(bad));
  const d = validateConfig(mk(), home).config.github;
  assert.equal(d.merge_mode, 'off'); assert.equal(d.api_base, 'https://api.github.com'); assert.deepEqual([...d.required_checks], ['protect-locked-paths', 'tests']); assert.equal(d.checks_app_id, 15368);
  assert.equal(validateConfig(mk({ api_base: 'http://127.0.0.1:8080', merge_mode: 'dry_run' }), home).valid, true);
});
