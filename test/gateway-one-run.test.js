import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempHome, makeApi, makeGrant } from './gateway-helpers.js';

// One run per grant (Kevin, 2026-12-22 19:32, specs/one-command-run-spec.md): an approved grant is good for one openRun. The ledger records
// every run on a grant (keyed by task_id), so the refusal holds after the first run ended, while it is still open, and after a gateway restart.
const call = (api, method, params) => api.handle({ id: 1, method, params });
const ledgerText = (config) => readdirSync(config.ledger_dir).filter((n) => n.endsWith('.jsonl')).sort().map((n) => readFileSync(join(config.ledger_dir, n), 'utf8')).join('');

test('one run per grant: a second openRun on the same grant is grant_used, whether the first run is still open or ended; nothing is written', async () => {
  const t = tempHome();
  const { api } = makeApi(t);
  const grant = makeGrant();
  assert.equal((await call(api, 'openRun', { run_id: 'run-a', grant })).ok, true);
  const before = ledgerText(t.config);
  const open2 = await call(api, 'openRun', { run_id: 'run-b', grant });
  assert.equal(open2.ok, false); assert.equal(open2.error.code, 'grant_used'); assert.match(open2.error.message, /one run per grant/);
  assert.equal(ledgerText(t.config), before, 'the refused openRun wrote nothing to the ledger');
  assert.equal((await call(api, 'endRun', { run_id: 'run-a', outcome: 'ok' })).ok, true);
  const open3 = await call(api, 'openRun', { run_id: 'run-c', grant });
  assert.equal(open3.ok, false); assert.equal(open3.error.code, 'grant_used');
  for (const id of ['run-b', 'run-c']) assert.equal((await call(api, 'requestMerge', { run_id: id })).error.code, 'run_not_open', id);
});

test('one run per grant: the refusal survives a gateway restart (a new api on the same home), and a changed grant with the same task_id is refused too', async () => {
  const t = tempHome();
  const grant = makeGrant();
  assert.equal((await call(makeApi(t).api, 'openRun', { run_id: 'run-a', grant })).ok, true);
  const { api } = makeApi(t); // the restarted gateway: no open runs in memory
  const again = await call(api, 'openRun', { run_id: 'run-b', grant });
  assert.equal(again.ok, false); assert.equal(again.error.code, 'grant_used');
  const changed = await call(api, 'openRun', { run_id: 'run-d', grant: { ...grant, budget: { ...grant.budget, max_tool_calls: grant.budget.max_tool_calls + 1 } } });
  assert.equal(changed.ok, false); assert.equal(changed.error.code, 'ledger', 'the ledger refuses a mutated grant under the same task_id');
});

test('one run per grant: two openRuns at once on the same grant: exactly one succeeds', async () => {
  const t = tempHome();
  const { api } = makeApi(t);
  const grant = makeGrant();
  const rs = await Promise.all(['run-x', 'run-y', 'run-z'].map((id) => call(api, 'openRun', { run_id: id, grant })));
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.deepEqual(rs.filter((r) => !r.ok).map((r) => r.error.code), ['grant_used', 'grant_used']);
});

test('one run per grant: a different task (its own grant) still opens', async () => {
  const t = tempHome();
  const { api } = makeApi(t);
  assert.equal((await call(api, 'openRun', { run_id: 'run-a', grant: makeGrant() })).ok, true);
  assert.equal((await call(api, 'openRun', { run_id: 'run-b', grant: makeGrant({ task_id: 'another-task' }) })).ok, true);
});
