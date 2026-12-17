// What call_capability (api.js) reads from disk and how it checks arguments and results (build spec PR B, 4.3, 4.4, 4.7).
//
// Everything here is read from files a human installs by hand (the manifest store, the trust registry, the scope vocabulary),
// never from the runner or the MCP server. Files are opened with O_NOFOLLOW and read with a size cap; any problem is a refusal.

import { openSync, closeSync, fstatSync, readSync, lstatSync, writeSync, fsyncSync, constants as fsc } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020.js';

export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_CONFIG_BYTES = 1024 * 1024;
export const MAX_ARGUMENT_BYTES = 64 * 1024;
/** A result up to this size is kept in the run file so a retry of the request_id can be answered; a larger one keeps only its sha256 and size. */
export const MAX_KEPT_RESULT_BYTES = 16 * 1024;
export const ALERTS_FILE = 'mcp-alerts.jsonl';
const MAX_COMPILED = 64;

export const sha256hex = (s) => createHash('sha256').update(s).digest('hex');

/** Read a whole regular file: no symlink as the last component, at most `max` bytes. Returns the text or throws. */
export function readCapped(path, max) {
  const fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > max) throw new Error('too large');
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (n <= 0) break; off += n; }
    if (off !== st.size) throw new Error('short read');
    return buf.toString('utf8');
  } finally { closeSync(fd); }
}

/** Read and parse a JSON file with readCapped. Returns { ok, value } or { ok: false }. Never throws. */
export function readJsonFile(path, max = MAX_CONFIG_BYTES) {
  try { return { ok: true, value: JSON.parse(readCapped(path, max)) }; } catch { return { ok: false }; }
}

/**
 * The manifest of `<server_id>.<tool>` from the store: `<dir>/<server_id>/<tool>.json`. The server directory must be a real
 * directory (not a symlink) and the file a regular file of at most 256 KiB. Returns { ok, manifest } or { ok: false }. Never throws.
 */
export function readManifest(dir, serverId, tool) {
  try {
    const d = lstatSync(join(dir, serverId));
    if (d.isSymbolicLink() || !d.isDirectory()) return { ok: false };
    const m = JSON.parse(readCapped(join(dir, serverId, `${tool}.json`), MAX_MANIFEST_BYTES));
    return m && typeof m === 'object' && !Array.isArray(m) ? { ok: true, manifest: m } : { ok: false };
  } catch { return { ok: false }; }
}

/**
 * A JSON Schema checker for tool inputs and outputs: a separate Ajv (draft 2020-12, not strict, no loadSchema, so a $ref is never
 * fetched; a `$schema` tag of another draft is not looked up), one compiled validator per definition hash and kind.
 * check(key, schema, data) -> { ok: true } | { ok: false, compile: true } | { ok: false, errors: [schema paths] }. Never throws.
 */
export function createSchemaChecker() {
  const cache = new Map();
  return {
    check(key, schema, data) {
      let fn = cache.get(key);
      if (!fn) {
        try {
          const ajv = new Ajv2020({ strict: false, logger: false, validateSchema: false, addUsedSchema: false, allErrors: false });
          fn = ajv.compile(schema);
        } catch { return { ok: false, compile: true }; }
        if (cache.size >= MAX_COMPILED) cache.delete(cache.keys().next().value);
        cache.set(key, fn);
      }
      try {
        if (fn(data)) return { ok: true };
        // The schema path names the rule that failed; it comes from the pinned definition, never from the data.
        return { ok: false, errors: (fn.errors ?? []).slice(0, 3).map((e) => `${String(e.schemaPath).slice(0, 120)} ${String(e.keyword).slice(0, 40)}`) };
      } catch { return { ok: false, errors: ['the schema could not be applied'] }; }
    },
  };
}

/** Append one line to `<home>/mcp-alerts.jsonl` (created 0600, never through a symlink), flushed. Throws on failure; the caller decides. */
export function appendAlert(home, obj) {
  const fd = openSync(join(home, ALERTS_FILE), fsc.O_WRONLY | fsc.O_APPEND | fsc.O_CREAT | fsc.O_NOFOLLOW, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('alerts file is not a regular file');
    writeSync(fd, `${JSON.stringify(obj)}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

/** At most 200 printable ASCII characters of text that came from a server. */
export const sanitize = (s) => String(s).replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
