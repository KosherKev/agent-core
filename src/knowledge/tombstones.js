import { appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync } from 'node:fs';
import { parseRef } from './refs.js';

/** The set of hidden refs from a JSON-lines file { ts, ref, reason, by }. Malformed lines are skipped; an unreadable file hides nothing. */
export function readHidden(file) {
  const out = new Set();
  let text; try { text = readFileSync(file, 'utf8'); } catch { return out; }
  for (const l of text.split('\n').filter(Boolean)) { try { const j = JSON.parse(l); if (j && typeof j.ref === 'string' && parseRef(j.ref)) out.add(j.ref); } catch { /* skipped */ } }
  return out;
}

/** Append one tombstone (0600, flushed). Validates the ref and requires a printable reason of 1 to 300 characters. Never opens a source file. */
export function hideRef(file, { ref, reason, by, now = Date.now() } = {}) {
  if (!parseRef(ref)) return { ok: false, code: 'bad_ref' };
  if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 300 || /[^\x20-\x7e]/.test(reason)) return { ok: false, code: 'bad_reason' };
  const who = typeof by === 'string' ? by.replace(/[^\x20-\x7e]/g, '?').slice(0, 100) : 'operator';
  try {
    const existed = existsSync(file);
    appendFileSync(file, `${JSON.stringify({ ts: new Date(now).toISOString(), ref, reason, by: who })}\n`, { mode: 0o600, flag: 'a' });
    if (!existed) chmodSync(file, 0o600);
    const fd = openSync(file, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { return { ok: false, code: 'write_failed' }; }
  return { ok: true };
}
