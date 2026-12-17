// A v2 grant (one that lists capabilities) is accepted everywhere a v1 grant is (call_capability build spec s4.2):
// `agent grant approve`, the builder adapter and requestMerge. An unknown schema_version is refused everywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, EXIT as CLI_EXIT } from '../src/gateway/cli.js';
import { createApprovedGrants, grantHash } from '../src/gateway/grants.js';
import { validateAnyGrant } from '../src/validators.js';
import { tempHome, makeGrant, makeApi } from './gateway-helpers.js';
import { mergeScenario } from './gateway-fake-github.js';
import { loadConfig as builderConfig } from '../src/builder-config.js';
import { runBuilder, EXIT } from '../src/builder-adapter.js';
import { startMock, reply, tempRepo, FAKE_KEY, makeGrant as builderGrant } from './builder-mock.js';
import { parsePriceTable } from '../src/grant/index.js';

const UID = typeof process.getuid === 'function' ? process.getuid() : 1000;
const NOW = Date.parse('2026-11-29T00:00:00Z');
const FUTURE = '2099-01-01T00:00:00Z';
const H1 = 'a1'.repeat(32);
const H2 = 'b2'.repeat(32);
const CAPS = [{ name: 'stub.echo', definition_hash: H1, max_calls: 2 }, { name: 'stub.hang', definition_hash: H2, max_calls: 1 }];
const v2 = (base, caps = CAPS) => ({ ...base, schema_version: '2', capabilities: caps });

test('validateAnyGrant: v1 and v2 are checked by their own schema; anything else is refused', () => {
  assert.equal(validateAnyGrant(makeGrant()).valid, true);
  assert.equal(validateAnyGrant(v2(makeGrant())).valid, true);
  assert.equal(validateAnyGrant(v2(makeGrant(), [])).valid, true, 'a v2 grant may list no capabilities');
  assert.equal(validateAnyGrant({ ...makeGrant(), capabilities: CAPS }).valid, false, 'a v1 grant may not carry capabilities');
  assert.equal(validateAnyGrant(v2(makeGrant(), [{ name: 'stub.echo', definition_hash: 'short', max_calls: 1 }])).valid, false);
  assert.equal(validateAnyGrant(v2(makeGrant(), [CAPS[0], CAPS[0]])).valid, false, 'one capability listed twice');
  for (const bad of [{ ...makeGrant(), schema_version: '3' }, { ...makeGrant(), schema_version: 2 }, null, [], 'grant']) {
    const r = validateAnyGrant(bad);
    assert.equal(r.valid, false, JSON.stringify(bad)); assert.match(r.errors.join(), /schema_version/);
  }
});

function cli(t, argv) {
  const out = []; const err = [];
  return main(argv, { env: { AGENT_HOME: t.home }, io: { out: (l) => out.push(l), err: (l) => err.push(l) }, deps: { getuid: () => UID, now: () => NOW, isTTY: false } }).then((code) => ({ code, out: out.join('\n'), err: err.join('\n') }));
}
const grantFile = (grant) => { const f = join(mkdtempSync(join(tmpdir(), 'gw-capg-')), 'grant.json'); writeFileSync(f, JSON.stringify(grant)); return f; };

test('agent grant approve: a v2 grant is approved and its capabilities are printed with their limits and hashes', async () => {
  const t = tempHome(); const grant = v2(makeGrant({ expires_at: FUTURE }));
  const r = await cli(t, ['grant', 'approve', grantFile(grant), '--yes']);
  assert.equal(r.code, CLI_EXIT.OK, r.err);
  assert.ok(r.out.includes(`capabilities:   stub.echo (max 2 calls, hash ${H1.slice(0, 12)}), stub.hang (max 1 calls, hash ${H2.slice(0, 12)})`), r.out);
  assert.ok(r.out.includes(grantHash(grant)));
  assert.equal(createApprovedGrants(t.config.grants_dir).check(grant).ok, true);
});

test('agent grant approve: a v2 grant with no capabilities says none; a v1 grant prints no capabilities line', async () => {
  const t = tempHome();
  const none = await cli(t, ['grant', 'approve', grantFile(v2(makeGrant({ task_id: 'none', expires_at: FUTURE }), [])), '--yes']);
  assert.equal(none.code, CLI_EXIT.OK, none.err); assert.match(none.out, /capabilities: {3}none/);
  const one = await cli(t, ['grant', 'approve', grantFile(makeGrant({ task_id: 'v1', expires_at: FUTURE })), '--yes']);
  assert.equal(one.code, CLI_EXIT.OK, one.err); assert.doesNotMatch(one.out, /capabilities:/);
});

test('agent grant approve: an unknown schema_version or a bad capability list is refused and nothing is written', async () => {
  const t = tempHome();
  for (const grant of [{ ...makeGrant({ expires_at: FUTURE }), schema_version: '3' }, v2(makeGrant({ expires_at: FUTURE }), [{ name: 'Stub', definition_hash: H1, max_calls: 1 }])]) {
    const r = await cli(t, ['grant', 'approve', grantFile(grant), '--yes']);
    assert.equal(r.code, CLI_EXIT.FAILED); assert.match(r.err, /the grant is invalid/);
  }
  assert.deepEqual(readdirSync(t.config.grants_dir), []);
});

test('requestMerge: a run on a v2 grant is decided exactly like one on a v1 grant', async () => {
  for (const grantOver of [{}, { schema_version: '2', capabilities: CAPS }]) {
    const s = await mergeScenario({ grantOver });
    try {
      const r = await s.call('requestMerge', { run_id: 'r1' });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.result.eligible, true, JSON.stringify(r.result.checks.filter((c) => !c.ok)));
      assert.equal(r.result.would_merge, false);
    } finally { await s.close(); }
  }
});

test('openRun: a v2 grant opens a run; an unknown schema_version is refused', async () => {
  const m = makeApi(tempHome());
  const v2open = await m.api.handle({ id: 1, method: 'openRun', params: { run_id: 'a', grant: v2(makeGrant({ task_id: 'a', expires_at: FUTURE })) } });
  assert.equal(v2open.ok, true, JSON.stringify(v2open));
  const r = await m.api.handle({ id: 2, method: 'openRun', params: { run_id: 'b', grant: { ...makeGrant({ task_id: 'b', expires_at: FUTURE }), schema_version: '3' } } });
  assert.equal(r.ok, false); assert.match(JSON.stringify(r.error), /schema_version/);
});

const PRICES = parsePriceTable({ schema_version: '1', models: { 'v/paid': { input_micro_per_mtok: 1_000_000, output_micro_per_mtok: 1_000_000 } } });
async function build(grant) {
  const mock = await startMock(() => reply({ content: 'nothing to do' }, 'stop'));
  const config = builderConfig({ env: { OPENROUTER_API_KEY: FAKE_KEY, AGENT_BUILDER_MODEL: 'v/paid', AGENT_BUILDER_BASE_URL: mock.url }, cwd: tmpdir() });
  try {
    return { result: await runBuilder({ config, task: { repo: 'agent-core', goal: 'Write docs', grant, workdir: tempRepo() } }, { sleep: async () => {}, now: () => Date.parse('2030-01-01T00:00:00Z'), priceTable: PRICES }), mock };
  } finally { await mock.close(); }
}

test('builder adapter: a v2 grant runs (its capabilities are not used); an unknown schema_version is refused before any network call', async () => {
  const base = builderGrant({ expires_at: '2030-01-01T01:00:00Z' });
  const ok = await build(v2(base));
  assert.notEqual(ok.result.exit_code, EXIT.REFUSED, JSON.stringify(ok.result.entries?.slice(-2)));
  assert.equal(ok.mock.requests.length, 1);
  const bad = await build({ ...base, schema_version: '3' });
  assert.equal(bad.result.exit_code, EXIT.REFUSED);
  assert.equal(bad.mock.requests.length, 0);
});
