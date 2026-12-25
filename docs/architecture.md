# Architecture

How the parts of this repo fit together, from an approved grant to a merged or refused pull request. This document summarises; the authoritative detail is in `docs/gateway.md`, `docs/overseer.md`, `docs/merge-runbook.md`, `docs/DEPLOY-egress.md` and the ADRs under `docs/adr/`. Where the code and one of those documents disagree, this document follows the code.

## Purpose and scope

The repo holds the contracts that let an agent extend itself safely (schemas, validators, run journal, grant, self-model, task spec), and the enforcement behind them: a grant engine and ledger that meter spend, a gateway that is the only holder of credentials, and an overseer review that gates merges. The rules are in the README (R1 to R4): no undo means refused, gates are answered by a fresh-context overseer and never the builder, one grant per task, and the agent can never edit the overseer, policy, ledger or acceptance suite.

Not here: the orchestrator that plans and starts tasks, and an unattended agent loop (`agent run` and `agent upgrade` print "not implemented"). Not covered: packaging, a network transport, forks or private repos, payments merges, a revert or branch-deletion method.

Sources: `README.md`, `src/gateway/cli.js` (usage text), `docs/gateway.md` ("What it does not do yet"), `docs/adr/0004-grant.md`.

## Components

**Runner and builder.** The runner is the agent's own user. The builder (`src/builder-adapter.js` and its helpers) drives an OpenAI-compatible model through a read, write and list tool loop inside a task branch worktree, within the grant's paths, and journals through the append-only journal API. It is never an overseer (`role` accepts only `builder`).

**Gateway.** `src/gateway/` is one process under a different OS identity from the runner. It holds the ledger, the grant engine and every credential, and talks to the runner over a Unix socket (`agent gateway` runs it). It answers JSON-line requests: `openRun`, `modelCall`, `pushBranch`, `openPullRequest`, `requestReview`, `requestMerge`, `endRun` and the budget and journal calls.

**Grants and the approved-grants directory.** A grant (`schemas/v1`, ADR-0004) names one task's repos, path prefixes, budget, expiry and allowed risk tiers. The gateway opens a run only for a grant the gateway user approved with `agent grant approve`, which stores the grant as `<grants_dir>/<hash>.json` (hash of its canonical text) and optionally the task spec the overseer reads. A changed field is a different hash and is refused. `agent grant revoke` deletes the approval; open runs then refuse their calls with `grant_revoked`. Each run also carries a monotonic deadline so a backward wall-clock step cannot extend it.

**Ledger and budget.** `src/grant/` is the meter (budget, tool-call count, expiry, prices from `config/prices.json`); `src/ledger/` is the hash-chained ledger. Every gateway response for a known run carries the grant's remaining budget. `agent ledger:report` prints the per-grant report.

**pushBranch.** The runner sends a git bundle; the gateway checks size, grant scope and branch name (`task/<task_id>`), unpacks it in its own bare repository with git run by a trusted absolute path, and pushes with a token only it holds. Each success appends a record to `<runs_dir>/<run_id>.pushes.jsonl`.

**openPullRequest.** From the latest push record the gateway finds or opens a non-draft pull request with a fixed title and a body it generates itself. Nothing in the request comes from the runner except the run id.

**Merge decision and its eight checks.** `requestMerge` builds every fact from GitHub and the gateway's own records, never from caller input, and always lists all eight checks: `run`, `pr`, `up_to_date`, `checks`, `locked_paths`, `risk_tier`, `context_paths`, `overseer`. All must pass for `eligible`. `locked_paths` matches the changed files against `.github/locked-paths.txt` as read at the pull request's base commit; `risk_tier` uses `config/risk-tiers.json`, and `high` and `payments` never qualify; `context_paths` refuses any change to a file agents read as instructions (`config/agent-context-paths.json`, the gateway's installed copy), which is merged by hand. Each call appends a decision line to `<runs_dir>/<run_id>.merges.jsonl`.

**Overseer.** `requestReview` sends a separate model the exact diff of the pushed head, the grant's scope, the approved task spec and the capability calls the gateway made for the run (capped excerpts), under a constant system prompt in `src/gateway/overseer.js`, and records `approve` or `block` in `<runs_dir>/<run_id>.reviews.jsonl`. The overseer's vendor must differ from the vendors that write the code (declared in `overseer.runner_vendors`). Its spend has a monthly cap kept apart from task budgets. The `overseer` check is ok only for an approval of exactly the pushed head, made against the current spec, within `overseer.review_ttl_seconds`.

**Live merge.** Only when `github.merge_mode` is `live` and the repo is in `github.live_repos`. After an eligible decision the gateway checks its preconditions, takes a global merge lock, evaluates the decision a second time (it must be identical), writes and fsyncs a `merge_attempt` line, makes the one merge call (`PUT .../pulls/{n}/merge`, merge commit only, with the head sha), re-reads the pull request and the merge commit's first parent, and writes a `merge_result` line. A per-day cap applies.

**Hold and unknown-outcome handling.** A file `merge.hold` in the gateway's home stops live merging at once; `agent merge:hold` creates it and `agent merge:release` removes it. If a merge call's outcome cannot be confirmed (the process died, the network failed, the answer was unreadable or the pull request does not read as merged), the gateway records it, creates the hold itself and refuses further merging until the gateway user resolves it with `agent merge:resolve`, which checks the claimed merge commit against GitHub unless told not to. `agent merge:report` lists decisions, live merges, unknown outcomes and the hold state.

**Doctor.** `agent doctor`, run as the runner user, probes the permission boundary: owners and modes of the gateway's directories and socket, that the runner cannot read credentials, the ledger, the config or the approved-grants directory, and that a real gateway answers. It cannot prove anything about other users, the host firewall or the audited state of the binary.

Sources: `src/gateway/api.js`, `src/gateway/grants.js`, `src/gateway/push.js`, `src/gateway/merge.js`, `src/gateway/overseer.js`, `src/gateway/mergelog.js`, `src/gateway/mergecli.js`, `src/gateway/doctor.js`, `src/builder-adapter.js`, `src/grant/index.js`, `docs/gateway.md`, `docs/overseer.md`, `docs/merge-runbook.md`.

## Trust boundaries

**What the gateway user owns.** The gateway's home (config, credentials, ledger, run records, approved grants, spec files, inbox, hold file) is owned by the gateway user at mode 0700. Provider keys and the GitHub token live in a 0600 credentials file there and are redacted from every response and record.

**What the runner can and cannot reach.** The runner is in a group that can traverse the socket directory and connect to the socket (0660). It cannot enter the gateway's home, read credentials, the ledger, run records or approvals, or edit the overseer's code or prompt. It can call any method on any open run it can name: the gateway has no caller identity, so a run id is not a secret.

**Enforced by file permissions.** The directory modes and owners above, checked by the gateway at startup (it refuses to listen if they are wrong) and by `agent doctor`.

**Enforced by GitHub rulesets.** Required checks, strict up-to-date branches and merge-commit-only on the repository are GitHub's second layer. The gateway's own checks do not depend on them, and agent-core cannot configure or verify them. The locked-path guard workflow and Code Owner review work only if branch protection on `main` requires them; those settings belong to the repository owner.

**Only a host firewall concern.** Whether the runner has any network route other than the gateway socket. agent-core neither enforces nor checks it; `agent doctor` prints a reminder line only (`docs/DEPLOY-egress.md`).

Sources: `docs/gateway.md` ("Trust boundary", "What doctor can and cannot prove"), `docs/DEPLOY-egress.md`, `docs/merge-runbook.md`, `README.md` ("Locked-path guard").

## The path of one change

1. **Grant written and approved.** The planner or runner writes a grant file; the gateway user reads its summary and approves it with `agent grant approve <file> --spec <task spec>`. Code owner: `src/gateway/grants.js`, `src/gateway/cli.js`. Record: `<hash>.json` and `<hash>.spec.md` in the approved-grants directory.
2. **Run opened.** `openRun` recomputes the grant hash and requires an approval; it opens the meter and stores a monotonic deadline. Code owner: `src/gateway/api.js`. Record: a run file in the runs directory and ledger lines.
3. **Work and model calls.** The builder works in its worktree; model calls go through `modelCall`. Code owner: `src/gateway/proxy.js`, `src/grant/meter.js`. Record: `<run_id>.spend.jsonl` and ledger lines.
4. **Push.** `pushBranch` verifies the bundle against the grant and pushes `task/<task_id>`. Code owner: `src/gateway/push.js`. Record: `<run_id>.pushes.jsonl`.
5. **Pull request.** `openPullRequest` finds or opens the pull request. Code owner: `src/gateway/api.js`, `src/gateway/github.js`. Record: an `openPullRequest` line in `<run_id>.merges.jsonl`.
6. **Review.** `requestReview` asks the overseer about the pushed head and the approved spec. Code owner: `src/gateway/overseer.js`. Record: `<run_id>.reviews.jsonl` and `overseer-spend.jsonl`.
7. **Decision.** `requestMerge` evaluates the eight checks. Code owner: `src/gateway/merge.js`, with `src/gateway/lockpaths.js`, `src/gateway/risk.js` and `src/gateway/context-paths.js`. Record: a `requestMerge` line in `<run_id>.merges.jsonl`.
8. **Merge or refusal.** In `off` and `dry_run` the decision is the end. In `live` for a listed repo with no hold and under the cap, `liveMerge` runs its second decision, `merge_attempt`, the merge call and `merge_result` (above). Code owner: `src/gateway/merge.js`. Record: `merge_attempt` and `merge_result` lines in `<run_id>.merges.jsonl`. A refusal is returned with a code and, for a decision, a logged line.
9. **Afterwards.** The gateway user reads `agent merge:report`, resolves any unknown outcome with `agent merge:resolve`, and reverts by hand if needed (`agent merge:revert-plan` prints the commands, `agent merge:note` records the revert after checking it on GitHub); the gateway has no revert.

Sources: `src/gateway/api.js`, `src/gateway/merge.js`, `src/gateway/push.js`, `src/gateway/runs.js`, `docs/gateway.md`, `docs/overseer.md`, `docs/merge-runbook.md`.

## What is locked and who changes it

`.github/locked-paths.txt` lists the paths whose changes need the repository owner. `.github/CODEOWNERS` names the owner for the same paths (the acceptance suite checks that the two lists agree). The workflow `.github/workflows/protect-locked-paths.yml` runs on `pull_request_target`, takes the guard script and the list from the base commit, and fails any pull request that touches a listed path, whoever wrote it. A human merge by the owner after reviewing the locked changes is the exception.

Locked areas include `acceptance/`, `.github/`, `src/gateway/` (so the overseer's prompt and the merge logic), `src/grant/`, `src/ledger/`, `config/` (so `config/prices.json` and `config/risk-tiers.json`), `bin/agent`, `schemas/`, `scripts/`, `package.json`, `package-lock.json`, `src/validators.js`, and the gateway, grant and ledger tests. Adding a price entry for the overseer's model, or changing a risk tier, is therefore an owner edit. The gateway reads `.github/locked-paths.txt` from the pull request's base commit when it evaluates `locked_paths`, so a pull request cannot loosen the list it is judged by. The builder additionally refuses to write `acceptance/`, `.github/`, `CODEOWNERS` and `src/validators.js`.

Sources: `.github/locked-paths.txt`, `.github/CODEOWNERS`, `.github/workflows/protect-locked-paths.yml`, `README.md` ("Locked-path guard", "OpenRouter builder adapter"), `docs/gateway.md`, `docs/overseer.md`.

## Modes

`github.merge_mode` in the gateway's configuration file has three values.
- **`off`** (default): `openPullRequest` is refused, and `requestMerge` makes no GitHub call and fails every check.
- **`dry_run`**: the gateway opens pull requests and returns and logs a full decision, including the overseer check. It never calls a merge endpoint, and `would_merge` is false.
- **`live`**: as `dry_run` for any repo not in `github.live_repos` and while the hold file exists (a held call is refused `merge_hold`). For a listed repo, an eligible decision is followed by the live merge sequence. `live` is accepted only with a non-empty `live_repos`, a GitHub token, a complete overseer section with a price entry for its model, and a valid risk table; otherwise the gateway refuses to start. `would_merge` is true exactly when a call will go on to merge.

Sources: `src/gateway/config.js`, `src/gateway/api.js`, `docs/gateway.md` ("Modes"), `docs/merge-runbook.md`.

## Known limits

- The overseer is a model. An approval is not a proof that a change is correct or safe; it is one check among eight.
- A change is not reviewable, and is blocked without a model call, when a file has no `patch` in GitHub's compare answer (binary or too large), when it has 300 or more files, or when the diff is over `overseer.max_diff_bytes`.
- A free-priced model id counts as zero cost against the overseer's monthly cap, so it is refused unless `overseer.allow_free_model` is true.
- The gateway has no caller identity: anyone in the runner group can call any method on any open run it can name.
- Open runs are lost when the gateway restarts; run ids are single-use.
- Linux is the target. On macOS `fsync` does not force a full flush to the drive. The runtime requirement is Node 22 or later.
- The merge path has been exercised against fakes in tests; real-GitHub and Linux proofs are recorded in `docs/gateway.md` and `LOG.md` only where they were run. The gateway uses the synchronous merge endpoint, which does not support merge queues; GitHub's asynchronous merge API is not used.
- The gateway never reverts a merge; a revert is a manual step described in `docs/merge-runbook.md`.
- A capability can be switched off at once with `agent capability:disable` (a gateway-owned holds file; calls are refused before anything is reserved or sent) and rolled back to an earlier pinned version with `install-server.sh activate`; see `docs/capability-runbook.md`.
- Egress control for the runner is the host's job and is not checked by agent-core.

Sources: `docs/overseer.md`, `docs/gateway.md` ("Durability caveat", "What it does not do yet"), `docs/merge-runbook.md`, `docs/DEPLOY-egress.md`, `LOG.md`.
