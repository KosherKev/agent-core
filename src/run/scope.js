import { readFileSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRiskTable, tierOf, TIER_ORDER } from '../gateway/risk.js';
import { loadContextPaths, contextRuleFor } from '../gateway/context-paths.js';
import { parseLocked, isLocked } from '../gateway/lockpaths.js';
import { pathInScope } from '../gateway/push.js';
import { ALWAYS_LOCKED } from '../builder-confine.js';

/**
 * Path scope for a run that changes existing files (widen-runs spec, BOARD N4). A scope is 1 to 10 entries: an existing file path, or a
 * directory written with a trailing "/" (everything under it). These are the gateway's own whole-segment prefixes (pushBranch refuses any
 * changed path outside them), so the runner uses the gateway's matcher, pathInScope, and never a second one of its own.
 * The risk table and the agent-read list are the installed ones the gateway judges merges with; the locked list is read from the clone
 * (the gateway reads it at the base commit) and, before a clone exists, from the install.
 */
export const SCOPE_LIMITS = Object.freeze({ MAX_ENTRIES: 10, MAX_FILES: 10, MAX_DIFF_BYTES: 100_000, MAX_ENTRY_CHARS: 200 });
const INSTALL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRY = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/;
const RANK = new Map(TIER_ORDER.map((t, i) => [t, i]));

export const segs = (p) => String(p).split('/').filter((x) => x !== '' && x !== '.');
const isDirEntry = (e) => e.endsWith('/');
/** a is equal to b or under it, by whole segments. */
const under = (a, b) => { const x = segs(a); const y = segs(b); return y.length > 0 && y.length <= x.length && y.every((s, i) => s === x[i]); };

/** The locked list: the builder's always-locked entries plus .github/locked-paths.txt under `root` (the clone, or the install). */
export function lockedEntries(root = INSTALL_ROOT) {
  let text = '';
  try { text = readFileSync(join(root, '.github', 'locked-paths.txt'), 'utf8'); } catch { /* none: only the always-locked list */ }
  return [...ALWAYS_LOCKED, ...parseLocked(text)];
}

/** The tables the gateway uses, from the install. Throws when one is missing or invalid (fail closed). */
export function installTables(root = INSTALL_ROOT) {
  const r = loadRiskTable(join(root, 'config', 'risk-tiers.json'));
  if (!r.table) throw new Error(`risk table: ${r.error}`);
  const c = loadContextPaths(join(root, 'config', 'agent-context-paths.json'));
  if (!c.list) throw new Error(`agent context list: ${c.error}`);
  return { riskTable: r.table, contextList: c.list };
}

/** The highest tier any path under a scope entry can have: the entry's own tier, and every risk rule that sits under a directory entry. */
export function entryTier(riskTable, entry) {
  let t = tierOf(riskTable, segs(entry).join('/'));
  if (isDirEntry(entry)) for (const r of riskTable.rules) if (under(r.prefix, entry) && RANK.get(r.tier) > RANK.get(t)) t = r.tier;
  return t;
}

/**
 * Check scope entries without a clone (task creation). Returns { ok: true, tiers } (the sorted distinct tiers of the entries) or
 * { ok: false, reason }. `scratchDir` is reserved for scratch tasks. `ceiling` is the run config's grant_allowed_risk_tiers.
 */
export function checkScopeEntries(entries, { riskTable, contextList, locked, scratchDir, ceiling, allowHigh = false }) {
  const fail = (code, what) => ({ ok: false, reason: `${code}: ${what}` });
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > SCOPE_LIMITS.MAX_ENTRIES) return fail('scope_invalid', `give 1 to ${SCOPE_LIMITS.MAX_ENTRIES} paths`);
  if (new Set(entries).size !== entries.length) return fail('scope_invalid', 'a path is listed twice');
  const tiers = new Set();
  for (const e of entries) {
    const shown = JSON.stringify(String(e).slice(0, 80));
    if (typeof e !== 'string' || e.length > SCOPE_LIMITS.MAX_ENTRY_CHARS || !ENTRY.test(e) || segs(e).some((s) => s === '..' || s === '.')) return fail('scope_invalid', `${shown} is not a plain repo path (letters, digits, . _ - and /, a directory ends with /)`);
    if (segs(e).length === 0) return fail('scope_invalid', 'the whole repo cannot be a scope');
    if (isLocked(e, locked) || locked.some((l) => under(e, l))) return fail('scope_locked', `${shown} is locked (never changed by an agent)`);
    if (contextRuleFor(contextList, segs(e).join('/'))) return fail('scope_agent_read', `${shown} is a path agents read as instructions (merged by hand only)`);
    if (under(e, scratchDir)) return fail('scope_scratch', `${shown} is the scratch folder; a scratch task takes no --path`);
    const t = entryTier(riskTable, e);
    if (t === 'high' && allowHigh) { tiers.add(t); continue; } // a hand-merge task (N5): the gateway never merges it, a human does
    if (t !== 'low' && t !== 'medium') return fail('scope_tier', `${shown} is risk tier ${t}; the gateway never merges it${t === 'high' ? ' (a hand-merge task, --hand-merge, may take it and stops at the pull request)' : ''}`);
    if (!ceiling.includes(t)) return fail('scope_tier', `${shown} is risk tier ${t}, above the run config's grant_allowed_risk_tiers`);
    tiers.add(t);
  }
  return { ok: true, tiers: [...tiers].sort((a, b) => RANK.get(a) - RANK.get(b)) };
}

/** Check scope entries against the clone (after it exists, before openRun): every file entry is a regular file, every directory entry a directory. */
export function checkScopeInClone(entries, workdir, locked, { allowMissing = false } = {}) {
  for (const e of entries) {
    const shown = JSON.stringify(e.slice(0, 80));
    if (isLocked(e, locked) || locked.some((l) => under(e, l))) return { ok: false, code: 'scope_locked', detail: `${shown} is locked on main` };
    const p = join(workdir, ...segs(e));
    let st; try { st = lstatSync(p); } catch {
      if (!allowMissing) return { ok: false, code: 'scope_missing', detail: `${shown} does not exist on main` };
      // a hand-merge task (N5) creates its server folder and test: the entry may be missing, but every part of it that exists is a real
      // directory, never a symlink or a file
      const parts = segs(e);
      for (let i = 1; i < parts.length; i += 1) {
        let a; try { a = lstatSync(join(workdir, ...parts.slice(0, i))); } catch { break; }
        if (a.isSymbolicLink() || !a.isDirectory()) return { ok: false, code: 'scope_invalid', detail: `${shown}: ${JSON.stringify(parts.slice(0, i).join('/'))} is not a real directory on main` };
      }
      continue;
    }
    if (st.isSymbolicLink()) return { ok: false, code: 'scope_invalid', detail: `${shown} is a symlink` };
    if (isDirEntry(e) ? !st.isDirectory() : !st.isFile()) return { ok: false, code: 'scope_invalid', detail: `${shown} is ${isDirEntry(e) ? 'not a directory' : 'not a file'} on main` };
  }
  return { ok: true };
}

/**
 * The pre-push check for a scoped run: `raw` is `git diff --raw -z --no-renames base HEAD` parsed to [{ status, newMode, path }], `bytes`
 * the size of the full diff, `binary` the paths git reports as binary. Add and modify only, at most MAX_FILES files and MAX_DIFF_BYTES, every
 * path inside the scope (the gateway's matcher), none locked, none under the scratch folder, text only.
 */
export function checkChanges({ changes, bytes, binary = [], scope, locked, scratchDir }) {
  const fail = (detail) => ({ ok: false, detail });
  if (!changes.length) return fail('no file was changed');
  if (changes.length > SCOPE_LIMITS.MAX_FILES) return fail(`${changes.length} files changed; at most ${SCOPE_LIMITS.MAX_FILES}`);
  if (bytes > SCOPE_LIMITS.MAX_DIFF_BYTES) return fail(`the diff is ${bytes} bytes; at most ${SCOPE_LIMITS.MAX_DIFF_BYTES}`);
  for (const c of changes) {
    const shown = JSON.stringify(String(c.path).slice(0, 80));
    if (c.status !== 'A' && c.status !== 'M') return fail(`${shown} was ${c.status === 'D' ? 'deleted' : `changed with type ${c.status}`}; only adding and editing files is allowed`);
    if (c.newMode !== '100644' && c.newMode !== '100755') return fail(`${shown} is not a regular file`);
    if (!pathInScope(c.path, scope)) return fail(`${shown} is outside the scope`);
    if (isLocked(c.path, locked)) return fail(`${shown} is locked`);
    if (under(c.path, scratchDir)) return fail(`${shown} is in the scratch folder`);
    if (binary.includes(c.path)) return fail(`${shown} is not a text file`);
  }
  return { ok: true };
}

/** Parse `git diff --raw -z --no-renames` output. Throws on anything unexpected. */
export function parseRaw(out) {
  const parts = out.split('\0'); const changes = [];
  for (let i = 0; i < parts.length - 1; i += 2) {
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(parts[i]);
    if (!m) throw new Error('unexpected diff output');
    changes.push({ status: m[3], oldMode: m[1], newMode: m[2], path: parts[i + 1] });
  }
  return changes;
}

/** A file's own name check for the parse step: which checker applies, or null. */
export const parseKind = (path) => (/\.(mjs|cjs|js)$/.test(path) ? 'js' : /\.json$/.test(path) ? 'json' : null);

/**
 * How node should parse a changed JS file, as the extensions to check it under: .mjs is a module, .cjs is CommonJS, and .js follows the
 * nearest package.json "type" inside the clone; with none, either parse passes (node's own detection). The check copies the file to a
 * temp name with that extension, because node --check on a .js file under detection can exit 0 on a syntax error (seen on Node 22.23).
 */
export function jsModes(rel, workdir) {
  if (rel.endsWith('.mjs')) return ['.mjs'];
  if (rel.endsWith('.cjs')) return ['.cjs'];
  const parts = rel.split('/').slice(0, -1);
  for (let i = parts.length; i >= 0; i -= 1) {
    let doc;
    try { doc = JSON.parse(readFileSync(join(workdir, ...parts.slice(0, i), 'package.json'), 'utf8')); } catch { continue; }
    return doc && doc.type === 'module' ? ['.mjs'] : ['.cjs'];
  }
  return ['.cjs', '.mjs'];
}
