import { readFileSync, appendFileSync, chmodSync, openSync, closeSync, fsyncSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseLocked, isLocked } from './lockpaths.js';
import { tierOf, highestTier } from './risk.js';
import { contextRuleFor } from './context-paths.js';
import { priceKey } from './prices.js';
import { priceFor } from '../grant/index.js';
import { readHold, writeHold, scanMerges, countForDay, dayKey } from './mergelog.js';

/**
 * The merge decision (dry run only: nothing here can merge). `evaluate` is pure: it takes facts the gateway fetched from GitHub itself
 * and returns every check. `gatherFacts` fetches them through the github client; a failed fetch becomes { error: <class> } in the facts,
 * never an exception, so the decision is always returned. Nothing here uses caller input except the run id.
 */

export const MERGE_CHECKS = Object.freeze(['run', 'pr', 'up_to_date', 'checks', 'locked_paths', 'risk_tier', 'context_paths', 'overseer']);
const SHA = /^[0-9a-f]{40,64}$/;
const OK_NON_REQUIRED = new Set(['success', 'neutral', 'skipped']);
const MAX_FILES = 300;
const MAX_CHECK_RUNS = 100;
const err = (e) => ({ error: typeof e?.kind === 'string' ? e.kind : 'error' });
const isErr = (f) => f === undefined || f === null || (typeof f === 'object' && typeof f.error === 'string');
const sanitize = (s, max = 80) => String(s).replace(/[^A-Za-z0-9._/@+ -]/g, '?').slice(0, max);

/** The latest record of <runs_dir>/<run_id>.pushes.jsonl, or null when there is none or it is malformed (fail closed). */
export function latestPush(runsDir, runId) {
  const file = join(runsDir, `${runId.replace(/:/g, '_')}.pushes.jsonl`);
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const lines = text.split('\n').filter(Boolean);
  if (!lines.length) return null;
  let rec;
  try { rec = JSON.parse(lines[lines.length - 1]); } catch { return null; }
  const ok = rec && typeof rec === 'object' && typeof rec.repo === 'string' && typeof rec.branch === 'string' && SHA.test(rec.head_sha ?? '') && SHA.test(rec.base_sha ?? '') && Array.isArray(rec.changed_paths) && rec.changed_paths.every((p) => typeof p === 'string');
  return ok ? rec : null;
}

/** Append one line to <runs_dir>/<run_id>.merges.jsonl (created 0600, append-only, flushed). Throws on any failure. */
export function recordMerge(runsDir, runId, rec) {
  const file = join(runsDir, `${runId.replace(/:/g, '_')}.merges.jsonl`);
  const existed = existsSync(file);
  appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600, flag: 'a' });
  if (!existed) chmodSync(file, 0o600);
  const fd = openSync(file, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); }
  return file;
}

/** The PR body, generated entirely by the gateway: shas, sanitised paths in a fence nothing inside can close, and a fixed line. */
export function buildPrBody({ head_sha, base_sha, changed_paths }, capabilityCalls = null) {
  const shown = changed_paths.slice(0, 200).map((p) => sanitize(p, 200));
  const more = changed_paths.length > 200 ? `(${changed_paths.length - 200} more paths not shown)` : '';
  return [`Head: ${head_sha}`, `Base: ${base_sha}`, `Changed paths (${changed_paths.length}):`, '```', ...shown, '```', more, capabilityLine(capabilityCalls), 'Opened by the agent-core gateway; not reviewed by a human.'].filter((l) => l !== '').join('\n');
}
/**
 * The PR body line naming the capabilities this task's grant used, from the gateway's own ledger: { name: count } (grant total, all runs).
 * No calls, or no ledger answer passed: no line. The string 'unreadable': the ledger could not be read, said so (never silently dropped).
 */
export function capabilityLine(calls) {
  if (calls === 'unreadable') return 'Capability calls: unknown (the grant ledger could not be read).';
  if (!calls || typeof calls !== 'object') return '';
  const items = Object.entries(calls).filter(([, n]) => Number.isSafeInteger(n) && n > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, 20);
  if (!items.length) return '';
  return `Capability calls (this task's grant, all runs): ${items.map(([k, n]) => `${sanitize(k, 160)} ${n}`).join(', ')}.`;
}
const idSafe = (s) => String(s).replace(/[^A-Za-z0-9._:-]/g, '?').slice(0, 100);
export const prTitle = (taskId, runId) => `Task ${idSafe(taskId)} (run ${idSafe(runId)})`;
/** The merge commit title: a fixed template over the grant's task id and the run id (both already restricted to [A-Za-z0-9._:-]; anything else would become ?). Nothing else goes in. */
export const mergeTitle = (taskId, runId) => `Merge task ${idSafe(taskId)} (run ${idSafe(runId)})`;

const call = async (fn) => { try { return await fn(); } catch (e) { return err(e); } };

/**
 * Fetch every fact the decision needs. `rec` is the latest push record; `gh` the github client.
 * Returns { default_branch, tip, pulls, pr, checks, compare, locked } where each is a value or { error }.
 */
export async function gatherFacts({ gh, rec }) {
  const f = {};
  const repo = await call(() => gh.getRepo(rec.repo));
  f.default_branch = isErr(repo) ? { error: repo?.error ?? 'unknown' } : typeof repo.default_branch === 'string' && repo.default_branch ? repo.default_branch : { error: 'bad_shape' };
  if (isErr(f.default_branch)) f.tip = { error: 'no_default_branch' };
  else {
    const b = await call(() => gh.getBranchTip(rec.repo, f.default_branch));
    f.tip = isErr(b) ? { error: b?.error ?? 'unknown' } : typeof b.commit?.sha === 'string' && SHA.test(b.commit.sha) ? b.commit.sha : { error: 'bad_shape' };
  }
  const owner = rec.repo.split('/')[0];
  const pulls = await call(() => gh.listOpenPulls(rec.repo, owner, rec.branch));
  f.pulls = isErr(pulls) ? pulls : Array.isArray(pulls) ? pulls : { error: 'bad_shape' };
  if (!isErr(f.pulls) && f.pulls.length === 1 && Number.isSafeInteger(f.pulls[0]?.number)) {
    const full = await call(() => gh.getPull(rec.repo, f.pulls[0].number));
    f.pr = isErr(full) ? full : (Number.isSafeInteger(full.number) ? full : { error: 'bad_shape' });
  } else f.pr = { error: isErr(f.pulls) ? 'no_pulls_fact' : f.pulls.length === 0 ? 'no_pr' : 'pr_ambiguous' };
  const baseSha = !isErr(f.pr) && typeof f.pr.base?.sha === 'string' && SHA.test(f.pr.base.sha) ? f.pr.base.sha : (!isErr(f.tip) ? f.tip : null);
  f.checks = await call(() => gh.getCheckRuns(rec.repo, rec.head_sha));
  if (baseSha) {
    f.compare = await call(() => gh.compare(rec.repo, baseSha, rec.head_sha));
    const lf = await call(() => gh.getLockedPathsFile(rec.repo, baseSha));
    if (isErr(lf)) f.locked = lf;
    else if (lf.type !== 'file' || lf.encoding !== 'base64' || typeof lf.content !== 'string') f.locked = { error: 'bad_shape' };
    else f.locked = Buffer.from(lf.content.replace(/\n/g, ''), 'base64').toString('utf8');
  } else { f.compare = { error: 'no_base' }; f.locked = { error: 'no_base' }; }
  return f;
}

const res = (name, ok, detail) => ({ name, ok, detail: String(detail).slice(0, 300) });

/** Paths in a compare answer: every file, and the old name of a rename. Returns { paths } or { error }. */
function comparePaths(compare) {
  if (isErr(compare)) return { error: compare?.error ?? 'unknown' };
  const files = compare.files;
  if (!Array.isArray(files)) return { error: 'no_file_list' };
  if (files.length >= MAX_FILES) return { error: 'too_many_files_or_truncated' };
  const set = new Set();
  for (const x of files) {
    if (!x || typeof x.filename !== 'string' || !x.filename) return { error: 'bad_shape' };
    set.add(x.filename);
    if (x.previous_filename !== undefined) { if (typeof x.previous_filename !== 'string' || !x.previous_filename) return { error: 'bad_shape' }; set.add(x.previous_filename); }
  }
  return { paths: [...set].sort() };
}

/**
 * evaluate({ mode, run, rec, facts, cfg, riskTable, contextPaths, grant }) -> { eligible, would_merge, mode, checks, pr, log }
 * run: { open, grant_revoked?, grant_expired, budget_ok }. cfg: { required_checks, checks_app_id }. contextPaths: the agent-read list
 * (context-paths.js), or null when it did not load (the check then fails). Pure: no I/O.
 */
export function evaluate({ mode, modeLabel = mode, run, rec, facts, cfg, riskTable, contextPaths = null, grant, overseer = { ok: false, detail: 'not_reviewed' } }) {
  const checks = [];
  const off = mode !== 'dry_run';
  const why = [];
  if (!run.open) why.push('run_not_open');
  if (run.grant_revoked) why.push('grant_revoked');
  if (run.grant_expired) why.push('grant_expired');
  if (!run.budget_ok) why.push('budget_exceeded');
  if (off) why.push(mode === 'off' ? 'merge_mode_off' : 'merge_mode_unknown');
  checks.push(res('run', why.length === 0, why.length ? why.join(', ') : `open, grant valid, within budget, ${modeLabel}`));
  if (run.grant_revoked || run.grant_expired) {
    // the real reason is on the `run` check; every other check says it was skipped for that reason, not "no usable push record"
    const skip = `skipped: ${run.grant_revoked ? 'grant_revoked' : 'grant_expired'}`;
    for (const n of MERGE_CHECKS.slice(1)) checks.push(res(n, false, skip));
    return { eligible: false, would_merge: false, mode, checks, pr: null, log: { paths: [], check_runs: [] } };
  }
  if (off || !rec || !facts) {
    for (const n of MERGE_CHECKS.slice(1, -1)) checks.push(res(n, false, off ? 'skipped: merge mode is not dry_run' : 'no usable push record for this grant'));
    checks.push(res('overseer', overseer.ok === true, overseer.detail));
    return { eligible: false, would_merge: false, mode, checks, pr: null, log: { paths: [], check_runs: [] } };
  }
  const f = facts;
  const pr = isErr(f.pr) ? null : f.pr;
  // b. pr
  {
    const bad = [];
    if (isErr(f.pulls)) bad.push(`pulls_${f.pulls?.error ?? 'unknown'}`);
    else if (f.pulls.length === 0) bad.push('no_open_pr');
    else if (f.pulls.length > 1) bad.push('more_than_one_open_pr');
    else if (isErr(f.pr)) bad.push(`pr_${f.pr?.error ?? 'unknown'}`);
    else {
      if (pr.draft !== false) bad.push('draft_or_unknown');
      if (isErr(f.default_branch)) bad.push(`default_branch_${f.default_branch?.error ?? 'unknown'}`);
      else if (pr.base?.ref !== f.default_branch) bad.push('base_is_not_the_default_branch');
      const headRepo = pr.head?.repo?.full_name; const baseRepo = pr.base?.repo?.full_name;
      if (typeof headRepo !== 'string' || headRepo !== baseRepo || baseRepo !== rec.repo) bad.push('head_repo_differs_or_unknown');
      if (pr.head?.ref !== rec.branch) bad.push('head_branch_differs');
      if (pr.head?.sha !== rec.head_sha) bad.push('head_sha_differs_from_the_pushed_head');
    }
    checks.push(res('pr', bad.length === 0, bad.length ? bad.join(', ') : `PR #${pr.number} on the pushed head`));
  }
  // c. up_to_date
  {
    let ok = false; let detail;
    if (!pr) detail = 'no_pr';
    else if (isErr(f.tip)) detail = `default_tip_${f.tip?.error ?? 'unknown'}`;
    else if (pr.base?.sha !== f.tip) detail = 'behind main';
    else {
      // `unstable` (a check failing or pending) passes here: the `checks` check carries that failure, so it is not reported twice.
      const m = pr.mergeable_state;
      if (m === 'clean' || m === 'has_hooks' || m === 'unstable') { ok = true; detail = m; }
      else if (m === 'unknown' || m === null || m === undefined) detail = 'retry';
      else if (m === 'behind') detail = 'behind main';
      else if (m === 'dirty') detail = 'conflicts';
      else if (m === 'blocked') detail = 'current with main; GitHub reports blocked by rules (usually the required checks: see checks)';
      else detail = 'unrecognized_state';
    }
    checks.push(res('up_to_date', ok, detail));
  }
  // d. checks
  const crLog = [];
  {
    const bad = []; const c = f.checks;
    if (isErr(c)) bad.push(`check_runs_${c?.error ?? 'unknown'}`);
    else if (!Array.isArray(c.check_runs) || !Number.isSafeInteger(c.total_count)) bad.push('bad_shape');
    else if (c.total_count > MAX_CHECK_RUNS || c.check_runs.length !== c.total_count) bad.push('too_many_or_paginated_check_runs');
    else {
      const runs = c.check_runs;
      for (const r of runs) crLog.push({ id: r?.id ?? null, name: sanitize(r?.name ?? '?', 100), status: sanitize(r?.status ?? '?', 30), conclusion: r?.conclusion === null ? null : sanitize(r?.conclusion ?? '?', 30), app_id: r?.app?.id ?? null });
      if (runs.some((r) => r?.head_sha !== rec.head_sha)) bad.push('a_check_run_is_for_another_sha');
      const satisfied = (name) => runs.some((r) => r?.name === name && r?.app?.id === cfg.checks_app_id && r?.status === 'completed' && r?.conclusion === 'success' && r?.head_sha === rec.head_sha);
      for (const name of cfg.required_checks) if (!satisfied(name)) bad.push(`required_check_missing_or_not_successful: ${sanitize(name, 60)}`);
      for (const r of runs) {
        if (r?.status !== 'completed') bad.push(`not_completed: ${sanitize(r?.name ?? '?', 60)}`);
        else if (!OK_NON_REQUIRED.has(r?.conclusion)) bad.push(`failing: ${sanitize(r?.name ?? '?', 60)} (${sanitize(r?.conclusion ?? '?', 30)})`);
      }
    }
    checks.push(res('checks', bad.length === 0, bad.length ? [...new Set(bad)].join('; ') : `${cfg.required_checks.join(', ')} succeeded from the expected app on the pushed head`));
  }
  // e. locked_paths and the facts agree
  const cp = comparePaths(f.compare);
  {
    const bad = [];
    if (cp.error) bad.push(`compare_${cp.error}`);
    if (isErr(f.locked)) bad.push(`locked_paths_file_${f.locked?.error ?? 'unknown'}`);
    if (!cp.error && !isErr(f.locked)) {
      const locked = parseLocked(f.locked);
      const hit = cp.paths.filter((p) => isLocked(p, locked));
      if (hit.length) bad.push(`locked: ${hit.slice(0, 5).map((p) => sanitize(p, 100)).join(', ')}${hit.length > 5 ? ` (+${hit.length - 5})` : ''}`);
      if (pr && pr.base?.sha === rec.base_sha) {
        if (JSON.stringify(cp.paths) !== JSON.stringify([...new Set(rec.changed_paths)].sort())) bad.push('facts_disagree');
      }
    }
    checks.push(res('locked_paths', bad.length === 0, bad.length ? bad.join('; ') : 'no locked path changed'));
  }
  // f. risk_tier
  const pathsLog = [];
  {
    let ok = false; let detail;
    if (!riskTable) detail = 'risk_table_unusable';
    else if (cp.error) detail = `no_paths_${cp.error}`;
    else if (cp.paths.length === 0) detail = 'no_changed_paths';
    else {
      const tiers = cp.paths.map((p) => { const t = tierOf(riskTable, p); pathsLog.push({ path: sanitize(p, 200), tier: t }); return t; });
      const top = highestTier(tiers);
      const allowed = Array.isArray(grant?.allowed_risk_tiers) && grant.allowed_risk_tiers.includes(top);
      ok = (top === 'low' || top === 'medium') && allowed;
      detail = ok ? `highest tier ${top}` : (top === 'high' || top === 'payments') ? `highest tier ${top} is never merged by the gateway` : `highest tier ${top} is not in the grant's allowed_risk_tiers`;
    }
    checks.push(res('risk_tier', ok, detail));
  }
  // g. context_paths: a change to a path agents read as instructions is never merged by the gateway (it is merged by hand)
  {
    let ok = false; let detail;
    if (!contextPaths) detail = 'agent_context_list_unusable';
    else if (cp.error) detail = `no_paths_${cp.error}`;
    else {
      const hit = cp.paths.filter((p) => contextRuleFor(contextPaths, p));
      ok = hit.length === 0;
      detail = ok ? 'no agent-read path changed' : `agent-read path changed (merge by hand): ${hit.slice(0, 5).map((p) => sanitize(p, 100)).join(', ')}${hit.length > 5 ? ` (+${hit.length - 5})` : ''}`;
    }
    checks.push(res('context_paths', ok, detail));
  }
  checks.push(res('overseer', overseer.ok === true, overseer.detail));
  const eligible = checks.every((c) => c.ok);
  return { eligible, would_merge: false, mode, checks, pr: pr ? { number: pr.number, url: typeof pr.html_url === 'string' ? pr.html_url : null } : null, log: { paths: pathsLog, check_runs: crLog } };
}

/**
 * What `github.merge_mode: "live"` needs that config.json alone cannot show: a GitHub token in the credentials, a risk table that loaded, and a price entry
 * for the overseer model. Returns a list of messages (empty when nothing is missing); each names the missing piece and never a value. Other modes: always [].
 * (live_repos and the overseer section are checked by validateConfig.)
 */
export function liveStartProblems({ config, credentials, priceTable, riskTable }) {
  if (config.github.merge_mode !== 'live') return [];
  const out = [];
  if (!credentials?.githubToken?.()) out.push('github.merge_mode "live" requires a GitHub token in the credentials file');
  if (!riskTable) out.push('github.merge_mode "live" requires a valid risk table');
  let price = null;
  try { price = config.overseer.provider && config.overseer.model ? priceFor(priceTable, priceKey(config.overseer.provider, config.overseer.model)) : null; } catch { price = null; }
  if (price === null || price === undefined) out.push('github.merge_mode "live" requires a price entry for the overseer model in config/prices.json');
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Live merge (github.merge_mode "live", a repo in github.live_repos). The only place in the gateway that can merge.
// ---------------------------------------------------------------------------------------------------------------------------------------

/** Outcomes where GitHub definitely refused (a 4xx or rate limit): the PR was not merged. Anything else (network, timeout, 5xx, a bad body) leaves the outcome unknown. */
const DEFINITE_REFUSAL = /^(http_4\d\d|rate_limited)$/;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const decisionSig = ({ d, facts }) => ({ checks: d.checks, eligible: d.eligible, tip: facts && typeof facts.tip === 'string' ? facts.tip : null, head: facts?.pr && !isErr(facts.pr) ? facts.pr.head?.sha ?? null : null, base: facts?.pr && !isErr(facts.pr) ? facts.pr.base?.sha ?? null : null });

/**
 * liveMerge({ config, gh, runId, grant, rec, first, decide, lock, grantOk, record, now, fail, hooks }) -> { merged, merge_commit_sha, prev_main_sha, pr } | { merged:false, outcome, error }
 * Called only after the first decision came back eligible. `fail(code, message)` builds the error to throw (a refusal). Sequence:
 *   already-merged check; the global lock (busy, no waiting); preconditions (hold, unknown outcomes, daily cap, grant); a SECOND full decision that must equal the first;
 *   fsynced merge_attempt line; the PUT; on 200 a re-read of the PR and of the merge commit's first parent; merge_result line.
 * The lock is released on every path. An outcome that is not known blocks all merging (hold file) until an operator resolves it. Nothing is retried.
 */
export async function liveMerge({ config, gh, runId, grant, rec, first, decide, lock, grantOk, record = recordMerge, now, fail, hooks = {} }) {
  const pr0 = first.facts?.pr;
  if (!pr0 || isErr(pr0) || pr0.merged === true || pr0.state !== 'open') throw fail('already_merged', 'the pull request is already merged or closed; no merge call was made');
  if (lock.held) throw fail('busy', 'another live merge is in progress on this gateway; refusing');
  lock.held = true;
  try {
    const gcfg = config.github;
    if (gcfg.merge_mode !== 'live' || !gcfg.live_repos.includes(rec.repo)) throw fail('merge_mode_not_live', 'live merging is not enabled for this repository; refusing');
    if (readHold(config.home)) throw fail('merge_hold', 'merging is on hold (merge.hold exists); refusing');
    let scan; try { scan = scanMerges(config.runs_dir); } catch { throw fail('merge_log_unreadable', 'the merge records could not be read; refusing (fail closed)'); }
    if (scan.pending.length || scan.unconfirmed.length) throw fail('merge_outcome_unknown', 'an earlier merge has an unknown outcome that nobody has resolved; refusing');
    if (countForDay(scan, dayKey(now())) >= gcfg.max_merges_per_day) throw fail('daily_cap_reached', `the daily merge cap (${gcfg.max_merges_per_day}) is reached; refusing`);
    const g = grantOk(); if (g) throw fail(g, g === 'grant_revoked' ? 'the grant for this run is no longer approved; refusing' : 'the grant for this run has expired; refusing');
    // (c) a second, complete evaluation against fresh facts; it must agree with the first in every check
    const second = await decide();
    if (!second.facts || !same(decisionSig(first), decisionSig(second)) || !second.d.eligible) throw fail('decision_changed', 'the second evaluation differs from the first; no merge call was made');
    const pr = second.facts.pr; const prev = second.facts.tip; const head = rec.head_sha;
    if (typeof prev !== 'string' || !SHA.test(prev) || pr.head?.sha !== head) throw fail('decision_changed', 'the pull request head or the default branch tip is not usable; no merge call was made');
    const base = { run_id: runId, repo: rec.repo, pr: pr.number, head_sha: head, prev_main_sha: prev };
    // (d) the attempt is on disk before anything is sent
    try { record(config.runs_dir, runId, { kind: 'merge_attempt', ...base, ts: new Date(now()).toISOString() }); } catch { throw fail('merge_log_failed', 'the merge attempt could not be recorded; no merge call was made'); }
    hooks.afterAttempt?.();
    // (e) the one merge call
    let resp = null; let err = null;
    try { resp = await gh.mergePull(rec.repo, pr.number, { sha: head, title: mergeTitle(grant.task_id, runId) }); } catch (e) { err = e; }
    const result = (extra) => record(config.runs_dir, runId, { kind: 'merge_result', run_id: runId, ...extra, ts: new Date(now()).toISOString() });
    const unconfirmed = (error) => {
      result({ merged: false, outcome: 'merge_unconfirmed', ...(error ? { error } : {}) });
      try { writeHold(config.home, { reason: 'merge_unconfirmed', run_id: runId, ts: new Date(now()).toISOString() }); } catch { /* the unresolved record still blocks every merge */ }
      return fail('merge_unconfirmed', 'the merge call was sent but the result could not be confirmed; merging is on hold until an operator resolves it (agent merge:resolve)');
    };
    if (err) {
      const cls = typeof err?.kind === 'string' ? err.kind : 'error';
      if (!DEFINITE_REFUSAL.test(cls)) throw unconfirmed(cls); // timeout, network, 5xx, bad body: the merge may have happened
      result({ merged: false, error: cls });
      return { merged: false, outcome: 'merge_failed', error: cls, pr: pr.number };
    }
    // (f) confirm: the PR reads as merged and the merge commit's first parent is the tip seen before the call
    const mergeSha = typeof resp?.sha === 'string' && SHA.test(resp.sha) ? resp.sha : null;
    if (resp?.merged !== true || !mergeSha) throw unconfirmed('bad_response');
    let confirmed = false;
    try {
      const after = await gh.getPull(rec.repo, pr.number);
      const cmp = await gh.compare(rec.repo, prev, mergeSha);
      const commit = Array.isArray(cmp?.commits) ? cmp.commits.find((c) => c?.sha === mergeSha) : null;
      confirmed = after?.merged === true && after?.merge_commit_sha === mergeSha && Array.isArray(commit?.parents) && commit.parents[0]?.sha === prev;
    } catch { confirmed = false; }
    if (!confirmed) throw unconfirmed(null);
    result({ merged: true, merge_commit_sha: mergeSha, prev_main_sha: prev });
    return { merged: true, merge_commit_sha: mergeSha, prev_main_sha: prev, pr: pr.number };
  } finally { lock.held = false; }
}
