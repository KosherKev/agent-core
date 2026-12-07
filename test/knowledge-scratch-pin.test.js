import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSources, parseRef, resolveRef, recall } from '../src/knowledge/index.js';

// The run loop writes one scratch file per task under docs/agent-scratch/. Recall must never index or resolve it:
// that is the reason the path is safe to hand to an autonomous builder. If this test fails, someone widened recall.
function repo() {
  const root = mkdtempSync(join(tmpdir(), 'pin-'));
  mkdirSync(join(root, 'docs', 'agent-scratch', 'sub'), { recursive: true });
  writeFileSync(join(root, 'docs', 'agent-scratch', 'x.txt'), 'scratchmarker line one\n');
  writeFileSync(join(root, 'docs', 'agent-scratch', 'sub', 'y.txt'), 'scratchmarker line two\n');
  writeFileSync(join(root, 'docs', 'control.md'), 'scratchmarker control line\n');
  writeFileSync(join(root, 'LOG.md'), '# log\n');
  return root;
}

test('T14 listSources never returns a path under docs/agent-scratch/ for a .txt file, and does return a docs/*.md control', () => {
  const root = repo();
  const paths = listSources({ repoRoot: root, label: 'install' }).map((s) => s.path);
  assert.ok(paths.includes('docs/control.md'), 'the docs md control is indexed');
  assert.deepEqual(paths.filter((p) => p.endsWith('.txt')), []);
  assert.ok(!paths.includes('docs/agent-scratch/x.txt'));
  assert.ok(!paths.includes('docs/agent-scratch/sub/y.txt'));
});

test('T14 refs never accept or resolve a scratch .txt path, and recall never returns one', () => {
  const root = repo();
  for (const p of ['docs/agent-scratch/x.txt', 'docs/agent-scratch/sub/y.txt']) {
    assert.equal(parseRef(`doc:${p}@install:1`), null, p);
    assert.equal(resolveRef(`doc:${p}@install:1`, { repoRoot: root }).ok, false, p);
  }
  assert.equal(parseRef('doc:docs/control.md@install:1').class, 'DOC', 'the control ref parses');
  const r = recall({ repoRoot: root, label: 'install', query: 'scratchmarker', limit: 50 });
  const refs = (r.results ?? []).map((x) => x.ref);
  assert.ok(refs.some((x) => x.includes('docs/control.md')), 'the control is found');
  assert.deepEqual(refs.filter((x) => x.includes('x.txt') || x.includes('y.txt')), []);
});
