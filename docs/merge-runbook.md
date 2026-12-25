# Merge runbook (M1b-4, live merge)

For Kevin. Everything here is a hand step on the gateway machine, as the gateway user. The gateway merges nothing unless `github.merge_mode` is `live` and the repo is in `github.live_repos`. Design and record formats: docs/gateway.md "Live merge".

## Stop merging immediately
- `agent merge:hold "why"`: creates `<AGENT_HOME>/merge.hold`. In live mode the next `requestMerge` is refused `merge_hold` (its decision line is still logged) and merges nothing; no restart needed. In `dry_run` and `off` the file is ignored. An in-flight call that has already sent its PUT cannot be recalled.
- Slower and bigger: set `github.merge_mode` to `dry_run` or `off` in `config.json` and restart the gateway; or remove the repo from `github.live_repos`.
- Last resort: stop the gateway process.

## Enable a repo
1. Preconditions: `github.merge_mode: "live"`, `github.live_repos: ["owner/repo"]`, a GitHub token with Contents: write (and PR write, Checks read) in `credentials.json`, a complete `overseer` section with `runner_vendors`, a price entry for the overseer model in the locked `config/prices.json`, and the risk table. The gateway refuses to start and names what is missing.
2. The repo's ruleset is GitHub's second layer (strict, required checks `tests` and `protect-locked-paths`, merge commit only, no bypass for the bot). The gateway does not depend on it.
3. Optional: `github.max_merges_per_day` (1 to 20, default 3).
4. Start with the sandbox repo. `KosherKev/agent-core` has had gateway merges since 2026-12-05 (`06bc635`) with a daily cap of 3. Every merge requires a grant approved for that task (one run per grant).
5. `agent status` shows `merge live_repos`, today's count against the cap and the hold state.

## An unknown outcome (what to do, step by step)
Signs: `agent merge:report` prints `*** UNKNOWN MERGE OUTCOME: run <id> ...`; `requestMerge` answers `merge_outcome_unknown` or `merge_unconfirmed`; a `merge.hold` file exists with reason `merge_unconfirmed`. It means a merge call was sent (or may have been) and the gateway could not record or confirm the result. All merging is blocked until you resolve it.
1. Do not retry and do not delete files.
2. Look at the PR on GitHub (the report line names the run, repo and PR). Is it merged? If merged, note the merge commit sha, and check its first parent is the default branch tip from before (the `prev_main_sha` in the `merge_attempt` line).
3. Record the fact: `agent merge:resolve <run_id> --merged --sha <40 lowercase hex of the merge commit> --note "<what you saw>"` or `agent merge:resolve <run_id> --not-merged --note "<what you saw>"`. `--merged` without a valid sha, or `--not-merged` with one, is a usage error and writes nothing. The resolution line carries `merge_commit_sha` and `resolved_by: "operator"`, and `merge:report` shows the sha with `(operator-supplied)`. Since M1b-6 `--merged` is checked against GitHub: the gateway reads the pull request (read only, the same client as the gateway) and refuses, writing nothing, if GitHub says it is not merged, if the sha differs from the PR's `merge_commit_sha`, or if GitHub cannot be reached. `--unverified` skips that read (for example while GitHub is down); the line then carries `sha_verified:false` and `merge:report` prints `(operator-supplied, UNVERIFIED)`; verified lines print `(operator-supplied, verified)`. A `--merged` resolution counts against the daily cap; a `--not-merged` one does not.
4. If the result is wrong or you do not want the change, revert by hand (below).
5. `agent merge:release` removes the hold file (it refuses while anything is still unresolved; `--force` removes the hold but unresolved outcomes keep blocking merges until resolved).

## Reverting a merge by hand
The gateway cannot revert. It has no revert method, no new git write path and no branch deletion, and a revert of a change to locked paths needs the operator. Do it yourself:
1. Find the merge: `agent merge:report` prints `merge_commit_sha` (and `prev_main_sha`, the tip before it) for each live merge; an operator-resolved merge shows the sha you supplied with `(operator-supplied)`.
2. Get the plan (N6): `agent merge:revert-plan <run_id>` (gateway user, read only). It checks on GitHub that the pull request is merged with exactly the recorded merge commit, lists how many files the merge changed and whether any is locked on main today, and prints the exact commands below with the verified sha. It writes nothing. If it refuses, stop and find out why before reverting anything.
3. On a fresh branch from the current main: `git fetch origin && git switch -c revert-<short-sha> origin/main && git revert --no-edit -m 1 <merge_commit_sha>`. (`-m 1` keeps the first parent, the main line, which the gateway verified.) Note the revert commit: `git rev-parse HEAD`.
4. Push the branch and open a pull request. Let the required checks run (`tests`, `protect-locked-paths`).
5. Merge it with a merge commit: when the revert touches locked paths the guard fails and an operator with bypass merges it. Never through the gateway.
6. Tell the gateway (N6): `agent merge:note <run_id> --reverted-by <the revert commit sha>`. It checks on GitHub that the commit's message says "This reverts commit <the merge commit>", that it comes after the merge, and that it is on the default branch, then adds a `revert_note` line to the run's merge log. `merge:report` then prints `REVERTED by <sha> (verified)` on that live merge. The merge still counts against that day's cap (it happened). Nothing is written if a check fails or GitHub cannot be reached.

## Judging a decision
Call `requestMerge` only after the required checks have completed. A call made while CI is still running reports `not_completed: tests` on the `checks` check; the check is right, and the decision means something only once `tests` and `protect-locked-paths` have finished.

## A change to an agent-read file (C3)
A pull request that changes a path on `config/agent-context-paths.json` (`CLAUDE.md`, `AGENTS.md` or `README.md` at any depth, anything under `docs/adr/`, the root `LOG.md`) fails the `context_paths` check, so the gateway never merges it, in any mode. Read it and merge it by hand if you want it. To change the list itself, edit that file (a locked path) and restart the gateway: the list is read once at start, and a broken list stops the gateway rather than letting everything through.

## Live left on (agent-core, 2026-12-22)
Kevin's decision (BOARD B2): live stays on for `KosherKev/agent-core`, with `max_merges_per_day` 3, instead of a window opened and closed by hand
for each run. What still stands between a run and a merge: the gateway merges only for a `requestMerge` from a run opened in this gateway
process; `openRun` needs a grant Kevin approved with `agent grant approve` (now through `agent-task`, docs/run.md), and each approved grant is
good for one run (`grant_used`); the grant is checked again (revoked or expired) at the decision and right before the merge call; the merge
takes only that run's own push on `task/<task_id>`; then the eight checks, the overseer, the cap, the hold and no unknown outcome. Nothing
merges on a timer. To stop: `agent merge:hold` (at once), or set `merge_mode` back to `dry_run` and restart. The daily ALIVE alert shows
`merged=` and `hold=`.

## The daily cap
`github.max_merges_per_day` (default 3) is counted per UTC day across all run logs. It counts confirmed merges, every `merge_attempt` that has no result yet (an unresolved attempt counts, conservatively), and `--merged` resolutions. A `--not-merged` resolution stops an attempt counting. The day rolls over at 00:00 UTC.

## The GitHub asynchronous merge API
GitHub's changelog (30 Sep / 1 Oct 2026) says an asynchronous merge API is generally available and the recommended path for programmatic merges (it also supports stacked PRs and the merge queue). This gateway uses the synchronous `PUT .../pulls/{n}/merge` endpoint, which does not support merge queues. Moving to the async API is out of scope for M1b-4.
