import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The agent-read list: paths that agents read as instructions (CLAUDE.md, ADRs, the log). A change to any of them fails the
 * `context_paths` merge check, so the gateway never merges it. Loaded from the gateway's own installed config/ (a locked path),
 * never from the branch under review. Matching is NFC and case-insensitive (a case-insensitive checkout reads docs/ADR as docs/adr).
 * Rule kinds: { basename } any file with that name at any depth; { prefix } that directory and everything under it (whole segments);
 * { path } that one path.
 */
export const DEFAULT_CONTEXT_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'agent-context-paths.json');
const MAX_RULES = 200;
const fold = (s) => String(s).normalize('NFC').toLowerCase();
const segs = (p) => fold(p).split('/').filter((x) => x !== '' && x !== '.');
const okText = (s) => typeof s === 'string' && s.length > 0 && s.length <= 300 && !/[\0\\]/.test(s) && !segs(s).includes('..');

/** Validate a parsed list; returns { list, error }. Any unknown shape is refused. */
export function parseContextPaths(raw) {
  const fail = (m) => ({ list: null, error: m });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('agent context list must be a JSON object');
  for (const k of Object.keys(raw)) if (!['version', 'note', 'rules'].includes(k)) return fail(`unknown key "${k.slice(0, 40)}"`);
  if (raw.version !== 1) return fail('agent context list version must be 1');
  if (raw.note !== undefined && typeof raw.note !== 'string') return fail('note must be a string');
  if (!Array.isArray(raw.rules) || raw.rules.length === 0 || raw.rules.length > MAX_RULES) return fail(`rules must be a non-empty array of at most ${MAX_RULES}`);
  const rules = [];
  for (const r of raw.rules) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).length !== 1) return fail('each rule must have exactly one of basename, prefix, path');
    const [kind] = Object.keys(r); const v = r[kind];
    if (!['basename', 'prefix', 'path'].includes(kind)) return fail(`unknown rule kind "${kind.slice(0, 40)}"`);
    if (!okText(v)) return fail(`rule ${kind} must be a non-empty path of at most 300 characters`);
    const s = segs(v);
    if (s.length === 0) return fail(`rule ${kind} must name a path`);
    if (kind === 'basename' && s.length !== 1) return fail('a basename rule must not contain a slash');
    rules.push(Object.freeze({ kind, value: v, segs: Object.freeze(s) }));
  }
  return { list: Object.freeze({ rules: Object.freeze(rules) }), error: null };
}

export function loadContextPaths(path = DEFAULT_CONTEXT_FILE) {
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return { list: null, error: 'agent context list is missing or not valid JSON' }; }
  return parseContextPaths(raw);
}

/** The first rule that matches a changed path, or null. */
export function contextRuleFor(list, path) {
  const p = segs(path);
  if (p.length === 0) return null;
  for (const r of list.rules) {
    if (r.kind === 'basename' && p[p.length - 1] === r.segs[0]) return r;
    if (r.kind === 'path' && p.length === r.segs.length && r.segs.every((s, i) => s === p[i])) return r;
    if (r.kind === 'prefix' && p.length >= r.segs.length && r.segs.every((s, i) => s === p[i])) return r;
  }
  return null;
}
