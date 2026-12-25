import { readdirSync, lstatSync, openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { join } from 'node:path';
import { sanitize } from './report.js';

// The runs export for the run-history capability (N7, specs/first-real-round-trip-spec.md T2). agent-task calls exportRuns as the
// runner, which owns the reports, and writes what it prints to /opt/agent-docs/agent-core-runs/runs.jsonl (root-owned, 0644).
// One line per run, newest first. Kept: what a run ended as and why. Never kept: diffs, prompts, model replies, tokens, spend, paths.
export const MAX_RUNS = 500;
export const MAX_BYTES = 2_000_000;
export const MAX_REPORT_BYTES = 1_000_000;
export const MAX_TASK_BYTES = 64 * 1024;
const TASK_ID = /^[a-z0-9][a-z0-9-]{2,60}$/;
const SHA40 = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9._:-]{1,100}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

// key shapes beyond the report redactor's (OpenRouter keys and Bearer values): GitHub, xAI, Anthropic and OpenAI style keys
const MORE_KEYS = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,})/g;
const str = (v, n) => (typeof v === 'string' && v.length ? sanitize(v).replace(MORE_KEYS, '[REDACTED]').replace(/\s+/g, ' ').trim().slice(0, n) : null);
const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const name = (v) => (typeof v === 'string' && NAME.test(v) ? v : null);

/** Read a regular file of at most `max` bytes, or null (missing, a link, too big, unreadable). The size is checked on the open file. */
function readSmall(path, max) {
  try {
    if (!lstatSync(path).isFile()) return null;
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size;
      if (size > max) return null;
      const buf = Buffer.alloc(size); let got = 0;
      while (got < size) { const k = readSync(fd, buf, got, size - got, got); if (k === 0) break; got += k; }
      return buf.subarray(0, got).toString('utf8');
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** The goal's first 200 characters, from <tasksDir>/<task_id>/task.json, or null. */
function goalOf(tasksDir, taskId) {
  if (!tasksDir || typeof taskId !== 'string' || !TASK_ID.test(taskId)) return null;
  const t = readSmall(join(tasksDir, taskId, 'task.json'), MAX_TASK_BYTES);
  if (t === null) return null;
  try { const j = JSON.parse(t); return str(j?.goal, 200); } catch { return null; }
}

/** One report (parsed JSON) to one export record, every string cleaned again and cut. */
export function recordOf(r, goal = null) {
  const m = r.merge && typeof r.merge === 'object' ? r.merge : null;
  const decisions = Array.isArray(r.decisions) ? r.decisions : [];
  const fin = Number.isSafeInteger(r.final_decision) && decisions[r.final_decision] ? decisions[r.final_decision] : decisions.at(-1) ?? null;
  const failing = Array.isArray(fin?.failing_detail) ? fin.failing_detail.slice(0, 10).map((f) => ({ name: name(f?.name) ?? '?', detail: str(f?.detail, 160) })) : [];
  const calls = {};
  const cc = r.builder?.capability_calls;
  if (cc && typeof cc === 'object' && !Array.isArray(cc)) for (const [k, v] of Object.entries(cc).slice(0, 20)) if (name(k) && int(v) !== null) calls[k] = v;
  const reasons = Array.isArray(r.review?.reasons) ? r.review.reasons.slice(0, 5).map((x) => str(x, 200)).filter(Boolean) : [];
  return {
    run_id: name(r.run_id),
    task_id: typeof r.task_id === 'string' && TASK_ID.test(r.task_id) ? r.task_id : null,
    started_at: typeof r.started_at === 'string' && ISO.test(r.started_at) ? r.started_at : null,
    goal,
    outcome: name(r.outcome),
    exit: int(r.exit),
    stop: r.stop ? { code: name(r.stop.code), detail: str(r.stop.detail, 200) } : null,
    pr: int(m?.pr) ?? int(r.hand_merge?.pr),
    merged: m ? m.merged === true : false,
    merge_sha: m && SHA40.test(String(m.merge_commit_sha)) ? m.merge_commit_sha : null,
    merge_outcome: m && m.merged !== true ? name(m.outcome) : null,
    merge_error: m && m.merged !== true ? str(m.error, 80) : null,
    hand_merge: !!r.hand_merge,
    extension_request: !!r.extension_request,
    review: r.review ? { verdict: name(r.review.verdict), reasons } : null,
    decisions: decisions.length,
    failing,
    capability_calls: calls,
  };
}

/**
 * Read every <reportsDir>/*.json (the runner's own reports) and return { text, count, skipped }: JSONL, newest run first by started_at,
 * at most maxRuns lines and maxBytes bytes (the oldest lines go first). A report that is a link, too big or not JSON is skipped and counted.
 */
export function exportRuns({ reportsDir, tasksDir = null, maxRuns = MAX_RUNS, maxBytes = MAX_BYTES }) {
  let names;
  try { names = readdirSync(reportsDir).filter((n) => n.endsWith('.json')); } catch { return { text: '', count: 0, skipped: 0 }; }
  const reports = []; let skipped = 0;
  for (const n of names) {
    const t = readSmall(join(reportsDir, n), MAX_REPORT_BYTES);
    let j = null; try { j = t === null ? null : JSON.parse(t); } catch { j = null; }
    if (!j || typeof j !== 'object' || Array.isArray(j) || typeof j.started_at !== 'string' || !ISO.test(j.started_at)) { skipped += 1; continue; }
    reports.push(j);
  }
  reports.sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : 0));
  const lines = []; let bytes = 0;
  for (const r of reports.slice(0, maxRuns)) {
    const line = JSON.stringify(recordOf(r, goalOf(tasksDir, r.task_id))) + '\n';
    const b = Buffer.byteLength(line, 'utf8');
    if (bytes + b > maxBytes) break;
    lines.push(line); bytes += b;
  }
  return { text: lines.join(''), count: lines.length, skipped };
}
