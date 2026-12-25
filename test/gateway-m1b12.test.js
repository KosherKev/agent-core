import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { goodWorld, startFakeGithub, TOKEN, HEAD, TIP, REPO, FUTURE } from './gateway-fake-github.js';
import { tempHome, makeGrant, approveAllIn, writeSpecFor, startMock, chatOk, FREE_MODEL } from './gateway-helpers.js';
import { createGatewayApi } from '../src/gateway/api.js';
import { createFileLedgerStore } from '../src/gateway/store.js';
import { createRunStore } from '../src/gateway/runs.js';
import { loadCredentials } from '../src/gateway/credentials.js';
import { createSpendSink, parsePriceTable } from '../src/grant/index.js';
import { parseVerdict, readReviews } from '../src/gateway/overseer.js';

const approve = (reasons) => JSON.stringify(reasons === undefined ? { verdict: 'approve' } : { verdict: 'approve', reasons });
const NR = { verdict: 'block', reasons: ['approve_without_reason'], unparseable: true };
const many = (n) => Array.from({ length: n }, (_, i) => `reason ${i + 1}`);
// obviously fake secret-shaped strings, built at run time; not an sk- or ghp_ shape, so only a whole-string match redacts them
const SECRET = `fake-secret-${'Hq3vN8'.repeat(7)}`;
const FILL = 'f'.repeat(190);
const MARK = '[REDACTED]';
const redactSecret = (t) => String(t).split(SECRET).join(MARK);
const longestShared = (hay, needle, n = 8) => { for (let i = 0; i + n <= needle.length; i += 1) if (hay.includes(needle.slice(i, i + n))) return true; return false; };

test('a: redaction runs before the cut: a secret straddling character 200 leaves no 8 character run in the result', () => {
  const v = parseVerdict(approve([FILL + SECRET]), redactSecret);
  assert.equal(v.verdict, 'approve');
  assert.equal(longestShared(JSON.stringify(v), SECRET), false);
  assert.ok(v.reasons[0].startsWith(FILL + MARK));
});

test('b: without the second argument the old cut remains: a 10 character prefix of the secret is kept', () => {
  const v = parseVerdict(approve([FILL + SECRET]));
  assert.equal(v.verdict, 'approve'); assert.equal(v.clamped, true);
  assert.equal(v.reasons[0], FILL + SECRET.slice(0, 10));
  for (const bad of [null, 'x', 5, {}]) assert.deepEqual(parseVerdict(approve([FILL + SECRET]), bad), v);
});

test('c: a reason that is only the secret becomes the marker, non-blank, and the approve is kept', () => {
  const v = parseVerdict(approve([SECRET]), redactSecret);
  assert.deepEqual(v, { verdict: 'approve', reasons: [MARK] });
});

test('d: a secret that starts after character 200 is removed by the cut and is not in the result', () => {
  const v = parseVerdict(approve(['g'.repeat(210) + SECRET]), redactSecret);
  assert.equal(v.verdict, 'approve'); assert.equal(v.clamped, true);
  assert.equal(v.reasons[0], 'g'.repeat(200));
  assert.equal(longestShared(JSON.stringify(v), SECRET), false);
});

test('e: with the second argument omitted or not a function, today\'s shapes are returned', () => {
  for (const second of [undefined, null, 'x', 7]) {
    const p = (r) => parseVerdict(approve(r), second);
    assert.deepEqual(p(['a']), { verdict: 'approve', reasons: ['a'] });
    assert.deepEqual(p(many(5)), { verdict: 'approve', reasons: many(5) });
    assert.deepEqual(p(many(6)), { verdict: 'approve', reasons: many(5), clamped: true });
    assert.deepEqual(p(['x'.repeat(201)]), { verdict: 'approve', reasons: ['x'.repeat(200)], clamped: true });
    for (const r of [[], undefined, [' '], [''], [' '.repeat(201)], [7], ['ok', null], many(51), ['q'.repeat(2001)]]) assert.deepEqual(p(r), NR, JSON.stringify(r));
    assert.deepEqual(parseVerdict('{"verdict":"block","reasons":["no"]}', second), { verdict: 'block', reasons: ['no'] });
    assert.equal(parseVerdict('nope', second).reasons[0], 'unparseable');
  }
});

const PRICES = parsePriceTable({ schema_version: '1', models: { 'ovp|ov-model': { input_micro_per_mtok: 1_000_000, output_micro_per_mtok: 1_000_000 } } });
async function reviewScenario(handler, calls) {
  const mock = await startMock(() => { calls.n += 1; return handler(); });
  const world = goodWorld(); world.compare = { files: [{ filename: 'docs/a.md', status: 'added', patch: '@@ -0,0 +1 @@\n+hello\n' }] };
  const fake = await startFakeGithub(world);
  const t = tempHome({ github: { api_base: fake.url, merge_mode: 'dry_run' }, githubToken: TOKEN, overseer: { provider: 'ovp', model: 'ov-model', runner_vendors: ['anthropic'] }, extraProviders: { ovp: { base_url: mock.url, key: SECRET } } });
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
test('f: end to end, a configured secret straddling character 200 is not in the recorded line or the returned result', async () => {
  const calls = { n: 0 };
  const s = await reviewScenario(() => chatOk(approve([FILL + SECRET, 'second reason']), { prompt_tokens: 100, completion_tokens: 10 }), calls);
  try {
    const r = await s.call('requestReview', { run_id: 'r1' });
    assert.equal(r.ok, true); assert.equal(r.result.verdict, 'approve');
    assert.equal(longestShared(JSON.stringify(r), SECRET), false);
    const l = lastLine(s);
    assert.equal(l.verdict, 'approve');
    assert.equal(longestShared(JSON.stringify(l), SECRET), false);
    assert.ok(l.reasons[0].startsWith(FILL + MARK));
  } finally { await s.close(); }
});

test('g: the review line keys for an unclamped approve are unchanged apart from the N5 capability call counts', async () => {
  const s = await reviewScenario(() => chatOk(approve(['looks fine']), { prompt_tokens: 100, completion_tokens: 10 }), { n: 0 });
  try {
    await s.call('requestReview', { run_id: 'r1' });
    const l = lastLine(s);
    assert.deepEqual(Object.keys(l).sort(), ['base_sha', 'branch', 'capability_calls_made', 'capability_calls_shown', 'cost_micro', 'diff_sha256', 'head_sha', 'input_tokens', 'model', 'output_tokens', 'prompt_sha256', 'provider', 'reasons', 'reasons_raw_count', 'reasons_raw_max_len', 'repo', 'run_id', 'spec_sha256', 'ts', 'verdict']);
  } finally { await s.close(); }
});
