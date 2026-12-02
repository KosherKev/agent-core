import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, appendFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { mergeScenario, startFakeGithub, goodWorld, check, TOKEN, HEAD, TIP, REPO, FUTURE } from './gateway-fake-github.js';
import { tempHome, makeGrant, approveAllIn, writeSpecFor, startMock, chatOk, FREE_MODEL } from './gateway-helpers.js';
import { createGatewayApi } from '../src/gateway/api.js';
import { createFileLedgerStore } from '../src/gateway/store.js';
import { createRunStore } from '../src/gateway/runs.js';
import { loadCredentials } from '../src/gateway/credentials.js';
import { createSpendSink, parsePriceTable } from '../src/grant/index.js';
import { readReviews, readClears, recordClear, countedReviews } from '../src/gateway/overseer.js';
import { validateConfig, defaultConfig } from '../src/gateway/config.js';
import { main, EXIT, USAGE } from '../src/gateway/cli.js';

// ---------- requestReview cap ----------
const PRICES = parsePriceTable({ schema_version: '1', models: { 'ovp|ov-model': { input_micro_per_mtok: 1_000_000, output_micro_per_mtok: 1_000_000 } } });
async function reviewScenario(handler, ovExtra = {}) {
  const calls = { n: 0 };
  const mock = await startMock(() => { calls.n += 1; return handler(); });
  const world = goodWorld(); world.compare = { files: [{ filename: 'docs/a.md', status: 'added', patch: '@@ -0,0 +1 @@\n+hello\n' }] };
  const fake = await startFakeGithub(world);
  const t = tempHome({ github: { api_base: fake.url, merge_mode: 'dry_run' }, githubToken: TOKEN, overseer: { provider: 'ovp', model: 'ov-model', runner_vendors: ['anthropic'], ...ovExtra }, extraProviders: { ovp: { base_url: mock.url, key: 'sk-ov-SECRETKEY-for-tests-0123456789abcdef' } } });
  const credentials = loadCredentials(t.config.credentials_file);
  const api = createGatewayApi({ config: t.config, store: createFileLedgerStore(t.config.ledger_dir, {}), runs: createRunStore(t.config.runs_dir, {}), credentials, priceTable: PRICES, approvals: approveAllIn(t.config), makeSink: (id) => createSpendSink(join(t.config.runs_dir, `${id}.spend.jsonl`), (x) => x) });
  let n = 0; const call = (method, params) => api.handle({ id: ++n, method, params });
  const grant = makeGrant({ task_id: 't1', scope: { repos: [REPO], paths: ['docs/', 'src/'] }, allowed_risk_tiers: ['low', 'medium'], expires_at: FUTURE });
  assert.equal((await call('openRun', { run_id: 'r1', grant })).ok, true);
  assert.equal((await call('reserve', { run_id: 'r1', provider: 'mockprov', model: FREE_MODEL, input: [{ role: 'user', content: 'x' }] })).ok, true);
  writeSpecFor(t.config, grant, 'Write docs/a.md saying hello.');
  writeFileSync(join(t.config.runs_dir, 'r1.pushes.jsonl'), `${JSON.stringify({ ts: '2026-11-29T00:00:00.000Z', run_id: 'r1', repo: REPO, branch: 'task/t1', head_sha: HEAD, base_sha: TIP, changed_paths: ['docs/a.md'], bundle_sha256: 'f'.repeat(64) })}\n`, { mode: 0o600 });
  const spendFile = join(t.config.runs_dir, 'overseer-spend.jsonl');
  return { call, t, calls, spend: () => (existsSync(spendFile) ? readFileSync(spendFile, 'utf8') : ''), reviews: () => readReviews(t.config.runs_dir, 'r1'), close: async () => { await mock.close(); await fake.close(); } };
}
const okReply = () => chatOk(JSON.stringify({ verdict: 'approve', reasons: ['does what the spec asks'] }), { prompt_tokens: 100, completion_tokens: 10 });

// ---------- agent review:clear ----------
const cli = async (s, argv, { uid } = {}) => {
  const out = []; const err = [];
  const code = await main(argv, { env: { AGENT_HOME: s.t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => uid ?? s.config.identities.gateway_uid, ping: async () => null, github: { getPull: async () => ({ state: 'open' }) } } });
  return { code, out: out.join('\n'), err: err.join('\n') };
};
const clearsFile = (s) => join(s.config.runs_dir, 'r1.review-clears.jsonl');
async function clearScenario(lines) {
  const s = await mergeScenario({ mode: 'dry_run', reviewed: false, overseerCfg: { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] } });
  if (lines) writeFileSync(s.reviews, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), { mode: 0o600 });
  return s;
}
const L = (verdict, extra = {}) => ({ ts: '2026-12-02T00:00:00.000Z', run_id: 'r1', head_sha: HEAD, verdict, reasons: ['r'], ...extra });


const errLine = (n = 0) => ({ ts: '2026-12-02T00:00:00.000Z', run_id: 'r1', head_sha: HEAD, verdict: 'block', reasons: [], error: 'unreachable_or_timeout', n });

// ---------- countedReviews ----------
test('countedReviews: counts review lines at or after the highest clear that have no error; several clears, errored lines and null errors', () => {
  const rv = (extra = {}) => ({ head_sha: 'A', verdict: 'approve', ...extra });
  const reviews = [rv(), rv({ error: 'x' }), rv({ error: null }), rv({ verdict: 'block' }), rv({ error: 'y' }), rv()];
  assert.equal(countedReviews(reviews, []), 4);
  assert.equal(countedReviews(reviews, [{ reviews_seen: 2 }]), 3);
  assert.equal(countedReviews(reviews, [{ reviews_seen: 4 }, { reviews_seen: 2 }]), 1);
  assert.equal(countedReviews(reviews, [{ reviews_seen: 6 }]), 0);
  assert.equal(countedReviews([], [{ reviews_seen: 3 }]), 0);
});
test('countedReviews over the files: malformed review and clear lines are skipped', () => {
  const t = tempHome(); const dir = t.config.runs_dir;
  writeFileSync(join(dir, 'r1.reviews.jsonl'), ['not json', JSON.stringify({ head_sha: 'A', verdict: 'approve' }), '{"verdict":"approve"}', JSON.stringify({ head_sha: 'A', verdict: 'block', error: 'e' }), JSON.stringify({ head_sha: 'B', verdict: 'approve' })].join('\n') + '\n');
  recordClear(dir, 'r1', { ts: 't', run_id: 'r1', reviews_seen: 1, by: 'operator', note: 'n' });
  appendFileSync(join(dir, 'r1.review-clears.jsonl'), 'garbage\n{"reviews_seen":-4}\n');
  assert.equal(readReviews(dir, 'r1').length, 3);
  assert.equal(countedReviews(readReviews(dir, 'r1'), readClears(dir, 'r1')), 1);
});

// ---------- the cap ----------
test('requestReview: errored reviews do not count toward the cap (three errored reviews, the fourth request is not refused)', async () => {
  let n = 0;
  const s = await reviewScenario(() => (++n <= 3 ? { status: 503, body: {} } : okReply()));
  try {
    for (let i = 0; i < 3; i += 1) { const r = await s.call('requestReview', { run_id: 'r1' }); assert.equal(r.ok, false); assert.equal(r.error.code, 'overseer_unavailable'); }
    assert.equal(s.reviews().filter((x) => x.error).length, 3);
    const fourth = await s.call('requestReview', { run_id: 'r1' });
    assert.equal(fourth.ok, true, JSON.stringify(fourth.error)); assert.equal(s.calls.n, 4);
  } finally { await s.close(); }
});
test('requestReview: the cap counts approvals and blocks; reached with approvals only, review:clear succeeds and the cap resets', async () => {
  let n = 0;
  const s = await reviewScenario(() => (++n === 2 ? chatOk(JSON.stringify({ verdict: 'block', reasons: ['no'] }), { prompt_tokens: 10, completion_tokens: 5 }) : okReply()), { max_reviews_per_run: 2 });
  try {
    assert.equal((await s.call('requestReview', { run_id: 'r1' })).ok, true);
    assert.equal((await s.call('requestReview', { run_id: 'r1' })).result.verdict, 'block');
    assert.equal((await s.call('requestReview', { run_id: 'r1' })).error.code, 'review_cap', 'an approval and a block both count');
  } finally { await s.close(); }
  const t = await reviewScenario(okReply, { max_reviews_per_run: 2 });
  try {
    for (let i = 0; i < 2; i += 1) assert.equal((await t.call('requestReview', { run_id: 'r1' })).result.verdict, 'approve');
    assert.equal((await t.call('requestReview', { run_id: 'r1' })).error.code, 'review_cap');
    const w = await main(['review:clear', 'r1', '--note', 'cap reached, no block'], { env: { AGENT_HOME: t.t.home }, io: { out: () => {}, err: (l) => { throw new Error(l); } }, deps: { getuid: () => t.t.config.identities.gateway_uid, ping: async () => null } });
    assert.equal(w, EXIT.OK);
    assert.equal(readClears(t.t.config.runs_dir, 'r1').at(-1).reviews_seen, 2);
    assert.equal((await t.call('requestReview', { run_id: 'r1' })).ok, true, 'the cap resets after the clear');
  } finally { await t.close(); }
});

// ---------- review:clear ----------
test('review:clear: below the cap with no block it still refuses; nothing is written', async () => {
  const s = await clearScenario([L('approve'), L('approve')]);
  try { const r = await cli(s, ['review:clear', 'r1', '--note', 'x']); assert.equal(r.code, EXIT.FAILED); assert.match(r.err, /nothing to clear/); assert.equal(existsSync(clearsFile(s)), false); } finally { await s.close(); }
  const t = await clearScenario([L('approve'), errLine(), errLine(), errLine()]);
  try { assert.equal((await cli(t, ['review:clear', 'r1', '--note', 'x'])).code, EXIT.FAILED, 'errored reviews do not reach the cap'); assert.equal(existsSync(clearsFile(t)), false); } finally { await t.close(); }
});
test('review:clear: at the cap with no block it succeeds and reviews_seen counts every well-formed line, errored or not', async () => {
  const s = await clearScenario([L('approve'), errLine(), L('approve'), L('approve')]);
  try {
    const r = await cli(s, ['review:clear', 'r1', '--note', 'at the cap']); assert.equal(r.code, EXIT.OK, r.err);
    assert.match(r.out, /cleared 4 review line\(s\) on run r1; earlier blocks no longer count and the review cap restarts/);
    const c = JSON.parse(readFileSync(clearsFile(s), 'utf8').trim()); assert.equal(c.reviews_seen, 4);
  } finally { await s.close(); }
});
test('review:clear: with a counting block it still succeeds below the cap', async () => {
  const s = await clearScenario([L('block')]);
  try { assert.equal((await cli(s, ['review:clear', 'r1', '--note', 'x'])).code, EXIT.OK); } finally { await s.close(); }
});
test('review:clear: still refuses for the other reasons (not the gateway user, no note, unknown run), even at the cap', async () => {
  const s = await clearScenario([L('approve'), L('approve'), L('approve')]);
  try {
    assert.equal((await cli(s, ['review:clear', 'r1', '--note', 'x'], { uid: s.config.identities.gateway_uid + 1 })).code, EXIT.FAILED);
    assert.equal((await cli(s, ['review:clear', 'r1'])).code, EXIT.USAGE);
    assert.equal((await cli(s, ['review:clear', 'nope', '--note', 'x'])).code, EXIT.FAILED);
    assert.equal(existsSync(clearsFile(s)), false);
  } finally { await s.close(); }
});
