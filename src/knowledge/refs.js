import { lstatSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { DENY_FILE } from './scrub.js';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const FACT_KINDS = Object.freeze(['review', 'clear', 'merge', 'decision', 'push', 'spend', 'grant']);
/** File-name suffix of each per-run kind. `decision` lines live in the merges file (the requestMerge outcome records); `grant` is the run record. */
export const SUFFIX = Object.freeze({ review: '.reviews.jsonl', clear: '.review-clears.jsonl', merge: '.merges.jsonl', decision: '.merges.jsonl', push: '.pushes.jsonl', spend: '.spend.jsonl', grant: '.jsonl' });

const FACT = /^(review|clear|merge|decision|push|spend|grant):([A-Za-z0-9._:-]{1,100})#([1-9][0-9]{0,8})$/;
const DOC = /^doc:([A-Za-z0-9._/-]{1,200})@([A-Za-z0-9._-]{1,64}):([1-9][0-9]{0,8})$/;

export const runFileName = (run) => String(run).replace(/:/g, '_');

/** Strict parse. FACT: { class, kind, run, n }. DOC: { class, path, label, line }. Anything else: null. */
export function parseRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 300) return null;
  let m = FACT.exec(ref);
  if (m) {
    if (m[2].includes('..')) return null;
    return { class: 'FACT', kind: m[1], run: m[2], n: Number(m[3]) };
  }
  m = DOC.exec(ref);
  if (m) {
    const path = m[1];
    if (path.startsWith('/') || path.endsWith('/') || path.includes('//') || path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg.startsWith('.'))) return null;
    if (!(path === 'LOG.md' || (path.startsWith('docs/') && path.endsWith('.md')))) return null;
    return { class: 'DOC', path, label: m[2], line: Number(m[3]) };
  }
  return null;
}

/** The file a FACT ref names, or null. Gateway-level files use run `-`: spend is overseer-spend.jsonl in runsDir, merge is merge.hold in home. */
export function factFile(kind, run, { runsDir, home }) {
  if (run === '-') {
    if (kind === 'spend' && runsDir) return join(runsDir, 'overseer-spend.jsonl');
    if (kind === 'merge' && home) return join(home, 'merge.hold');
    return null;
  }
  if (!runsDir || !SUFFIX[kind]) return null;
  return join(runsDir, `${runFileName(run)}${SUFFIX[kind]}`);
}

/** The exact line of a regular file (no symlinks, not denied, within the size cap), or a code. */
export function readLineOf(file, lineNo) {
  const name = file.split(sep).pop();
  if (DENY_FILE(name)) return { ok: false, code: 'denied' };
  let st; try { st = lstatSync(file); } catch { return { ok: false, code: 'not_found' }; }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, code: 'not_regular' };
  if (st.size > MAX_FILE_BYTES) return { ok: false, code: 'too_large' };
  let text; try { text = readFileSync(file, 'utf8'); } catch { return { ok: false, code: 'unreadable' }; }
  const line = text.split('\n')[lineNo - 1];
  if (line === undefined || line.trim() === '') return { ok: false, code: 'no_such_line' };
  return { ok: true, line };
}

/** Resolve a ref to its exact source line. Never leaves runsDir, home or repoRoot. */
export function resolveRef(ref, { runsDir, repoRoot, home } = {}) {
  const p = parseRef(ref);
  if (!p) return { ok: false, code: 'bad_ref' };
  if (p.class === 'DOC') {
    if (!repoRoot) return { ok: false, code: 'no_repo_root' };
    // every component below the repo root must be a plain directory or file, never a symlink
    const parts = p.path.split('/');
    let cur = repoRoot;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = join(cur, parts[i]);
      let st; try { st = lstatSync(cur); } catch { return { ok: false, code: 'not_found' }; }
      if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, code: 'not_regular' };
    }
    return readLineOf(join(cur, parts[parts.length - 1]), p.line);
  }
  const file = factFile(p.kind, p.run, { runsDir, home });
  if (!file) return { ok: false, code: 'bad_ref' };
  const r = readLineOf(file, p.n);
  if (!r.ok) return r;
  if (p.kind === 'merge' || p.kind === 'decision') {
    let isDecision = false; try { isDecision = JSON.parse(r.line)?.kind === 'requestMerge'; } catch { /* plain line */ }
    if ((p.kind === 'decision') !== isDecision) return { ok: false, code: 'kind_mismatch' };
  }
  return r;
}
