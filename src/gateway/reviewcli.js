import { readFileSync } from 'node:fs';
import { asGatewayUser } from './mergecli.js';
import { readReviews, readClears, clearedFrom, countedReviews, recordClear } from './overseer.js';
import { join } from 'node:path';

const RUN_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 64 });
const clean = (s, max) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, max);
const reviewsPath = (runsDir, runId) => join(runsDir, `${runId.replace(/:/g, '_')}.reviews.jsonl`);

/** `agent review:clear <run_id> --note <text>`: gateway user only. Clears the overseer blocks recorded so far on a run by appending one line to <run_id>.review-clears.jsonl. Never edits a review line. */
export async function reviewClearCommand(args, ctx) {
  const g = asGatewayUser('review:clear', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx; const now = deps.now ?? Date.now;
  const usage = () => { io.err('usage: agent review:clear <run_id> --note <text>'); return EXIT.USAGE; };
  const runId = args[0];
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) return usage();
  const ni = args.indexOf('--note');
  const note = ni >= 0 ? clean(args[ni + 1] ?? '', 500).trim() : '';
  if (!note) return usage();
  const known = new Set(['--note', args[ni + 1]]);
  if (args.slice(1).some((a) => !known.has(a))) return usage();
  // the reviews file must be readable: an unknown run or an unreadable file is refused and nothing is written
  try { readFileSync(reviewsPath(g.config.runs_dir, runId), 'utf8'); } catch { io.err(`agent review:clear: no readable review record for run ${clean(runId, 100)}; refusing`); return EXIT.FAILED; }
  const reviews = readReviews(g.config.runs_dir, runId);
  const clears = readClears(g.config.runs_dir, runId);
  const from = clearedFrom(clears);
  const cap = g.config.overseer?.max_reviews_per_run;
  if (!Number.isSafeInteger(cap) || cap < 1) { io.err('agent review:clear: the review cap is not available from the gateway config; refusing'); return EXIT.FAILED; }
  // clearable when a block counts, or when the review cap is reached (a run stuck at the cap with no block)
  const blockCounts = reviews.some((x, i) => i >= from && x.verdict === 'block' && (x.error === undefined || x.error === null));
  if (!blockCounts && countedReviews(reviews, clears) < cap) { io.err(`agent review:clear: nothing to clear for run ${clean(runId, 100)} (no overseer block counts and the review cap is not reached)`); return EXIT.FAILED; }
  try { recordClear(g.config.runs_dir, runId, { ts: new Date(now()).toISOString(), run_id: runId, reviews_seen: reviews.length, by: 'operator', note }); } catch { io.err('agent review:clear: could not record the clear'); return EXIT.FAILED; }
  io.out(`cleared ${reviews.length} review line(s) on run ${clean(runId, 100)}; earlier blocks no longer count and the review cap restarts`);
  return EXIT.OK;
}
