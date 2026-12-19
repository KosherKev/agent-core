// C2: the hand-written capability files in config/ (the gateway's default manifest store and trust registry). They only take effect
// on a gateway whose config has an mcp section (Linux, MCP host spec); without one call_capability answers mcp_off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { definitionHash, validateManifestV2, validateRegistryV2, loadScopeVocabulary, checkCapabilityAllowed } from '../src/capability-v2.js';
import { TOOLS } from '../mcp-servers/docs-search/server.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CAPS = join(ROOT, 'config', 'capabilities');
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
const registry = read(join(ROOT, 'config', 'trust-registry.json'));
const vocabulary = loadScopeVocabulary(join(ROOT, 'config', 'capability-scopes.json'));
const manifests = readdirSync(CAPS).flatMap((s) => readdirSync(join(CAPS, s)).map((f) => ({ server: s, file: f, m: read(join(CAPS, s, f)) })));

test('CC.1 every manifest under config/capabilities is a valid v2 manifest at <server>/<tool>.json', () => {
  assert.ok(manifests.length >= 3);
  for (const { server, file, m } of manifests) {
    const v = validateManifestV2(m, { vocabulary });
    assert.ok(v.valid, `${server}/${file}: ${v.errors.join('; ')}`);
    assert.equal(`${server}/${file}`, `${m.origin.server_id}/${m.name.slice(m.name.indexOf('.') + 1)}.json`);
    assert.equal(m.definition_hash, definitionHash(m.tool_definition));
  }
});

test('CC.2 the trust registry is valid and has exactly one level 0 entry per manifest (server, pinned commit, hash)', () => {
  const v = validateRegistryV2(registry);
  assert.ok(v.valid, v.errors.join('; '));
  assert.equal(registry.entries.length, manifests.length);
  for (const { m } of manifests) {
    const e = registry.entries.filter((x) => x.server_id === m.origin.server_id && x.pinned_commit === m.origin.pinned_commit && x.definition_hash === m.definition_hash);
    assert.equal(e.length, 1, m.name);
    assert.deepEqual([e[0].trust_level, e[0].credential_refs, e[0].approved_scopes], [0, [], m.scopes]);
    assert.ok(e[0].max_result_bytes <= 65536 && e[0].timeout_ms >= 1000);
  }
});

test('CC.3 docs-search: the pinned definitions are the server\'s own tools, so a change to the server cannot pass CI without a new pin', () => {
  const ds = manifests.filter((x) => x.server === 'docs-search');
  assert.deepEqual(ds.map((x) => x.m.tool_definition.name).sort(), TOOLS.map((t) => t.name).sort());
  for (const { m } of ds) {
    const t = TOOLS.find((x) => x.name === m.tool_definition.name);
    assert.deepEqual(m.tool_definition, JSON.parse(JSON.stringify(t)));
    assert.equal(m.definition_hash, definitionHash(t));
    assert.equal(m.origin.lockfile_sha256, createHash('sha256').update(readFileSync(join(ROOT, 'mcp-servers', 'docs-search', 'package-lock.json'))).digest('hex'));
    assert.equal(m.origin.source_url, 'https://github.com/KosherKev/agent-core');
    assert.match(m.origin.pinned_commit, /^[0-9a-f]{40}$/);
    assert.deepEqual([m.effect, m.network.egress, m.credentials, m.risk_tier, m.scopes], ['read', 'none', [], 'low', ['docs:read:corpus']]);
  }
});

test('CC.4 a grant listing the three docs-search tools passes the gateway\'s allow check against these files', () => {
  const grant = { schema_version: '2', task_id: 'cc-task', scope: { repos: ['KosherKev/agent-core'], paths: ['docs/agent-scratch/cc-task.txt'] }, budget: { max_usd: 0.25, max_tool_calls: 40 }, expires_at: '2099-01-01T00:00:00Z', allowed_risk_tiers: ['low'], capabilities: manifests.map(({ m }) => ({ name: m.name, definition_hash: m.definition_hash, max_calls: 5 })) };
  for (const { m } of manifests) {
    const v = checkCapabilityAllowed({ grant, manifest: m, registry, now: new Date('2026-12-20T00:00:00Z'), vocabulary, builtins: [] });
    assert.ok(v.allowed, `${m.name}: ${v.reason}`);
  }
});
