import { test } from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseRef, resolveRef } from '../src/knowledge/refs.js';
import { fixture } from './knowledge-helpers.js';

test('parseRef accepts the FACT and DOC formats and returns the parts', () => {
  assert.deepEqual(parseRef('review:r1#2'), { class: 'FACT', kind: 'review', run: 'r1', n: 2 });
  assert.deepEqual(parseRef('spend:-#1'), { class: 'FACT', kind: 'spend', run: '-', n: 1 });
  assert.deepEqual(parseRef('doc:docs/a.md@worktree:3'), { class: 'DOC', path: 'docs/a.md', label: 'worktree', line: 3 });
  assert.deepEqual(parseRef('doc:LOG.md@abc1234:10'), { class: 'DOC', path: 'LOG.md', label: 'abc1234', line: 10 });
});
test('parseRef refuses .., absolute paths, over-long refs, bad kinds, zero lines and non-doc paths', () => {
  for (const bad of ['review:..#1', 'review:a..b#1', 'doc:../etc/x.md@w:1', 'doc:docs/../LOG.md@w:1', 'doc:/abs/docs/a.md@w:1', `doc:docs/${'a'.repeat(300)}.md@w:1`, `review:${'r'.repeat(101)}#1`, 'nope:r1#1', 'review:r1#0', 'review:r1#x', 'doc:src/x.js@w:1', 'doc:docs/.hidden/a.md@w:1', 'doc:docs/a.md@w:0', '', 5, null, `review:r1#1${'x'.repeat(300)}`]) assert.equal(parseRef(bad), null, String(bad).slice(0, 50));
});
test('resolveRef returns the exact source line for FACT and DOC refs, including a run id with a colon and the gateway-level file', () => {
  const f = fixture();
  assert.match(resolveRef('review:r1#2', f).line, /"verdict":"approve"/);
  assert.match(resolveRef('push:r2:x#1', f).line, /pushed the lockfile change/);
  assert.match(resolveRef('push:r2_x#1', f).line, /pushed the lockfile change/);
  assert.match(resolveRef('spend:-#1', f).line, /settle/);
  assert.equal(resolveRef('doc:docs/a.md@worktree:2', f).line, 'the lockfile is generated');
  assert.equal(resolveRef('doc:LOG.md@worktree:4', f).line, '- lockfile policy notes');
  assert.match(resolveRef('decision:r1#1', f).line, /requestMerge/);
  assert.match(resolveRef('merge:r1#2', f).line, /merge_attempt/);
  assert.equal(resolveRef('merge:r1#1', f).code, 'kind_mismatch');
  assert.equal(resolveRef('decision:r1#2', f).code, 'kind_mismatch');
  assert.equal(resolveRef('review:r1#9', f).code, 'no_such_line');
  assert.equal(resolveRef('review:nope#1', f).code, 'not_found');
  assert.equal(resolveRef('review:../x#1', f).code, 'bad_ref');
});
test('resolveRef refuses a symlink in the runs dir, a symlinked doc and a symlinked docs directory', () => {
  const f = fixture();
  writeFileSync(join(f.root, 'outside.jsonl'), '{"ts":"2026-12-02T00:00:00.000Z","x":1}\n');
  symlinkSync(join(f.root, 'outside.jsonl'), join(f.runsDir, 'link.reviews.jsonl'));
  assert.equal(resolveRef('review:link#1', f).code, 'not_regular');
  writeFileSync(join(f.root, 'outside.md'), 'secret text\n');
  symlinkSync(join(f.root, 'outside.md'), join(f.repoRoot, 'docs', 'link.md'));
  assert.equal(resolveRef('doc:docs/link.md@worktree:1', f).code, 'not_regular');
  mkdirSync(join(f.root, 'elsewhere'));
  writeFileSync(join(f.root, 'elsewhere', 'b.md'), 'x\n');
  symlinkSync(join(f.root, 'elsewhere'), join(f.repoRoot, 'docs', 'dirlink'));
  assert.equal(resolveRef('doc:docs/dirlink/b.md@worktree:1', f).code, 'not_regular');
});
