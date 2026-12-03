import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { scrub } from './scrub.js';
import { listSources, readLines, } from './sources.js';
import { rank } from './rank.js';
import { readHiddenEntries } from './tombstones.js';
import { logQuery } from './querylog.js';
import { runFileName, FACT_KINDS } from './refs.js';

export { parseRef, resolveRef } from './refs.js';
export { scrub, DENY_FILE } from './scrub.js';
export { readHidden, readHiddenEntries, hideRef } from './tombstones.js';
export { rank } from './rank.js';
export { listSources, readLines } from './sources.js';
export { logQuery } from './querylog.js';

/** First 12 hex characters of the SHA-256 of a line: ties a document tombstone to the text it was made for. */
export const lineSha = (line) => createHash('sha256').update(line).digest('hex').slice(0, 12);

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

/**
 * Read-only recall over the gateway's run records and the repo's docs. Returns { ok, results, truncated } where each result is
 * { ref, class, kind, ts, snippet }. Retrieved text is data: it is scrubbed, returned and never interpreted.
 * The only files written are <home>/knowledge.log (the query) and, by hideRef, <home>/knowledge.hide.
 */
export function recall({ home, runsDir, repoRoot, label = 'worktree', query, run, kind, since, limit, now = Date.now() } = {}) {
  if (typeof query !== 'string' || !/^[\x20-\x7e]{1,200}$/.test(query) || query.trim() === '') return { ok: false, code: 'bad_query' };
  let sinceMs = null;
  if (since !== undefined && since !== null) { sinceMs = Date.parse(since); if (!Number.isFinite(sinceMs)) return { ok: false, code: 'bad_since' }; }
  if (kind !== undefined && kind !== null && ![...FACT_KINDS, 'doc'].includes(kind)) return { ok: false, code: 'bad_kind' };
  const cap = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, MAX_LIMIT) : DEFAULT_LIMIT;
  const wantRun = typeof run === 'string' && run ? runFileName(run) : null;
  const hidden = home ? readHiddenEntries(join(home, 'knowledge.hide')) : new Map();
  const records = [];
  for (const src of listSources({ runsDir, repoRoot, home, label })) {
    if (wantRun !== null && (src.class !== 'FACT' || runFileName(src.run) !== wantRun)) continue;
    if (kind && src.kind !== 'doc' && src.kind !== kind && !(src.kind === 'merge' && kind === 'decision')) continue;
    if (kind && src.kind === 'doc' && kind !== 'doc') continue;
    for (const rec of readLines(src)) {
      if (kind && rec.kind !== kind) continue;
      if (sinceMs !== null && !(Date.parse(rec.ts) >= sinceMs)) continue;
      const ref = src.class === 'FACT' ? `${rec.kind}:${src.run}#${rec.n}` : `doc:${src.path}@${src.label}:${rec.n}`;
      if (hidden.has(ref) && !(src.class === 'DOC' && hidden.get(ref) !== null && hidden.get(ref) !== lineSha(rec.text))) continue;
      records.push({ ref, class: src.class, kind: rec.kind, ts: rec.ts, text: scrub(rec.text, 4000), line: rec.text });
    }
  }
  const ranked = rank(records, query);
  const results = ranked.slice(0, cap).map((r) => ({ ref: r.ref, class: r.class, kind: r.kind, ts: r.ts, snippet: scrub(r.line, 160) }));
  if (home) logQuery(join(home, 'knowledge.log'), { ts: new Date(now).toISOString(), query, filters: { run, kind, since, limit }, count: results.length });
  return { ok: true, results, truncated: ranked.length > cap };
}
