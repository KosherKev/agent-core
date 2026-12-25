import { readFileSync, readdirSync, lstatSync, openSync, writeSync, closeSync, fsyncSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The live-merge record: the hold file and the per-run merge log lines. Everything here is fail closed: a file that cannot be read or parsed is an error
 * (never "nothing recorded"), and the hold file counts as present whenever anything exists at its path.
 *
 * <runs_dir>/<run_id>.merges.jsonl lines used here (the decision lines of kind requestMerge / openPullRequest are ignored):
 *   merge_attempt     written and fsynced BEFORE the PUT
 *   merge_result      written after it: merged true/false, plus outcome "merge_unconfirmed" when the outcome is not known
 *   merge_resolution  written by `agent merge:resolve`: an operator's statement of what happened to an unknown outcome
 *   revert_note       written by `agent merge:note` (N6) after a hand revert checked on GitHub: the merge stays a merge (and counted), marked reverted_by
 */

export const holdPath = (home) => join(home, 'merge.hold');
export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
export const mergesFile = (runsDir, runId) => join(runsDir, `${String(runId).replace(/:/g, '_')}.merges.jsonl`);

/** null when there is no hold; otherwise { reason, ts, run_id } ({ reason: 'unreadable hold file' } if anything exists there that cannot be parsed). Any lstat error but ENOENT counts as held. */
export function readHold(home) {
  const p = holdPath(home);
  try { lstatSync(p); } catch (e) { return e?.code === 'ENOENT' ? null : { reason: 'hold file not accessible', ts: null, run_id: null }; }
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'));
    return { reason: typeof j?.reason === 'string' ? j.reason.slice(0, 200) : 'unreadable hold file', ts: typeof j?.ts === 'string' ? j.ts.slice(0, 40) : null, run_id: typeof j?.run_id === 'string' ? j.run_id.slice(0, 100) : null };
  } catch { return { reason: 'unreadable hold file', ts: null, run_id: null }; }
}

/** Create the hold file (0600, fsynced) unless one exists. Returns true when this call created it. Throws on any other failure. */
export function writeHold(home, { reason, run_id, ts }) {
  const body = JSON.stringify({ reason: String(reason).slice(0, 200), ts, ...(run_id ? { run_id: String(run_id).slice(0, 100) } : {}) });
  let fd;
  try { fd = openSync(holdPath(home), 'wx', 0o600); } catch (e) { if (e?.code === 'EEXIST') return false; throw e; }
  try { writeSync(fd, `${body}\n`); fsyncSync(fd); } finally { closeSync(fd); }
  return true;
}

/** Remove the hold file. True when one was removed, false when there was none. */
export function removeHold(home) {
  try { unlinkSync(holdPath(home)); return true; } catch (e) { if (e?.code === 'ENOENT') return false; throw e; }
}

const SHA = /^[0-9a-f]{40,64}$/;
const okLine = (e) => e && typeof e === 'object' && !Array.isArray(e) && typeof e.kind === 'string';

/**
 * Read every <runs_dir>/*.merges.jsonl and return
 *   merged:      confirmed merges: [{ run_id, repo, pr, ts, merge_commit_sha, prev_main_sha, head_sha, resolved }]
 *   pending:     attempts with no result and no resolution (outcome unknown): [{ run_id, repo, pr, ts, head_sha }]
 *   unconfirmed: results with outcome merge_unconfirmed and no resolution: [{ run_id, repo, pr, ts }]
 * An operator resolution of an unknown outcome as merged counts as a merge (on the day of the attempt). Throws on an unreadable directory or file or a malformed line.
 */
export function scanMerges(runsDir) {
  const out = { merged: [], pending: [], unconfirmed: [] };
  const names = readdirSync(runsDir).filter((n) => n.endsWith('.merges.jsonl')).sort();
  for (const n of names) {
    let pending = null; let unconf = null; let lastAttempt = null;
    for (const line of readFileSync(join(runsDir, n), 'utf8').split('\n').filter(Boolean)) {
      const e = JSON.parse(line);
      if (!okLine(e)) throw new Error('malformed merge log line');
      if (e.kind === 'merge_attempt') {
        if (pending) out.pending.push(pending);
        pending = { run_id: e.run_id, repo: e.repo ?? null, pr: e.pr ?? null, ts: e.ts, head_sha: e.head_sha ?? null }; lastAttempt = pending;
      } else if (e.kind === 'merge_result') {
        const a = pending ?? lastAttempt; pending = null;
        if (e.merged === true) out.merged.push({ run_id: e.run_id, repo: a?.repo ?? null, pr: a?.pr ?? null, ts: e.ts, merge_commit_sha: e.merge_commit_sha ?? null, prev_main_sha: e.prev_main_sha ?? null, head_sha: a?.head_sha ?? null, resolved: false });
        else if (e.outcome === 'merge_unconfirmed') unconf = { run_id: e.run_id, repo: a?.repo ?? null, pr: a?.pr ?? null, ts: e.ts, attempt_ts: a?.ts ?? e.ts };
      } else if (e.kind === 'revert_note') {
        const m = out.merged.filter((x) => x.run_id === e.run_id && x.merge_commit_sha === e.merge_commit_sha).at(-1);
        if (m && typeof e.reverted_by === 'string' && /^[0-9a-f]{40}$/.test(e.reverted_by)) m.reverted_by = e.reverted_by;
      } else if (e.kind === 'merge_resolution') {
        const a = pending ?? unconf;
        if (a && e.merged === true) out.merged.push({ run_id: a.run_id, repo: a.repo, pr: a.pr, ts: a.attempt_ts ?? a.ts, merge_commit_sha: typeof e.merge_commit_sha === 'string' && /^[0-9a-f]{40}$/.test(e.merge_commit_sha) ? e.merge_commit_sha : null, prev_main_sha: null, head_sha: a.head_sha ?? null, resolved: true, sha_verified: e.sha_verified === true });
        pending = null; unconf = null;
      }
    }
    if (pending) out.pending.push(pending);
    if (unconf) out.unconfirmed.push(unconf);
  }
  return out;
}

/** Merges counted against the daily cap on the UTC day `day` (YYYY-MM-DD): confirmed merges plus attempts with no result (conservative). */
export const countForDay = (scan, day) => scan.merged.filter((m) => typeof m.ts === 'string' && m.ts.slice(0, 10) === day).length + scan.pending.filter((m) => typeof m.ts === 'string' && m.ts.slice(0, 10) === day).length;
