import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeScenario, check } from './gateway-fake-github.js';
import { grantHash } from '../src/gateway/grants.js';
import { evaluate, MERGE_CHECKS } from '../src/gateway/merge.js';

const base = { mode: 'dry_run', rec: null, facts: null, cfg: { required_checks: ['tests'], checks_app_id: 1 }, riskTable: null, grant: {} };
const OTHERS = MERGE_CHECKS.slice(1);

test('evaluate: a revoked or expired grant makes the six other checks say skipped: <reason>, all ok:false, eligible:false', () => {
  for (const [flag, reason] of [['grant_revoked', 'grant_revoked'], ['grant_expired', 'grant_expired']]) {
    const d = evaluate({ ...base, run: { open: true, budget_ok: true, [flag]: true } });
    assert.deepEqual(d.checks.map((c) => c.name), MERGE_CHECKS);
    assert.equal(d.checks[0].ok, false); assert.equal(d.checks[0].detail, reason);
    for (const c of d.checks.slice(1)) { assert.equal(c.ok, false); assert.equal(c.detail, `skipped: ${reason}`); }
    assert.equal(d.eligible, false); assert.equal(d.would_merge, false);
  }
  // both at once: revoked is named
  const both = evaluate({ ...base, run: { open: true, budget_ok: true, grant_revoked: true, grant_expired: true } });
  assert.ok(both.checks.slice(1).every((c) => c.detail === 'skipped: grant_revoked'));
});

test('evaluate: a budget failure or a mode-off failure leaves the other checks as they were', () => {
  const b = evaluate({ ...base, run: { open: true, budget_ok: false } });
  assert.equal(b.checks[0].detail, 'budget_exceeded');
  for (const n of OTHERS.slice(0, -1)) assert.equal(b.checks.find((c) => c.name === n).detail, 'no usable push record for this grant');
  const off = evaluate({ ...base, mode: 'off', run: { open: true, budget_ok: true } });
  assert.equal(off.checks[0].detail, 'merge_mode_off');
  for (const n of OTHERS.slice(0, -1)) assert.equal(off.checks.find((c) => c.name === n).detail, 'skipped: merge mode is not dry_run');
});

test('requestMerge with a revoked grant: the logged decision has the skipped details, run says grant_revoked, no GitHub request is made', async () => {
  const s = await mergeScenario();
  try {
    rmSync(join(s.config.grants_dir, `${grantHash(s.grant)}.json`));
    const n = s.fake.requests.length;
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(r.ok, true); assert.equal(r.result.eligible, false);
    assert.equal(check(r, 'run').detail, 'grant_revoked');
    for (const name of OTHERS) { assert.equal(check(r, name).ok, false); assert.equal(check(r, name).detail, 'skipped: grant_revoked', name); }
    const line = s.lines().at(-1);
    assert.equal(line.checks.find((c) => c.name === 'run').detail, 'grant_revoked');
    for (const c of line.checks.slice(1)) assert.equal(c.detail, 'skipped: grant_revoked');
    assert.equal(s.fake.requests.length, n, 'no GitHub request');
  } finally { await s.close(); }
});

test('requestMerge with an expired grant: skipped: grant_expired on the other checks and no GitHub request', async () => {
  const clock = { t: Date.now() };
  const s = await mergeScenario({ clock });
  try {
    clock.t = Date.parse('2100-01-01T00:00:00Z');
    const n = s.fake.requests.length;
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(check(r, 'run').detail, 'grant_expired');
    for (const name of OTHERS) assert.equal(check(r, name).detail, 'skipped: grant_expired', name);
    assert.equal(s.fake.requests.length, n, 'no GitHub request');
  } finally { await s.close(); }
});

test('package.json engines.node is >=22 (and the lock file says the same for the root package)', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.engines.node, '>=22');
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.packages[''].engines.node, '>=22');
});
