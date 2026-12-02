import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, appendFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { mergeScenario, startFakeGithub, goodWorld, check, TOKEN, HEAD, TIP, REPO, FUTURE } from './gateway-fake-github.js';
import { tempHome, makeGrant, approveAllIn, writeSpecFor, startMock, chatOk, FREE_MODEL } from './gateway-helpers.js';
import { createGatewayApi, METHODS } from '../src/gateway/api.js';
import { createFileLedgerStore } from '../src/gateway/store.js';
import { createRunStore } from '../src/gateway/runs.js';
import { loadCredentials } from '../src/gateway/credentials.js';
import { createSpendSink, parsePriceTable } from '../src/grant/index.js';
import { overseerCheck, readReviews, readClears, recordClear } from '../src/gateway/overseer.js';
import { validateConfig, defaultConfig } from '../src/gateway/config.js';
import { main, EXIT, USAGE } from '../src/gateway/cli.js';

// ---------- overseerCheck ----------
const NOW = Date.parse('2026-12-02T12:00:00Z');
const SPEC = { ok: true, sha256: 'spec1' };
const rec = (head) => ({ head_sha: head });
const rv = (head, verdict, extra = {}) => ({ ts: new Date(NOW - 1000).toISOString(), head_sha: head, verdict, reasons: ['r'], spec_sha256: 'spec1', ...extra });
const check1 = (head, reviews, clears) => overseerCheck({ rec: rec(head), reviews, now: NOW, ttlSeconds: 3600, spec: SPEC, ...(clears ? { clears } : {}) });
const clr = (n) => ({ reviews_seen: n });

test('overseerCheck: block then approve on the same head is blocked_earlier', () => {
  assert.deepEqual(check1('A', [rv('A', 'block'), rv('A', 'approve')]), { ok: false, detail: 'blocked_earlier' });
});
test('overseerCheck: block on head A, approve on head B is blocked_earlier', () => {
  assert.deepEqual(check1('B', [rv('A', 'block'), rv('B', 'approve')]), { ok: false, detail: 'blocked_earlier' });
});
test('overseerCheck: the last review of the current head being the block is still blocked', () => {
  assert.deepEqual(check1('A', [rv('A', 'approve'), rv('A', 'block')]), { ok: false, detail: 'blocked' });
  assert.deepEqual(check1('A', [rv('A', 'block')]), { ok: false, detail: 'blocked' });
});
test('overseerCheck: a block recorded without a model call counts', () => {
  assert.equal(check1('A', [rv('A', 'block', { prompt_sha256: null, reasons: ['diff_not_reviewable'] }), rv('A', 'approve')]).detail, 'blocked_earlier');
});
test('overseerCheck: a review with an error never counts as a block', () => {
  assert.deepEqual(check1('A', [rv('A', 'block', { error: 'unreachable_or_timeout' }), rv('A', 'approve')]), { ok: true, detail: 'approved' });
});
test('overseerCheck: approve only is approved as before', () => {
  assert.deepEqual(check1('A', [rv('A', 'approve')]), { ok: true, detail: 'approved' });
  assert.equal(check1('A', []).detail, 'not_reviewed');
  assert.equal(overseerCheck({ rec: null, reviews: [rv('A', 'block')], now: NOW, ttlSeconds: 3600, spec: SPEC }).detail, 'not_reviewed');
});
test('overseerCheck: clears: approve after a clear that follows a block is ok; blocks before the clear do not count; a block after the clear counts again', () => {
  assert.deepEqual(check1('A', [rv('A', 'block'), rv('A', 'approve')], [clr(1)]), { ok: true, detail: 'approved' });
  assert.equal(check1('A', [rv('A', 'block'), rv('B', 'block'), rv('A', 'approve')], [clr(2)]).ok, true);
  assert.equal(check1('A', [rv('A', 'block'), rv('A', 'approve'), rv('B', 'block')], [clr(1)]).detail, 'blocked_earlier');
  assert.equal(check1('A', [rv('A', 'approve'), rv('A', 'block')], [clr(1)]).detail, 'blocked');
  // a clear that is not at the end of the file does not hide the current head's own earlier block line from `blocked`: the block is at index 0 (before the clear) and the approve after it wins
  assert.equal(check1('A', [rv('A', 'block'), rv('A', 'approve')], [clr(1)]).ok, true);
});
test('overseerCheck: the highest reviews_seen wins when several clears exist', () => {
  const reviews = [rv('A', 'block'), rv('A', 'block'), rv('A', 'approve')];
  assert.equal(check1('A', reviews, [clr(1), clr(3)]).ok, true);
  assert.equal(check1('A', reviews, [clr(3), clr(1)]).ok, true);
  assert.equal(check1('A', reviews, [clr(1)]).detail, 'blocked_earlier');
});

// ---------- recordClear / readClears ----------
test('readClears skips malformed lines and lines whose reviews_seen is not a non-negative integer; recordClear writes a 0600 file', () => {
  const t = tempHome(); const dir = t.config.runs_dir;
  assert.deepEqual(readClears(dir, 'r1'), []);
  recordClear(dir, 'r1', { ts: 't', run_id: 'r1', reviews_seen: 2, by: 'operator', note: 'n' });
  assert.equal(statSync(join(dir, 'r1.review-clears.jsonl')).mode & 0o777, 0o600);
  appendFileSync(join(dir, 'r1.review-clears.jsonl'), ['not json', '{"reviews_seen":-1}', '{"reviews_seen":1.5}', '{"reviews_seen":"3"}', '{"reviews_seen":null}', '[1]', '{"reviews_seen":0}'].join('\n') + '\n');
  assert.deepEqual(readClears(dir, 'r1').map((c) => c.reviews_seen), [2, 0]);
});

// ---------- config ----------
test('config: overseer.max_reviews_per_run defaults to 3 and accepts 1 to 10; 0, 11, 2.5 and "3" are rejected naming the key', () => {
  const base = { ...defaultConfig({ gatewayUid: 1, runnerUid: 2, socketDir: '/run/x' }), providers: { mockprov: { base_url: 'http://127.0.0.1:9/v1' } } };
  const v = (extra) => validateConfig({ ...base, overseer: { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'], ...extra } }, '/tmp/h');
  assert.equal(v({}).config.overseer.max_reviews_per_run, 3);
  for (const ok of [1, 2, 10]) assert.equal(v({ max_reviews_per_run: ok }).config.overseer.max_reviews_per_run, ok);
  for (const bad of [0, 11, 2.5, '3', null, -1]) { const r = v({ max_reviews_per_run: bad }); assert.equal(r.valid, false, String(bad)); assert.match(r.errors.join(), /overseer\.max_reviews_per_run must be an integer from 1 to 10/); }
});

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

test('requestReview: the fourth review is refused review_cap with no model call, no spend and no review line; a clear restarts the count', async () => {
  const s = await reviewScenario(okReply);
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await s.call('requestReview', { run_id: 'r1' })).ok, true, `review ${i + 1}`);
    const spendBefore = s.spend(); const callsBefore = s.calls.n; const linesBefore = s.reviews().length;
    const r = await s.call('requestReview', { run_id: 'r1' });
    assert.equal(r.ok, false); assert.equal(r.error.code, 'review_cap'); assert.match(r.error.message, /agent review:clear/);
    assert.equal(s.calls.n, callsBefore, 'no model call'); assert.equal(s.spend(), spendBefore, 'no spend reservation'); assert.equal(s.reviews().length, linesBefore, 'no review line');
    recordClear(s.t.config.runs_dir, 'r1', { ts: 't', run_id: 'r1', reviews_seen: s.reviews().length, by: 'operator', note: 'n' });
    assert.equal((await s.call('requestReview', { run_id: 'r1' })).ok, true, 'the cap resets after a clear');
    assert.equal(s.calls.n, callsBefore + 1);
  } finally { await s.close(); }
});
test('requestReview: a configured cap of 1 allows one review; the default is 3', async () => {
  const s = await reviewScenario(okReply, { max_reviews_per_run: 1 });
  try { assert.equal((await s.call('requestReview', { run_id: 'r1' })).ok, true); assert.equal((await s.call('requestReview', { run_id: 'r1' })).error.code, 'review_cap'); } finally { await s.close(); }
});

// ---------- requestMerge passes the clears through ----------
test('requestMerge: an earlier block makes the overseer check blocked_earlier; with a clear after it the check is ok', async () => {
  const s = await mergeScenario({ mode: 'dry_run', overseerCfg: { provider: 'mockprov', model: 'm', runner_vendors: ['anthropic'] } });
  try {
    const approveLine = readFileSync(s.reviews, 'utf8').trim();
    const block = JSON.stringify({ ...JSON.parse(approveLine), verdict: 'block', reasons: ['no'] });
    writeFileSync(s.reviews, `${block}\n${approveLine}\n`, { mode: 0o600 });
    assert.equal(check(await s.call('requestMerge', { run_id: 'r1' }), 'overseer').detail, 'blocked_earlier');
    recordClear(s.config.runs_dir, 'r1', { ts: 't', run_id: 'r1', reviews_seen: 1, by: 'operator', note: 'n' });
    const after = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(check(after, 'overseer').ok, true); assert.equal(after.result.eligible, true);
  } finally { await s.close(); }
});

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

test('review:clear: refuses when not the gateway user, with no or a blank note, with an unknown run and with nothing to clear; nothing is written', async () => {
  const s = await clearScenario([L('block')]);
  try {
    assert.equal((await cli(s, ['review:clear', 'r1', '--note', 'x'], { uid: s.config.identities.gateway_uid + 1 })).code, EXIT.FAILED);
    assert.equal((await cli(s, ['review:clear', 'r1'])).code, EXIT.USAGE);
    assert.equal((await cli(s, ['review:clear', 'r1', '--note', '   '])).code, EXIT.USAGE);
    assert.equal((await cli(s, ['review:clear', 'r1', '--note', 'x', '--extra'])).code, EXIT.USAGE);
    const unknown = await cli(s, ['review:clear', 'nope', '--note', 'x']); assert.equal(unknown.code, EXIT.FAILED);
    assert.equal(existsSync(clearsFile(s)), false);
  } finally { await s.close(); }
  const t = await clearScenario([L('approve'), L('block', { error: 'unreachable_or_timeout' })]);
  try { const r = await cli(t, ['review:clear', 'r1', '--note', 'x']); assert.equal(r.code, EXIT.FAILED); assert.match(r.err, /nothing to clear/); assert.equal(existsSync(clearsFile(t)), false); } finally { await t.close(); }
});
test('review:clear: writes exactly one clear line with reviews_seen equal to the review lines, never changes the reviews file, and a second clear has nothing to clear', async () => {
  const s = await clearScenario([L('block'), L('approve')]);
  try {
    const before = readFileSync(s.reviews, 'utf8');
    const r = await cli(s, ['review:clear', 'r1', '--note', 'false block, checked by hand']); assert.equal(r.code, EXIT.OK, r.err);
    assert.equal(readFileSync(s.reviews, 'utf8'), before);
    const lines = readFileSync(clearsFile(s), 'utf8').split('\n').filter(Boolean); assert.equal(lines.length, 1);
    const c = JSON.parse(lines[0]); assert.equal(c.reviews_seen, 2); assert.equal(c.run_id, 'r1'); assert.equal(c.by, 'operator'); assert.equal(c.note, 'false block, checked by hand'); assert.ok(c.ts);
    assert.equal(statSync(clearsFile(s)).mode & 0o777, 0o600);
    assert.equal((await cli(s, ['review:clear', 'r1', '--note', 'again'])).code, EXIT.FAILED);
    assert.equal(readFileSync(clearsFile(s), 'utf8').split('\n').filter(Boolean).length, 1);
  } finally { await s.close(); }
});
test('review:clear is in the usage text', () => { assert.match(USAGE, /review:clear <run_id> --note <text>/); });

// ---------- the socket exposes no clear ----------
test('the request types the gateway accepts contain no clear operation', async () => {
  assert.ok(!METHODS.some((m) => /clear/i.test(m)), METHODS.join());
  const s = await clearScenario([L('block')]);
  try {
    for (const m of ['clearReviews', 'reviewClear', 'review:clear', 'clear']) { const r = await s.call(m, { run_id: 'r1', note: 'x' }); assert.equal(r.ok, false); assert.equal(r.error.code, 'invalid_request'); }
    assert.equal(existsSync(clearsFile(s)), false);
  } finally { await s.close(); }
});
