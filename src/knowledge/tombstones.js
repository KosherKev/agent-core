import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync } from 'node:fs';
import { parseRef } from './refs.js';

const LINE_SHA = /^[0-9a-f]{12}$/;

/** Map from hidden ref to its line_sha (12 lowercase hex) or null. Malformed lines are skipped; an unreadable file hides nothing. A null entry is never weakened by a later entry. */
export function readHiddenEntries(file) {
  const out = new Map();
  let text; try { text = readFileSync(file, 'utf8'); } catch { return out; }
  for (const l of text.split('\n').filter(Boolean)) {
    try {
      const j = JSON.parse(l);
      if (!j || typeof j.ref !== 'string' || !parseRef(j.ref)) continue;
      const sha = typeof j.line_sha === 'string' && LINE_SHA.test(j.line_sha) ? j.line_sha : null;
      if (out.get(j.ref) === null) continue;
      out.set(j.ref, sha);
    } catch { /* skipped */ }
  }
  return out;
}

/** The set of hidden refs from a JSON-lines file { ts, ref, reason, by }. */
export function readHidden(file) { return new Set(readHiddenEntries(file).keys()); }

/** Append one tombstone (0600, flushed). Validates the ref and requires a printable reason of 1 to 300 characters. Never opens a source file. */
export function hideRef(file, { ref, reason, by, now = Date.now(), line_sha } = {}) {
  if (!parseRef(ref)) return { ok: false, code: 'bad_ref' };
  if (line_sha !== undefined && !(typeof line_sha === 'string' && LINE_SHA.test(line_sha))) return { ok: false, code: 'bad_line_sha' };
  if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 300 || /[^\x20-\x7e]/.test(reason)) return { ok: false, code: 'bad_reason' };
  const who = typeof by === 'string' ? by.replace(/[^\x20-\x7e]/g, '?').slice(0, 100) : 'operator';
  try {
    const existed = existsSync(file);
    appendFileSync(file, `${JSON.stringify({ ts: new Date(now).toISOString(), ref, reason, by: who, ...(line_sha !== undefined ? { line_sha } : {}) })}\n`, { mode: 0o600, flag: 'a' });
    if (!existed) chmodSync(file, 0o600);
    const fd = openSync(file, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { return { ok: false, code: 'write_failed' }; }
  return { ok: true };
}
