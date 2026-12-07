# agent-core

The personal agent backbone: the versioned contracts (seams) that let the system extend itself safely, and the pieces that enforce them. This repo holds the contracts (JSON Schemas, validators, fixtures, ADRs), the run journal, the grant engine and ledger, the gateway (a separate-identity process that holds credentials, proxies model calls, pushes branches, opens pull requests and evaluates merges), the overseer client the gateway uses to review a change, an OpenRouter builder adapter, and the locked acceptance suite. It does not contain the orchestrator that plans and starts tasks, and there is no unattended agent loop here: `agent run` and `agent upgrade` print "not implemented".

Tenets: modular (parts swap behind contracts), correctable (every change reversible), improvable (the agent upgrades itself through the same gates).

## Hard rules
- R1: no undo button or reversal steps means the action is refused.
- R2: gates are answered by a fresh-context overseer, never the builder.
- R3: one grant per task (scope, budget, expiry).
- R4: the agent can never edit the overseer, policy, ledger or acceptance suite.

## The seven seams
1. **Capability manifest** (`schemas/v1/capability-manifest.schema.json`, ADR-0001): what a capability needs, takes, returns, how to undo it, and its risk tier. No undo, no manifest (R1).
2. **Extension request** (`extension-request`, ADR-0002): how the agent asks for a capability it lacks, with an undo plan.
3. **Run journal** (`run-journal-entry`, `src/journal.js`, ADR-0003): append-only record of reservations, attempts and issues. API is `append` and `read` only.
4. **Grant** (`grant`, ADR-0004): one per task; repos and paths, budget, expiry, allowed risk tiers (R3).
5. **Self-model** (`self-model`, `self-model.json`, ADR-0005): generated index of modules (nested `src/` included), contracts, ADRs and, where manifests exist, module capabilities.

Also a contract, added after the seven seams were fixed: **Task spec** (`task-spec`, ADR-0006): goal, repo identity (`host/owner/name`), optional branch, and a grant (embedded or by reference). `repo` is strict (no `..`, no `.git` suffix, ASCII only); `src/task-spec.js` adds the `grant_ref` vs `grant.task_id` cross-check. Grant `scope.paths` entries are literal prefixes, not globs (ADR-0004).
6. **Locked acceptance suite** (`acceptance/`): runnable by the builder, not editable by it. Protected by `.github/CODEOWNERS` and the `protect-locked-paths` workflow (R4); see "Locked-path guard" below.
7. **Overseer/gate boundary** (rules R2 and R4): the line between the builder and whoever answers gates. This repo defines what crosses it (the contracts above) and holds the overseer client that answers the merge gate (`src/gateway/overseer.js`): only the gateway calls it, its system prompt is a constant in locked code, and the builder cannot call it, configure it or change it (R2, R4). See `docs/overseer.md`.

Seams 1-5 are contracts with schemas. Seams 6 and 7 are enforcement boundaries.

## Layout
```
schemas/v1/       versioned JSON Schemas (draft 2020-12)
schemas/v2/       capability contract v2 (ADR-0007): manifest, grant, trust registry, scope vocabulary; pure checks in src/capability-v2.js
src/              validators, journal API, self-model generator, builder adapter and its helpers (src/builder-*.js), task spec and capability checks
src/gateway/      the gateway: server, config, API, doctor, GitHub client, push, merge decision and live merge, overseer client, CLI (LOCKED)
src/grant/        the grant meter: budget, tool calls, expiry, prices (LOCKED)
src/ledger/       hash-chained ledger and its report (LOCKED)
bin/agent         the `agent` command (LOCKED)
config/           prices.json, risk-tiers.json, capability-scopes.json, trust-registry.json (LOCKED)
fixtures/<name>/  valid/ and invalid/ examples per schema
test/             unit tests
acceptance/       LOCKED acceptance suite
docs/             architecture.md, gateway.md, overseer.md, merge-runbook.md, DEPLOY-egress.md, ci-smoke.md
docs/adr/         ADRs; every contract is covered by at least one ADR (an ADR may cover several)
docs/proposals/   proposed capability scope and trust registry files
.github/          CODEOWNERS, locked-paths list, guard scripts, guard workflow and tests workflow (LOCKED)
scripts/          build-self-model.js, builder-smoke.js (LOCKED)
LOG.md            one entry per task: what changed, what was checked, what was left open
self-model.json   generated; do not hand-edit
```

`docs/architecture.md` explains how the parts fit together end to end.

## Use
```
npm ci
npm run build            # regenerate self-model.json
npm run check:self-model # fail if self-model.json is stale or a capability manifest is broken
npm test                 # unit tests + locked acceptance suite
```
Dependencies are exact-pinned and locked in `package-lock.json`; install with `npm ci`.

## Adding a contract version
Add `schemas/v2/` alongside `v1/`; never change a published version in a breaking way. Add valid and invalid fixtures and an ADR.

## Locked-path guard
`.github/workflows/protect-locked-paths.yml` runs on `pull_request_target` (so the workflow file itself comes from the base branch and a PR cannot edit it away; it never executes PR code) and fails when a PR changes any path listed in `.github/locked-paths.txt`, whoever or whatever authored it. There is no agent detection (no branch prefix, actor or label logic).
- The guard script and the locked-paths list are taken from the BASE commit (the workflow checks out the base SHA and only fetches the PR head as data), so a PR cannot edit the rules it is judged by.
- The check diffs `base...head` with `--no-renames --name-only -z`: a rename counts as a delete of the old path plus an add of the new one, so both ends are checked, and paths are NUL-delimited so odd filenames cannot slip through.
- The human exception is a manual merge by Kevin (the owner) after reviewing the locked-path changes. It is not a way for the check to pass.
- This only works if GitHub branch protection is enabled on `main` with this check required and Code Owner review required (`.github/CODEOWNERS`). Without those, the check is advisory. Those settings are the owner's to configure; nothing in this repo can enforce them.
- A PR that changes the guard itself is judged by the old guard (base) and so fails like any other locked-path change; Code Owner review is the real control.
- Until `main` exists with the guard on it, the check has no base to run from.

## Gateway
`src/gateway/` and `bin/agent`: a Unix-socket gateway, run under its own OS user, that holds the ledger, the grant engine and the provider and GitHub credentials. The runner reaches it only through the socket. Access is enforced by file permissions (the socket is group-owned by the runner group; the gateway's home is 0700 and unreachable to the runner), and `agent doctor`, run as the runner user, proves it with real probes. `docs/gateway.md` has the setup commands and the by-hand proof.
- **Model calls.** `modelCall` proxies a provider call inside the gateway, charged to the run's grant; it needs a `request_id` and is idempotent per run. Provider keys never reach the runner.
- **Approved grants.** A run opens only under a grant the gateway user approved by hand (`agent grant approve`); a changed grant is a different hash and is refused. Revoking a grant also refuses the calls of an open run.
- **pushBranch.** The runner hands over a git bundle; the gateway checks it against the grant and pushes `task/<task_id>` with a token only it holds.
- **openPullRequest and requestMerge.** The gateway opens the pull request and evaluates seven checks from facts it fetches from GitHub itself (run, pr, up_to_date, checks, locked_paths, risk_tier, overseer). Payments and high-risk paths never qualify.
- **requestReview.** A separate model, called only by the gateway, reviews the exact diff of the pushed head against the approved task spec and records approve or block (`docs/overseer.md`).
- **Live merge.** Off by default. `github.merge_mode` is `off`, `dry_run` or `live`; `live` merges only for repos listed in `github.live_repos`, only after the full decision passes twice, with a recorded attempt before the call, a daily cap, a hold file and a record of unknown outcomes (`docs/merge-runbook.md`). The gateway never reverts a merge.
- **Commands.** `agent init | doctor | status | ledger:report | gateway | grant approve|list|revoke | merge:report | merge:hold | merge:release | merge:resolve`. The gateway-user commands refuse any other uid. `agent doctor` needs `--gateway-user <name>` when the config is unreadable (the human-supplied trust anchor); `--only` runs are marked PARTIAL. The runner's network egress is a host firewall matter that agent-core does not check (`docs/DEPLOY-egress.md`).

Detail: `docs/gateway.md`, `docs/overseer.md`, `docs/merge-runbook.md`.

## OpenRouter builder adapter
`src/builder-*.js` lets the contract drive an OpenAI-compatible model (default `particle-ai/particle-1:free` via OpenRouter) as a BUILDER only (R2: `role` accepts only `builder`; `overseer` and unknown roles are rejected at config load).
- Config (`src/builder-config.js`): env `AGENT_BUILDER_MODEL`, `AGENT_BUILDER_BASE_URL`, `AGENT_BUILDER_ROLE`, `FREE_MODEL_REPO_ALLOWLIST` (default `agent-core`), provider prefs (`AGENT_BUILDER_PROVIDER_ORDER`, `AGENT_BUILDER_ALLOW_FALLBACKS`, `AGENT_BUILDER_DATA_COLLECTION`), plus an optional untracked `.agent-builder.local.json`. `OPENROUTER_API_KEY` is env only and is redacted from every journal entry, error and commit. A `:free` model is refused before any network call unless every git remote of the workdir (not the task input) is an allowlisted GitHub repo. The base URL must be https (plain http only for 127.0.0.1, ::1, localhost).
- Adapter (`src/builder-adapter.js`): takes `{ repo, goal, grant, workdir }` (the grant is the `schemas/v1` grant), runs a read/write/list tool loop, writes only inside the task branch worktree (never `acceptance/`, `.github/`, `CODEOWNERS`, `src/validators.js`, `.git`-like segments, outside the grant's paths, or via symlinks; case, unicode and realpath are folded), and refuses reads of secrets, keys, `.env*`, `.git` and anything outside the workdir, commits work on the branch, and journals through the existing append-only API (mirrored to untracked `.agent-runs/<run_id>.jsonl`).
- Exit codes: 0 ok, 1 failed, 2 refused or config error, 3 rate-limited (see LOG.md for backoff bounds), 4 grant exceeded (budget, tool-call limit or expiry reached mid-run, or the clock moved backwards; work so far is committed and a `grant-exceeded` issue says which limit and the numbers). The meter lives in `src/grant/`; prices in `config/prices.json`.
- `npm run builder:smoke` is a live check for the owner to run with their own key. It is never run by tests or by the build agent.

## Run loop

`src/run/` holds the runner-side loop behind `agent run`: one task with one approved grant, one scratch file, one pull request, one overseer review and a recorded merge decision in dry run. See `docs/run.md` for how to make a task, approve its grant, run it and read the report. The `agent run` command is not wired to it yet; that is a locked change made by hand.
