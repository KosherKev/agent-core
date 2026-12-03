import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DENY_FILE } from './scrub.js';
import { MAX_FILE_BYTES, SUFFIX, runFileName } from './refs.js';

const PER_RUN = [['.review-clears.jsonl', 'clear'], ['.reviews.jsonl', 'review'], ['.merges.jsonl', 'merge'], ['.pushes.jsonl', 'push'], ['.spend.jsonl', 'spend'], ['.jsonl', 'grant']];
const regular = (p) => { try { const st = lstatSync(p); return st.isFile() && !st.isSymbolicLink() && st.size <= MAX_FILE_BYTES ? st : null; } catch { return null; } };
const names = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };

function docFiles(repoRoot, rel, out) {
  for (const n of names(join(repoRoot, rel))) {
    if (n.startsWith('.') || n === 'node_modules') continue;
    const relPath = `${rel}/${n}`;
    let st; try { st = lstatSync(join(repoRoot, relPath)); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) docFiles(repoRoot, relPath, out);
    else if (st.isFile() && n.endsWith('.md') && !DENY_FILE(n) && st.size <= MAX_FILE_BYTES) out.push(relPath);
  }
}

/**
 * Every readable source: { kind, run, path, abs, label, class }.
 * Gateway files come from runsDir (and merge.hold from home when given); repo sources are docs/**\/*.md and LOG.md under repoRoot.
 */
export function listSources({ runsDir, repoRoot, home, label = 'worktree' } = {}) {
  const out = [];
  if (runsDir) {
    for (const n of names(runsDir)) {
      if (n.startsWith('.') || DENY_FILE(n)) continue;
      if (!regular(join(runsDir, n))) continue;
      if (n === 'overseer-spend.jsonl') { out.push({ kind: 'spend', run: '-', path: n, abs: join(runsDir, n), label: n, class: 'FACT' }); continue; }
      const hit = PER_RUN.find(([suffix]) => n.endsWith(suffix) && n.length > suffix.length);
      if (!hit) continue;
      out.push({ kind: hit[1], run: n.slice(0, -hit[0].length), path: n, abs: join(runsDir, n), label: n, class: 'FACT' });
    }
  }
  if (home && regular(join(home, 'merge.hold'))) out.push({ kind: 'merge', run: '-', path: 'merge.hold', abs: join(home, 'merge.hold'), label: 'merge.hold', class: 'FACT' });
  if (repoRoot) {
    const rels = [];
    if (regular(join(repoRoot, 'LOG.md'))) rels.push('LOG.md');
    docFiles(repoRoot, 'docs', rels);
    for (const rel of rels) out.push({ kind: 'doc', run: null, path: rel, abs: join(repoRoot, rel), label, class: 'DOC' });
  }
  return out;
}

const tsOf = (text, mtime) => {
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      if (typeof j.ts === 'string' && Number.isFinite(Date.parse(j.ts))) return { ts: j.ts, kind: j.kind };
      if (typeof j.ts === 'number' && Number.isFinite(j.ts)) return { ts: new Date(j.ts).toISOString(), kind: j.kind };
      return { ts: mtime, kind: j.kind };
    }
  } catch { /* plain text line */ }
  return { ts: mtime, kind: undefined };
};

/** The non-blank lines of a source as { n, text, ts, kind }. Malformed JSON lines stay plain text. Never throws. */
export function readLines(source) {
  const st = regular(source.abs);
  if (!st) return [];
  let text; try { text = readFileSync(source.abs, 'utf8'); } catch { return []; }
  const mtime = st.mtime.toISOString();
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    const { ts, kind } = source.class === 'FACT' ? tsOf(line, mtime) : { ts: mtime, kind: undefined };
    out.push({ n: i + 1, text: line, ts, kind: source.kind === 'merge' && source.run !== '-' ? (kind === 'requestMerge' ? 'decision' : 'merge') : source.kind });
  });
  return out;
}

export { SUFFIX, runFileName };
