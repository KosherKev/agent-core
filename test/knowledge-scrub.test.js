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

test('scrub redacts Stripe sk_live_, sk_test_, rk_live_, rk_test_ keys but not publishable keys', () => {
  const redacted = '[REDACTED]';
  const inputs = [
    'sk_live_abc12345',
    'sk_test_98765432abc',
    'rk_live_abcdefgh',
    'rk_test_12345678xy',
    'pk_live_abc12345', // should NOT be redacted
  ];
  const expected = [redacted, redacted, redacted, redacted, 'pk_live_abc12345'];
  for (let i = 0; i < inputs.length; i++) {
    const output = scrub(inputs[i]);
    assert.equal(output, expected[i], `Failed on input: ${inputs[i]}`);
  }
});

test('scrub redacts xAI keys and Slack bot tokens, keeping surrounding text', () => {
  const input = `before xai-a1b2c3d4e5f6g7h8i9j after xoxb-12345abcde-67890fghij after2`;
  const output = scrub(input);
  // xai- followed by 20 letters and digits
  // Slack bot token xoxb- followed by 20 letters, digits and hyphens
  assert.match(output, /^before \[REDACTED\] after \[REDACTED\] after2$/);
  assert.ok(output.includes('before '));
  assert.ok(output.includes(' after '));
  assert.ok(output.includes(' after2'));
});

