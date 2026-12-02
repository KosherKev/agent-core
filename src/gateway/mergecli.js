import { loadConfig } from './config.js';
import { readHold, writeHold, removeHold, scanMerges } from './mergelog.js';
import { recordMerge } from './merge.js';
import { loadCredentials } from './credentials.js';
import { createGithubClient } from './github.js';

const RUN_ID = /^[A-Za-z0-9._:-]{1,100}$/;
const EXIT = Object.freeze({ OK: 0, FAILED: 1, USAGE: 64 });
const clean = (s, max) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, max);

/** Config, if this process is the gateway user: { config } or { code } (a message has been printed). */
export function asGatewayUser(name, { home, io, deps }) {
  const loaded = loadConfig(home);
  if (!loaded.valid) { io.err(`agent ${name}: cannot read the config (${String(loaded.errors[0]).slice(0, 150)}); this command is for the gateway user`); return { code: EXIT.FAILED }; }
  const config = loaded.config;
  const uid = (deps.getuid ?? (() => (typeof process.getuid === 'function' ? process.getuid() : -1)))();
  if (uid !== config.identities.gateway_uid) { io.err(`agent ${name}: only the gateway user (uid ${config.identities.gateway_uid}) may run this; this process runs as uid ${uid}`); return { code: EXIT.FAILED }; }
  return { config };
}

const unresolvedOf = (scan) => [...scan.pending.map((a) => ({ ...a, what: 'attempt with no result' })), ...scan.unconfirmed.map((a) => ({ ...a, what: 'merge_unconfirmed' }))];

/** `agent merge:hold [reason]`: stop all live merging at once (creates <AGENT_HOME>/merge.hold; live calls then behave as dry_run). */
export async function mergeHoldCommand(args, ctx) {
  const g = asGatewayUser('merge:hold', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx; const now = deps.now ?? Date.now;
  const reason = args.length ? clean(args.join(' '), 200) : 'manual hold';
  let made;
  try { made = writeHold(g.config.home, { reason, ts: new Date(now()).toISOString() }); } catch { io.err('agent merge:hold: could not write the hold file'); return EXIT.FAILED; }
  io.out(made ? `merge hold set: ${reason}` : `already on hold (${readHold(g.config.home)?.reason ?? 'unknown reason'}); nothing changed`);
  return EXIT.OK;
}

/** `agent merge:release [--force]`: remove the hold file. Refuses while any merge has an unknown outcome nobody resolved, unless --force. */
export async function mergeReleaseCommand(args, ctx) {
  const g = asGatewayUser('merge:release', ctx); if (!g.config) return g.code;
  const { io } = ctx;
  const force = args.includes('--force');
  if (args.some((a) => a !== '--force')) { io.err('usage: agent merge:release [--force]'); return EXIT.USAGE; }
  let scan; try { scan = scanMerges(g.config.runs_dir); } catch { if (!force) { io.err('agent merge:release: the merge records cannot be read; refusing (use --force to release anyway)'); return EXIT.FAILED; } scan = { merged: [], pending: [], unconfirmed: [] }; }
  const open = unresolvedOf(scan);
  if (open.length && !force) {
    io.err(`agent merge:release: refusing: ${open.length} merge(s) have an unknown outcome that nobody has resolved: ${open.map((a) => `${clean(a.run_id, 60)} (${a.what})`).join(', ')}`);
    io.err('resolve each with: agent merge:resolve <run_id> (--merged --sha <40 hex> | --not-merged) --note <text>   (or use --force to release anyway)');
    return EXIT.FAILED;
  }
  let removed; try { removed = removeHold(g.config.home); } catch { io.err('agent merge:release: could not remove the hold file'); return EXIT.FAILED; }
  io.out(removed ? (open.length ? `merge hold released (--force; ${open.length} unresolved outcome(s) remain, and they still block merging)` : 'merge hold released') : 'no hold file; nothing to release');
  return EXIT.OK;
}

/** `agent merge:resolve <run_id> --merged|--not-merged --note <text>`: record what really happened to a merge whose outcome was unknown. */
export async function mergeResolveCommand(args, ctx) {
  const g = asGatewayUser('merge:resolve', ctx); if (!g.config) return g.code;
  const { io, deps } = ctx; const now = deps.now ?? Date.now;
  const usage = () => { io.err('usage: agent merge:resolve <run_id> (--merged --sha <40 hex> [--unverified] | --not-merged) --note <text>'); return EXIT.USAGE; };
  const runId = args[0];
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) return usage();
  const merged = args.includes('--merged'); const notMerged = args.includes('--not-merged');
  if (merged === notMerged) return usage();
  const si = args.indexOf('--sha');
  const sha = si >= 0 ? args[si + 1] : undefined;
  if (merged && !(typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))) { io.err('agent merge:resolve: --merged needs --sha <the 40 lowercase hex characters of the merge commit>'); return usage(); }
  const unverified = args.includes('--unverified');
  if (unverified && !merged) { io.err('agent merge:resolve: --unverified is only for --merged'); return usage(); }
  if (notMerged && si >= 0) { io.err('agent merge:resolve: --sha is only for --merged'); return usage(); }
  const ni = args.indexOf('--note');
  const note = ni >= 0 ? clean(args[ni + 1] ?? '', 500).trim() : '';
  if (!note) return usage();
  const known = new Set(['--merged', '--not-merged', '--note', args[ni + 1], ...(merged ? ['--sha', sha, '--unverified'] : [])]);
  if (args.slice(1).some((a) => !known.has(a))) return usage();
  let scan; try { scan = scanMerges(g.config.runs_dir); } catch { io.err('agent merge:resolve: the merge records cannot be read; refusing'); return EXIT.FAILED; }
  if (!unresolvedOf(scan).some((a) => a.run_id === runId)) { io.err(`agent merge:resolve: nothing to resolve for run ${clean(runId, 100)} (no unresolved merge attempt or merge_unconfirmed result)`); return EXIT.FAILED; }
  if (merged && !unverified) {
    // the sha must be the one GitHub records for this PR: read it (getPull only, same client and allowlist as the gateway)
    const att = unresolvedOf(scan).find((a) => a.run_id === runId);
    if (!(typeof att.repo === 'string' && Number.isSafeInteger(att.pr))) { io.err('agent merge:resolve: the attempt record has no repo or PR number to verify against; refusing (use --unverified to record it anyway)'); return EXIT.FAILED; }
    let gh = deps.github;
    if (!gh) { try { gh = createGithubClient({ config: g.config, credentials: loadCredentials(g.config.credentials_file) }); } catch { io.err('agent merge:resolve: cannot build the GitHub client (is a GitHub token in the credentials file?); refusing (use --unverified to record without checking)'); return EXIT.FAILED; } }
    let pr; try { pr = await gh.getPull(att.repo, att.pr); } catch { io.err('agent merge:resolve: could not read the pull request from GitHub (unreachable, timed out or an error answer); nothing written (use --unverified to record without checking)'); return EXIT.FAILED; }
    if (pr?.merged !== true) { io.err('agent merge:resolve: verification failed: GitHub says this pull request is NOT merged; nothing written'); return EXIT.FAILED; }
    if (pr.merge_commit_sha !== sha) { io.err('agent merge:resolve: verification failed: the sha differs from the merge commit GitHub records for this pull request; nothing written'); return EXIT.FAILED; }
  }
  try { recordMerge(g.config.runs_dir, runId, { kind: 'merge_resolution', run_id: runId, merged, ...(merged ? { merge_commit_sha: sha, sha_verified: !unverified } : {}), resolved_by: 'operator', note, ts: new Date(now()).toISOString() }); } catch { io.err('agent merge:resolve: could not record the resolution'); return EXIT.FAILED; }
  io.out(`resolved ${clean(runId, 100)}: ${merged ? 'merged' : 'not merged'}`);
  return EXIT.OK;
}
