# Merge runbook (M1b-4, live merge)

For Kevin. Everything here is a hand step on the gateway machine, as the gateway user. The gateway merges nothing unless `github.merge_mode` is `live` and the repo is in `github.live_repos`. Design and record formats: docs/gateway.md "Live merge".

## Stop merging immediately
- `agent merge:hold "why"`: creates `<AGENT_HOME>/merge.hold`. The next `requestMerge` returns a dry-run decision and merges nothing; no restart needed. An in-flight call that has already sent its PUT cannot be recalled.
- Slower and bigger: set `github.merge_mode` to `dry_run` or `off` in `config.json` and restart the gateway; or remove the repo from `github.live_repos`.
- Last resort: stop the gateway process.

## Enable a repo
1. Preconditions: `github.merge_mode: "live"`, `github.live_repos: ["owner/repo"]`, a GitHub token with Contents: write (and PR write, Checks read) in `credentials.json`, a complete `overseer` section with `runner_vendors`, a price entry for the overseer model in the locked `config/prices.json`, and the risk table. The gateway refuses to start and names what is missing.
2. The repo's ruleset is GitHub's second layer (strict, required checks `tests` and `protect-locked-paths`, merge commit only, no bypass for the bot). The gateway does not depend on it.
3. Optional: `github.max_merges_per_day` (1 to 20, default 3).
4. Start with the sandbox repo. Add `KosherKev/agent-core` only after the go-live bar.
5. `agent status` shows `merge live_repos`, today's count against the cap and the hold state.

## An unknown outcome (what to do, step by step)
Signs: `agent merge:report` prints `*** UNKNOWN MERGE OUTCOME: run <id> ...`; `requestMerge` answers `merge_outcome_unknown` or `merge_unconfirmed`; a `merge.hold` file exists with reason `merge_unconfirmed`. It means a merge call was sent (or may have been) and the gateway could not record or confirm the result. All merging is blocked until you resolve it.
1. Do not retry and do not delete files.
2. Look at the PR on GitHub (the report line names the run, repo and PR). Is it merged? If merged, note the merge commit sha, and check its first parent is the default branch tip from before (the `prev_main_sha` in the `merge_attempt` line).
3. Record the fact: `agent merge:resolve <run_id> --merged --note "<what you saw>"` or `--not-merged --note "<what you saw>"`. A `--merged` resolution counts against the daily cap.
4. If the result is wrong or you do not want the change, revert by hand (below).
5. `agent merge:release` removes the hold file (it refuses while anything is still unresolved; `--force` removes the hold but unresolved outcomes keep blocking merges until resolved).

## Revert by hand
The gateway has no revert method. On GitHub open the merged PR and press Revert; it opens a new PR that undoes the merge commit. Find the merge commit in `agent merge:report` (`merge_commit_sha`, with `prev_main_sha` before it). Review and merge the revert PR yourself.

## The GitHub asynchronous merge API
GitHub's changelog (30 Sep / 1 Oct 2026) says an asynchronous merge API is generally available and the recommended path for programmatic merges (it also supports stacked PRs and the merge queue). This gateway uses the synchronous `PUT .../pulls/{n}/merge` endpoint, which does not support merge queues. Moving to the async API is out of scope for M1b-4.
