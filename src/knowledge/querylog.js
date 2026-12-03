import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, openSync } from 'node:fs';
import { scrub } from './scrub.js';

/** Append one line: the scrubbed query, the filters and the result count. Never results or snippets. A failure is returned, not thrown. */
export function logQuery(file, { ts, query, filters = {}, count = 0 } = {}) {
  try {
    const f = {};
    for (const k of ['run', 'kind', 'since', 'limit']) if (filters[k] !== undefined && filters[k] !== null) f[k] = scrub(String(filters[k]), 100);
    const line = { ts: typeof ts === 'string' ? ts : new Date(ts ?? Date.now()).toISOString(), query: scrub(query, 200), filters: f, count: Number.isSafeInteger(count) ? count : 0 };
    const existed = existsSync(file);
    appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600, flag: 'a' });
    if (!existed) chmodSync(file, 0o600);
    const fd = openSync(file, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
    return { ok: true };
  } catch { return { ok: false, code: 'write_failed' }; }
}
