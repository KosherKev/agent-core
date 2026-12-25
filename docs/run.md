# The agent run loop

`src/run/` is the runner side of `agent run`. One task with one pre-approved grant goes in. A gateway-backed builder adds one scratch file, or edits and adds files inside a path scope. The loop then pushes a branch, opens a pull request, gets one overseer review, asks the gateway for a merge decision and writes a report. While the gateway is in `dry_run`, the run ends at a recorded decision. The loop never merges, never talks to GitHub and never holds a key: every privileged step is a gateway socket verb.

Status: `agent run <task directory>` is wired to this loop. `bin/agent` loads `src/run/` for the run command only, so the gateway process never loads it. The command is gated by a full doctor pass with no way around it, and doctor check (f) passes for the runner only as root on macOS, so on the always-on Mac the command is refused until that is fixed by a separate change.

## What a run may change

A task is one of two kinds.

- **Scratch task** (the default, no `--path`): one new file, `docs/agent-scratch/<task_id>.txt`. The grant's `scope.paths` lists exactly that path. The path is under `docs/` so it is risk tier low, and it ends in `.txt` because recall indexes only `LOG.md` and `docs/**/*.md`, so no agent loads it as context. `test/knowledge-scratch-pin.test.js` fails if recall ever indexes it. The builder cannot read any other task's scratch file.
- **Scoped task** (`--path`, specs/widen-runs-spec.md): the grant's `scope.paths` lists 1 to 10 entries, each a file (`docs/merge-runbook.md`) or a directory prefix ending in `/` (`src/knowledge/`). The builder may change existing files and add new ones under them, and nothing else. The gateway's push check uses the same entries with the same segment matching, so `docs/` never covers `docsx/`.

Entries are refused, before any task file is written, when they are malformed (only `A-Z a-z 0-9 . _ - /`, no `.` or `..` segment, at most 200 characters, not the repo root), listed twice, locked (`.github/locked-paths.txt` or the always-locked list, or a parent of a locked path), agent-read (`config/agent-context-paths.json`: CLAUDE.md, AGENTS.md, README.md at any depth, `docs/adr/`, LOG.md), under the scratch folder, or above risk tier medium (`config/risk-tiers.json`; a directory takes the highest tier of any rule under it). The grant's `allowed_risk_tiers` is the set of tiers its entries resolve to, so the approve screen shows them; the run config's `grant_allowed_risk_tiers` (default `["low","medium"]`) is the ceiling.

The pre-push check for a scoped task refuses, with nothing pushed: no change at all, more than 10 changed files, a diff over 100,000 bytes, a delete, rename or type change, a symlink or other non-regular file, a binary file, a path outside the scope, a locked path, or a path under the scratch folder. Changed `.js`, `.mjs` and `.cjs` files must parse (`node --check` on a temporary copy whose extension says how to parse it: `.js` follows the nearest `package.json` `type`) and changed `.json` files must be valid JSON. A failed parse check goes back to the model once; a second failure ends the run with exit 1 and nothing pushed. The code is parsed, never run. CI's `tests` check and the overseer still gate the merge.

## One command (agent-task)

On the VM, the whole run is one root command: `agent-task "<goal>"` (or `agent-task --id <task-id> "<goal>"`). A scoped task adds one `--path` per entry, up to 10: `agent-task --path src/knowledge/scrub.js --path test/knowledge-scrub.test.js "<goal>"`. Each `--path` must be on the fetched main as what it says (a file, or a directory when it ends in `/`) before the task is made. From the Mac:

    caffeinate -i limactl shell mcp-proof sudo agent-task "<goal>"

`deploy/run/agent-task.sh` (linked as `/usr/local/sbin/agent-task` by install-service.sh) does, in order: refuse unless root on a terminal with
the gateway active, no merge hold, no merge with an unknown outcome and, in live mode, today's cap not used; fetch GitHub's main (the run
config's `repo`) into the root-owned cache `/var/lib/agent-task/main.git` and hand it to the runner's `origin.git` as a bundle; make the
task as the runner (task id `t-<yyyymmdd>-<hhmmss>` UTC unless `--id`); copy `grant.json` and `spec.txt` into `/var/lib/agent-task/tasks/<id>/`
(read as the runner); run `agent grant approve` as the gateway user, which shows its own screen and waits for `y` (the one approval); run the
task as the runner; print the report's key lines and the gateway state, and exit with the run's exit code. It never approves by itself (no
`--yes`), never edits the gateway config, never sets or releases a hold and never resolves a merge. The fetch need not be trusted: the
gateway reads GitHub's main itself at push time and refuses a branch not built on it (`push_behind_main`).

An approved grant is good for one run: a second `openRun` with the same grant (or another grant with the same task id) is refused
`grant_used`. To run again, make a new task.

## Make a task

`makeTask` (in `src/run/task.js`) writes three files from a task id and a goal:

- `task.json`: the task spec with the grant embedded.
- `grant.json`: the same grant object.
- `spec.txt`: the goal, byte for byte.

The task id matches `^[a-z0-9][a-z0-9-]{2,60}$`. The default grant allows 0.25 USD, 40 tool calls and 2 hours, and risk tier `low` for a scratch task or the tiers of its paths for a scoped task. These defaults live in `src/run/config.js`. `makeTask({ ..., paths })` makes a scoped task; with no `paths` it makes a scratch task.

Rules checked before anything is sent to the gateway: the repo is the one configured repo, the branch is `task/<task_id>`, the grant repos and paths are exactly as above, the allowed tiers are exactly `["low"]` for a scratch task or exactly the tiers of its paths for a scoped task, `spec.txt` equals the goal, and for a scratch task the target file does not exist on `main`, while for a scoped task each path exists on `main` as the kind it says, is not a symlink and is not locked there. A broken rule gives a report with outcome `refused` and exit 2.

## Approve the grant

This is the only human step. As the gateway user:

    agent grant approve grant.json --spec spec.txt

The command prints the stored spec sha. The report records `sha256(goal)` so the two can be compared.

## Run

Start the run from the runner account after the gateway is up and doctor passes. One run at a time per runner: the loop takes `agent-run.lock` in the work root. A live holder is never displaced. A holder whose process is gone is replaced, and the report names it, because that run may have left a run open or a branch pushed. Check `agent merge:report` then. An unreadable lock is refused and removed only by a human.

Steps, in order: lock, load task, find the gateway (discovery file and `ping`), fresh clone and branch, `openRun`, journal, build, local scope check, one commit, `pushBranch`, `openPullRequest`, `requestReview`, `requestMerge`, final journal entry, `endRun`, report.

- The builder talks to the model only through the gateway `modelCall` verb. It has `read_file` (a numbered line range, at most 400 lines a call), `write_file` and `list_dir`, and in a scoped task also `replace_in_file` (the old text must occur exactly once in an existing file). The gateway does not pass native tool definitions to the provider, so the model asks for a tool with one JSON object in its reply, and a plain-text reply ends the build. If that plain-text reply comes before any file was changed, the builder pushes back once ("no file has been changed yet ... make the changes now with tool calls") and goes on; a second such reply ends the build with `finished_without_changing_a_file` (`finished_without_writing_the_scoped_file` in a one-file run), as before. A `request_capability` reply is not affected.
- `pushBranch`, `openPullRequest`, `requestReview` and `requestMerge` are never retried after a transport error. `modelCall` is retried once with the same request id.
- `requestReview` is called at most twice, and the second time only after the overseer was unavailable or rate limited. An approve or a block is never asked again.
- The merge decision is repeated only while the sole problem is that the required checks have not finished (or the pull request lookup lagged), at most 6 calls: the first after `ci_wait_first_s` (90 s), then every `ci_poll_s` (60 s). A `busy` or `decision_changed` refusal (no merge call was made) is asked again within the same 6.
- Live mode is polled the same way. When the gateway's live decision is eligible it makes its one merge attempt, and the answer carries the result. After any answer with a merge result, or a `merge_unconfirmed` refusal, the loop never asks again. A confirmed merge ends the run with outcome `merged` and exit 0; a refused merge call (`merge_failed`) with exit 1; an unconfirmed or unclear one with exit 5 and nothing more sent. The gateway refuses a second merge of a run on its own as well.

Timings, the provider and the model are in `src/run/config.js` and can be overridden by a JSON file named in `AGENT_RUN_CONFIG`.

## Capabilities (MCP tools)

A run can also use read-only MCP capabilities through the gateway's `call_capability` verb (first-connector spec section 3). Only on a gateway with an `mcp` section, which is Linux only (MCP host spec); elsewhere the gateway answers `mcp_off`.

- The run config key `capabilities` lists them, copied by hand from the installed manifests: `name` (`<server>.<tool>`), `definition_hash` (the pinned hash), `max_calls` (per grant) and `line`, the one line the model is shown for that tool. We write the line; the model never sees the server's own description. Empty by default.
- With capabilities listed, `makeTask` writes a v2 grant that names each one with its hash and call limit, and `agent grant approve` shows them. Every other task keeps the v1 grant. A task whose grant names a capability that the run config does not list with the same hash is refused (`task_capability_unknown`).
- The model asks with `{"tool":"capability","name":"<name>","arguments":{...}}`. A name not in the grant is a malformed reply and never reaches the gateway. A reply that puts a granted capability's name in `"tool"` is also malformed, and the error sent back to the model names the right form (seen with gpt-4o-mini on the first real run). The system prompt says that `"tool"` is always `"capability"` for a capability. The builder adds the hash from the grant, so the model never sees or sends one. Each call counts toward `max_tool_calls`; the gateway also holds each capability to its `max_calls` across all runs of the grant.
- Results come back in a frame: a header saying the text is untrusted third-party data, then the content between `<<<RESULT <tag>` and `RESULT <tag>>>`, where the tag is fresh and random per result and any copy of it inside the content is replaced. Only text parts are passed; other parts become one line naming their type. Tool calls are only ever read from the model's own replies.
- A refused call (drift, call limit, bad arguments, a busy or failed server) goes back to the model as an error and the build goes on. `run_not_open` ends the run (exit 5) and a grant limit ends it (exit 4).
- The report counts the calls per capability.

The docs-search manifests and registry entries in `config/capabilities/` and `config/trust-registry.json` are pinned to main commit `ce99846` (C1's merge; its tree is that of the reviewed head `3f12c45`). `test/capability-config.test.js` fails if the server's tool definitions change without a new pin. The tool lines Kevin approved (spec 3.3) are:

    docs-search.search_docs: search the Node.js 22 API docs for lines that contain all of your words (not case-sensitive, no regex). arguments: {"query": "create read stream", "max_results": 20}. Returns the file, line number and text of each match.
    docs-search.read_doc: read part of one Node.js 22 API doc by the path search_docs or list_docs gave you. arguments: {"path": "fs.md", "start_line": 1, "max_lines": 200}. At most 400 lines per call.
    docs-search.list_docs: list the Node.js 22 API doc files, optionally only those starting with a prefix. arguments: {"prefix": ""}.

The repo-history manifests and registry entries (`config/capabilities/repo-history/`, scope `repo:read:history`) are pinned to main commit `22b9247` (the server's hand merge, N5 proof E3); its folder and test are locked. Its run-config lines are in `deploy/mcp/run-config-lines/repo-history.json`, which the guarded edit in proof/extension-requests E5 adds to the VM run config. `history.txt` is written by agent-task (below).

## Extension requests (asking for a capability)

When a task needs something none of its tools give, the builder can file an extension request (`schemas/v1/extension-request.schema.json`, ADR-0002) with `{"tool":"request_capability","missing_capability":"<server or server.tool>","why":"...","proposed_approach":"...","scopes_wanted":[...],"undo_plan":{"reversal_steps":[...]}}`. The system prompt offers it on every run. The runner checks it against the schema and its caps (one request per run; lowercase name; each text at most 500 printable characters; at most 5 scopes; 1 to 10 undo steps). A bad request goes back to the model as an error. A good one ends the build: nothing is pushed, the request is written to the gateway ledger as a journal issue (category `improvement`, issue_kind `extension-request`) and to the report, and the run ends exit 1 with stop `needs_capability`. The agent-task summary shows its `request:` lines.

A request is a proposal. Kevin decides; a yes starts a build task, nothing more (specs/extension-requests-spec.md).

## Hand-merge tasks (a new MCP server)

`agent-task --hand-merge --path mcp-servers/<id>/ --path test/mcp-<id>.test.js "<goal>"` makes a task whose paths may be risk tier `high`. New folders under `mcp-servers/` are tier `high` (no rule in `config/risk-tiers.json`), and the gateway never merges tier high, so such a run pushes, opens the pull request, gets CI and the overseer's review, and stops. When the only failing check is `risk_tier` at high, the run ends exit 0 with outcome `ready_for_hand_merge` and a `hand merge:` line; any other failing check is `not_eligible` as usual. A hand-merge task may name paths that are not on main yet (the new folder and test), but every part of them that exists must be a real directory. Locked, agent-read and scratch paths stay refused, and `--hand-merge` with no tier-high path is refused (`hand_merge_unneeded`).

`mcp-servers/docs-search/` is locked; other server folders are not, until their pin PR locks them. `test/mcp-servers-rules.test.js` (locked) checks every folder under `mcp-servers/` in CI: imports only from `node:fs`, `node:path`, `node:readline`, `node:crypto`, `node:url`, `node:process` and `./` files; no child processes, network modules, `fetch`, `eval`, `new Function`, `require` or dynamic `import()`; no dependencies or install scripts; only `.mjs`, `.js`, `.cjs`, `.json` and `.md` files, no symlinks. It is a lexical check; the server's sandbox (one uid, no network, read-only code) is what enforces the rules at run time.

After Kevin reads and hand-merges a server, adding it is by hand, on the Linux host: make its user (one uid per server), `deploy/mcp/install-server.sh install` from the merge commit's tree, `egress-on`, list its tools through the host and compute each definition hash, then a locked pin PR adds `config/capabilities/<id>/*.json`, its `config/trust-registry.json` entries (`approved_by: kevin`), its pins in `test/capability-config.test.js` and its folder to the lock list. After that PR is merged and its tree installed, the run config's `capabilities` gets one line per tool (a guarded edit, backup first). Rolling back is installing the previous tree: the registry is read from the install tree, and the old server code stays under `/opt/agent-mcp/<id>/<commit>/`.

agent-task writes a commit history export for the repo-history capability when `/opt/agent-docs/agent-core-history/` exists (made root-owned by hand): after its fetch, `git log --diff-merges=first-parent --format='commit %H %cs %s' --name-status` of main into `history.txt` there (0644, at most 5 MB, replaced atomically). A failure leaves the old file and stops nothing.

agent-task writes a runs export for the run-history capability when `/opt/agent-docs/agent-core-runs/` exists (made root-owned by hand): after its fetch and before the task is made, the runner reads its own reports (`<workdir_root>/reports/*.json`) and the goals in `<runner root>/tasks/<id>/task.json` and prints one cleaned JSON line per earlier run, newest first (`src/run/runexport.js`). Root writes it to `runs.jsonl` there (0644, at most 500 runs and 2 MB, replaced atomically). Each line keeps the run and task ids, start time, the goal's first 200 characters, outcome, exit, stop code and detail, PR, merged and merge sha, a refused merge's outcome and error, the overseer verdict and up to 5 reasons, the final decision's failing checks and the capability call counts. It never keeps diffs, prompts, model replies, tokens, spend, changed file names or local paths, and every string goes through the report redactor plus GitHub, xAI and OpenAI key shapes. The run in progress is not in it yet. A failure leaves the old file and stops nothing.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | the final decision is eligible with all eight checks ok (dry run), or the live merge is confirmed (outcome `merged`) |
| 1 | failed (build, scope check, review error, a failing check, CI timeout, a refused merge call, the pull request already merged or closed) |
| 2 | refused before or at `openRun` (task rule, doctor, lock, gateway unreachable, grant not approved) |
| 3 | blocked: the overseer blocked, a merge hold is set, or the daily cap is reached |
| 4 | a grant limit was reached (budget, tool calls, expiry, revoked) |
| 5 | outcome unknown (a merge outcome included: `merge_unconfirmed`, an unclear merge answer, no answer to `requestMerge`) or the gateway lost the run; nothing more is sent |
| 6 | no longer returned (until 2026-12: a decision reported live mode and the loop stopped, even after a merge) |

## Read the report

Each run writes `<work root>/reports/<run_id>.json` and `.txt`. When a live merge was attempted the text report starts with `LIVE MERGE: PR <n> merged as <sha> (main before <sha>)`, or `LIVE MERGE NOT DONE: <outcome>`, and the JSON has a `merge` object. It lists the gateway calls made, every decision (the last one is marked final), the review verdict and reasons, and what a human must do next:

- An overseer block: run `agent review:clear` on the gateway side before any further review.
- `merge_hold`: the hold is released with `agent merge:release`.
- An unknown outcome at the merge request: run `agent merge:report`, then `agent merge:resolve` if needed. Gateway user only.

Reports are ASCII only and carry no key, token or local path.
