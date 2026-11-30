import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The installed risk table, loaded the way the price table is (a tracked, locked file under config/). */
export const DEFAULT_RISK_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'config', 'risk-tiers.json');
export const TIER_ORDER = Object.freeze(['low', 'medium', 'high', 'payments']);
const RANK = new Map(TIER_ORDER.map((t, i) => [t, i]));

/** Validate a parsed table; returns { table, error }. An unknown shape is refused. */
export function parseRiskTable(raw) {
  const fail = (m) => ({ table: null, error: m });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('risk table must be a JSON object');
  for (const k of Object.keys(raw)) if (!['version', 'default', 'rules'].includes(k)) return fail(`unknown key "${k.slice(0, 40)}"`);
  if (raw.version !== 1) return fail('risk table version must be 1');
  if (!RANK.has(raw.default)) return fail('risk table default must be one of low, medium, high, payments');
  if (!Array.isArray(raw.rules) || raw.rules.length > 500) return fail('risk table rules must be an array');
  const rules = [];
  for (const r of raw.rules) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some((k) => k !== 'prefix' && k !== 'tier')) return fail('each rule must be { prefix, tier }');
    if (typeof r.prefix !== 'string' || !r.prefix || r.prefix.includes('\0') || r.prefix.length > 300) return fail('rule prefix must be a non-empty string');
    if (!RANK.has(r.tier)) return fail('rule tier must be one of low, medium, high, payments');
    const segs = segments(r.prefix);
    if (segs.length === 0) return fail('rule prefix must name a path');
    rules.push(Object.freeze({ prefix: r.prefix, segs, tier: r.tier }));
  }
  return { table: Object.freeze({ default: raw.default, rules: Object.freeze(rules) }), error: null };
}
const segments = (p) => String(p).normalize('NFC').split('/').filter((x) => x !== '' && x !== '.');

export function loadRiskTable(path = DEFAULT_RISK_FILE) {
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return { table: null, error: 'risk table is missing or not valid JSON' }; }
  return parseRiskTable(raw);
}

/** Tier of one path: literal whole-segment prefix, NFC, case-sensitive, first match wins, else the default. */
export function tierOf(table, path) {
  const segs = String(path).normalize('NFC').split('/');
  for (const r of table.rules) if (r.segs.length <= segs.length && r.segs.every((s, i) => s === segs[i])) return r.tier;
  return table.default;
}
/** Highest tier of a set of paths (an empty set is the table default: nothing known means the default). */
export function highestTier(tiers, fallback = 'high') {
  return tiers.reduce((a, t) => (RANK.get(t) > RANK.get(a) ? t : a), tiers.length ? tiers[0] : fallback);
}
