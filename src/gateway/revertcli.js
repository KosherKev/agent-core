import { asGatewayUser } from './mergecli.js';
import { scanMerges } from './mergelog.js';
import { recordMerge } from './merge.js';
import { loadCredentials } from './credentials.js';
import { createGithubClient } from './github.js';
import { parseLocked, isLocked } from './lockpaths.js';

/**
 * N6 (specs/registry-rollback-spec.md K6, K7): the gateway never reverts. These two commands help the operator revert a gateway merge by hand
 * and then tell the gateway's records about it. Both are gateway user only and use the gateway's GitHub client read-only (getPull, getCommit,
 * compare, getRepo, getBranchTip, getLockedPathsFile); nothing here can write to GitHub.
 */

const RUN_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 64 });
const clean = (s, max) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, max);
const safePath = (p) => String(p).replace(/[^A-Za-z0-9._/@+-]/g, '?').slice(0, 200);

function client(g, deps, name, io) {
  if (deps.github) return deps.github;
  try { return createGithubClient({ config: g.config, credentials: loadCredentials(g.config.credentials_file) }); } catch { io.err(`agent ${name}: cannot build the GitHub client (is a GitHub token in the credentials file?)`); return null; }
}

/** The run's confirmed live merge from the merge log, or a message why there is none. */
function findMerge(g, runId) {
  let scan; try { scan = scanMerges(g.config.runs_dir); } catch { return { why: 'the merge records cannot be read' }; }
  const m = scan.merged.filter((x) => x.run_id === runId).at(-1);
  if (!m) return { why: `run ${clean(runId, 100)} has no recorded merge` };
  if (!(typeof m.repo === 'string' && Number.isSafeInteger(m.pr) && typeof m.merge_commit_sha === 'string' && HEX40.test(m.merge_commit_sha))) return { why: 'the merge record has no repo, PR number or merge commit sha' };
  return { m };
}

/** The PR must be merged on GitHub with exactly the recorded merge commit. Returns null when it is, else a reason. */
async function verifyMerged(gh, m) {
  let pr; try { pr = await gh.getPull(m.repo, m.pr); } catch { return 'could not read the pull request from GitHub'; }
  if (pr?.merged !== true) return 'GitHub says the pull request is not merged';
  if (pr.merge_commit_sha !== m.merge_commit_sha) return 'the merge commit GitHub records differs from the gateway record';
  return null;
}

/** `agent merge:revert-plan <run_id>`: check the merge on GitHub and print the exact commands for a hand revert. Writes nothing. */
export async function mergeRevertPlanCommand(args, ctx) {
  const g = asGatewayUser('merge:revert-plan', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx;
  const runId = args[0];
  if (args.length !== 1 || typeof runId !== 'string' || !RUN_ID.test(runId)) { io.err('usage: agent merge:revert-plan <run_id>'); return EXIT.USAGE; }
  const f = findMerge(g, runId); if (!f.m) { io.err(`agent merge:revert-plan: ${f.why}`); return EXIT.FAILED; }
  const m = f.m;
  const gh = client(g, deps, 'merge:revert-plan', io); if (!gh) return EXIT.FAILED;
  const bad = await verifyMerged(gh, m); if (bad) { io.err(`agent merge:revert-plan: ${bad}; refusing`); return EXIT.FAILED; }
  let files; let parent;
  try {
    const c = await gh.getCommit(m.repo, m.merge_commit_sha);
    parent = c?.parents?.[0]?.sha;
    if (typeof parent !== 'string' || !HEX40.test(parent)) throw new Error('no parent');
    const cmp = await gh.compare(m.repo, parent, m.merge_commit_sha);
    files = Array.isArray(cmp?.files) ? cmp.files.map((x) => x?.filename).filter((x) => typeof x === 'string') : null;
    if (!files) throw new Error('no files');
  } catch { io.err('agent merge:revert-plan: could not read the merge commit and its files from GitHub; refusing'); return EXIT.FAILED; }
  let lockedNote = 'unknown (the lock list could not be read: treat it as locked)'; let anyLocked = true;
  try {
    const repo = await gh.getRepo(m.repo); const tip = (await gh.getBranchTip(m.repo, repo.default_branch))?.commit?.sha;
    const lf = await gh.getLockedPathsFile(m.repo, tip);
    const list = parseLocked(Buffer.from(String(lf.content).replace(/\n/g, ''), 'base64').toString('utf8'));
    const hit = files.filter((p) => isLocked(p, list));
    anyLocked = hit.length > 0;
    lockedNote = hit.length ? `YES: ${hit.slice(0, 10).map(safePath).join(', ')}${hit.length > 10 ? ` and ${hit.length - 10} more` : ''}` : 'no';
  } catch { /* stays unknown, treated as locked */ }
  const short = m.merge_commit_sha.slice(0, 7);
  const rid = clean(runId, 100);
  io.out(`revert plan for run ${rid}: ${safePath(m.repo)} PR #${m.pr}, merged as ${m.merge_commit_sha} (checked on GitHub just now)${m.resolved ? ' (resolved by the operator, not a confirmed gateway merge)' : ''}`);
  io.out(`first parent (main before the merge): ${parent}`);
  io.out(`files changed: ${files.length}; locked paths among them: ${lockedNote}`);
  io.out('On your Mac, in your clone of the repo:');
  io.out('  git fetch origin');
  io.out(`  git switch -c revert-${short} origin/main`);
  io.out(`  git revert --no-edit -m 1 ${m.merge_commit_sha}`);
  io.out('  git rev-parse HEAD                  # the revert commit: keep it for merge:note');
  io.out(`  git push -u origin revert-${short}`);
  io.out(`Then open a pull request from revert-${short} into main, wait for the checks, and merge it with a merge commit${anyLocked ? ' (it touches locked paths, or the list could not be read: an operator with bypass merges it)' : ''}. Never through the gateway.`);
  io.out(`Then record it: agent merge:note ${rid} --reverted-by <the revert commit sha from git rev-parse HEAD>`);
  return EXIT.OK;
}

/** `agent merge:note <run_id> --reverted-by <sha>`: after a hand revert, check it on GitHub and add a revert_note line to the run's merge log. */
export async function mergeNoteCommand(args, ctx) {
  const g = asGatewayUser('merge:note', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx; const now = deps.now ?? Date.now;
  const runId = args[0]; const sha = args[2];
  if (args.length !== 3 || args[1] !== '--reverted-by' || typeof runId !== 'string' || !RUN_ID.test(runId) || typeof sha !== 'string' || !HEX40.test(sha)) { io.err('usage: agent merge:note <run_id> --reverted-by <40 lowercase hex of the revert commit>'); return EXIT.USAGE; }
  const f = findMerge(g, runId); if (!f.m) { io.err(`agent merge:note: ${f.why}`); return EXIT.FAILED; }
  const m = f.m;
  if (m.reverted_by) { io.out(`run ${clean(runId, 100)} is already recorded as reverted by ${m.reverted_by}; nothing written`); return EXIT.OK; }
  if (sha === m.merge_commit_sha) { io.err('agent merge:note: that is the merge commit itself, not a revert'); return EXIT.FAILED; }
  const gh = client(g, deps, 'merge:note', io); if (!gh) return EXIT.FAILED;
  const fail = (why) => { io.err(`agent merge:note: verification failed: ${why}; nothing written`); return EXIT.FAILED; };
  const bad = await verifyMerged(gh, m); if (bad) return fail(bad);
  let commit; try { commit = await gh.getCommit(m.repo, sha); } catch { return fail('could not read that commit from GitHub'); }
  const msg = typeof commit?.commit?.message === 'string' ? commit.commit.message : '';
  if (!msg.includes(`This reverts commit ${m.merge_commit_sha}`)) return fail('the commit message does not say "This reverts commit <the merge commit>"');
  let after; try { after = await gh.compare(m.repo, m.merge_commit_sha, sha); } catch { return fail('could not compare the revert with the merge commit'); }
  if (after?.status !== 'ahead') return fail('the revert does not come after the merge commit');
  let onMain;
  try { const repo = await gh.getRepo(m.repo); const tip = (await gh.getBranchTip(m.repo, repo.default_branch))?.commit?.sha; onMain = await gh.compare(m.repo, sha, tip); } catch { return fail('could not check that the revert is on the default branch'); }
  if (onMain?.status !== 'ahead' && onMain?.status !== 'identical') return fail('the revert is not on the default branch yet (merge its pull request first)');
  try { recordMerge(g.config.runs_dir, runId, { kind: 'revert_note', run_id: runId, merge_commit_sha: m.merge_commit_sha, reverted_by: sha, verified: true, noted_by: 'operator', ts: new Date(now()).toISOString() }); } catch { io.err('agent merge:note: could not write the note'); return EXIT.FAILED; }
  io.out(`recorded: run ${clean(runId, 100)} (merge ${m.merge_commit_sha}) reverted by ${sha} (verified on GitHub)`);
  return EXIT.OK;
}
