import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrub, DENY_FILE } from '../src/knowledge/scrub.js';
import { FAKE_TOKEN } from './knowledge-helpers.js';

test('scrub replaces non-printable and non-ASCII characters with ?', () => {
  assert.equal(scrub('a\tb\nc\u00E9d\u2014e', 100), 'a?b?c?d?e');
});
test('scrub redacts token shapes, Bearer tokens, key blocks, long secrets and password or token pairs', () => {
  const cases = [FAKE_TOKEN, 'Bearer [REDACTED]', '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----', 'password=hunter2', '"token":"abc123"', 'ghp_' + 'A1b2C3d4'.repeat(3), 'f'.repeat(40) + 'e'.repeat(24), 'AbC123'.repeat(10)];
  for (const c of cases) { const out = scrub(`x ${c} y`, 500); assert.ok(out.includes('[REDACTED]'), c); assert.ok(!out.includes('hunter2') && !out.includes('abcdefghijklmnop') && !out.includes('MIIabc') && !out.includes('abc123') && !out.includes(FAKE_TOKEN), out); }
});
test('scrub keeps a commit sha that follows a sha-like field name and plain words', () => {
  const line = `{\"head_sha\":\"${'a'.repeat(40)}\",\"note\":\"plain words here\"}`;
  assert.equal(scrub(line, 500), line);
});
test('scrub cuts to max', () => { assert.equal(scrub('abcdefghij', 4), 'abcd'); assert.equal(scrub('', 4), ''); });
test('DENY_FILE names the files recall never reads', () => {
  for (const n of ['credentials.json', 'x.pem', 'x.key', '.env', '.env.local', 'id_rsa', 'x.p12', 'my-secret.txt', 'api-token.json', 'run.jsonl.bak', 'X.PEM']) assert.equal(DENY_FILE(n), true, n);
  for (const n of ['r1.reviews.jsonl', 'LOG.md', 'overseer-spend.jsonl', 'merge.hold']) assert.equal(DENY_FILE(n), false, n);
});

test('scrub redacts Stripe-style secret keys but not publishable keys', () => {
  const input = `sk_live_abc12345 sk_test_12345678 rk_live_abcdefgh rk_test_87654321 pk_live_abc12345`;
  const output = scrub(input, 1000);
  assert(output.includes('[REDACTED]'), 'Stripe secret keys should be redacted');
  assert(!output.includes('pk_live_abc12345'), 'Publishable keys should NOT be redacted');
  // Check each secret key redacted
  assert(!output.includes('sk_live_abc12345'));
  assert(!output.includes('sk_test_12345678'));
  assert(!output.includes('rk_live_abcdefgh'));
  assert(!output.includes('rk_test_87654321'));
});
