import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { hideRef, readHidden } from '../src/knowledge/tombstones.js';
import { logQuery } from '../src/knowledge/querylog.js';
import { fixture, FAKE_TOKEN } from './knowledge-helpers.js';

test('hideRef refuses a bad ref and a blank, over-long or non-printable reason, writes nothing', () => {
  const f = fixture(); const file = join(f.home, 'knowledge.hide');
  for (const a of [{ ref: 'nope', reason: 'x' }, { ref: '../x', reason: 'x' }, { ref: 'review:r1#1', reason: '   ' }, { ref: 'review:r1#1' }, { ref: 'review:r1#1', reason: 'x'.repeat(301) }, { ref: 'review:r1#1', reason: 'café' }]) assert.equal(hideRef(file, a).ok, false);
  assert.equal(existsSync(file), false);
});
test('hideRef appends exactly one line, creates the file 0600 and readHidden returns the ref; malformed lines and a missing file are fine', () => {
  const f = fixture(); const file = join(f.home, 'knowledge.hide');
  assert.equal(readHidden(file).size, 0);
  assert.deepEqual(hideRef(file, { ref: 'review:r1#1', reason: 'wrong run', by: 'operator', now: Date.parse('2026-12-02T00:00:00Z') }), { ok: true });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ts: '2026-12-02T00:00:00.000Z', ref: 'review:r1#1', reason: 'wrong run', by: 'operator' });
  writeFileSync(file, `${readFileSync(file, 'utf8')}garbage\n{"ref":"bad"}\n`);
  assert.deepEqual([...readHidden(file)], ['review:r1#1']);
});
test('logQuery appends the scrubbed query, the filters and the count only; a write failure is returned, not thrown', () => {
  const f = fixture(); const file = join(f.home, 'knowledge.log');
  assert.deepEqual(logQuery(file, { ts: '2026-12-02T00:00:00.000Z', query: `find ${FAKE_TOKEN} lockfile`, filters: { run: 'r1', kind: 'review' }, count: 3 }), { ok: true });
  const line = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(line).sort(), ['count', 'filters', 'query', 'ts']);
  assert.equal(line.count, 3); assert.ok(!line.query.includes(FAKE_TOKEN)); assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(logQuery(join(f.home, 'no-such-dir', 'x.log'), { query: 'q' }).ok, false);
});
