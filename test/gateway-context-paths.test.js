import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync, readdirSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeScenario, goodWorld, failed, check } from './gateway-fake-github.js';
import { tempHome } from './gateway-helpers.js';
import { parseContextPaths, loadContextPaths, contextRuleFor, DEFAULT_CONTEXT_FILE } from '../src/gateway/context-paths.js';
import { buildPrBody, capabilityLine, MERGE_CHECKS } from '../src/gateway/merge.js';
import { startGateway } from '../src/gateway/cli.js';
import { createMeter } from '../src/grant/meter.js';

// C3: the agent-read list (config/agent-context-paths.json) and the context_paths merge check; the PR body capability line.

test('CP.1 the installed list loads and holds exactly Kevin\'s five rules', () => {
  const { list, error } = loadContextPaths();
  assert.equal(error, null);
  assert.deepEqual(list.rules.map((r) => [r.kind, r.value]), [['basename', 'CLAUDE.md'], ['basename', 'AGENTS.md'], ['basename', 'README.md'], ['prefix', 'docs/adr'], ['path', 'LOG.md']]);
  assert.ok(DEFAULT_CONTEXT_FILE.endsWith(join('config', 'agent-context-paths.json')));
  assert.ok(Object.isFrozen(list) && Object.isFrozen(list.rules) && list.rules.every(Object.isFrozen));
});

test('CP.2 a malformed list is refused with a message, never loaded in part', () => {
  const bad = [
    [null, /JSON object/], [[], /JSON object/], [{ version: 1, rules: [{ path: 'x' }], extra: 1 }, /unknown key/], [{ version: 2, rules: [{ path: 'x' }] }, /version must be 1/],
    [{ version: 1, rules: [] }, /non-empty array/], [{ version: 1 }, /non-empty array/], [{ version: 1, note: 5, rules: [{ path: 'x' }] }, /note must be a string/],
    [{ version: 1, rules: [{ path: 'x', prefix: 'y' }] }, /exactly one/], [{ version: 1, rules: [{ glob: '**' }] }, /unknown rule kind/], [{ version: 1, rules: ['LOG.md'] }, /exactly one/],
    [{ version: 1, rules: [{ basename: 'a/b.md' }] }, /must not contain a slash/], [{ version: 1, rules: [{ prefix: 'docs/../src' }] }, /non-empty path/], [{ version: 1, rules: [{ path: '' }] }, /non-empty path/],
    [{ version: 1, rules: [{ path: 'a\\b' }] }, /non-empty path/], [{ version: 1, rules: [{ path: 'a\0b' }] }, /non-empty path/], [{ version: 1, rules: [{ path: 'x'.repeat(301) }] }, /non-empty path/],
    [{ version: 1, rules: [{ prefix: '/' }] }, /must name a path/], [{ version: 1, rules: Array.from({ length: 201 }, () => ({ path: 'x' })) }, /at most 200/],
  ];
  for (const [raw, msg] of bad) { const r = parseContextPaths(raw); assert.equal(r.list, null, JSON.stringify(raw)?.slice(0, 80)); assert.match(r.error, msg, JSON.stringify(raw)?.slice(0, 80)); }
  const dir = mkdtempSync(join(tmpdir(), 'ctx-'));
  writeFileSync(join(dir, 'a.json'), '{not json');
  assert.match(loadContextPaths(join(dir, 'a.json')).error, /missing or not valid JSON/);
  assert.match(loadContextPaths(join(dir, 'none.json')).error, /missing or not valid JSON/);
});

test('CP.3 matching: basenames at any depth, the ADR folder by whole segments, LOG.md at the root only, case-insensitive; the scratch folder never', () => {
  const { list } = loadContextPaths();
  const hit = ['CLAUDE.md', 'src/run/CLAUDE.md', 'a/b/c/claude.MD', 'AGENTS.md', 'deploy/agents.md', 'README.md', 'docs/README.md', 'servers/docs-search/readme.md',
    'docs/adr', 'docs/adr/0001-gateway.md', 'docs/ADR/0002.md', 'docs/adr/sub/x.md', './docs//adr/y.md', 'LOG.md', 'log.md'];
  const miss = ['docs/agent-scratch/t1.txt', 'docs/agent-scratch/README.txt', 'docs/adrx/y.md', 'docs/a.md', 'src/adr/x.md', 'docs/LOG.md', 'LOG.md.bak', 'CLAUDE.md.txt', 'READMEmd', 'notes/claude.md.orig', ''];
  for (const p of hit) assert.ok(contextRuleFor(list, p), `should match: ${p}`);
  for (const p of miss) assert.equal(contextRuleFor(list, p), null, `should not match: ${p}`);
  // NFC: a decomposed name folds like the composed one
  const l2 = parseContextPaths({ version: 1, rules: [{ basename: 'r\u00e9sum\u00e9.md' }] }).list;
  assert.ok(contextRuleFor(l2, 'x/re\u0301sume\u0301.md'));
});

test('CP.4 the check sits before overseer, and the healthy world (docs/a.md) passes it', async () => {
  assert.deepEqual(MERGE_CHECKS.slice(-2), ['context_paths', 'overseer']);
  assert.equal(MERGE_CHECKS.length, 8);
  const s = await mergeScenario({ world: goodWorld() });
  try {
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.equal(r.result.eligible, true, JSON.stringify(r.result.checks));
    assert.deepEqual(check(r, 'context_paths'), { name: 'context_paths', ok: true, detail: 'no agent-read path changed' });
  } finally { await s.close(); }
});

async function decideWith(files, opts = {}) {
  const w = goodWorld(); w.compare = { files };
  const paths = [...new Set(files.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]))].sort();
  const s = await mergeScenario({ world: w, rec: { changed_paths: paths }, ...opts });
  try { return await s.call('requestMerge', { run_id: 'r1' }); } finally { await s.close(); }
}

test('CP.5 a listed path fails context_paths alone (eligible false), naming the path and "merge by hand"; an off-list path passes', async () => {
  for (const name of ['docs/adr/0009-new.md', 'docs/sub/README.md', 'LOG.md', 'docs/CLAUDE.md']) {
    const r = await decideWith([{ filename: 'docs/a.md', status: 'added' }, { filename: name, status: 'modified' }]);
    assert.equal(r.ok, true); assert.equal(r.result.eligible, false, name);
    assert.deepEqual(failed(r), ['context_paths'], `${name}: ${JSON.stringify(r.result.checks)}`);
    assert.equal(check(r, 'context_paths').detail, `agent-read path changed (merge by hand): ${name}`);
  }
  const ok = await decideWith([{ filename: 'docs/agent-scratch/t1.txt', status: 'added' }]);
  assert.equal(ok.result.eligible, true, JSON.stringify(ok.result.checks));
});

test('CP.6 a rename away from a listed path fails too (the old name counts); more than five hits are counted, and names are sanitised', async () => {
  const r = await decideWith([{ filename: 'docs/old/0001.md', previous_filename: 'docs/adr/0001.md', status: 'renamed' }]);
  assert.deepEqual(failed(r), ['context_paths']); assert.match(check(r, 'context_paths').detail, /docs\/adr\/0001\.md/);
  const many = Array.from({ length: 7 }, (_, i) => ({ filename: `docs/d${i}/readme.md`, status: 'added' }));
  const r2 = await decideWith(many);
  assert.match(check(r2, 'context_paths').detail, /\(\+2\)$/);
  const r3 = await decideWith([{ filename: 'docs/we`ird [x](y)/README.md', status: 'added' }]);
  assert.ok(!/[`\[\]()]/.test(check(r3, 'context_paths').detail.replace('(merge by hand)', '')), check(r3, 'context_paths').detail);
});

test('CP.7 no usable list fails the check closed (and nothing else); a compare error names the cause', async () => {
  const s = await mergeScenario({ contextPaths: null });
  try {
    const r = await s.call('requestMerge', { run_id: 'r1' });
    assert.deepEqual(failed(r), ['context_paths']); assert.equal(check(r, 'context_paths').detail, 'agent_context_list_unusable');
  } finally { await s.close(); }
  const s2 = await mergeScenario({ override: (req, url) => (/\/compare\//.test(url.pathname) ? { status: 500, body: {} } : undefined) });
  try {
    const r = await s2.call('requestMerge', { run_id: 'r1' });
    assert.equal(check(r, 'context_paths').ok, false); assert.match(check(r, 'context_paths').detail, /^no_paths_/);
  } finally { await s2.close(); }
});

test('CP.8 the gateway refuses to start without a usable list, in every merge mode', async () => {
  const bad = join(mkdtempSync(join(tmpdir(), 'ctx-')), 'ctx.json'); writeFileSync(bad, '{"version":1,"rules":[]}');
  for (const m of ['off', 'dry_run']) {
    const t = tempHome({ github: { merge_mode: m } });
    await assert.rejects(startGateway({ home: t.home, contextFile: bad }), /agent context list unusable: rules must be a non-empty array/);
    await assert.rejects(startGateway({ home: t.home, contextFile: join(tmpdir(), 'no-such-ctx.json') }), /agent context list unusable: .*missing/);
    const { gw } = await startGateway({ home: t.home }); await gw.stop();
  }
});

test('CP.9 capabilityLine: names and counts from the ledger, sorted, zero and bad counts dropped, names sanitised; none means no line; unreadable says so', () => {
  assert.equal(capabilityLine(null), ''); assert.equal(capabilityLine({}), ''); assert.equal(capabilityLine({ 'a.b': 0 }), ''); assert.equal(capabilityLine('x'), '');
  assert.equal(capabilityLine({ 'docs-search.search_docs': 2, 'docs-search.read_doc': 1, 'docs-search.list_docs': 0, 'x.y': 1.5 }), "Capability calls (this task's grant, all runs): docs-search.read_doc 1, docs-search.search_docs 2.");
  assert.equal(capabilityLine({ 'a.`b](x)': 1 }), "Capability calls (this task's grant, all runs): a.?b??x? 1.");
  assert.equal(capabilityLine('unreadable'), 'Capability calls: unknown (the grant ledger could not be read).');
  const rec = { head_sha: 'b'.repeat(40), base_sha: 'a'.repeat(40), changed_paths: ['docs/a.md'] };
  assert.equal(buildPrBody(rec), buildPrBody(rec, {}), 'no calls: the body is exactly as before');
  assert.ok(!buildPrBody(rec).includes('Capability'));
  const b = buildPrBody(rec, { 'docs-search.read_doc': 3 }).split('\n');
  assert.equal(b[b.length - 2], "Capability calls (this task's grant, all runs): docs-search.read_doc 3.");
  assert.equal(b[b.length - 1], 'Opened by the agent-core gateway; not reviewed by a human.');
});

test('CP.10 openPullRequest puts the line in from the gateway ledger only when the grant shows calls, and says so when the ledger cannot be read', async () => {
  for (const [kind, want] of [['calls', /Capability calls \(this task's grant, all runs\): docs-search\.search_docs 2\./], ['none', null], ['corrupt', /Capability calls: unknown \(the grant ledger could not be read\)\./]]) {
    const w = goodWorld(); w.pulls = [];
    const s = await mergeScenario({ world: w });
    try {
      if (kind === 'calls') {
        // two executed calls recorded in the same grant ledger by another run of this task (counts are task-wide, across runs)
        const other = createMeter(s.grant, { ledger: s.m.store.meterLedger(), runId: 'r-earlier' });
        for (let i = 0; i < 2; i++) other.settleCapability(other.reserveCapability('docs-search.search_docs', 20));
        assert.deepEqual({ ...s.m.store.read(s.grant).capability_calls }, { 'docs-search.search_docs': 2 });
      }
      if (kind === 'corrupt') for (const f of readdirSync(s.config.ledger_dir)) if (f.endsWith('.jsonl')) appendFileSync(join(s.config.ledger_dir, f), 'not a ledger line\n');
      const r = await s.call('openPullRequest', { run_id: 'r1' });
      assert.equal(r.ok, true, JSON.stringify(r));
      if (want) assert.match(w.created.body, want); else assert.ok(!w.created.body.includes('Capability'), w.created.body);
      assert.match(w.created.body, /Opened by the agent-core gateway; not reviewed by a human\.$/);
    } finally { await s.close(); }
  }
});

test('CP.11 the list file and this test are on the locked list and owned by Kevin', () => {
  const locked = readFileSync(new URL('../.github/locked-paths.txt', import.meta.url), 'utf8').split('\n');
  assert.ok(locked.includes('config/') && locked.includes('src/gateway/') && locked.includes('test/gateway-context-paths.test.js'));
  assert.match(readFileSync(new URL('../.github/CODEOWNERS', import.meta.url), 'utf8'), /^\/test\/gateway-context-paths\.test\.js @KosherKev$/m);
});
