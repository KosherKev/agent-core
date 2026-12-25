import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Capability holds (N6 K2, specs/registry-rollback-spec.md): a gateway-owned switch that stops one MCP server (`docs-search`) or one tool
 * (`docs-search.read_doc`) at once, with no reinstall. The file is <AGENT_HOME>/capability-holds.json (0600), written only by
 * `agent capability:disable` and `capability:enable` (gateway user). call_capability reads it on every call, before any ledger reservation
 * or server contact, and refuses `capability_disabled`. Fail closed: a file that exists but cannot be read or does not have the exact shape
 * refuses every capability call; only a missing file means "no holds".
 */

export const HOLDS_FILE = 'capability-holds.json';
export const holdsPath = (home) => join(home, HOLDS_FILE);
/** A server id, or a server id and a tool name: the same shapes call_capability accepts. */
export const HOLD_TARGET = /^[a-z][a-z0-9-]{1,31}(\.[A-Za-z0-9_.-]{1,128})?$/;
export const MAX_HOLDS = 100;
const MAX_FILE_BYTES = 64 * 1024;
const okHold = (h) => h && typeof h === 'object' && !Array.isArray(h) && Object.keys(h).every((k) => ['target', 'reason', 'ts'].includes(k))
  && typeof h.target === 'string' && HOLD_TARGET.test(h.target) && typeof h.reason === 'string' && h.reason.length <= 200 && typeof h.ts === 'string' && h.ts.length <= 40;

/** { ok: true, holds } (holds [] when there is no file) or { ok: false } for anything else. Never throws. `stat` and `read` are for tests. */
export function readCapHolds(home, { stat = lstatSync, read = (p) => readFileSync(p, 'utf8') } = {}) {
  const p = holdsPath(home);
  let st;
  try { st = stat(p); } catch (e) { return e?.code === 'ENOENT' ? { ok: true, holds: [] } : { ok: false }; }
  try {
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) return { ok: false };
    const j = JSON.parse(read(p));
    if (!j || typeof j !== 'object' || Array.isArray(j) || j.schema_version !== '1' || !Array.isArray(j.holds) || j.holds.length > MAX_HOLDS || Object.keys(j).some((k) => k !== 'schema_version' && k !== 'holds')) return { ok: false };
    if (!j.holds.every(okHold)) return { ok: false };
    return { ok: true, holds: j.holds.map((h) => ({ ...h })) };
  } catch { return { ok: false }; }
}

/** The hold that stops `capability` (a "server.tool" name): one on the tool itself or on its whole server. null when none. */
export function heldFor(holds, capability) {
  const server = String(capability).split('.')[0];
  return (holds ?? []).find((h) => h.target === capability || h.target === server) ?? null;
}

/** Write the whole holds list (0600, fsynced, then renamed over the old file). Throws on any failure; the old file stays as it was. */
export function writeCapHolds(home, holds) {
  if (!Array.isArray(holds) || holds.length > MAX_HOLDS || !holds.every(okHold)) throw new Error('bad holds list');
  const p = holdsPath(home); const tmp = `${p}.tmp-${process.pid}`;
  let fd;
  try { unlinkSync(tmp); } catch { /* none */ }
  fd = openSync(tmp, 'wx', 0o600);
  try { writeSync(fd, `${JSON.stringify({ schema_version: '1', holds }, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, p);
}
