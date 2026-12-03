import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrub, DENY_FILE } from '../src/knowledge/scrub.js';
import { FAKE_TOKEN } from './knowledge-helpers.js';

test('scrub replaces non-printable and non-ASCII characters with ?', () => {
  assert.equal(scrub('a\tb\ncéd—e', 100), 'a?b?c?d?e');
});
test('scrub redacts token shapes, Bearer tokens, key blocks, long secrets and password or token pairs', () => {
  const cases = [FAKE_TOKEN, 'Bearer abcdefghijklmnop', '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----', 'password=hunter2', '"token":"abc123"', 'ghp_' + 'A1b2C3d4'.repeat(3), 'f'.repeat(40) + 'e'.repeat(24), 'AbC123'.repeat(10)];
  for (const c of cases) { const out = scrub(`x ${c} y`, 500); assert.ok(out.includes('[REDACTED]'), c); assert.ok(!out.includes('hunter2') && !out.includes('abcdefghijklmnop') && !out.includes('MIIabc') && !out.includes('abc123') && !out.includes(FAKE_TOKEN), out); }
});
test('scrub keeps a commit sha that follows a sha-like field name and plain words', () => {
  const line = `{"head_sha":"${'a'.repeat(40)}","note":"plain words here"}`;
  assert.equal(scrub(line, 500), line);
});
test('scrub cuts to max', () => { assert.equal(scrub('abcdefghij', 4), 'abcd'); assert.equal(scrub('', 4), ''); });
test('DENY_FILE names the files recall never reads', () => {
  for (const n of ['credentials.json', 'x.pem', 'x.key', '.env', '.env.local', 'id_rsa', 'x.p12', 'my-secret.txt', 'api-token.json', 'run.jsonl.bak', 'X.PEM']) assert.equal(DENY_FILE(n), true, n);
  for (const n of ['r1.reviews.jsonl', 'LOG.md', 'overseer-spend.jsonl', 'merge.hold']) assert.equal(DENY_FILE(n), false, n);
});
