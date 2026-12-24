import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRedactor } from '../builder-redact.js';

const LOCAL_PATH = /(?:\/Users|\/home|\/private|\/var\/folders|\/tmp|\/opt|\/root)\/[^\s"'`),;]*/g;

/** Make one string safe for a report: known paths and key shapes removed, ASCII only, no em or en dash. */
export function sanitize(value, { redact = makeRedactor(null), paths = [] } = {}) {
  let s = String(value ?? '');
  for (const p of [...paths].filter((x) => typeof x === 'string' && x.length >= 4).sort((a, b) => b.length - a.length)) s = s.split(p).join('<path>');
  s = redact(s).replace(LOCAL_PATH, '<path>');
  return s.replace(/[–—]/g, '-').replace(/[^\x09\x0a\x20-\x7e]/g, '?');
}

/** Apply sanitize to every string in a JSON-like value. */
export function sanitizeDeep(v, opts) {
  if (typeof v === 'string') return sanitize(v, opts);
  if (Array.isArray(v)) return v.map((x) => sanitizeDeep(x, opts));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sanitizeDeep(x, opts)]));
  return v;
}

/** The plain text form. When a live merge was attempted the first line says so: LIVE MERGE (confirmed) or LIVE MERGE NOT DONE. */
export function reportText(r) {
  const L = [];
  const m = r.merge;
  if (m && m.merged === true) L.push(`LIVE MERGE: PR ${m.pr ?? '-'} merged as ${m.merge_commit_sha ?? '-'} (main before ${m.prev_main_sha ?? '-'})`);
  else if (m) L.push(`LIVE MERGE NOT DONE: ${m.outcome ?? 'unknown'}${m.error ? ` (${m.error})` : ''}${m.pr ? ` on PR ${m.pr}` : ''}`);
  L.push(`run ${r.run_id ?? '-'}  task ${r.task_id ?? '-'}`);
  L.push(`outcome: ${r.outcome}  exit: ${r.exit}${r.stop ? `  stop: ${r.stop.code}` : ''}`);
  if (r.stop?.detail) L.push(`detail: ${r.stop.detail}`);
  if (r.hold) L.push('HOLD: merge.hold is set on the gateway; a human releases it with agent merge:release.');
  if (r.needs_review_clear) L.push('The overseer blocked this run. A human must run agent review:clear before any further review.');
  if (r.review_cap) L.push('The review limit for this run is reached. A human must run agent review:clear.');
  if (r.needs_merge_report) L.push('Outcome unknown at the merge request. Run agent merge:report, then agent merge:resolve if needed (gateway user only).');
  if (r.unknown_at) L.push(`outcome unknown at ${r.unknown_at}`);
  if (r.lock_takeover) L.push(`took over a stale lock left by run ${r.lock_takeover.run_id}; that run may have left a run open or a branch pushed. Check agent merge:report.`);
  L.push(`goal sha256: ${r.goal_sha256 ?? '-'}`);
  if (r.base_sha) L.push(`base: ${r.base_sha}`);
  if (r.head_sha) L.push(`head: ${r.head_sha}`);
  if (Array.isArray(r.changed_files) && r.changed_files.length) L.push(`changed: ${r.changed_files.join(', ')}`);
  if (r.hand_merge) L.push(`hand merge: PR ${r.hand_merge.pr ?? '-'} passed every check but the tier; the gateway never merges it, so it waits for a human`);
  if (r.extension_request) {
    const q = r.extension_request; const one = (x) => String(x ?? '').replace(/\s+/g, ' ').slice(0, 300);
    L.push(`request: ${one(q.missing_capability)}: ${one(q.why)}`);
    L.push(`request approach: ${one(q.proposed_approach)}`);
    L.push(`request scopes: ${(q.scopes_wanted ?? []).map(one).join(', ') || 'none'}`);
    L.push(`request undo: ${q.undo_plan?.button_ref ? one(q.undo_plan.button_ref) : (q.undo_plan?.reversal_steps ?? []).map(one).join(' / ')}`);
  }
  if (r.review) L.push(`review: ${r.review.verdict} (${(r.review.reasons ?? []).length} reasons)`);
  for (const x of r.review?.reasons ?? []) L.push(`  - ${x}`);
  r.decisions.forEach((d, i) => {
    L.push(`decision ${i + 1}${i === r.final_decision ? ' (final)' : ''}: mode ${d.mode} eligible ${d.eligible} would_merge ${d.would_merge} failing: ${d.failing.join(',') || 'none'}`);
    for (const f of d.failing_detail ?? []) L.push(`  - ${f.name}: ${f.detail}`);
  });
  if (r.builder?.capability_calls) L.push(`capability calls: ${Object.entries(r.builder.capability_calls).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  L.push(`gateway calls: ${r.calls.map((c) => `${c.method}${c.code ? `:${c.code}` : ''}`).join(' ')}`);
  if (r.journal_errors) L.push(`journal write failures: ${r.journal_errors}`);
  for (const n of r.notes ?? []) L.push(`note: ${n}`);
  return L.join('\n') + '\n';
}

/** Write <dir>/<run_id>.json and .txt. Returns the file names. Everything is sanitized first. */
export function writeReport(dir, report, opts) {
  const clean = sanitizeDeep(report, opts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = (clean.run_id || `refused-${clean.task_id || 'none'}-${Date.now()}`).replace(/[^A-Za-z0-9._-]/g, '_');
  const json = join(dir, `${base}.json`); const txt = join(dir, `${base}.txt`);
  writeFileSync(json, JSON.stringify(clean, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(txt, reportText(clean), { mode: 0o600 });
  return { json, text: txt, clean };
}
