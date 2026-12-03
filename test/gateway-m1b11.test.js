import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { goodWorld, startFakeGithub, check, TOKEN, HEAD, TIP, REPO, FUTURE } from './gateway-fake-github.js';
import { tempHome, makeGrant, approveAllIn, writeSpecFor, startMock, chatOk, FREE_MODEL } from './gateway-helpers.js';
import { createGatewayApi } from '../src/gateway/api.js';
import { createFileLedgerStore } from '../src/gateway/store.js';
import { createRunStore } from '../src/gateway/runs.js';
import { loadCredentials } from '../src/gateway/credentials.js';
import { createSpendSink, parsePriceTable } from '../src/grant/index.js';
import { parseVerdict, reasonShape, readReviews, MAX_REASONS_RAW, MAX_REASON_CHARS_RAW } from '../src/gateway/overseer.js';

const approve = (reasons) => JSON.stringify(reasons === undefined ? { verdict: 'approve' } : { verdict: 'approve', reasons });
const NR = { verdict: 'block', reasons: ['approve_without_reason'], unparseable: true };
const many = (n) => Array.from({ length: n }, (_, i) => `reason ${i + 1}`);
// a token-shaped string built at run time so no secret-shaped literal sits in the source
const PLANT = `sk-${'Qw7zT4'.repeat(6)}`;

test('the raw limits are 50 reasons and 2000 characters', () => { assert.equal(MAX_REASONS_RAW, 50); assert.equal(MAX_REASON_CHARS_RAW, 2000); });

test('clamp: 6 and 12 reasons are an approve with the first 5 and clamped true; 50 clamps, 51 is NR', () => {
  assert.deepEqual(parseVerdict(approve(many(6))), { verdict: 'approve', reasons: many(5), clamped: true });
  assert.deepEqual(parseVerdict(approve(many(12))), { verdict: 'approve', reasons: many(5), clamped: true });
  assert.deepEqual(parseVerdict(approve(many(50))), { verdict: 'approve', reasons: many(5), clamped: true });
  assert.deepEqual(parseVerdict(approve(many(51))), NR);
});

test('clamp: a 201 and a 2000 character reason are cut to 200 with clamped true; 2001 is NR', () => {
  assert.deepEqual(parseVerdict(approve(['x'.repeat(201)])), { verdict: 'approve', reasons: ['x'.repeat(200)], clamped: true });
  assert.deepEqual(parseVerdict(approve(['ok', 'y'.repeat(2000)])), { verdict: 'approve', reasons: ['ok', 'y'.repeat(200)], clamped: true });
  assert.deepEqual(parseVerdict(approve(['x'.repeat(2001)])), NR);
});

test('still NR: [], no reasons, a blank, a whitespace-only 201 character string, a non-string, ["ok", null]; a blank kept after cutting is NR', () => {
  for (const r of [[], undefined, [' '], [''], [' '.repeat(201)], [7], ['ok', null], ['ok', ' ', 'c', 'd', 'e', 'f']]) assert.deepEqual(parseVerdict(approve(r)), NR, JSON.stringify(r));
  assert.deepEqual(parseVerdict(approve([' '.repeat(200) + 'tail'])), NR, 'blank after cutting to 200');
  assert.deepEqual(parseVerdict('{"verdict":"approve","reasons":"fine"}').reasons, ['unparseable'], 'a non-array reasons field is still unparseable');
});

test('1 to 5 reasons of at most 200 characters keep the exact old shape, no clamped key', () => {
  for (const r of [['a'], ['a', 'b'], many(5), ['x'.repeat(200)]]) { const v = parseVerdict(approve(r)); assert.deepEqual(v, { verdict: 'approve', reasons: r }); assert.equal('clamped' in v, false); }
});

test('a block with the same odd reasons is unchanged', () => {
  for (const r of [[], many(6), ['x'.repeat(201)], [' '], [5]]) { const v = parseVerdict(JSON.stringify({ verdict: 'block', reasons: r })); assert.equal(v.verdict, 'block'); assert.equal(v.unparseable, undefined); assert.equal('clamped' in v, false); }
  assert.deepEqual(parseVerdict('{"verdict":"block","reasons":["no"]}'), { verdict: 'block', reasons: ['no'] });
});

test('reasonShape: counts and longest length for a 7 reason approve; each guard_code; {} for non-JSON, extra keys and a block with no reasons', () => {
  assert.deepEqual(reasonShape(approve([...many(6), 'z'.repeat(40)])), { reasons_raw_count: 7, reasons_raw_max_len: 40 });
  assert.deepEqual(reasonShape(approve(['a'])), { reasons_raw_count: 1, reasons_raw_max_len: 1 });
  assert.deepEqual(reasonShape(approve(undefined)), { guard_code: 'reasons_missing' });
  assert.deepEqual(reasonShape(approve([])), { reasons_raw_count: 0, reasons_raw_max_len: 0, guard_code: 'reasons_empty' });
  assert.deepEqual(reasonShape(approve(['ok', '  '])), { reasons_raw_count: 2, reasons_raw_max_len: 2, guard_code: 'reasons_blank' });
  assert.deepEqual(reasonShape(approve(['ok', 5])), { reasons_raw_count: 2, reasons_raw_max_len: 2, guard_code: 'reasons_non_string' });
  assert.deepEqual(reasonShape(approve(many(51))), { reasons_raw_count: 51, reasons_raw_max_len: 9, guard_code: 'reasons_too_many' });
  assert.deepEqual(reasonShape(approve(['q'.repeat(2001)])), { reasons_raw_count: 1, reasons_raw_max_len: 2001, guard_code: 'reasons_too_long' });
  for (const t of ['not json', '', undefined, '[1]', '{"verdict":"approve","reasons":["a"],"extra":1}', '{"verdict":"maybe","reasons":["a"]}']) assert.deepEqual(reasonShape(t), {}, String(t));
  assert.deepEqual(reasonShape('{"verdict":"block"}'), {});
});

test('reasonShape never contains any substring of the reasons', () => {
  for (const reply of [approve([PLANT, 'b']), approve([PLANT, ' ']), approve([PLANT, 5]), approve([PLANT.repeat(80)]), approve(many(3).map((x) => x + PLANT))]) {
    const out = JSON.stringify(reasonShape(reply));
    for (let i = 0; i + 6 <= PLANT.length; i += 3) assert.equal(out.includes(PLANT.slice(i, i + 6)), false);
    for (const v of Object.values(reasonShape(reply))) assert.ok(typeof v === 'number' || /^reasons_[a-z_]+$/.test(v));
  }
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

const lastLine = (s) => readReviews(s.t.config.runs_dir, 'r1').at(-1);
test('requestReview: a 6 reason approve is recorded as approve with 5 reasons and reasons_clamped; requestMerge sees it approved', async () => {
  const calls = { n: 0 };
  const s = await reviewScenario(() => chatOk(approve(many(6)), { prompt_tokens: 100, completion_tokens: 10 }), calls);
  try {
    const r = await s.call('requestReview', { run_id: 'r1' });
    assert.equal(r.ok, true); assert.deepEqual(r.result, { verdict: 'approve', reasons: many(5) });
    const l = lastLine(s);
    assert.equal(l.verdict, 'approve'); assert.deepEqual(l.reasons, many(5)); assert.equal(l.reasons_clamped, true);
    assert.equal(l.reasons_raw_count, 6); assert.equal(l.reasons_raw_max_len, 8); assert.equal('guard_code' in l, false);
    const m = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(check(m, 'overseer').ok, true);
    assert.equal(calls.n, 1);
  } finally { await s.close(); }
});

test('requestReview: an approve with no reasons is still a block and the line carries guard_code; a plain approve carries no reasons_clamped', async () => {
  const calls = { n: 0 };
  const s = await reviewScenario(() => chatOk(approve(undefined), { prompt_tokens: 100, completion_tokens: 10 }), calls);
  try {
    await s.call('requestReview', { run_id: 'r1' });
    const l = lastLine(s);
    assert.equal(l.verdict, 'block'); assert.deepEqual(l.reasons, ['approve_without_reason']); assert.equal(l.guard_code, 'reasons_missing'); assert.equal('reasons_clamped' in l, false);
    assert.equal(check(await s.call('requestMerge', { run_id: 'r1' }), 'overseer').ok, false);
  } finally { await s.close(); }
  const s2 = await reviewScenario(() => chatOk(approve(['fine']), { prompt_tokens: 100, completion_tokens: 10 }), { n: 0 });
  try { await s2.call('requestReview', { run_id: 'r1' }); const l = lastLine(s2); assert.equal(l.verdict, 'approve'); assert.equal('reasons_clamped' in l, false); assert.equal('guard_code' in l, false); } finally { await s2.close(); }
});
