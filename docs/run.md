# The agent run loop

`src/run/` is the runner side of `agent run`. One task with one pre-approved grant goes in. A gateway-backed builder edits one scratch file. The loop then pushes a branch, opens a pull request, gets one overseer review, asks the gateway for a merge decision and writes a report. While the gateway is in `dry_run`, the run ends at a recorded decision. The loop never merges, never talks to GitHub and never holds a key: every privileged step is a gateway socket verb.

Status: the code is built and tested offline. The command `agent run` is not wired to it yet. That one line lives in `src/gateway/cli.js`, which is locked, so it is a separate change made by hand. Until then there is no way to start a run from the command line, and the tests call `runTask` directly. There is no second entry point on purpose, because it would skip the doctor gate.

## What a run may change

One new file per task: `docs/agent-scratch/<task_id>.txt`. The grant's `scope.paths` lists exactly that path. The path is under `docs/` so it is risk tier low, and it ends in `.txt` because recall indexes only `LOG.md` and `docs/**/*.md`, so no agent loads it as context. `test/knowledge-scratch-pin.test.js` fails if recall ever indexes it. The builder cannot read any other task's scratch file.

## Make a task

`makeTask` (in `src/run/task.js`) writes three files from a task id and a goal:

- `task.json`: the task spec with the grant embedded.
- `grant.json`: the same grant object.
- `spec.txt`: the goal, byte for byte.

The task id matches `^[a-z0-9][a-z0-9-]{2,60}$`. The default grant allows 0.25 USD, 40 tool calls, 2 hours and risk tier `low` only. These defaults live in `src/run/config.js`.

Rules checked before anything is sent to the gateway: the repo is the one configured repo, the branch is `task/<task_id>`, the grant repos and paths are exactly as above, the allowed tiers are exactly `["low"]`, `spec.txt` equals the goal, and the target file does not exist on `main`. A broken rule gives a report with outcome `refused` and exit 2.

## Approve the grant

This is the only human step. As the gateway user:

    agent grant approve grant.json --spec spec.txt

The command prints the stored spec sha. The report records `sha256(goal)` so the two can be compared.

## Run

Start the run from the runner account after the gateway is up and doctor passes. One run at a time per runner: the loop takes `agent-run.lock` in the work root. A live holder is never displaced. A holder whose process is gone is replaced, and the report names it, because that run may have left a run open or a branch pushed. Check `agent merge:report` then. An unreadable lock is refused and removed only by a human.

Steps, in order: lock, load task, find the gateway (discovery file and `ping`), fresh clone and branch, `openRun`, journal, build, local scope check, one commit, `pushBranch`, `openPullRequest`, `requestReview`, `requestMerge`, final journal entry, `endRun`, report.

- The builder talks to the model only through the gateway `modelCall` verb. It has `read_file`, `write_file` and `list_dir`. The gateway does not pass native tool definitions to the provider, so the model asks for a tool with one JSON object in its reply, and a plain-text reply ends the build.
- `pushBranch`, `openPullRequest`, `requestReview` and `requestMerge` are never retried after a transport error. `modelCall` is retried once with the same request id.
- `requestReview` is called at most twice, and the second time only after the overseer was unavailable or rate limited. An approve or a block is never asked again.
- The merge decision is repeated only while the sole problem is that the required checks have not finished, at most 6 calls.

Timings, the provider and the model are in `src/run/config.js` and can be overridden by a JSON file named in `AGENT_RUN_CONFIG`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | the final decision is eligible with all seven checks ok |
| 1 | failed (build, scope check, review error, a failing check, CI timeout) |
| 2 | refused before or at `openRun` (task rule, doctor, lock, gateway unreachable, grant not approved) |
| 3 | blocked: the overseer blocked, a merge hold is set, or the daily cap is reached |
| 4 | a grant limit was reached (budget, tool calls, expiry, revoked) |
| 5 | outcome unknown or the gateway lost the run; nothing more is sent |
| 6 | a decision reported live mode; nothing more is sent |

## Read the report

Each run writes `<work root>/reports/<run_id>.json` and `.txt`. The text report starts with `LIVE MODE SEEN` when a decision reported live mode. It lists the gateway calls made, every decision (the last one is marked final), the review verdict and reasons, and what a human must do next:

- An overseer block: run `agent review:clear` on the gateway side before any further review.
- `merge_hold`: the hold is released with `agent merge:release`.
- An unknown outcome at the merge request: run `agent merge:report`, then `agent merge:resolve` if needed. Gateway user only.

Reports are ASCII only and carry no key, token or local path.
