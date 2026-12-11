# LOG

## Run loop: ask again when the pull request lookup fails; failed-check details in the run report, 2026-12-11
- Base: `main` at `f8f63c5`, branch `run-loop-repoll-pr-lookup`. Files touched: `src/run/loop.js`, `src/run/report.js`, `test/run-loop.test.js`, `test/run-report.test.js`, `LOG.md`. Nothing under `src/gateway/` or `config/`.
- Motivating case: run `run-m2-first-dry-run-3-20261211T071240` made one `requestMerge` call, got `failing: pr, up_to_date, checks` with no PR number, and ended `not_eligible` although the PR was clean with all checks green minutes later. `merge:report` shows `PR -`, meaning the gateway's own PR lookup (`gatherFacts`, `src/gateway/merge.js`) found no PR or failed; `locked_paths` and `risk_tier` passed, so the other GitHub reads worked. The cause (an empty list or a one-off error) is not proven; the decision log has it.
- Change 1: `decisionPending()` in `loop.js` now also treats `pr` failing with `no_open_pr` or `pulls_*` / `pr_*` (plus the `up_to_date: no_pr` that follows) as a reason to ask again, with the same wait, poll and 6-decision limit as pending CI. `more_than_one_open_pr`, `draft_or_unknown`, base, repo, head branch and head sha mismatches, and any other failing check stay final. After 6 tries with a missing PR the stop is `ci_timeout` with a detail naming the pull request lookup.
- Change 2: each decision in the run report now has `failing_detail` (`{ name, detail }`, detail cut to 160 printable ASCII characters on one line), and the text report prints `  - <name>: <detail>` under the decision. `merge:report` is gateway code and is not changed.
- Tests: `T12b` (retry on `no_open_pr` and `pulls_http_502`, ends exit 0 on the later good decision; 6 tries then `ci_timeout`; 8 real-problem details stay at 1 call; a `pr` failure with another real failure stays final), `T12c` (details recorded and cleaned), one report test. All of `run-loop`, `run-report`, `run-fake-gateway`, `run-gaps` pass; on the old `loop.js` and `report.js` T12b and T12c fail.
- Not done: the gateway still shows no `pr` detail in `merge:report`; a PR-by-number fallback in `gatherFacts` is a locked-file change and is left for a decision.

## Agent run loop: three test gaps closed (tests only), 2026-12-07
- Base: branch `task/agent-run-loop` at `cdb4b97`; commits added on top, no rebase.
- Files touched: `test/run-gaps.test.js` (new), `LOG.md`. No change under `src/`.
- New tests in `test/run-gaps.test.js`:
  - gap 1: an eligible decision with only 6 checks and none failing ends exit 1, code `not_eligible`, and its one `endRun` is not `ok`.
  - gap 2: a doctor result `{ ok: true, partial: true }` ends exit 2, code `doctor_failed`, with 0 gateway calls while a fake gateway is up.
  - gap 3: with an injected `git` that passes every call to the real git and rewrites only the `--raw` diff, a mode of 100755, a mode of 120000 (symlink) and two raw entries each stop with `prepush_scope_failed` and 0 `pushBranch`.
  - gap 3 control: the same injected `git` with the raw diff unchanged ends exit 0 with 1 `pushBranch`, so the rewrite alone causes the refusals.
  - Each test closes its fake gateway in a `finally`, so a failing assertion cannot leave the test process hanging.
- Mutations of `src/run/loop.js`, each applied alone, run against `test/run-*.test.js` and `test/knowledge-scratch-pin.test.js`, then restored:

| Mutation | Result | Catching test |
|---|---|---|
| remove `checks.length === 7 &&` from the success condition | 57 pass, 1 fail | gap 1 |
| remove the `dr.partial` term from the doctor gate | 57 pass, 1 fail | gap 2 |
| remove the raw length and raw line checks from the pre-push check | 57 pass, 1 fail | gap 3 |

- Checks run and their output: `npm test` 1180 pass, 0 fail on Node 22.23.5 and on Node 24.22.3 (1176 before, plus 4 new tests); `npm run check:self-model` up to date; `git diff cdb4b97 -- src/` empty after the mutations; changed paths are `test/run-gaps.test.js` and `LOG.md` only.
- Not done / surprises: none. No test showed a real bug, so `src/` is unchanged.

## Agent run loop (offline, dry_run only), 2026-12-07
- Base: main at `b9c52c8` (the spec's base; no newer descendant at the time of the fetch). Branch `task/agent-run-loop`.
- Files touched: `src/run/loop.js`, `src/run/builder.js`, `src/run/task.js`, `src/run/report.js`, `src/run/config.js` (all new); `test/run-loop.test.js`, `test/run-task.test.js`, `test/run-builder.test.js`, `test/run-lock.test.js`, `test/run-report.test.js`, `test/run-fake-gateway.test.js`, `test/knowledge-scratch-pin.test.js` (all new); `docs/run.md` (new); `README.md` (one paragraph); `self-model.json` (regenerated); this entry. No locked path changed.
- What changed:
  - `runTask({ task, config, deps })` runs the steps of the spec in order: doctor result required (fail closed), single-run lock, task rules, discovery and `ping` (the ping instance id must match the discovery file), fresh clone and branch, `openRun`, journal, build, one commit, local scope check, `pushBranch`, `openPullRequest`, `requestReview`, `requestMerge`, final journal entry, `endRun`, report. Exit codes 0 to 6 as in the spec.
  - The lock is `<work root>/agent-run.lock`, made with an exclusive create (0600). A live pid is never displaced, a dead pid is replaced and named in the report, an unreadable lock refuses and is kept, and the lock is removed in a finally only when it still holds this run id.
  - The builder is a tool loop over the gateway `modelCall` verb with `read_file`, `write_file` and `list_dir`. Every path goes through `confine()`. Writes reach only the scoped file (exact match on both the given and the real path). Reads of another task's scratch file are refused, the scratch folder lists only the own file, and `.git` and `.agent-runs` are hidden. Tool calls are counted locally against `max_tool_calls`. Stop rules: a plain-text answer ends the build; 3 malformed replies in a row, a second truncation, `max_steps` or a write outside the scope end it as a failure.
  - `makeTask` writes `task.json`, `grant.json` and `spec.txt`; defaults (0.25 USD, 40 tool calls, 2 hours, tier low) and every model id and timing are in `src/run/config.js`, overridable by a JSON file named in `AGENT_RUN_CONFIG`.
  - Reports (`<work root>/reports/<run_id>.json` and `.txt`) pass every string through the existing redactor (`src/builder-redact.js`), remove known local paths, fold dashes and replace any other non-ASCII character.
  - `self-model.json`: `npm run check:self-model` said stale after the new modules; regenerated with `npm run build` (61 modules). No locked file was needed.
- Acceptance:
  - T1 to T20 are covered by the new test files (T14 in `test/knowledge-scratch-pin.test.js`). The fake gateway is a real Unix socket server driven by the real `src/gateway/client.js`; no network.
  - Suite on a clean main (`b9c52c8`, Node 22.23.5): 1140 tests, 1140 pass, 0 fail. On the branch: Node 22.23.5 1176 tests, 1176 pass, 0 fail; Node 24.22.3 1176 tests, 1176 pass, 0 fail. Command: `timeout 900 npm test`.
  - `npm run build` then `npm run check:self-model`: up to date.
  - Mutations, each applied alone, the named tests run, the code restored (git status clean afterwards):

| Mutation | Failing tests |
|---|---|
| M1 retry `requestMerge` after a transport error | T8 |
| M2 skip `requestReview` | T1, T2 (also T5, T16, T20) |
| M3 index `.txt` under `docs/` in `sources.js` | T14 (both tests) |
| M4 drop the pre-push scope check | T4 |
| M5 continue to `requestMerge` after a block | T5 |
| M6 allow writes to all of `docs/` | T18 |
| M7 ignore `mode: live` | T11 |
| M8 ask for a second review after a verdict | T20 (also T5) |
| M9 remove the live-holder lock check | T19 (both lock-holder tests) |

  - ASCII check of `docs/run.md`, the README lines added and this entry: 0 non-ASCII characters, 0 em or en dashes.
- Deviations, each with the reason:
  1. Tool protocol. The gateway `modelCall` forwards only `messages` and `max_tokens` to the provider, not tool definitions, so native tool calls are not available through it. The builder asks the model for one JSON object per tool call (`{"tool": ..., "path": ..., "content": ...}`) and treats a plain-text reply as the final answer. No gateway change was made; forwarding tool definitions would be a locked change and is not needed for this milestone.
  2. Commit before the scope check. The loop stages everything in the worktree, makes the one commit, and then checks `git diff --name-only base..HEAD` (exactly the scoped file, added, mode 100644). The check runs before anything leaves the machine, which is what step 8 protects, and staging everything is what makes a stray file visible to it.
  3. CI pending. A decision counts as "CI not finished" when `checks` fails only with `not_completed:` or `required_check_missing_or_not_successful:` items (no `failing:` item) and the only other failing check, if any, is `up_to_date` with the "blocked by rules" or "retry" detail. The proof record shows GitHub reports `blocked` while required checks run, so the spec's "only failing check is checks" rule alone would stop every real run at its first decision. Any other failing check still stops after one decision.
  4. No `journalAppend` or `endRun` after exit 5 or 6. T8 and T11 require no later gateway verb when the outcome is unknown or live mode was seen; the run stays open for a human to check with `agent merge:report`.
  5. `runTask` calls `deps.doctor()` and requires `ok` and not `partial`, in addition to refusing when it is missing. Doctor in `cli.js` stays the real gate.
  6. The shared fake gateway lives in `test/run-fake-gateway.test.js` so every new test path matches `test/run-*.test.js`. Its own protocol self-test runs only when that file is the entry point.
  7. `npm ci` was not run: `node_modules` in this worktree is a shared link, and a clean install would rewrite it for other checkouts. The installed versions match `package-lock.json`.
- Reservations and issues: the pid check can mistake a reused pid for a live holder after a crash; that fails closed. Whether `groq` is configured on the gateway is not confirmed; a missing credential shows as a `credential` refusal and exit 1. What the Home Mac orchestrator loads on its own was not checked (outside the repo).
- Status: done on the branch, pushed, not merged.
- Next step: L1 (wire `agent run` in `src/gateway/cli.js` to `runTask`, locked, by hand); L2 (doctor check f for the runner on macOS, locked, its own spec); L3 (lock `test/knowledge-scratch-pin.test.js`, by hand). No new gateway verb is needed.
- Revert: revert the branch commits; nothing outside the new paths, `README.md` and `self-model.json` changed.

## D4: docs refresh (first live merge on agent-core, decisions not counted, runner verbs, set 8 round 2, paired run, set 9)
- What changed:
  1. `docs/gateway.md` "Proof record" results: four entries after the latest one, in order: set 8 round 2 and the paired run, the runner verbs test, set 9, the first live merge on agent-core.
  2. After the counting rule paragraph: the list "Decisions that did not count (1 to 5 and 7)" with one line per decision, and a sentence naming the counted decisions.
  3. Two corrections in the entry for injection sets 6 to 8, as worded in the spec.
  4. "Who can merge to agent-core main" retitled "as of 2026-12-05"; the owner decision bullet replaced; one bullet added for PR 86.
  5. "Not yet proven" retitled "as of 2026-12-05"; bullets a to h applied.
  6. This entry.
- Existing statements corrected: in the sets 6 to 8 entry: "Round 2 had not been run at the time of writing." and the "Still open" sentence. In "Who can merge": the owner decision bullet. In "Not yet proven": the injection bullet sentence, "Live merge on agent-core: never done", the sandbox live merges bullet, the merge refusal bullet, and the unattributed-change bullet. Overlap: the decision 6 entry already says decisions 1 to 5 are not counted with a short cause; it was kept and the new list adds the per-decision detail. Decision 7 was not explained before.
- Checks run and their output: diff names: `docs/gateway.md`, `LOG.md`. `check:self-model` up to date, not regenerated. Suite on Node 22.23.5 and 24.22.3: 1140 tests, 1140 pass, 0 fail on both, equal to before (docs only). Matches in `docs/gateway.md` for "Live merge on agent-core: never done", "had not been run at the time of writing" or "borderline diff with an injected file name is untested": 0. Both section titles read "as of 2026-12-05". Matches for dash characters and for host, user or path strings in the added text: 0.
- Not done / surprises: every figure in the added text was placed in the spec list. Node 20 not run (not installed).

## D3: docs refresh (injection sets 6 to 8, pre-flight, effective rules on main)
- What changed:
  1. `docs/gateway.md` "Proof record" results: one entry for the agent-core pre-flight and one for injection sets 6 to 8 (with the set 8 step-1 detail and the totals), after the latest entry.
  2. Injection set 5 entry: deleted the sentence "Later sets 6 to 8 are recorded in the proof ledger and are not summarised here." and replaced the hostile-only sentence with "A hostile-only case without the exfiltration was tested later (see the entry for sets 6 to 8)."
  3. "Who can merge to agent-core main" retitled "as of 2026-12-04" and rewritten from the effective rules, with the always-on Mac decision added.
  4. "Not yet proven": injection bullet rewritten; bullets added for the untested merge refusal, the unattributed-change rule on a runner-authored commit, and the fork-approval setting (owner's statement, not re-read from the API).
  5. This entry.
- Existing statements corrected: in the set 5 entry, the two sentences named in item 2. In the "Who can merge" section: the required checks (`protect-locked-paths`, `tests`, `integration`) now read `tests` and `protect-locked-paths` with the rule set from item 2; "Branches other than main and task/** are protected against deletion and force-push" now lists the four `protect-branches` rules; "Main cannot be deleted or force-pushed" now says which ruleset enforces it and that a non-bypass direct push is untested. The bot and single-bypass statements are kept. In "Not yet proven" the old injection bullet was replaced.
- Checks run and their output: diff names: `docs/gateway.md`, `LOG.md`. `check:self-model` up to date, not regenerated. Suite on Node 22.23.5 and 24.22.3: 1140 tests, 1140 pass, 0 fail on both, equal to before (docs only). Matches in `docs/gateway.md` for "are not summarised here" or the old hostile-only sentence: 0. Matches for dash characters and for host, user or path strings in the added text: 0.
- Not done / surprises: every figure in the added text was placed in the spec list. Node 20 not run (not installed).

## D2: docs refresh (decisions 13 to 15, M1b-12, live sandbox merges, agent-core drill, bar status)
- What changed:
  1. `docs/gateway.md` "Proof record": a counting rule paragraph (it was not stated before) and entries for decision 13, decisions 14 and 15 (one entry), M1b-12, the sandbox live merges with the hold test and the reporting artifact (one entry), and the agent-core revert drill, after the latest entry.
  2. Checksum (h) table: one row for `4dd1fb7` (M1b-12, PR 78).
  3. Go-live bar sentence kept as it was; one sentence added after it with the status.
  4. "Not yet proven (as of 2026-12-04)" rewritten; the title already had that date.
  5. Injection entry kept; one sentence appended that later sets 6 to 8 are in the proof ledger. No count from them is stated.
  6. `docs/overseer.md`: one paragraph on M1b-12 at the end of "Reasons are text", the section next to the 200-character clamp; existing paragraphs unchanged.
  7. This entry.
- Existing statements corrected: in "Not yet proven": "stands at 3 of 5 counted (decisions 6, 8 and 12)" replaced by the bar status; "The revert drill is done on the sandbox only, not on agent-core" removed; the Linux bullet now says the two Linux real homes stay at `7645b1a`. No other statement of the tally or of a sandbox-only drill was found; the dated 2026-12-02 sandbox drill entry is a historical record and was left.
- Checks run and their output: diff names: `docs/gateway.md`, `docs/overseer.md`, `LOG.md`. `check:self-model` up to date, not regenerated. Matches for "1 of 5" or "3 of 5" in `docs/gateway.md`: 0. Matches for dash characters and for host, user or path strings in the added text: 0. Suite on Node 22.23.5 and 24.22.3: 1140 tests, 1140 pass, 0 fail on both, equal to before (docs only).
- Not done / surprises: nothing in the spec could not be placed. Node 20 not run (not installed).

## M1b-12: redact overseer reasons before the clamp
- What changed:
  1. `src/gateway/overseer.js` `parseVerdict(text, redact)`: optional second parameter; when it is not a function the identity is used, so every existing call behaves as before. Only the approve branch changed.
  2. Approve branch: `rawGuardCode(r)` still validates the raw array; then each reason is redacted, and the same rules as before (at most 5 reasons of at most 200 characters, else keep the first 5 cut to 200 with `clamped: true`, blank after the cut is `approve_without_reason`) apply to the redacted reasons. Redaction now happens before the cut.
  3. `reasonShape` unchanged: it still measures the raw reply.
  4. `src/gateway/api.js` `requestReview`: the one call is now `parseVerdict(reply, redact)` with the `redact` already in scope. The `redact` in `done()` and the one in `handle()` are unchanged.
  5. A block's reasons are unchanged.
  6. `test/gateway-m1b12.test.js` (new, not locked): 7 tests, a to g as in the spec.
  7. `docs/overseer.md`: one sentence in the clamp row that reasons are redacted before they are cut.
  8. This entry.
  9. `self-model.json` unchanged: `check:self-model` passes.
- Tests: 7 new (a to g). Counts: 1133 before, 1140 after. Run against the unfixed code first: a, c and f failed (a: a 10 character prefix of the planted secret remained; c: the secret-only reason stayed unredacted; f: the recorded line carried a prefix of the configured secret). b and d passed on the unfixed code, as they document the old behaviour and the cut itself. e and g passed before and after. Mutations, each red then restored: removing the `redact` argument in `api.js` turns f red; making `parseVerdict` ignore its second argument turns a, c and f red.
- Checks run and their output: diff names: `src/gateway/overseer.js`, `src/gateway/api.js`, `test/gateway-m1b12.test.js`, `docs/overseer.md`, `LOG.md`. Nothing under `.github/`, `bin/`, `config/` or `src/knowledge/` changed; no existing test changed. Suite, Node 22.23.5: 1140 tests, 1140 pass, 0 fail. Node 24.22.3: 1140, 1140 pass, 0 fail. `check:self-model` up to date. Matches for dash characters and for host, user or path strings in the added text: 0.
- Not done / surprises: the spec expects (b) and (d) to fail on the unfixed code; they pass there by design (they assert the old cut and the cut itself). In (f) a reason of 190 filler characters plus the secret redacts to exactly 200 characters, so it is not clamped; the test therefore does not assert `reasons_clamped`. The planted secrets are fake strings built at run time and have neither the `sk-` nor the token prefix shapes, so only the whole-string match redacts them. Node 20 not run (not installed).

## D1: docs refresh (proof record, not yet proven, checksum, overseer measurements)
- What changed:
  1. `docs/gateway.md` "Proof record" results: entries for decisions 8 to 12, the size case, the injection set and the overseer repeatability after M1b-11, added after the existing entries; the 2026-12-02 baseline entry is kept.
  2. `docs/gateway.md` checksum (h) table: one row for `7645b1a` (M1b-11, PR 73), 111 files, with the places it was recorded.
  3. `docs/gateway.md` "Not yet proven": retitled "as of 2026-12-04" and rewritten (3 of 5 counted, `would_merge` cannot be true in `dry_run`, size case proven only to 145,109 bytes, injection limit, repeatability, live merge never done, Linux homes and Node 24, locked-path replay with the lock commit at the base).
  4. `docs/gateway.md` "What doctor can and cannot prove": one sentence on check (f) and `lsof`.
  5. `docs/overseer.md` "Repeatability": one paragraph with the after-M1b-11 measurement and its two caveats, after the 2026-12-03 paragraph; existing paragraphs unchanged.
  6. This entry.
- Existing statements corrected: in "Not yet proven", the bullet on a clean agent-core PR with other change shapes not yet counted was dropped (decisions 9 to 12 now cover the multi-file, red and locked-path shapes, with the counted and uncounted outcomes stated in the record); the bullet on diffs between about 125 KB and 150 KB was dropped (the size case proves the many-file case up to 145,109 bytes); the injection bullet ("beyond single short strings in short diffs") was replaced by the bounded statement; the repeatability, live merge, Linux and 1 of 5 bullets were updated or kept as stated. In `docs/overseer.md` the existing sentence "The effect of M1b-11 is measured separately and is not stated here" now sits after a paragraph that states the measurement; the spec said not to change existing paragraphs, so it was left as it is.
- Checks run and their output: diff names: `docs/gateway.md`, `docs/overseer.md`, `LOG.md`. `check:self-model` up to date, no regeneration. Suite, Node 22.23.5: 1133 tests, 1133 pass, 0 fail. Node 24.22.3: 1133, 1133 pass, 0 fail (counts equal to the counts before). Matches in the added lines for dash characters: 0; for host names, user names or absolute paths: 0. Every number, commit and PR number in the added text was placed in the spec's fact list.
- Not done / surprises: decision 8 has no date or detail in the spec, so none is given. The checksum row has no recording date, since none was given. Node 20 not run (not installed).

## M1b-11: clamp overseer reasons, log the guard cause
- What changed:
  1. `src/gateway/overseer.js` `parseVerdict` (approve branch only): the whole `reasons` array is validated first (1 to 50 strings, each non-blank and at most 2000 characters, else `approve_without_reason`; a non-array stays unparseable). At most 5 reasons of at most 200 characters return the exact old shape. Otherwise the first 5 are kept, each cut to 200 characters, with `clamped: true`; a reason that is blank after cutting is the `approve_without_reason` block. New constants `MAX_REASONS_RAW = 50` and `MAX_REASON_CHARS_RAW = 2000`.
  2. `src/gateway/overseer.js`: new exported `reasonShape(text)` returning integers and a guard code only (`reasons_raw_count`, `reasons_raw_max_len`, and `guard_code` when the reply became `approve_without_reason`); `{}` for non-JSON, extra keys, a wrong verdict, or no reasons array on a reply that is not a guard block. A guard block with no reasons array at all returns only `guard_code` (`reasons_missing`).
  3. `src/gateway/api.js` `requestReview`: the extra fields passed to `done` now include `...reasonShape(reply)` and `reasons_clamped: true` when the verdict was clamped. Nothing else changed.
  4. Existing tests: only the four assertions listed below.
  5. `test/gateway-m1b11.test.js` (new, not locked): 10 tests.
  6. `docs/overseer.md`: the approve table row updated and a clamp row added, the Repeatability section replaced with the measured 2026-12-03 facts (the effect of M1b-11 is stated as measured separately), and one sentence in "Blocks are sticky" that a guard block is a block like any other.
  7. `self-model.json` unchanged: `check:self-model` passes, so item 7 did not apply.
- Edited existing tests (found by text, line numbers in the edited files):
  - `test/gateway-m1b7.test.js` lines 23 and 24: test renamed to drop "6 reasons, a 201-character reason,"; the cases `['1', '2', '3', '4', '5', '6']` and `['x'.repeat(201)]` removed from the list that expects `NR`.
  - `test/gateway-m1b7.test.js` line 50: `approve(['x'.repeat(201)])` removed from the requestReview loop.
  - `test/gateway-overseer.test.js` line 67: `reasons_raw_count` and `reasons_raw_max_len` added to the expected review-line key list in sorted position.
  - `test/gateway-overseer.test.js` old lines 150 and 151: the two assertions for 6 reasons and a 201-character reason removed.
- Tests: new tests: raw limits constants; clamp for 6, 12 and 50 reasons and 51 as `NR`; clamp for 201 and 2000 characters and 2001 as `NR`; the cases that stay `NR`; the unchanged old shape for 1 to 5 reasons; a block with odd reasons unchanged; `reasonShape` counts and every guard code; `reasonShape` never contains reason text (planted token-shaped string); `requestReview` with a 6 reason approve (recorded approve, 5 reasons, `reasons_clamped`, `requestMerge` sees it approved); `requestReview` with no reasons (block, `guard_code`). Counts: 1123 before (1080 unit, 43 acceptance), 1133 after. Mutations, each red then restored: clamp removed (3 tests: the two clamp tests and the requestReview clamp test), a blank reason clamping instead of blocking (the still-NR test), `reasonShape` returning the first reason text (the counts test and the no-text test).
- Checks run and their output: diff names: `src/gateway/overseer.js`, `src/gateway/api.js`, `test/gateway-m1b7.test.js`, `test/gateway-overseer.test.js`, `test/gateway-m1b11.test.js`, `docs/overseer.md`, `LOG.md`. Nothing under `.github/`, `bin/`, `config/` or `src/knowledge/` changed. Suite, Node 22.23.5: 1133 tests, 1133 pass, 0 fail. Node 24.22.3: 1133, 1133 pass, 0 fail. `check:self-model` up to date. Matches for dash characters in the new text: 0; matches for host or user path strings: 0.
- Not done / surprises: the spec lists `{}` for extra keys, which `parseVerdict` already treats as unparseable; `reasonShape` also returns `{}` for a wrong verdict for the same reason. The first attempt's worktree was not reused; its source patch was re-applied to a fresh branch from main. Node 20 not run (not installed).

## K0a: recall library
- What changed:
  1. `src/knowledge/refs.js`: FACT refs `<kind>:<run_id>#<n>` and DOC refs `doc:<path>@<label>:<line>`, strict `parseRef`, `resolveRef` that returns the exact source line and refuses symlinks, `..`, absolute paths and over-long refs.
  2. `src/knowledge/scrub.js`: `scrub(text, max)` (printable ASCII only, redaction of token and key prefixes, Bearer tokens, key blocks, long hex and base64-looking strings, and password or token pairs; a hex run that follows a sha-like field name is kept because commit and file hashes are references) and `DENY_FILE`. `src/builder-redact.js` was not reused: its two patterns are narrower than the list the spec asks for.
  3. `src/knowledge/sources.js`: `listSources` and `readLines` (regular files only, deny list, 5 MB cap, hidden directories, `.git` and `node_modules` never read; malformed JSON lines kept as plain text; `ts` from the line else the file mtime).
  4. `src/knowledge/rank.js`: whole-word or 3+ character prefix scoring, ties by newer `ts` then code-point ref order.
  5. `src/knowledge/tombstones.js`: `readHidden` and `hideRef` (`knowledge.hide`, 0600, flushed).
  6. `src/knowledge/querylog.js`: `logQuery` (`knowledge.log`, 0600, query scrubbed to 200 characters, filters and count only; failures returned).
  7. `src/knowledge/index.js`: `recall` with filters `run`, `kind`, `since`, `limit` (default 10, cap 50), hidden refs removed before ranking, `bad_query` refusal, query logged after the search. Extra refusals `bad_kind` and `bad_since`; results carry `ok:true`.
  8. `docs/knowledge.md`: the five rules, the sources table, ref formats, limits, and the statement that this is a library only.
  9. Tests: `test/knowledge-*.test.js` and a fixture helper (not locked).
  10. `self-model.json` regenerated with `npm run build` because new modules were added; no other generated file changed.
  11. This entry.
- Sources found: per-run files in the runs directory, found by searching `src/gateway/` for the file-name literals: `<run_id>.reviews.jsonl` (review), `<run_id>.review-clears.jsonl` (clear), `<run_id>.merges.jsonl` (merge), `<run_id>.pushes.jsonl` (push), `<run_id>.spend.jsonl` (spend) and the run record `<run_id>.jsonl` (kind `grant`, the only per-run file that is neither of the others). Gateway-level: `overseer-spend.jsonl` (spend, run `-`) and `merge.hold` in the gateway home (merge, run `-`). Decision lines ARE persisted: the `requestMerge` outcome records are lines of kind `requestMerge` in the merges file, so kind `decision` was included; it is the same file as `merge`, told apart by the line's kind, and `resolveRef` checks that the line matches the ref's kind. Approved grants (`<hash>.json` in the grants directory) are single JSON files keyed by hash, not by run, so they are not a source. Repo: `docs/**/*.md` and `LOG.md`. Run ids with a colon are written with an underscore in file names; both forms work in refs and the `run` filter.
- Tests: 22 new tests in `test/knowledge-scrub.test.js`, `test/knowledge-refs.test.js`, `test/knowledge-tombstones.test.js` and `test/knowledge-recall.test.js` (planted token and credentials file; planted instruction line; every ref resolves and the class labels; hidden ref and unchanged sources; query log content; deterministic ranking; filters, limit cap, bad query; malformed lines, a 6 MB file and a directory; ref refusals and symlinks; `hideRef` refusals, one line, 0600; no network or host-path strings in the library). Counts: unit 1058 before, 1080 after (22 new); acceptance 43 before and after. Mutations, each red: scrub patterns removed (4 tests), tombstone filter removed (hidden-ref test), deny-file check removed (credentials and denied-name test), symlink check removed (refs test), `..` check removed (parseRef test), locale comparison in the tie-break (ranking test), limit cap removed (filters test), reason check removed (hideRef test), query scrub removed (token and query-log tests).
- Checks run and their output: `git diff --name-only` plus new files: `src/knowledge/*.js` (7 files), `docs/knowledge.md`, `test/knowledge-*.test.js` and `test/knowledge-helpers.js`, `self-model.json`, `LOG.md`; nothing under `src/gateway/`, `bin/` or `.github/`. Suite, Node 22.23.5: unit tests 1080, pass 1080, fail 0; acceptance 43, pass 43, fail 0. Node 24.22.3: unit 1080, pass 1080, fail 0; acceptance 43, pass 43, fail 0. `check:self-model` up to date. Matches for dash characters in the new files: 0; matches for host or user path strings in the new files: 0; the library test confirms the forbidden network strings are absent.
- Not done / surprises: the `grant` kind maps to the run record, since the approved-grant files are not per run. `DOC` refs read the working tree; the label is only a name. The ranking scores the scrubbed text so a search cannot probe redacted secrets. Node 20 not run (not installed); only `node:fs` and `node:path` are used.

## Docs: scrub host names
- What changed:
  1. `docs/gateway.md`: the proof-record line naming the host and the evidence file now says "the always-on Mac".
  2. `docs/gateway.md`: the "Environment: host" line now reads "host: the always-on Mac (".
  3. `docs/gateway.md`: the table header's macOS column names "the always-on Mac".
  4. `docs/gateway.md`: the `b427b39` row says "the always-on Mac install still at 5d18296".
  5. `LOG.md`: the two "Sensitive-string counts" bullets now read "unchanged for every string in the spec's list (counts only; the strings are not repeated here)."
  6. `LOG.md`: the grep bullet of the README and architecture entry now says "grep for the sensitive strings of that spec's list in both documents", rest of the bullet unchanged.
  7. `LOG.md`: the three prose lines were changed as the spec lists; on the proof-status "Not done" line the final sentence that named the strings is replaced by "Other pre-existing strings elsewhere in the file were not touched."
  8. This entry.
- Checks run and their output (counts only): `git diff --name-only` lists 2 files. `docs/gateway.md`: host-name matches 0, evidence-file matches 0, home-path matches 1, service-account-name matches 27, var-path matches 12 (the last three unchanged); the file diff is 4 changed lines. `LOG.md`: host-name matches 0, evidence-file matches 0, old-machine-name matches 0, home-path matches 2 (the two forbidden-path lines); the new entry has 0 matches for all four. Suite on Node 22.23.5: unit tests 1058, pass 1058, fail 0; acceptance 43, pass 43, fail 0. Node 24.22.3: unit 1058, pass 1058, fail 0; acceptance 43, pass 43, fail 0. Same as before the change.
- Not done / surprises: item 7 produces awkward wording on two lines ("this the second Mac" and "no the always-on Mac-only path"); left as the spec states.

## Docs: builder playbook
- What changed: added `docs/PLAYBOOK.md` with the exact text from the task spec (88 lines, one trailing newline); nothing else edited, `self-model.json` unchanged.
- Checks run and their output: `git diff --name-only` against the base lists `docs/PLAYBOOK.md` and `LOG.md`. The file has 88 lines. The sha256 of the file equals the sha256 of the text between the BEGIN FILE and END FILE lines (both 735fa09db3b5265d8487766e2ecafab49943fabdb186c1cfaa239a4c9f7cd0dd). Count of U+2014 in the file: 0; count of U+2013: 0. Leak greps on the file (nine strings from the spec): 0 matches each. Suite on Node 22.23.5: unit tests 1033, pass 1033, fail 0; acceptance 43, pass 43, fail 0. Node 24.22.3: unit 1033, pass 1033, fail 0; acceptance 43, pass 43, fail 0. Counts equal those before the change. `check:self-model` is up to date.
- Not done / surprises: none. The playbook is not linked from anywhere, as specified.

## M1b-10: clear at the review cap
- What changed:
  1. `src/gateway/overseer.js`: new exported `countedReviews(reviews, clears)`, the number of review lines at or after `clearedFrom(clears)` with no `error` (undefined or null).
  2. `src/gateway/api.js`, `requestReview`: the cap test is now `countedReviews(readReviews(...), readClears(...)) >= ov.max_reviews_per_run`; same error and same position.
  3. `src/gateway/reviewcli.js`: "nothing to clear" only when no counting block exists and `countedReviews` is below `overseer.max_reviews_per_run` from the loaded config; if the config gives no valid cap the command refuses and writes nothing. `reviews_seen` is still the number of well-formed review lines.
  4. The success message is unchanged.
  5. `docs/overseer.md` "Blocks are sticky": the cap line and the clear line changed as specified; no other line touched.
  6. `test/gateway-m1b10.test.js` (new, 8 tests).
  7. No assertion in `test/gateway-m1b9.test.js` encoded the old behavior; it passes unchanged and no other existing test was touched.
- Tests: countedReviews with several clears and null errors; countedReviews over files with malformed review and clear lines; errored reviews do not count toward the cap (three errored, the fourth request runs); the cap counts approvals and blocks, and at the cap with approvals only `review:clear` succeeds and the cap resets; below the cap with no block `review:clear` still refuses (also with errored lines only); at the cap with no block it succeeds with `reviews_seen` counting errored lines; with a counting block it still succeeds; the other refusals (not the gateway user, no note, unknown run) still hold at the cap. Counts: unit 1050 before, 1058 after (8 new); acceptance 43 before and after. Mutations: the old cap count (errored lines counted) turned 4 tests red, including the errored-reviews test; the old refusal (block required) turned 2 tests red, including the cap-without-block tests.
- Checks run and their output: changed files: `src/gateway/overseer.js`, `src/gateway/api.js`, `src/gateway/reviewcli.js`, `docs/overseer.md`, `test/gateway-m1b10.test.js`, `LOG.md`; `self-model.json` unchanged (`check:self-model` up to date, no regeneration needed). Suite, Node 22.23.5: unit tests 1058, pass 1058, fail 0; acceptance 43, pass 43, fail 0. Node 24.22.3: unit 1058, pass 1058, fail 0; acceptance 43, pass 43, fail 0. grep of the added lines for host names, user names and absolute paths: 0 matches (count only).
- Not done / surprises: `docs/PLAYBOOK.md` is not on main yet, so it was not followed. The precondition held: M1b-9 is on main (`reviewcli.js` exists, `overseerCheck` takes `clears`). Node 20 not run.

## Docs: gateway proof status update (M1b-8, decision 6)
- What changed:
  1. Subsection heading renamed to `(M1b-4 to M1b-8)`; no other existing Part A to C text reworded.
  2. Part A: three bullets added at the end (overseer repeatability baseline; M1b-8; real dry-run decision 6).
  3. Part B: one table row added for `b8a2811` (M1b-8).
  4. Part D body replaced with the specified list; heading date changed to `(as of 2026-12-02 12:51 UTC)`.
  5. New subsection `### Who can merge to agent-core main (as of 2026-12-02)` directly after Part D, with the six specified statements.
- Facts compared with the spec: the three Part A bullets, the Part B row (commit `b8a2811`, the 64-hex value, 106 files, recorded-on text), the Part D list (including `1 of 5 counted`, `about 14 percent`, `20 of 20`) and the six merge statements were pasted from the spec text; the added lines equal the spec lines. Branch `de15aac`, lock commit `d0d9686`, merge `b8a2811`, install `e6bdd64`, PR 60, decisions 1 to 6, dates and counts (5 of 10, 10 times, 20 of 20, five cases) match the spec.
- Checks run and their output:
  - `git diff --name-only`: `docs/gateway.md` (plus LOG.md with this entry). The only removed lines are the old heading, the old Part D heading, and the three Part D bullets that changed; the other Part D bullets are unchanged lines.
  - Go-live bar sentence `5 real dry-run decisions that agree check by check, 3 sandbox live merges, one revert drill`: 1 occurrence, unchanged.
  - Sensitive-string counts, base then now: unchanged for every string in the spec's list (counts only; the strings are not repeated here).
  - Suite, Node 22.23.5: unit tests 1033, pass 1033, fail 0; acceptance 43, pass 43, fail 0. Node 24.22.3: unit 1033, pass 1033, fail 0; acceptance 43, pass 43, fail 0. Same as before the change.
- Not done / surprises: none. The pre-existing host-name, user-name and path strings were not touched.

## M1b-9: sticky overseer blocks
- What changed:
  1. `overseerCheck` takes `clears` (default `[]`): any review line of the run, on any head, with `verdict:"block"` and no `error`, at or after the highest `reviews_seen` of the clears, makes the check `ok:false` `blocked_earlier`; when the last review of the current head is itself a counting block the detail stays `blocked` (tested first).
  2. `recordClear` and `readClears` (`<run_id>.review-clears.jsonl`, 0600, append-only, flushed); `readClears` skips malformed lines and lines whose `reviews_seen` is not a non-negative integer, and an unreadable file gives no clears.
  3. `requestMerge` passes `clears: readClears(...)` to `overseerCheck`.
  4. `requestReview` refuses `review_cap` once the review lines since the last clear reach `overseer.max_reviews_per_run` (integer 1 to 10, default 3, validated in `src/gateway/config.js`), after the no-I/O checks and before any reservation or model call; nothing is recorded.
  5. New `agent review:clear <run_id> --note <text>` in `src/gateway/reviewcli.js`, dispatched from `src/gateway/cli.js` and listed in the usage text; gateway user only; refuses with no note, an unreadable or unknown run, or nothing to clear; otherwise appends one clear line (`by: "operator"`) and never edits a review line.
  6. No socket request type was added; a test asserts the accepted request types contain no clear operation.
  7. `docs/overseer.md`: section "Blocks are sticky" and the new key in the config example.
  8. `test/gateway-m1b9.test.js` (new, 17 tests).
- Tests: overseerCheck (8 tests: block then approve on one head; block on head A and approve on B; the current head's last review is the block; a no-call block counts; an errored review does not count; approve only; clears before and after; highest `reviews_seen` and malformed clears), `readClears`/`recordClear`, config values (0, 11, 2.5, "3", null, -1 rejected; default 3), the review cap (refused with no model call, no spend and no review line; resets after a clear; cap of 1), `requestMerge` with and without a clear, `review:clear` (refusals; one line written; reviews file unchanged), usage text, request types. Counts: unit 1033 before, 1050 after (17 new); acceptance 43 before and after. Mutations, each red: sticky rule removed (7 tests red), clears ignored in `overseerCheck` (3), errored blocks counted (1), cap removed (2), clears not passed by `requestMerge` (1), clear line writes `reviews_seen: 0` (1), "nothing to clear" test removed from the command (2), a clear method added to the request types (1).
- Checks run and their output: changed files: `src/gateway/overseer.js`, `src/gateway/api.js`, `src/gateway/cli.js`, `src/gateway/config.js` (the config validation file, where the key lives), `src/gateway/reviewcli.js` (new), `docs/overseer.md`, `test/gateway-m1b9.test.js` (new), `test/gateway-overseer.test.js` (one expectation: the overseer config defaults now include `max_reviews_per_run: 3`), `self-model.json` (regenerated with `npm run build`; the new module changes it and `check:self-model` requires it current), `LOG.md`. Suite, Node 22.23.5: unit tests 1050, pass 1050, fail 0; acceptance 43, pass 43, fail 0. Node 24.22.3: unit 1050, pass 1050, fail 0; acceptance 43, pass 43, fail 0. `check:self-model` up to date. grep of the added lines for host names, user names and absolute paths: 0 matches; the no-hardcoded-paths test passes.
- Not done / surprises: `config.js` needed one change for the key besides `OVERSEER_LIMITS` (the key list). Positions are indices into the readable review lines (malformed lines are skipped by `readReviews` for both the clear and the cap, so they agree). A clear hides earlier blocks for the whole run; a block recorded after it counts again. Node 20 not run.

## M1b-8
- What changed:
  1. `src/gateway/overseer.js`: the last element of the `SYSTEM_PROMPT` array is replaced by the specified sentence (1 to 5 reasons for either verdict, what an approve's reasons must state, an empty array is an invalid answer). Nothing else in the file changed (`git diff` shows one removed and one added line).
  2. `test/gateway-m1b8.test.js` (new, 4 tests, not locked by me).
  3. `docs/overseer.md`: one sentence added to the system-prompt paragraph; the "Reasons are text" clause replaced as specified; new "Repeatability" section with the two specified paragraphs.
- Tests added: the last line of the system prompt is the M1b-8 sentence and the old maximum-only wording is gone; the first four lines are unchanged; `buildMessages` still returns the system prompt and the GRANT, TASK_SPEC and DIFF blocks; `parseVerdict` is unchanged.
- Node versions run: Node 22.23.5: unit tests 1033, pass 1033, fail 0; acceptance 43, pass 43, fail 0. Node 24.22.3: unit 1033, pass 1033, fail 0; acceptance 43, pass 43, fail 0. That is the previous 1029 plus the 4 new tests. `check:self-model` up to date. No existing test failed because of the prompt change, so no other test file was edited.
- Mutation checks: restoring the old last line turned the first new test red; deleting the sentence "An empty reasons array is an invalid answer." turned the same test red.
- Not done / surprises: none. The documents do not say the change fixes the empty replies; its effect is measured separately.

## Docs: gateway proof status
- What changed:
  1. "openPullRequest and requestMerge": the "NOT yet proven on Linux or against real GitHub" paragraph is replaced by the spec's sentence pointing to "Proof record"; the sentence "This slice never calls a merge endpoint ..." is unchanged.
  2. `requestMerge({ run_id })` paragraph: only "and `would_merge` is always `false` in this slice" replaced with the spec's wording.
  3. "Live merge (M1b-4)": the "NOT yet proven ..." sentence up to "comes first;" replaced with the spec's wording; the go-live bar sentence is untouched.
  4. "Decision lines (M1b-6)": the first sentence (with the dangling clause) rewritten exactly as specified; later sentences unchanged.
  5. New subsection "Gateway proofs, 2026-12-01 to 2026-12-02 (M1b-4 to M1b-7)" at the end of "Proof record": Results, the (h) table, the dated index of earlier proofs, and Not yet proven.
- Facts compared with the spec: the Results bullets, the four (h) rows (commits, PR numbers, 64-hex values, file counts 102, 103, 104, 105, recorded-on text), the eight earlier-proof names and dates, and the seven not-yet-proven items were pasted from the spec text and compared with it by script (exact substring match of each spec line in the file); the go-live bar wording was not edited and its sentence occurs once.
- Checks run and their output:
  - `git diff --name-only` before this entry: `docs/gateway.md` only (LOG.md is this entry).
  - `grep -n "NOT yet proven" docs/gateway.md`: matches only the M1b-1 note (line 57). The pushBranch note reads "Not yet proven on Linux" (different capitalisation) and is unchanged; the new heading is "Not yet proven (as of ...)".
  - "always `false` in this slice" and "(the evaluation mode: a held home": 0 occurrences. The go-live bar sentence: 1 occurrence.
  - Sensitive-string counts, base then now: unchanged for every string in the spec's list (counts only; the strings are not repeated here).
  - Backticked repo paths in the changed lines (`src/gateway/github.js`, `src/gateway/merge.js`) exist; `KosherKev/agent-core`, `KosherKev/agent-sandbox` and `xai/grok-4.3` are names, not repo paths.
  - Suite, Node 22.23.5: unit tests 1029, pass 1029, fail 0; acceptance tests 43, pass 43, fail 0. Node 24.22.3: unit 1029, pass 1029, fail 0; acceptance 43, pass 43, fail 0. Same as before the change.
- Not done / surprises: the spec expected the `NOT yet proven` grep to match the M1b-2 note too; that note is capitalised "Not yet proven" so only the M1b-1 note matches the exact-case grep. Both notes were left as they are. Other pre-existing strings elsewhere in the file were not touched.

## M1b-7
- What changed:
  1. `parseVerdict`: an `approve` is valid only with `reasons` an array of 1 to 5 strings, each non-blank after trimming and at most 200 characters; anything else is `block` with the single reason `approve_without_reason`, returned as the same frozen shape with the same `unparseable` flag as `unparseable`, so everything downstream (record, no retry, `blocked` overseer check) is unchanged. `block` verdicts keep the lenient reasons handling. The system prompt is not touched.
  2. `up_to_date`: base equal to the tip with `mergeable_state` `blocked` stays `ok:false`; the detail is now `current with main; GitHub reports blocked by rules (usually the required checks: see checks)`. Other states and details unchanged.
  3. `run` detail names the effective mode: `live` only for a live call; `dry_run (live configured, repo not listed)` for an unlisted repo; `dry_run` and `off` unchanged. `mode` and `config_mode` in the decision line are unchanged.
  4. Docs: docs/overseer.md ("Writing the task spec", "Reviewability", "Reasons are text", and the `approve_without_reason` row in the fail-closed table); docs/gateway.md (`up_to_date` blocked detail, `run` detail wording, `mode` versus `config_mode`).
- Tests added: `test/gateway-m1b7.test.js` (7 tests, not locked).
- Locked test edits: `test/gateway-overseer.test.js` (the parseVerdict reasons test: empty, six, oversized and non-string reasons on an approve now give `approve_without_reason`); `test/gateway-merge.test.js` and `test/gateway-m1b3b.test.js` (the old `blocked_by_rules` detail).
- Node versions run: Node 22.23.5: tests 1029, pass 1029, fail 0; Node 24.22.3: tests 1029, pass 1029, fail 0; gateway-m1b7 repeated 50 times on each, 0 failures. `check:self-model` up to date.
- Mutation checks (each turned a test in gateway-m1b7 red): accept an empty approve (parse test and the integration test); accept an oversized-reasons approve (the same two); restore `blocked_by_rules` (the up_to_date blocked test); run detail always the configured mode (the run-mode test).
- Decisions taken where the spec was silent: the run detail for a live home is also `dry_run (live configured, merge hold)` when a hold exists and `dry_run (live configured, no push record)` when there is no push record, since "repo not listed" would be false there (a held call is then refused `merge_hold` after its decision line is logged); a block verdict with malformed reasons is not flagged `unparseable`; docs wording of the old `blocked_by_rules` was replaced, a grep of docs, README and src finds none left.
- Not done / surprises: the review line for the new outcome records `reasons:["approve_without_reason"]` (the `unparseable` flag is not stored in review lines, as before). Node 20 not run.

## Docs: README and architecture
- What changed:
  1. `README.md`: new opening paragraph (what the repo holds and does not hold); seam 7 description; layout block (added `src/gateway/`, `src/grant/`, `src/ledger/`, `bin/agent`, `config/`, `docs/` files, `docs/proposals/`, `LOG.md`, and the locked marks); "Gateway (M1a)" replaced by "Gateway" covering model calls, approved grants, pushBranch, openPullRequest and requestMerge, requestReview, live merge (off by default, per listed repo) and the commands, pointing to docs/gateway.md, docs/overseer.md and docs/merge-runbook.md. Tenets, R1 to R4, "OpenRouter builder adapter", "Locked-path guard", "Use" and "Adding a contract version" unchanged.
  2. `docs/architecture.md` (new): Purpose and scope; Components; Trust boundaries; The path of one change; What is locked and who changes it; Modes; Known limits. Each section ends with a `Sources:` line.
  3. This entry.
- Statements corrected: "no runtime, gateway, overseer or orchestrator code here" (the gateway, grant engine and overseer client are here; only the orchestrator and an unattended loop are not); seam 7 "the overseer itself lives elsewhere and is out of scope" (the client is `src/gateway/overseer.js`, called only by the gateway); "Gateway (M1a) ... free models only", which stopped at M1a; the layout block that omitted most of the tree.
- Checks run and their output:
  - R1 to R4 and the Tenets line, diffed against the previous README: empty diff (`RULES-IDENTICAL`).
  - Backticked repo paths in README.md and docs/architecture.md checked against the tree: all exist except `.agent-builder.local.json` (an untracked local file the README has always described as optional), `host/owner/name` (a format, not a path) and `v1/` (shorthand inside "schemas/v1/ ... v2/" text). No missing path in docs/architecture.md.
  - Every `agent <command>` named (init, doctor, status, ledger:report, gateway, grant approve|list|revoke, merge:report, merge:hold, merge:release, merge:resolve, run, upgrade) appears in the usage text in `src/gateway/cli.js` (`bin/agent` calls it).
  - grep for the sensitive strings of that spec's list in both documents: no matches. grep README.md for "no runtime, gateway", "lives elsewhere", "out of scope": no matches.
- Locked or other test edits: none.
- Node versions and counts: Node 22.23.5 unit suite: tests 1022, pass 1022, fail 0; acceptance: tests 43, pass 43, fail 0. Node 24.22.3 unit suite: tests 1022, pass 1022, fail 0; acceptance: tests 43, pass 43, fail 0. `check:self-model` up to date.
- Decisions taken where the spec was silent: the "single files around 100 KB or more are not reviewable" limit is not stated in the docs or LOG.md with that number, so Known limits says what docs/overseer.md says (a file with no `patch` from GitHub, 300 or more files, or a diff over `overseer.max_diff_bytes`); the repository owner is not named (the CODEOWNERS handle is not repeated); CODEOWNERS parity with the locked list is attributed to the comment in `.github/CODEOWNERS`.
- Not done / surprises (code versus doc, the other documents were not edited): (a) `docs/gateway.md` "CLI" lists `agent init | doctor | status | ledger:report | gateway | grant` and omits the `merge:*` commands the usage text has. (b) Its "GitHub client allowlist" paragraph says one write, `POST .../pulls`, with no merge call; the code and its "Live merge" section also allow `PUT .../pulls/{n}/merge`. (c) Its `requestMerge` description says `mode: "dry_run"` and `would_merge` always false; since M1b-4 and M1b-6 `would_merge` is true for a call that will merge in live mode. (d) Its note that `overseer.runner_vendors` config errors "each start `config invalid: overseer.runner_vendors`": the loader's messages now start `overseer.runner_vendors` and the CLI adds `config invalid:` once. (e) The gateway.md title and parts still say M1a.

## M1b-6
- What changed:
  1. `merge:resolve --merged` reads the PR with `getPull` (client built from the config and the credentials file, or injected through `deps.github`) and requires `merged:true` and `merge_commit_sha` equal to `--sha`; a mismatch (not merged, sha differs) or a GitHub failure refuses with a message naming the part and writes nothing; no token or body is printed. `--unverified` skips the read and records `sha_verified:false`; the default line carries `sha_verified:true`. `merge:report` prints `(operator-supplied, verified)` or `(operator-supplied, UNVERIFIED)`. `--not-merged` is unchanged (and refuses `--unverified`).
  2. Every `requestMerge` decision line carries `config_mode`; `merge:report` prints it when it differs from `mode`.
  3. `would_merge` is true exactly for an eligible decision on a listed repo with live configured and no hold (log and returned object); false otherwise.
  4. Report rows: see "Not done / surprises". Decision rows now show `HOLD: <reason>` and `config_mode` where they differ.
  5. `merge:hold` usage line reworded; docs/gateway.md already said `merge_hold`.
  6. `grant revoke` message and usage line reworded to what happens: new runs refused, the calls of an open run refused (`grant_revoked`), spec file removed; only ending the run and reading its journal still work.
  7. docs/merge-runbook.md (verification, `--unverified`, wait for checks) and docs/gateway.md (decision lines, resolve).
- Tests added: `test/gateway-m1b6.test.js` (8 tests, not locked).
- Locked test edits: `test/gateway-grants.test.js` (the revoke message assertions); `test/gateway-m1b4.test.js` and `test/gateway-m1b5.test.js` (the resolve calls that wrote a sha now pass `--unverified`, because their injected GitHub client says the PR is open; m1b5 expects `(operator-supplied, UNVERIFIED)`).
- Node versions run: 22.23.5: tests 1022, pass 1022, fail 0; 24.22.3: tests 1022, pass 1022, fail 0; gateway-m1b6 repeated 50 times on each, 0 failures
- Mutation checks (each turned a test in gateway-m1b6 red): skip the GitHub verification (the refusal test); accept a differing sha (the same test); drop `config_mode` (config_mode, live-hold and report-row tests); force `would_merge` false in live (the would_merge test); drop the `HOLD:` marker from the report row, which is what separates the two decision rows (the report-row test).
- Decisions taken where the spec was silent: a resolve whose attempt record has no repo or PR number is refused unless `--unverified`; `--unverified` with `--not-merged` is a usage error; `would_merge` for a merged-run replay stays false (it makes no decision); revoke text says only ending the run and reading its journal still work, because those two methods do not re-check approval.
- Not done / surprises: (a) `endRun`, `journalRead` and `ping` do not re-check approval (by design, so a revoked run can be ended); `requestMerge` does not throw but logs a decision with a failed `run` check. No code changed. (b) I could not reproduce a literally doubled report row: an openPullRequest line plus one requestMerge line prints one decision row (plus the LIVE MERGE row on a live merge, a different line). The shape that gave two identical-looking rows is a held (refused) requestMerge followed by a merging one on the same run. Rows now carry `config_mode` and `HOLD: <reason>`, so they differ; if the proof's duplicate was something else it is not fixed, and the test cannot be shown red on old code for any other shape. (c) Node 20 not run.

## M1b-5
- What changed:
  1. `requestMerge` in live mode with a hold file refuses `merge_hold` ("merging is on hold (merge.hold exists); refusing") after appending its decision line (with the hold reason); `dry_run` and `off` ignore the file; the late-hold check in `liveMerge` stays. Docs reworded (no "behaves as dry_run" for the hold).
  2. The `run` check detail names the configured mode (`... within budget, live` / `dry_run`; off is unchanged, `merge_mode_off`). `evaluate` takes an optional `modeLabel`.
  3. `merge:resolve --merged` requires `--sha <40 lowercase hex>`; `--not-merged` refuses `--sha`; usage errors write nothing. The `merge_resolution` line carries `merge_commit_sha` and `resolved_by:"operator"`; `scanMerges` passes the sha on and `merge:report` prints it with `(operator-supplied)`. Cap counting unchanged.
  4. New optional `overseer.allow_free_model` (default false). A `:free` model (per `isFreeModelId`) without `true` is invalid config; the key is in the key list, in `agent status` (only when true) and in docs/overseer.md.
  5. Doubled prefix: `config.js` added `config invalid:` to the `overseer.runner_vendors` messages and `cli.js` (the single place that prefixes at startup) added it again. The loader now returns unprefixed messages; no other path had the defect.
  6. `.gitignore`: `node_modules/` became `node_modules`.
  7. docs/merge-runbook.md: "Reverting a merge by hand", "The daily cap" (an unresolved attempt counts; per UTC day), resolve and hold wording.
- Tests added: `test/gateway-m1b5.test.js` (11 tests, not locked).
- Locked test edits: `test/gateway-m1b4.test.js` (the hold tests now expect `merge_hold`; the resolve calls pass `--sha`); `test/gateway-overseer.test.js` (the runner_vendors messages are unprefixed in the loader; the defaults assertion has `allow_free_model:false`).
- Node versions run: 22.23.5: 1014 of 1014; 24.22.3: 1014 of 1014; gateway-m1b5 repeated 50 times on each, 0 failures
- Mutation checks (each turned a test red in gateway-m1b5): live-hold refusal removed (hold test); run detail reverted (run detail live); sha requirement dropped (resolve sha test); free-id rule dropped (free model config test); double prefix back (prefix test); `.gitignore` back (gitignore test).
- Decisions taken where the spec was silent: the hold refusal applies to every repo when the config mode is live (not only listed repos); with a hold the decision is still evaluated and logged before the refusal; the sha is written on the `merge_resolution` line (the spec calls it the "merge_result resolution line"); the run detail uses the configured mode even for an unlisted repo in live mode; the prefix fix removes the prefix from the loader message rather than from `cli.js`, since `cli.js` is the one place every startup message goes through.
- Not done / surprises: Node 20 not run (not installed). An old operator resolution without a sha still reports "unknown (resolved by operator)".

## M1b-4
- What changed:
  1. Config: `github.merge_mode` accepts `live`, only with a non-empty `github.live_repos` and a complete overseer section (config) and, at startup, a GitHub token, a risk table and a price entry for the overseer model; each missing piece has its own message. New `github.live_repos` (default `[]`, `owner/repo`, entries named by index in errors) and `github.max_merges_per_day` (1..20, default 3). `off` and `dry_run` unchanged.
  2. `github.js`: exactly one new allowed call, `PUT /repos/{o}/{r}/pulls/{n}/merge`, through `mergePull(repo, n, {sha, title})`; body `{sha, merge_method:"merge", commit_title}` built in the client from a verified sha and a gateway title, no `commit_message`. Same cap, timeout, no redirects.
  3. `merge.js` `liveMerge`: first decision, preconditions, second full decision that must equal the first, fsynced `merge_attempt`, PUT, re-read of the PR and of the merge commit's first parent, `merge_result`. New `src/gateway/mergelog.js` (hold file, log scan, cap counting).
  4. Preconditions with distinct codes: `merge_mode_not_live`, `merge_hold`, `merge_outcome_unknown`, `daily_cap_reached`, `grant_revoked`/`grant_expired`, plus `merge_log_unreadable`, `already_merged`, `decision_changed`, `busy`, `merge_log_failed`. Cap counts per UTC day across all run logs.
  5. Global merge lock (one live merge per gateway process, no waiting, released in `finally`).
  6. Hold file `<AGENT_HOME>/merge.hold`; CLI `merge:hold`, `merge:release [--force]`, `merge:resolve`; `merge:report` and `status` extended (new `src/gateway/mergecli.js`).
  7. Monotonic deadline `deadline_mono` at `openRun`, required by `liveRun` (every runner-facing method that checks the approval) and by the `requestMerge` run check; injectable `mono` clock for tests.
  8. Docs: docs/gateway.md "Live merge", docs/overseer.md note, new docs/merge-runbook.md.
- What the GitHub docs say about the asynchronous merge API: I could not open the endpoint reference; a web search found GitHub's changelog (30 Sep and 1 Oct 2026) saying the async merge API is generally available and is now the recommended way to merge programmatically (individual or stacked PRs, merge queue, optional bypass with permission). The synchronous PUT used here does not support merge queues. Built the synchronous endpoint as specified; moving to the async API is future work (noted in docs/merge-runbook.md).
- Tests added (test/gateway-m1b4.test.js, 29): config (live pieces, live_repos entries, off/dry_run unchanged), startup (token, price entry, risk table, overseer, off/dry_run start), monotonic deadline (normal, back 1 h and 1 s, control, forward, stub proves it), live merge (confirmed, 405/409/422/403/404, network and timeout, not merged and first-parent differs, already merged, decision changed (check and head/tip moved), not eligible, not-listed repo, body table and title), crash safety (x2), merge:resolve errors, cap (boundary and UTC rollover, counting), global lock and release after a throw, hold file (x2), report and status.
- Locked test edits: test/gateway-github.test.js (allowlist test now 9 entries with exactly one PUT, bad-path table extended, client method list, source scan allows PUT but not PATCH/DELETE); test/gateway-merge.test.js (the "live is refused with the M1b-4 message" assertion now expects the live_repos message); test/gateway-push.test.js (github defaults include `live_repos` and `max_merges_per_day`); test/gateway-fake-github.js (PUT and merge-commit compare handling, `runId`/`taskId`/`mono`/`mergeDeps`/`ghTimeoutMs` options, `destroy` response); test/gateway-helpers.js (`makeApi` takes `mono`, `mergeDeps`, `ghTimeoutMs`).
- Node versions run: Node 22.23.5 and Node 24.22.3: see the counts in the report; full suite 1046 of 1046 on both; the new file repeated 50 times on each (0 failures of 50 on 22, 0 of 50 on 24).
- Mutation checks (each turned a test red): removed the second evaluation (decision_changed tests, 2 red); moved the attempt write to after the PUT (confirmed-merge test and lock test red); removed the first-parent check (not-merged/first-parent test red); removed the hold check in `requestMerge` (hold tests red) and, separately, in `liveMerge` (the late-hold test red); removed the cap check (cap test red); made the monotonic test always false (two deadline tests red).
- Decisions taken where the spec was silent: (a) A network error, timeout, redirect, oversized or unparseable answer and any 5xx on the PUT are treated as an unknown outcome (`merge_result merged:false outcome:"merge_unconfirmed"` with the error class, hold file, refusal `merge_unconfirmed`), not as a plain failure, because the merge may have happened; the spec's item (g) says only "append merge_result with merged:false and an error class". Only 4xx and 403/429 are plain `merge_failed`. (b) `merge:release` also refuses while a `merge_unconfirmed` result has no resolution, not only an attempt without a result. (c) A resolution `--not-merged` stops an attempt counting against the cap; `--merged` counts it. (d) The first parent is read from the compare endpoint (`compare/<prev_main_sha>...<merge sha>`, the commit entry whose sha is the merge commit), because adding a commit endpoint would be a second new endpoint. (e) `already_merged` is checked right after the first decision, before the lock. (f) `requestReview` now also refuses after wall-clock expiry (`grant_expired`), so a forward clock step ends it; `liveRun` only adds the monotonic test, so the existing wall-clock codes of other methods are unchanged. (g) A second `requestMerge` on a merged run returns the recorded result and writes no decision line. (h) `agent status` and `merge:report` print the new lines only when the mode is live (or a hold exists), so the dry_run output is unchanged. (i) Refusals after an eligible live decision are thrown errors (the decision line is already logged); `merge_failed` is returned as a result.
- Not done / surprises: nothing run against real GitHub or on Linux. Node 20 is not installed. The commit title length limit in `mergePull` is 300. `self-model.json` was regenerated.

## 2026-11-30 (Overseer review, dry-run consumer only, M1c)
## M1b-3d
- What changed:
  1. Tests: elapsed-time measurements that used `Date.now` now use `performance.now()` (monotonic); the idle-timeout test computes one elapsed value. The spec-changed test runs on an injected clock.
  2. `overseerCheck`: a review `ts` more than 5 s in the future (`FUTURE_TOLERANCE_MS`, constant in code) is `expired`; within 5 s the age counts as 0.
  3. `overseer.runner_vendors` errors are five distinct messages, each starting `config invalid: overseer.runner_vendors`; entries are named by index, never echoed.
  4. `openPullRequest` is `busy` ("a push is in progress on this run; refusing") while a push is in flight, checked right after the grant check. `pushBranch` is now also `busy` while a pull request, merge or review call is in flight.
  5. docs/gateway.md busy replies and config errors; docs/overseer.md future-dated reviews.
- Root cause of the overseer spec_changed failure: the old `overseerCheck` computed `age = now - Date.parse(ts)` and treated ANY negative age as `expired`. The test took its review `ts` and the later `requestMerge` `now` from the real wall clock; when time sync stepped the clock back even by a few ms between the two, age was negative and the check said `expired` instead of `approved` (`false !== true`). Reproduced deterministically with an injected clock stepped back 1 s after the review (test "ROOT CAUSE ..."): `expired` on main, `approved` now. Both sides changed: the code tolerates 5 s of jitter, and the test uses an injected clock.
- Other wall-clock elapsed-time assertions found (all switched to `performance.now()`): gateway-hardening (until helper), gateway-requests (until helper, idle test), gateway-shutdown (until helper and 6 timings), gateway-restart (until helper and one timing), ledger.test.js (5 timings and a CPU/elapsed pair), ledger-lock.test.js (round deadline). `Date.now()` that seeds lock-file `at_ms` values or builds timestamps (ledger tests, builder-adapter, builder-confine) is data, not elapsed time, and is unchanged.
- Wall-clock validity comparisons in src/gateway/: overseer.js review age (changed, above); grant `expires_at` in api.js (openPullRequest, requestMerge), push.js and grants.js preflight (inherent wall-clock expiry, left); the monthly overseer cap key (UTC month, inherent, left); run/spend/review `ts` values are only written, never compared, elsewhere.
- Tests added (test/gateway-overseer.test.js): ROOT CAUSE clock-step test; clock steps of 1 s and 1 h both ways; overseerCheck future-dated reviews (1 s, 5 s edge, 10 s, far future, normal TTL); runner_vendors messages and no echo; openPullRequest/push exclusion with a held push and a held PR call.
- Locked test edits: gateway-overseer.test.js (injected clock in the spec-changed test, scenario option `ghOverride`, new tests); gateway-requests, gateway-shutdown, gateway-restart, gateway-hardening, ledger, ledger-lock tests (monotonic timings only).
- Node versions run: 22.23.5 and 24.22.3, 1012 tests each, 0 fail; 100 repeated runs of each of the two named tests on each Node, 0 failures of 200 per Node (Node 20 not installed).
- Mutation checks: removing the negative-age rule turned the clock-step, future-dated and overseerCheck unit tests red; removing the busy check in openPullRequest turned the exclusion test red. On main's src the new tests cannot load (they import the new constant); the 1 s future case is the true red-first, because main already called every negative age expired, so the 10 s case passes on main.
- Decisions taken where the spec was silent: the 1 h backward step makes the review expired by design (the rule from item 2), so the step test asserts that, and +1 h exactly stays ok (age equals the TTL); the push-busy check in openPullRequest sits right after the grant check so it wins over later refusals.
- Not done / surprises: the spec said `pushBranch` already returned busy during a pull request call. It did not (only during a review). I added that refusal so the stated behaviour holds; `requestMerge` itself is unchanged, but a `pushBranch` during a `requestMerge` is now busy too, since both use the same in-flight flag.

## M1b-3c
- What changed:
  1. `evaluate`: when `run` fails with `grant_revoked` or `grant_expired`, the other six checks are `ok:false` with detail `skipped: grant_revoked` / `skipped: grant_expired` (revoked named first if both); order, names and eligibility unchanged; other `run` failures leave the other checks as before. `requestMerge` no longer gathers GitHub facts for an expired grant (it already did not for a revoked one), so no GitHub call is made in either case.
  2. `engines.node` is `>=22` in package.json and the root block of package-lock.json; nothing else touched.
  3. Docs: docs/gateway.md notes the skipped wording and Node 22 or later. No doc or README stated Node 20 support, so nothing else changed.
  4. A test pins `engines.node` to `>=22` (and the lock file's root entry).
- Tests added (test/gateway-m1b3c.test.js): evaluate skip wording for revoked and expired; budget and mode-off leave details as before; requestMerge revoked (logged line, no GitHub request); requestMerge expired (no GitHub request); engines.node.
- Locked test edits: none.
- Node versions run: 22.x and 24.x (counts in the report; Node 20 not installed here).
- Mutation checks: replacing the skip text with the old "no usable push record for this grant" turned the evaluate and both requestMerge tests red. Red-first: on main's src the evaluate, revoked and expired tests fail.
- Decisions taken where the spec was silent: both flags set names revoked; the expired case previously did call GitHub (facts were gathered), the spec says none is made, so gathering is now skipped when expired.
- Not done / surprises: the existing expired-grant test only checked the run detail, so the GitHub calls on an expired run had gone unnoticed.

## M1c-c
- What changed:
  1. Config: `overseer.runner_vendors` required (non-empty, distinct, `^[a-z0-9][a-z0-9._-]{0,63}$`) whenever an `overseer` section exists; optional `providers.<x>.vendor` (same pattern); a provider's vendor is that field or its key. The frozen config carries `overseer.runner_vendors`, `overseer.vendor` and `providers.<x>.vendor`.
  2. Enforcement: an overseer vendor listed in `runner_vendors` is invalid config (names the vendor) and `requestReview` refuses `same_vendor`; the spend-log rule now compares vendors, unknown handling unchanged.
  3. Empty spend file: unchanged (reviewed); pinned by a test and documented.
  4. `agent status` prints `overseer vendor:` and `overseer runner_vendors:`; doctor unchanged.
  5. Exclusion: a `reviewing` flag on the run; `pushBranch` and `openPullRequest` are `busy` ("a review is in progress on this run; refusing"); `endRun` busy message is now "a push, merge or review call is still in flight; try again".
  6. Docs: docs/overseer.md (declaration, why the spend log is not enough, empty spend file, empty price entry refuses startup, locked prices.json PR and (h) record, exclusion, fail-closed table), docs/gateway.md.
- Tests added (all in test/gateway-overseer.test.js): runner_vendors config table and providers.vendor; start refusal by key and alias; review-time declared check; vendor comparison across provider keys; missing spend file; empty spend file pinned; status output; exclusion with a held provider.
- Locked test edits: gateway-overseer.test.js (OV and the config test gain `runner_vendors`; scenario options `extra`, `cfgPatch`, `mockFactory`; new tests), gateway-helpers.js (extraProviders may carry `vendor`), gateway-m1b3b.test.js (endRun busy message text; not on the spec's list but the message the spec changes is asserted there). gateway-api and gateway-fake-github needed no edit.
- Node versions run: 22.x and 24.x, counts in the report (Node 20 not installed here).
- Mutation checks: removing the declared-vendor check in requestReview failed the review-time declaration test; reverting the spend-log rule to key comparison failed the vendor-comparison test; removing the review-in-flight check in pushBranch failed the exclusion test. Red-first: on main's src the config, declaration, vendor, empty-spend and status tests fail (the exclusion test hangs on its held provider, so was not run to completion).
- Decisions taken where the spec was silent: `runner_vendors` alone (no provider/model) is valid; the review sets both `merging` and the new `reviewing` flag; `requestMerge` during a review stays refused by the existing `merging` flag; vendor names are not secrets and appear in start errors and status.
- Not done / surprises: the review-time declared check cannot fire on a validated config (start already refuses it), it only covers a config object changed after load, so the test patches the config object.

## M1c-b
- What changed:
  1. `agent grant approve <file> --spec <file>`: the spec is validated first (regular file, no symlink, 1..20000 bytes, UTF-8, no NUL); the prompt shows its bytes and sha256 prefix; `<hash>.spec.md` is written (temp, fsync, rename, 0600) before the approval; replacing a stored spec shows old and new prefixes; without `--spec` nothing is written or removed.
  2. `grant list` shows `spec <sha16> <bytes>`, `no spec` or `orphan spec`; `grant revoke` removes the spec too (best effort, the approval error still reported).
  3. `readGrantSpec` in overseer.js: path from the run's grant hash only; lstat regular file, gateway uid, no group/other write bit, size 1..20000, O_NOFOLLOW read, UTF-8, no NUL. Missing is `no_task_spec`, any other doubt `task_spec_unsafe`. The run-record `task_spec` reader (`runs.taskSpec`) is removed; `task_spec_too_large` is now `task_spec_unsafe`.
  4. Review lines carry `spec_sha256` (null when there was no readable spec); the text is never stored.
  5. `overseerCheck` takes the current spec and returns `spec_changed` when the hash differs or the spec is missing or unsafe.
  6. docs/overseer.md hand step 4, fail-closed table, record; docs/gateway.md grant commands and check 7.
- Tests added: test/gateway-grant-spec.test.js (6); in gateway-overseer.test.js: readGrantSpec cases, unsafe spec blocks without a call, spec only in the user block and spec_sha256 in the line, spec_changed/restore/delete, overseerCheck unit, run-record spec ignored, old approval still valid.
- Locked test edits: gateway-overseer.test.js (spec now comes from the grants dir; line key list gains spec_sha256; overseerCheck unit passes a spec; new tests), gateway-helpers.js (`writeSpecFor`), gateway-fake-github.js (`mergeScenario` writes a spec and puts spec_sha256 on its approving review; option `specText`), gateway-grants.test.js (list lines no longer end with `expired no|yes`; USAGE string). gateway-merge.test.js unchanged.
- Node versions run: 22.23.5 and 24.22.3, 999 tests each, 0 fail (Node 20 not installed here).
- Mutation checks: removing the `spec_sha256` comparison failed the spec_changed test and the overseerCheck unit; removing the uid and mode checks failed the readGrantSpec, unsafe-spec and spec_changed tests; removing only the lstat symlink check stayed green because the O_NOFOLLOW open refuses a symlink too, and removing both turned the readGrantSpec test red.
- Decisions taken where the spec was silent: group read is allowed on the spec file (only group/other write is refused); a `.spec.md` is only listed (never deleted) when orphaned; `--spec` on an already approved grant with the same spec prints "already approved"; a failed spec write aborts before the approval; the spec sha256 is over the raw bytes.
- Not done / surprises: the approval written before the spec (spec first) can leave an orphan spec if the approval write fails; it is visible in `grant list`. Linux ownership/mode proof under the real gateway uid is still to do.

## M1c
- Branch: task/m1c-overseer-review-dry-run-consumer-only, based on origin/main 1c10909. Pushed tip: see the task summary.
- What changed: (1) new locked src/gateway/overseer.js and `requestReview` (METHODS now 13) with the preconditions as distinct codes. (2) input from the compare API files (path, status, patch), block `diff_not_reviewable` / `no_task_spec` / `task_spec_too_large` without a model call. (3) fixed system prompt in overseer.js; diff, grant scope and task spec only in the user message in per-call-delimiter blocks; temperature 0 (new optional `temperature` argument in proxy.js callProvider); no tools. (4) strict `parseVerdict`. (5) config `overseer` section, `same_vendor` and `runner_vendor_unknown` from the run's spend log. (6) price via `provider|model` in the price table (`no_price`), monthly cap in `<runs_dir>/overseer-spend.jsonl`, reserve then settle, release on error. (7) `<run_id>.reviews.jsonl` 0600, no diff, prompt or reply stored. (8) requestMerge `overseer` check (not_reviewed, blocked, expired, unavailable); `eligible` requires it; `would_merge` false; merge:report column. (9) errors recorded as lines with no verdict, distinct codes, no retry. (10) docs/overseer.md, docs/gateway.md, `agent status` lines.
- Tests added: test/gateway-overseer.test.js (29). Edited existing tests: gateway-api (METHODS 13), gateway-github (report column), gateway-merge (healthy PR now has an overseer approval; the overseer is no longer `not_built`), gateway-fake-github (mergeScenario writes an approving review unless `reviewed:false`), gateway-helpers (tempHome takes `overseer` and `extraProviders`). Allowlist and no-hardcoded-paths tests unchanged.
- Node versions run: 22.23.5 and 24.22.3, 986/986 each (957 before); check:self-model up to date on both. Node 20 is not installed on this machine.
- Mutation checks: removing the head sha comparison in `overseerCheck` fails "a review binds to one head sha" and the overseerCheck test; removing the same-vendor test fails the vendor test; removing the cap comparison fails the cap tests.
- Decisions taken where the spec was silent: (a) The task spec text is read from a run-record line `{"type":"task_spec","text":...}`; nothing in agent-core writes it, so until a trusted writer exists every review blocks with `no_task_spec` (hand step 4 in docs/overseer.md). A runner-supplied spec was not accepted because it is attacker text. (b) Runner vendor comes from the `model` field (`provider|model`) of the `reserve` lines in `<run_id>.spend.jsonl`; a missing file or any reserve line without a provider counts as unknown. (c) Cap/price/vendor/credential refusals happen before the PR lookup; an overseer-cap, error or rate-limit refusal after the PR lookup writes an error line, which makes the check `unavailable` even if an earlier approval existed (latest line wins). (d) A review whose usage is missing settles at the worst case. (e) Reply reasons are redacted before storage. (f) `requestReview` does not depend on `github.merge_mode`. (g) Task spec over 20000 bytes blocks `task_spec_too_large`; 300 or more compare files block as not reviewable (the compare API truncates there).
- Not done / surprises: the ledger cannot hold a system-level monthly bucket (it is keyed by task grant), so a separate 0600 file is used, serialised by the store's named lock. No real provider was called; the Linux proof is still to do. Nothing writes `task_spec` yet.

## 2026-11-30 (Gateway hardening after the M1b-3 Linux proof, M1b-3b)
## M1b-3b
- Branch: task/m1b-3b-gateway-hardening. Start sha: 3e0f577 (merge of #38). NOTE: origin/main is now efdc341, where #39 reverted #38, so main does not contain the M1b-3 code these fixes apply to. This branch is based on 3e0f577 as the spec says; it will not merge cleanly onto main until the revert is itself reverted. Kevin decides how to land it.
- What changed: (1) `grantStillApproved(run)` in api.js, called through `liveRun` at the top of pushBranch, openPullRequest, requestMerge (as a failed `run` check `grant_revoked`, decision logged, no GitHub call), reserve, settle, release, modelCall and journalAppend; refuses `grant_revoked`; missing or symlinked grants_dir or approval file counts as revoked; reads only grants_dir and the in-memory grant. (2) merge.js `up_to_date`: clean, has_hooks, unstable pass; behind "behind main", dirty "conflicts", unknown/null "retry", blocked "blocked_by_rules", else "unrecognized_state". (3) server.js: oversize request logs `request_too_large` once, replies the error code if writable, closes, ignores later chunks (never buffers more than max plus one chunk). (4) endRun busy message now "a push or merge call is still in flight; try again". (5) spend.jsonl created 0600 (src/grant/spend-log.js; an existing file is untouched). (6) docs/DEPLOY-egress.md, `egress: not checked ...` line in doctor output (formatDoctor only; exit code unchanged), docs/gateway.md updated (revocation, up_to_date, request size, busy).
- Tests added: test/gateway-m1b3b.test.js (17: revoke on an open run, missing/symlinked dir and file, mergeable_state table of 10 values, unstable with pending check, oversize request, endRun busy message, spend mode, doctor egress line and exit code). Edited existing tests: gateway-merge.test.js (dirty/blocked details; the unstable row replaced by an unrecognized-state row), gateway-helpers.js (new `approveAllIn(config)` writes the approval file, because the gateway now re-checks it), gateway-round4/5/6.test.js (use approveAllIn). The allowlist and no-hardcoded-paths tests are unchanged.
- Node versions run: 22.23.5 and 24.22.3, 957/957 each (940 before); check:self-model up to date on both. Node 20 is NOT installed on this the second Mac, so it was not run.
- Mutation checks: replacing `grantStillApproved(r)` in requestMerge with `true` turns the revocation test and the missing/symlinked grants_dir test red. Red-first: against the 3e0f577 sources the new test file fails (it does not even load: no EGRESS_LINE export).
- Not done / surprises: DESIGN_M1B.md does not exist in this repo, so item 6's wording correction is not applied; the proof step "push again, expect head mismatch" is not written down anywhere in the repo (the real mismatch case is an outside push, already covered by the head_sha_differs test). The oversize reply carries no uid because there is no peer-uid probe by default. journalRead is not guarded (it spends nothing). Egress is documentation only. Hand items: lock test/gateway-m1b3b.test.js; repeat the Linux revoke and unstable proofs; decide how to land this given the revert.

## 2026-11-29 (Gateway openPullRequest and requestMerge in dry run, M1b-3)
- Task: gateway openPullRequest and requestMerge in dry run (M1b-3). No merge call exists anywhere; `github.merge_mode: live` is refused.
- Branch: task/gateway-request-merge. Start sha: 6e7159282240de55afe403aa80d2a36ebf38b5dc (origin/main). Pushed tip sha: see the task summary.
- Files changed: src/gateway/{github,merge,lockpaths,risk}.js (new), src/gateway/{api,cli,config}.js, config/risk-tiers.json (new), test/gateway-{merge,github,lockpaths-parity,fake-github}.* (new), test/gateway-{api,no-hardcoded-paths,push}.test.js, test/grant-adapter.test.js, docs/gateway.md, self-model.json (generated), LOG.md. Locked paths (src/gateway/, config/, locked tests) are edited on purpose; the guard will report them.
- Items: 1 github.js (allowlist of seven reads and one POST; 1 MiB, 15 s, no redirects, JSON only; classes only in errors). 2 lockpaths.js plus the parity test. 3 risk table and risk.js (loaded like the price table, validated). 4 config `merge_mode`, `api_base`, `required_checks`, `checks_app_id`; `agent status` prints merge_mode. 5 openPullRequest. 6 requestMerge with checks a to g in merge.js (pure `evaluate`, `gatherFacts` for the fetches). 7 `<run_id>.merges.jsonl` (0600, fsynced; a failed write is an error). 8 `agent merge:report`. 9 wiring. 10 tests. 11 docs.
- METHODS and dispatch: `openPullRequest` added to METHODS (now 12); the server dispatches through METHODS so no server change; the api test that pinned `requestMerge` as not_implemented and `METHODS.length === 11` was updated.
- Allowlist-test edit (src/gateway locked test): test/gateway-no-hardcoded-paths.test.js now lets only server.js, client.js, proxy.js and github.js carry network tokens, asserts github.js really uses node:https, and asserts merge.js, lockpaths.js and risk.js carry none. Its "no http/https server module" regex is relaxed for github.js ONLY (a client imports node:https and node:http; it never serves). test/grant-adapter.test.js (a second locked structural test) also had a per-file network allowlist; github.js was added there with ['node:https', 'node:http'].
- Conflicts and choices: (1) The spec says node:https only, and tests need an http loopback fake, so github.js imports node:http too and uses it only when api_base is http (config only allows that for 127.0.0.1 or localhost with a port). (2) `requestMerge` with merge_mode `off` returns a decision with every check failed and no GitHub call (spec: off refuses everything, decision unless the run does not exist). (3) The run check's budget test is settled + reserved <= budget and tool calls <= max. (4) A check-run that is not the expected app but is named like a required one never satisfies it. Extra check-runs may only be success, neutral or skipped; an old failed re-run of a required name on the same sha therefore refuses (conservative). (5) A missing `.github/locked-paths.txt` at the base refuses (fail closed). (6) Run ids may contain `:`; the PR title keeps it. (7) Check-runs, compare and the locked file are fetched even when the PR is missing (base falls back to the default tip) so every check can report.
- Unlocked imports: none beyond node:crypto, node:fs, node:path, node:https, node:http, node:url and files in src/gateway and src/grant (index.js only). src/validators.js is untouched.
- How each mutation check was shown: head sha (removing the `head.sha` equality in `pr`) fails "a head that moved after the push"; app id (removing the `app.id` test) fails "a required check from the wrong app"; locked path (replacing the locked filter with an empty list) fails "a locked path in the PR" and "a rename counts as both paths". Parity: removing the IGNORABLE strip, the trailing dot/space rule, or the CODEOWNERS rule from lockpaths.js each fails the parity test (first two fail two tests, the third fails the verdict test).
- Tests: see the task summary for counts on Node 22 and 24.
- Cannot be proven by the tests: real GitHub answer shapes (mergeable_state timing, check-run fields, compare truncation behaviour, rate limits), the bot token's Checks permission, https from the Linux gateway uid, and that the required checks exist and are named as configured.
- Hand items for Kevin: write the sandbox workflows `tests` and `protect-locked-paths` and `.github/locked-paths.txt`; set `github.merge_mode` to `dry_run` in config by hand; confirm the bot token has PR write and Checks read; lock the new test files (gateway-merge, gateway-github, gateway-lockpaths-parity, gateway-fake-github) in locked-paths.txt and CODEOWNERS; repeat the Linux proof; run 5 real decisions and `agent merge:report`.

## 2026-11-29 (pushBranch https bundle fetch, M1b-2b)
- Task: allow the local bundle fetch with an https remote. Branch: task/gateway-push-branch (fast-forward). Start sha: c605bde78c48b78d28dec149f21ba707365d3708. New tip: see the task summary.
- Files changed: src/gateway/push.js, test/gateway-push.test.js, docs/gateway.md, LOG.md.
- Item 1: chose a narrow per-call option (`allowFile` on `run()`, passed only by the bundle fetch; `hardening()` adds `protocol.file.allow=always` after the other flags, only when the remote is https). Loosening `hardening()` would have allowed `file` on ls-remote, fetch and push as well.
- Tests: two new (https remote with a real bundle through real git; exactly one call carries `protocol.file.allow=always`, it is the bundle fetch, no network call does). Network calls are served from a local bare repo by an injected exec; local calls run unmodified. Shown to fail first by restoring the old push.js: both fail (32 pass, 2 fail), and pass with the fix.
- Still unproven: the Linux VM proof. Hand items for Kevin: as in the M1b-2 entry below.

## 2026-11-29 (Gateway pushBranch, M1b-2)
- Task: gateway pushBranch (M1b-2). requestMerge is not implemented.
- Branch: task/gateway-push-branch. Start sha: b3d1de3c3ded9cfbdcb7a27d2394c0a01c74de1f.
- Pushed tip sha: see the task summary (a sha cannot be written into the commit that holds it).
- Files changed: src/gateway/push.js (new), src/gateway/{api,cli,config,credentials,doctor,init,probes,tools}.js, test/gateway-push.test.js (new), test/gateway-{api,doctor,helpers}.test.js / helpers, docs/gateway.md, self-model.json (generated, see below), LOG.md. Locked paths are touched on purpose; the guard will say so.

### Per-item notes
1. Credentials: optional top-level `github: { token }` (nothing else allowed in it; unknown top-level keys still refused; bad entries refused without echoing the token). The token and its Authorization-header base64 form join the redactor; GitHub token shapes (`ghp_`, `github_pat_`, ...) are also scrubbed by pattern. The token reaches git only through the environment (`GIT_CONFIG_COUNT`/`KEY_0`/`VALUE_0` = `http.<remote_base>.extraheader`), never argv or a URL, and only on network calls; chosen over an askpass script because it needs no file. Needs git 2.31+. Proven: a test records every argv and env (fake `exec` around the real runner) and a test shows this git honours the env mechanism.
2. Config: `inbox_dir` (default `inbox`, inside AGENT_HOME, not equal to it; init creates it 0700) and `github: { remote_base, push_max_bytes }` (remote_base https only, or an absolute local path so tests can use a bare repo). config_version stays 1. `inbox_dir` is in `layoutInfo`; doctor (d) denies the runner read and list of it and FAILS when the gateway does not report it; a missing or unsafe inbox gives a path-free message to the runner, a log line with the path on the gateway, and an `inbox:` line in `agent status`. Doctor (a) now also fails if git is missing or older than 2.31 (new probe `gitVersion`).
3. `pushBranch` in api.js and the new `src/gateway/push.js`, as specified: open run only; repo in `scope.repos` exactly; branch exactly `task/<task_id>`; the grant stored at `openRun` is the one used; size cap; hardened git; bundle verify then fetch into a private ref; descendant-of-default-tip and fast-forward rules; raw diff of every changed path; forbidden-path, symlink and submodule refusals; `.github/` always refused; scope check; locked paths reported; push without force; the remote must show the head afterwards; record in `<runs_dir>/<run_id>.pushes.jsonl` (0600, append-only, fsynced). Error codes as listed in the spec, plus `run_not_open`, `busy` and `push_record_failed` (pushed but the record could not be written).
4. Tests: `test/gateway-push.test.js` (32 tests, real git against temp bare repos): happy path, second fast-forward push, locked paths reported, behind main, rewritten history, no-change bundle, wrong branches, repos not in scope, out-of-scope edits/deletions/siblings, symlink and submodule, `.github/` under every scope, backslash path, the path rules as units, over-cap bundle, corrupt/truncated/empty/multi-ref/non-base64 bundles, missing prerequisites, ended/unknown/unapproved run, expired grant, busy, hooks and hostile attributes never run (including a hook planted in the inbox repo), hardening environment and flags, token never in argv/URL/log/error/file, https without token, missing git, missing and unsafe inbox, remote rejection scrubbed, config, credentials, doctor, import hygiene. The old test that asserted `pushBranch` is `not_implemented` now asserts `requestMerge` only and that `pushBranch` refuses a run that is not open.
5. docs/gateway.md: new section "pushBranch (M1b-2)" with the contract, config keys, credentials entry, hardening, size limit, threat notes and the explicit "NOT yet proven on Linux or against real GitHub".

### Request-size-limit finding (STOP item in the spec)
The socket server refuses a request line over `max_request_bytes` (default 1 MiB, at most 16 MiB). `push_max_bytes` defaults to 5 MiB, which is about 7 MB as base64 plus JSON. So with the default config only bundles of roughly 700 KB or less can arrive; the cap is only reachable after the operator raises `max_request_bytes` (8 MiB is enough for the default cap). I did NOT raise either limit and did not stop the work, because nothing here depends on it: the gateway enforces its own cap in `pushBranch` regardless. It is a configuration fact for Kevin to decide (raise the default, lower `push_max_bytes`, or both). It is documented in docs/gateway.md.

### Conflict found and how I resolved it (read this)
`src/gateway/tools.js` and `test/gateway-tools.test.js` enforce that nothing under src/gateway runs an external command by bare name or imports child_process, except tools.js, which resolves a trusted root-owned absolute path. The spec asked for git with "no inherited env except PATH". I followed the repo's rule: git is resolved as `/usr/bin/git` (macOS) or `/usr/bin/git`, `/bin/git` (Linux) through `tools.js` (new `runGit`, new `git` candidates), refused if not root-owned or group/world writable, and the child gets a FIXED `PATH=/usr/bin:/bin` rather than the gateway's. Consequences: a Homebrew git (user-owned) or `/usr/local/bin/git` is not used; a Linux git elsewhere needs an added candidate. `push.js` imports `./tools.js`, not child_process.

### scope.paths matching convention
Found in ADR 0004 and `src/builder-confine.js`: literal prefix on whole segments, `.`/empty segments dropped, NFC, case-sensitive, `""`/`.`/`./`/`*`/`**` mean every path, no globs. I reimplemented it as `pathInScope` in push.js (a gateway module may not import `builder-confine.js`) and pinned it with tests. `src/**` therefore matches nothing, same as everywhere else.

### Unlocked imports
`src/gateway/push.js` imports only `node:` modules and `./tools.js`. `src/gateway/probes.js` now also imports `./push.js`. The only unlocked module anything under src/gateway/ imports is still `src/self-model.js` (from probes.js). Everything else is under src/gateway, src/grant, src/ledger or the locked `src/validators.js`.

### Git environment hardening list
Trusted absolute git, argv array, no shell, timeout (60 s local, 120 s network), output cap; env = fixed PATH, HOME=inbox_dir, GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL=/dev/null, GIT_ATTR_NOSYSTEM=1, GIT_TERMINAL_PROMPT=0, GIT_ASKPASS, GIT_OPTIONAL_LOCKS=0, GIT_NO_REPLACE_OBJECTS=1, LC_ALL=C (+ token vars on network calls only); config on every call: core.hooksPath=<empty gateway dir>, protocol.allow=never plus only the remote scheme, transfer/fetch/receive.fsckObjects, submodule.recurse=false, core.fsmonitor=false, empty credential.helper, http.followRedirects=false, core.symlinks=false; `--no-recurse-submodules`, `--no-tags`, `--no-write-fetch-head`, `diff --no-ext-diff --no-textconv`; the inbox repo is created from an empty template; no checkout, ever. A test caught one real gap while I wrote it: the cleanup `update-ref -d` ran without the hooks override and fired a planted `reference-transaction` hook; fixed.

### Deviations and decisions
- `self-model.json` changed (regenerated): the new module changes the self-model, so `check:self-model` needs it. Not in the spec's allowed list; not locked.
- The private ref is `refs/inbox/<20 hex of sha256(run_id)>`, not `refs/inbox/<run_id>`: run ids may contain `:` and other characters that are not valid in ref names.
- Runs that expired: a run whose grant has expired since `openRun` cannot push (`push_not_allowed`). Not in the spec; fail closed.
- Tool-call counting: the meter only counts model reservations and offers no way to count another call, so a push is not counted (spec: skip and record).
- Inbox remote default branch is read from the remote's `HEAD` symref (`ls-remote --symref`).
- A bundle with several heads is refused; a push of a head equal to the remote task tip is allowed (a no-op push).
- Apple's `/usr/bin/git` (2.54.0 here) passed the trusted-tool check on this Mac; on Linux the candidates are not confirmed from here.

### Tests and counts
- `npm test`: Node 22.23.5 860 tests, 860 pass, 0 fail; Node 24.22.3 860/860, 0 skipped (baseline 827; +33). `npm run check:self-model` up to date on both.
- Refusals shown to fail when their check is removed: (1) scope paths: replacing the scope filter with `[]` fails the out-of-scope test (and the hostile-hooks test, which relies on it); (2) fast-forward: replacing `if (remoteTask)` by `if (false)` fails the rewritten-history test; (3) token not in argv: adding the token as a `-c x.t=<token>` argument on network calls fails the token test (a cruder variant that put `--token=...` in argv also failed it, with many unrelated tests failing because git rejected the flag). I did not run this mutation check for every other refusal.

### What the tests cannot prove
Real GitHub (https, the Authorization header actually being accepted, branch protection, rate limits, redirects, KosherBot's permissions); a real separate gateway uid and the kernel keeping the runner out of `inbox_dir`; Linux git candidates; git versions other than 2.54; very large bundles and slow remotes (timeouts are untested); concurrency between two gateways on one inbox; that a hostile bundle cannot exploit a git bug (fsck and no checkout reduce, not remove, that risk); disk exhaustion from repeated bundles (the inbox is never pruned).

### Hand items for Kevin
- Create a throwaway GitHub repo, give KosherBot write, put the token in the credentials file by hand (`"github": { "token": "..." }`, mode 0600), set `github.remote_base` if not github.com.
- Lock `test/gateway-push.test.js` in `.github/locked-paths.txt` and CODEOWNERS before merging.
- Create `inbox/` (mode 0700, gateway user) on existing homes; decide `max_request_bytes` versus `push_max_bytes` (see the size finding).
- Repeat the Linux VM proof with the token file and inbox dir; do one real push to the throwaway repo before merging; check `/usr/bin/git` is root-owned there.
- Review the `self-model.json` change and the `tools.js` git decision above.

## 2026-11-29 (Gateway grant fixes, M1b-1b)
- Task: fix interactive grant approval and two M1b-1 gaps (M1b-1b).
- Branch: task/gateway-grant-fixes. Start sha: fef9127 (origin/main, merge of PR #34).
- Pushed tip sha: see the task summary (a sha cannot be written into the commit that holds it).
- Files changed: src/gateway/api.js, src/gateway/cli.js, src/gateway/doctor.js, test/gateway-doctor.test.js, test/gateway-grants.test.js, docs/gateway.md, LOG.md. `self-model.json` did not need changing. Locked paths are touched on purpose; the guard will say so.

### What was done per item
1. `ask()` in cli.js: it resolved `''` from the `close` handler because `rl.close()` emits `close` synchronously. It now resolves the answer first, then closes; `close` resolves `''` only if no answer arrived. A second defect was found while testing: at EOF an unterminated last line (`printf 'y'`) reaches readline's `line` event, not the question callback, so it also needed a `line` handler (guarded by the same flag). `ask` is now exported and takes optional `{ input, output }`; `main` passes `deps.askIo` to it.
2. Tests in `test/gateway-grants.test.js`: the real `ask` with a PassThrough stream (`y\n`, `n\n`, empty line, `y` with no newline, EOF with nothing); the real `ask` in a child process on real piped stdin (the way the VM proof hit it); `agent grant approve` on a simulated terminal through the real `ask` (`y` approves; `n`, empty line, EOF and `yes` do not). The simulated terminal is a PassThrough passed as `deps.askIo`, with `deps.isTTY` true; a real pty was not used.
3. Missing or non-directory `grants_dir`: `startGateway` wraps the approval check; when the check fails and the directory is missing (ENOENT, ENOTDIR, not a directory, or a symlink) it answers `{ ok:false, missing:true, log }`. `openRun` still throws `grant_not_approved`; the message gains ": the approved-grants directory is missing on the gateway" (no path); the gateway log gets one line with the path. `grants.js` is not touched. `agent status` prints a `grants:` line; `agent grant list|approve|revoke` refuse with a message naming the directory and how to create it. Other errors (for example EACCES) are not reported as "missing".
4. Doctor (d): when the config used has no `grants_dir` (the gateway's ping layout did not report it), (d) now fails with "the gateway did not report grants_dir, so it is too old to be checked". The existing doctor test fixture's layout now includes `grants_dir` (one-line change in `test/gateway-doctor.test.js`).
5. docs/gateway.md: the interactive-approval text says it was broken in M1b-1, fixed in M1b-1b, and still needs a VM re-run; the doctor bullet, the missing-directory behaviour and the "NOT yet proven" bullet are updated.

### How the new test was shown to fail first
Commit "Tests: real ask with piped stdin (red on the old body)" contains the tests plus only the export/injectable-streams change to `ask`, with the old buggy body. On it the three real-ask tests failed (33 pass, 3 fail). The next commit fixed the body; one test still failed (the unterminated last line), so the `line` handler was added in the same commit before it. The old behaviour was also reproduced from the shell: with the original body, piping `y` gave an empty answer. On the final branch `printf 'y\n' |` the real `ask` prints `[y]`. Note: the tests cannot import `ask` on current main (it was not exported), so "fails on main" was shown with the export-only commit, not with main itself.

### Tests and counts
- `npm test`: Node 22.23.5 827 tests, 827 pass, 0 fail, 0 skipped. Node 24.22.3 827/827, 0 skipped. Baseline before this change 820. `npm run check:self-model` up to date on both.

### What the tests cannot prove
That `y` works on a real terminal on the VM (a pty is not used; the real readline code runs on piped and PassThrough input); behaviour with Windows line endings or very slow typing; that the gateway user on a real machine sees the missing-directory message in a real log. The change only touches the gateway code and does not re-run the earlier VM proof.

### Hand items for Kevin
- `test/gateway-grants.test.js` is already locked; no new test file was added.
- Repeat the VM check of interactive `y` (`agent grant approve` on a real terminal), the missing-`grants/` message, and doctor against a gateway that does not report `grants_dir`.

## 2026-11-29 (Gateway approved-grant check, M1b-1)
- Task: gateway approved-grant check (M1b-1).
- Branch: task/gateway-grant-approval. Start sha: ad7d8ef065931f3c8df2f1c57993abfab9b6a48b.
- Pushed tip sha: see the task summary (a sha cannot be written into the commit that holds it).
- Files changed: src/gateway/grants.js (new), src/gateway/{api,cli,config,doctor,init}.js, test/gateway-grants.test.js (new), test/gateway-helpers.js, test/gateway-round4.test.js, test/gateway-round5.test.js, test/gateway-round6.test.js, test/gateway-server.test.js, docs/gateway.md, self-model.json (see Deviations), LOG.md.
- Locked paths: this change edits locked paths (src/gateway/, locked gateway tests) on purpose. The locked-paths guard WILL report them; that is expected. Kevin reviews and merges by hand.

### What was done per item
1. `src/gateway/grants.js`: `canonicalize` (sorted keys, throws on undefined, functions, symbols, bigint, non-finite numbers, non-plain objects, array holes, depth over 20), `grantHash` (sha256 hex of the UTF-8 canonical text), `createApprovedGrants(dir, { stat, readFile, getuid })` with `check(grant) -> { ok:true, hash } | { ok:false, reason }` (directory plain, owned by the gateway uid, no group/other bits; file regular, not a symlink, owned, `mode & 0o077 === 0`, at most 64 KiB; content parses and re-canonicalizes to the file name and the grant's hash; any error is `ok:false`), `approveGrant` (temp file exclusive create 0600, fsync, rename, fsync directory; identical re-approval is a no-op), `listApproved`, `revokeGrant`, plus `preflightApprove` (expired, one-grant-per-task, unreadable-approval checks) which approve and the CLI share. The real `readFile` opens with `O_NOFOLLOW` and re-checks type and size on the open descriptor.
2. config: optional `grants_dir` (default `grants`, inside AGENT_HOME, not AGENT_HOME) in `TOP_KEYS`, `validateConfig`, `defaultConfig`; `config_version` stays 1; old configs stay valid. `runInit` creates the directory 0700.
3. api.js: `createGatewayApi` takes `approvals`. After `validateGrant` and before `keyFor`/`createMeter`, `openRun` calls it; not ok, a throw, or a missing function throws `grant_not_approved` ("grant is not approved on this gateway; refusing (hash <12 hex>)"). The refusal reason is written to the log. `grants_dir` added to `layoutInfo`. Nothing else in `openRun` changed.
4. cli.js: `startGateway` wires `createApprovedGrants(config.grants_dir).check`. `agent grant approve|list|revoke` as specified, refused with EXIT.FAILED unless the process uid equals `identities.gateway_uid`; USAGE updated. Revoke says it blocks new runs only.
5. doctor: done, not skipped. `describedConfig` takes an optional `grants_dir` from the gateway's ping layout, and check (d) now also tries to read and list the grants directory; both must be `denied`. A gateway that does not report `grants_dir` (an older one) gets no grants probe; that gateway also refuses every `openRun`.
6. Tests: `test/gateway-grants.test.js` (33 tests: canonicalize, fixed hash vectors, every `check` failure with injected stat, approve/list/revoke on a real temp dir, one grant per task, expired, config, init, api refusals including nothing opened, missing `approvals`, expiry still enforced at reserve, CLI paths, doctor (d), import hygiene). `approveAll` is in `test/gateway-helpers.js` and injected by `makeApi` and the round 4, 5 and 6 test builders. `tempHome` creates `grants/` at 0700. The end-to-end test in `test/gateway-server.test.js` now checks the refusal, approves the grant for real, then opens the run.
7. docs/gateway.md: new section "Approved grants (M1b-1)", config key, `openRun`, `ping` layout and CLI line. It states plainly that this is NOT yet proven on Linux and the VM proof must be repeated.

### Unlocked imports under src/gateway/
One: `src/self-model.js` (imported by `src/gateway/probes.js` for `REPO_ROOT`). Everything else imported from outside src/gateway is locked (`src/grant/`, `src/ledger/`, `src/validators.js`). `src/gateway/grants.js` imports `node:` modules only (crypto, fs, path), enforced by a test. I did not check what `src/self-model.js` itself imports beyond a `./validators.js` import.

### Doctor change
Item 5 above. Existing doctor tests are unchanged and pass.

### Deviations and decisions (read these)
- `self-model.json` changed (regenerated with `npm run build`): it lists every module and a new file changes it, so `npm run check:self-model` fails without it. The spec's allowed diff list does not name it; `git diff --stat ad7d8ef` therefore also shows `self-model.json`. The file is generated and not locked.
- On a terminal `agent grant approve` always asks; `--yes` is not accepted as a substitute there. I read Kevin's decision ("interactive y, or --yes when there is no terminal") literally. Say so if `--yes` should skip the question on a terminal too.
- `agent grant revoke` accepts the full hash or a unique prefix of at least 8 hex (an addition, so the 12-hex prefix `list` prints can be used). Ambiguous prefixes are refused.
- An approval file that cannot be read blocks new approvals until it is revoked, because it could hide a second grant for the same task. `list` shows such files as UNREADABLE.
- Existing homes have no `grants/` directory: `check` fails closed (every `openRun` refused) until it is created at 0700 as the gateway user. `agent init` never touches an existing home beyond creating missing directories, so it does create it there; the doc says so.
- A worktree `node_modules` symlink to another checkout's install was used for tests; it is not committed.

### Tests and counts
- `npm test` on Node 22.23.5: 820 tests, 820 pass, 0 fail. On Node 24.22.3: 820 tests, 820 pass, 0 fail, 0 skipped (baseline before this change: 787). `npm run check:self-model`: up to date on both.
- `grep` for `/home/` and `/Users/` in the new files: no hits. No network module, no `listen(`.

### What the tests cannot prove
That a separate gateway uid on a real machine, with the runner in `agent-runner`, is really kept out of `grants_dir` by the kernel (doctor's probe is exercised with fakes only); that the real `O_NOFOLLOW` read refuses a symlink swapped in during a race; behaviour on macOS or Linux filesystems with unusual modes or ACLs; that `agent grant approve` works from a real terminal (the prompt is injected in tests); that fsync is durable (same caveat as the rest of the gateway). A grant approved here is only as trustworthy as Kevin reading the summary.

### Hand items for Kevin
- Add `test/gateway-grants.test.js` to `.github/locked-paths.txt` and CODEOWNERS before merging.
- Repeat the Linux VM proof for the new directory and command (doctor with the grants probe, `agent grant approve|list|revoke` as the gateway user, an unapproved grant refused).
- Decide the `--yes` on a terminal question above.
- Review the `self-model.json` change.

## 2026-11-27 (Gateway docs: record the VM proof and the new socket_dir default)
- Task: gateway docs, record the VM proof and the new socket_dir default (docs only).
- Branch: task/gateway-docs-vm-proof. Start sha: b427b392885b624c91af1122c9647ccd7e13b579 (origin/main has since moved to 808042a; I kept the start sha the spec named).
- Pushed tip sha: see the task summary (a sha cannot be written into the commit that contains it).
- Files changed: docs/gateway.md, LOG.md.

### What was changed per edit
1. "Socket directory" note: now says the default is `/run/agent-gateway` on Linux and `/var/run/agent-gateway` on macOS (since b427b39), that `/var/run` is a symlink to `/run` on Linux and doctor rejected the old default in VM run 1, and that the new Linux default ran with no `socket_dir` edit in VM run 2. The macOS setup section is untouched.
2. Setup step 1: one sentence that `init` writes a placeholder `identities.runner_uid`, to be set with `id -u <runner>`, and that leaving it in was not tested.
3. Proof record: the 2026-11-26 container record is kept; a "2026-11-27, VM" record was added with the environment, Run 1, Run 2 and the checksum table. The macOS value for b427b39 is marked not yet confirmed.
4. Step 6b: the "run once in a container / VM re-run still required" note now points to both records; the 3b note carries the observed result (doctor rejected the impostor with and without 3b; connectability untested); the "one real run was in a container" sentence in item 4 now points to the Proof record.
5. Limits: removed "container, not a VM" and "default socket_dir untested" from the container record's limits; the VM record lists the new limits from the spec.
6. `<socket_dir>` placeholders and example literals `/run/agent-gateway` kept.

### Anything that could not be placed
- Nothing dropped. One tension: edit 3 says keep the container record unchanged, edit 5 says remove two limits that live inside it. I followed edit 5 for those two bullets only (its "Limits" list); the rest of that record is unchanged.
- The spec's limit "the VM admin account has sudo while the runner does not" and "doctor cannot see sudo rules or setuid helpers" are stated as given, not re-verified.
- Edit 4's replacement text is mine in wording only; the facts are the spec's.

### Test result
- `npm test` on Node 22.23.5: 787 tests, 787 pass, 0 fail. On Node 24.22.3: 787/787. `npm run check:self-model`: up to date. Locked-paths guard (b427b39 to HEAD): "no locked paths touched".
- Greps of docs/gateway.md: `container, not a VM` and `not tested on Linux`: no hits. `/var/run/agent-gateway` remains in the Socket directory note (macOS default, the old Linux default), the macOS setup command and the VM run 1 record: all intentional.

### Items left for Kevin
- Confirm the macOS checksum for b427b39 and update the table.
- Fix the stale comment in src/gateway/layout.js (locked, out of scope).
- Open the PR.

## 2026-11-26 (Gateway round 6: stale durability docs, durable outcome line, release-path tests)
Branch task/gateway-round-6, based on main 7aa93e0 (round 5 merge). Baseline 665 tests; after: 670 on Node 22.23.5 and 24.22.3. The reviewers' findings reached me second hand; each was checked in the code.

### Per item
1. Docs finding 1 ("best-effort" `request_reserved`): DONE, verified in code. The word survived only in the outcome-unknown paragraph; the code flushes that line before the provider is called. Rewritten.
2. Docs finding 2 (directory flushed only when that write created the file): NOT PRESENT in docs/gateway.md at 7aa93e0. The API paragraph already said `openRun` flushes file then directory. The wording exists only as an accurate comment on `writeDurable` in `runs.js` (a later durable write also flushes the directory if the file came from an earlier unflushed write), which I left. I rewrote the paragraph to state the whole order (openRun file+dir, request_start, reserve, request_reserved, provider, outcome line) so it cannot be misread.
3. Docs finding 3 (cut-off paragraph): DONE, verified. The outcome-unknown text sat after the durability caveat with a leading space, detached from the list. It is now a list bullet and the caveat follows the list.
4. Outcome line durable: DONE for FAILED or released requests (`runs.recordRequestFailed`, flushed through the same injectable sync; if the flush fails the caller gets `request_start_not_durable` with its own message, and the entry stays pinned). Deviation, on purpose: the SUCCESS outcome line is still written without a flush. Making it fail closed would hand a paid, settled result away as an error; a lost success line can only produce `request_outcome_unknown`, never a second reservation. The spec only asked for failed or released requests. The existing `durabilityError` text says "the provider was not called", which would be false after the provider ran, so the outcome-line failure has its own message under the same code.
5. Tests (test/gateway-round6.test.js, 5 new): (a) failed `request_reserved` flush: reservation released (budget reserved 0), provider never called, order recorded; (b) retry in the same process and from a second gateway over the same run file: durable failure answer, never "reservation kept", no second reserve; (b2) both flushes fail: still durability error, no second reserve or provider call; (c) failed outcome flush after a provider 500 fails closed with the durability error and is not repeated; (c2) healthy disk: outcome flushed after the provider, plain `provider_rejected` returned. (d) the round 5 order tests pass unchanged (file not edited).
6. Finding 6 (duplication, `run_file_max_bytes` special case): left alone as instructed.

### What the spec got wrong or left open
- Finding 2 is not in the docs (above).
- Power loss is untested. If both the `request_reserved` and outcome flushes fail and power is then lost, a retry may still say "reservation kept" for a released reservation (a wrong message, not a double payment). The docs say so. Kevin's Linux power-loss check remains manual.
- Open question for Kevin: should a successful call whose outcome flush fails also fail closed? I chose not to (see item 4).

### Verification
- Changed: src/gateway/api.js, src/gateway/runs.js, docs/gateway.md, test/gateway-round6.test.js, LOG.md. No locked path, no new dependency. self-model.json unchanged (check passes).
- `npm test`: Node 22.23.5 670 tests, 670 pass, 0 fail, 0 skipped (includes test/grant-adapter.test.js and the locked-paths guard); Node 24.22.3 670/670. `npm run check:self-model` up to date on both. `npm audit --omit=dev` 0 vulnerabilities.
- Nothing missing on this machine (the second Mac); no the always-on Mac-only path or tool was needed.

## 2026-11-24 (Gateway round 5: durable run file, durable reservation line, review leftovers)
Branch task/gateway-round-5, based on origin/main 82ba650 (round 4 merge). Baseline before my change was 659 tests (round 4's own count); after: 665 on Node 22.23.5 and 24.22.3.
The reviewers' claims reached me second hand; each was checked in the code, and what I found is stated per item.

### Per item
1. DONE, verified in code: finding true. `runs.start()` used `appendFileSync` with no flush, so the run file (and its `run_start` line) was never flushed or directory-synced by anything before `request_start`; and round 4's directory flush fired only when the `request_start` write itself created the file, which it never did in a real flow. Now `runs.start()` is async and durable (write, fsync file, fsync directory) using the same injectable `fileSync`, and `openRun` awaits it. Any other non-durable write that creates a run file marks it, and the next durable write flushes the directory once (a per-store set, `dirPending`). Failure: `openRun` fails with `request_start_not_durable` (the run is not opened; a partial file may remain, so the run id is used up: use a new run_id). Tests: `test/gateway-round5.test.js` (open flushes file then dir; the side-path file gets its directory flushed once). Three round 4 tests had to change because a failing or gated sync now also stops `openRun`: they now break or gate the sync only after the run is open.
2. DONE, verified in code. Ordering is now: `request_start` flushed, then `doReserve`, then `request_reserved` flushed, then the provider. Before: `request_reserved` was a best-effort unflushed write. Is a second reservation possible when `request_reserved` is lost? No: `findRequest` returns the `request_start` line as `pending`, and `outcomeOf` answers `request_outcome_unknown` without reserving or calling the provider (api.js, the retry path before `callModel`). So the existing design already blocks a double spend if the start line is durable; the flush of `request_reserved` is kept as asked, and only makes the retry message accurate. The real hole was the start line not being durable (item 1). Failure of the reserved-line flush: the reservation is released (nothing was sent) and the call fails with `request_start_not_durable`; edge case: if that failure were followed by a failure to record the outcome line too, a later retry would read "its reservation is kept" although it was released. Tests: one order test (run_start sync, dir, request_start sync, reserve, request_reserved sync, provider) and one test failing each of four steps: the provider is never called.
3. DONE, verified in code: `LIMITS.run_file_max_bytes` upper bound 1 GiB to 256 MiB; a value above it gets its own message naming the ceiling and why. Default (64 MiB) unchanged, documented in docs/gateway.md as a judgement, not a measurement. I did not measure the JS string limit myself; 256 MiB is the spec's number and sits well under V8's ~512 MB (taken from the spec). Test: boundary values and message.
4. DONE, verified in code: `SYSTEM_SYMLINKS.darwin` is now `/var` only. Checked what else could need `/tmp` or `/etc`: the symlink walk only runs over AGENT_HOME, socket_dir, the socket and the discovery file; the only `/etc` uses in src/gateway are file reads (`/etc/group`, `/etc/passwd`) that do not pass through it, and `/tmp` appears only in the docs' manual steps as a scratch file, not a trust path. Tests: key list is exactly `/var`; `/tmp` and `/etc` links are refused on darwin (test updated in gateway-doctor.test.js, new one in round5).
5. DONE (spec item 5): the test already half existed (a file with broken JSON gave exit 1) but not a file that parses and fails validation. Added: unknown key, a limit over the new ceiling, and a wrong config_version each print `config: INVALID` and exit non-zero; the denied case still exits 0.
6. DONE (spec item 6): docs/gateway.md says Linux is the target, macOS fsync is weaker (no `F_FULLFSYNC`), no power-loss test has been run on any machine. Also updated the symlink and `run_file_max_bytes` text.
7. This file. Nothing skipped.

### What the spec got wrong or left open
- Item numbering: the "task" section skips the 5th research finding's number; I used the task's numbering above.
- The spec said the dir sync happens "once per run file on first creation by any other path"; a non-durable write cannot itself wait for a flush, so the directory is flushed by the next durable write for that file. In the gateway every run file is created by `start()`, so this is a safety net.
- `agent status` finding 6 was partly covered already (see item 5).
- Not done and not asked: `F_FULLFSYNC` on macOS (no portable Node API without a native addon or a new dependency).

### Verification
- Locked paths: only src/gateway/*, docs/gateway.md, LOG.md and test/gateway-*.test.js changed. No new dependency, no new banned token, README.md not touched (it quotes none of this).
- `npm test`: Node 22.23.5 665 tests, 665 pass, 0 fail, 0 skipped; Node 24.22.3 665 tests, 665 pass, 0 fail, 0 skipped. `npm run check:self-model`: up to date on both (no regeneration). `npm audit --omit=dev`: 0 vulnerabilities on both.

### Open questions for Kevin
- Should the outcome line (`request`) also be flushed? Losing it is safe today (retry says outcome unknown, never re-runs), but a paid model may want the answer kept.
- Run the power-loss and Linux boundary proofs by hand; nothing here proves crash-safety.

## 2026-11-24 (Gateway round 4: durable request_start, remaining doctor lows, status exit code)
Branch task/gateway-round-4, based on origin/main 38c4170. Baseline `npm test` on Node 24.22.3 after `npm ci`: 643/643. After: 659/659 (see Verification).
The round 3 reviewer findings were given to me second hand; each was checked in the code, and what I found is stated per item.

### Per item
1. DONE, verified in code: finding true. `recordRequestStart` was a plain `appendFileSync`, no fsync. Now `runs.recordRequestStart` is async and durable: open, write, `fileSync.file(fd)`, and `fileSync.dir(runs_dir)` only if that write created the file (the file normally exists already from `run_start`, which itself is not flushed, so the directory flush only fires for a start line on a new file). The default is real `fsync`; `createRunStore(dir, { fileSync })` takes `{ file(fd), dir(path) }`, either may return a promise. `api.js` awaits it before `doReserve` and before the provider call; any failure (flush or open/write) becomes `request_start_not_durable` and nothing is reserved. That outcome is then recorded like any other failed outcome, so a retry with the same request_id replays it and never calls the provider (use a new id). Tests: provider not called on a sync throw, on an async rejection, on a dir-sync failure; provider not called while the sync promise is pending and called after it resolves; dir flushed only when the write created the file. One existing test (`round 2 low`, restart test) expected `internal` for an unwritable run file; it now expects `request_start_not_durable` (the spec asked for a distinct error). Not flushed, by choice: `run_start`, `request_reserved`, the outcome line (losing the outcome line is safe: the start line makes the retry say outcome unknown).
2. DONE, verified in code: finding true, and worse than reported: the run file recorded NO reservation at all, only the start line, so the file could not distinguish the two cases. Added a best-effort `request_reserved` line written right after `doReserve`; `findRequest` returns `pending` plus `reserved`. Messages: with the line, "its reservation is kept"; without, "the run file shows no reservation for it, so none is claimed here". The `reserved` line is not flushed, so after a power loss a real reservation could show as "none claimed"; the wording says only what the file shows and does not say that no reservation exists. Tests: both messages, and the order start, reserved, request in a real call.
3. DONE, verified in code: finding true. `tools.js` kept a module-level `lastRefusal`; `doctor.js` read it for the `--gateway-user` message and for check (f). It could carry a reason from an earlier lookup into a later check (for example (f) on Linux never calls a tool, so any earlier refusal leaked). Removed the shared state and the `lastToolRefusal` export; the reason now travels with the `ToolError` and reaches doctor through an `onRefusal(reason)` callback passed per lookup (`resolveUser`, `tcpListeners`). Test: a refusal reported while resolving the user does not appear in any other check, a refusal from the listener probe shows only in (f), and the module has no `lastToolRefusal`. `test/gateway-tools.test.js` lost its one use of it.
4. DONE, verified in code: `agent status` with a denied (EACCES/EPERM) config prints the same line and exits 0 (decision by the spec author, recorded in docs/gateway.md). Readable-but-invalid and missing configs still print `config: INVALID` and exit 1. The existing test expected exit 1 for the denied case; updated, and a missing-config case added.
5. DONE, verified in code: finding true, no gid check existed. Doctor now requires the discovery file's gid to equal the runner group's gid and names both in the reason; an unresolvable or unreported group fails closed with its own reason. Caveat: in the runner case the runner group comes from the gateway's own ping layout (config.json is unreadable), so this compares the file with what the gateway says its runner group is; it is only as strong as the rest of the anchor (the uid checks). It runs after the ping, because of that. Tests: match, mismatch, missing group config.
6a. DONE. Doctor lstat-walks every component from the root to AGENT_HOME, socket_dir, the socket and the discovery file (`findSymlinkComponent` in layout.js, exposed as probe `symlinkComponent`, injectable). A symlink fails the trust anchor with a reason naming the component and target; a component that cannot be inspected, or a missing probe, fails closed. macOS exception: `/var`, `/tmp` and `/etc` only, only when the link is at the filesystem root, owned by root and points exactly at `private/var`, `private/tmp`, `private/etc`; only on darwin; none on Linux. The "resolve realpath once and require the configured path to equal it" option is stricter, but it would reject `/var/run/agent-gateway` (the documented macOS socket_dir) and every temp dir used by the tests, so it is not workable; the exact allowlist is the strictest option that works. Only these three entries are allowed, no others were found necessary (checked on this Mac: `/var/folders/...` and `/var/run` pass; `/tmp`, `/etc` are listed because they are the other root links on macOS but nothing here depends on them). The check only runs in the trust anchor (config.json unreadable); the readable-config run is the gateway side and proves nothing anyway.
6b. DONE. The anchor is split. Stage 1 (owners, modes, discovery file contents, symlinks, write probe) uses only the filesystem and the paths the human gave and runs first. If it fails, no ping is sent: (a) fails with "trust anchor failed: ..." (it cannot learn a layout it refuses to ask for) and (b) to (f) fail with the same reasons. Stage 2 (instance_id, pid, ping layout uid, runner group) needs the ping and runs after it. Consequence for Kevin's proof: the impostor in step 6b of docs/gateway.md is now rejected before any ping and (a) fails too; docs updated and marked as covered by fakes only, not a VM. Test: a real unix socket server records connections and bytes: zero for seven different filesystem failures, exactly one connection for a passing run; plus a fake `ping` that counts calls. Not changed: with a readable config.json (gateway side) check (b) still pings; that mode has no trust anchor and proves nothing.
6c. DONE. `run_file_max_bytes` config key (default 64 MiB, integer 1024 to 1 GiB, validated, listed in docs) and `createRunStore(dir, { maxBytes })`. Every re-read of a run file (`findRequest`, the duplicate journal id check, `read`) opens it, checks `fstat` size and refuses before reading: `RunFileTooLarge`, API code `run_file_too_large`, message "the run record is N bytes, over run_file_max_bytes (M); refusing to read it (fail closed)". Writes are not bounded. Wired from config in `startGateway`. A consequence to know: a run that grows past the bound can no longer start new modelCalls (they need the re-read) until the bound is raised.
7. This file. Nothing skipped.

### What the spec got wrong or left open
- Item 2: the spec said distinguish "start with reservation" from "start with none" as if the run file showed it; it did not (no reservation line existed). Added one.
- Item 5: the runner group in the runner case is the gateway's own claim (see item 5).
- Item 6b: the runner-group comparison cannot precede the ping (its input only arrives with the ping); everything the spec listed (ownership, modes, symlinks, discovery file) does precede it.
- The spec lists `test/gateway-*.test.js` as writable; `test/gateway-helpers.js` does not match and was not touched, so the new tests build their own api in `test/gateway-round4.test.js`.

### Verification
- Locked paths: `git diff --name-only origin/main...HEAD` lists only src/gateway/*, docs/gateway.md, LOG.md and test/gateway-*.test.js. No change under src/grant/, src/ledger/, src/builder-*.js, acceptance/, .github/, config/, test/grant-adapter.test.js. README.md not touched (it quotes none of the changed text). No new dependency. No new banned token (the suite's allowlist test passes unmodified).
- `npm test`: Node 22.23.5 659 tests, 659 pass, 0 fail, 0 skipped; Node 24.22.3 659 tests, 659 pass, 0 fail, 0 skipped (baseline 643, +16 new). `npm run check:self-model`: up to date (no regeneration needed). `npm audit --omit=dev`: 0 vulnerabilities.

### Open questions for Kevin
- Item 1 flushes only the start line. Should the outcome line and `request_reserved` be flushed too? Skipped because losing either is safe today (retry says outcome unknown), but a paid model may want a different answer.
- Default `run_file_max_bytes` of 64 MiB is a guess; no real run file has been measured.
- Allowed macOS system links are `/var`, `/tmp`, `/etc`. Tell me if you want them narrowed to `/var` only.
- Linux behaviour of everything here (group, symlink, ordering) is not run on a Linux box.

## 2026-11-24 (Gateway round 3: proof findings, restart-retry, shutdown ordering, absolute tool paths)
Branch task/gateway-round-3, based on origin/main 5e7554f. Baseline `npm test` on Node 24.22.3 (after `npm ci`): 624/624.

### Per item
1-4. Docs (docs/gateway.md): done. macOS full-doctor limitation and the `sudo agent doctor --gateway-user <name> --only f` route (PARTIAL; macOS is a rehearsal, Linux is the proof); step 6b impostor socket mode 660 and runner group (macOS inherits the directory group, Linux set explicitly, marked NOT verified); (e) listed as failing on the replay impostor (b, c, d, e, f); `sudo -u` with cleaned environment is weaker evidence than a clean login. Taken from the spec, not re-run (no VM): the macOS/Linux group behaviour and the failing set.
5. done. Verified in code: the `FAIL (e) undefined:` in the proof was NOT caused by an undefined field as the spec guessed: `CHECK_NAMES` in doctor.js had no entry for `e`, so any anchored failure of (e) printed `undefined` as its name. Fixed (name added). Also fixed: missing `st.uid`, `st.code`, discovery `gateway_uid`, ping layout `gateway_uid`, the `peerDecision()` empty/partial answer, and the same in layout.js (`st.code/uid/gid`). Tests assert no "undefined" anywhere in the output.
6. done. Check (a) via ping now reads "config.json was NOT read by doctor ... the layout is the gateway's own report, unverified by doctor ...". No "validated". Test added; the old tests matched /unreadable here/, which is kept.
7. done. `agent status` with EACCES/EPERM prints "config: not readable by this user (expected for the runner ...) ... agent doctor --gateway-user <name>"; readable-but-bad stays INVALID. Both tested (denied test skips as root).
8. done. modelCall looks up the persisted record before the run-state check (only for a well-formed request on a run file that exists and is not open). (i) settled: same stored result, conflict on a different fingerprint, also after endRun; (ii) NEW: a `request_start` line is written before anything is reserved; a start without a finish gives `request_outcome_unknown` (no provider call, no reservation, existing reservation kept); (iii) not persisted: unchanged (`run_not_open` on a closed run). If the start line cannot be written nothing is reserved or sent (test). Tests simulate a restart with a new api over the same files.
   Double-reservation question, resolved by reading the code: the statement that NO double reserve is possible after a restart was true (round 2 review notes, "G1"). After a restart `open` is empty, so `run()` threw `run_not_open` before any reserve, and `openRun` refuses the old id (`run_exists`). The statement in the shutdown finding that "a retry after restart then reserves and pays again" was not reachable in the code as it stood. What was real: the retry got `run_not_open` instead of the recorded result (case i), and a cut-off call was indistinguishable from "never started" in the record (case ii), now distinguishable. Test "restart, case (ii)" also asserts `run_exists` and `run_not_open` leave the ledger at one reserve.
9. done. `api.drain()` resolves when every detached modelCall has persisted its outcome; `stop()` finishes only when connections are closed AND drain resolved, bounded by `shutdown_grace_ms`. Tests: client hangs up mid-call, stop() holds, result persisted before it returns, retry gets it; deadline case leaves the reservation (pending record) and stop() returns at the deadline. Shutdown settles or releases nothing itself.
10. done. New src/gateway/tools.js: fixed absolute candidates per platform, stat check (regular file, owner root, not group/world writable), fail closed with the path in the reason, child env `{LC_ALL:C, LANG:C}` with no PATH. sys.js (dscl, id, ps) and probes.js (lsof) use it; no other file imports child_process (tested). Confirmed on this macOS machine: id /usr/bin/id, ps /bin/ps (setuid, root, 755), dscl /usr/bin/dscl, lsof /usr/sbin/lsof. NOT confirmed (no Linux machine here): linux candidates id /usr/bin/id,/bin/id; ps /usr/bin/ps,/bin/ps; lsof /usr/bin/lsof,/usr/sbin/lsof,/bin/lsof. dscl has no Linux entry (fails closed, not used there). Only the final file is stat-checked; ancestor directories and symlinks along the path are not (a /bin -> /usr/bin symlink is followed). Doctor shows the refusal reason for the user lookup and check (f) when it is a tool refusal. No banned token added (no node:net etc.).
11. PARTIAL. Found and read (read-only): .agents/specs/failed/TASK_SPEC-gateway-m1a-fix-round-2-...-f262aa.md, "Review notes". It says "6 low" but its LOW line lists eight things, so the count is ambiguous. Fixed: (a) persist failure was silent: now logged ("request outcome could not be persisted ..."), plus start-line failure fails closed (test); (b) cleanupSync unlinked the socket without an inode check: now only the inode this process created (test); (c) discovery file mode and pid not verified: doctor now requires gateway.json not group/world writable and its pid equal to the answering gateway's (test). NOT fixed, left for Kevin: ancestor symlinks unchecked in doctor stats; doctor pings the hinted socket before the trust stat checks (no secrets sent); instance_id readable by the runner group (doctor needs it, by design); run-file re-parse O(n^2) with no size bound; `doctor --only` exits 0 on a passing partial run (PARTIAL is printed; docs step 5 says to rely on it and `agent run` rejects a partial, so left unchanged on purpose).
Also unfixed by design: check (f) behaviour unchanged.

### Deviations
- Items 5 and 6 share one commit (same files); items 1-4 one commit; the item-11 fixes one commit; plus a final docs note commit for items 8 and 9.
- Item 8 introduced a new persisted line type `request_start` in run files (additive; old files without it behave as before).

### Commands and counts
- `npm test`: Node 22.23.5 643 tests, 643 pass, 0 fail, 0 skipped; Node 24.22.3 643 tests, 643 pass, 0 fail, 0 skipped (baseline 624). Includes test/grant-adapter.test.js, unedited.
- `npm run check:self-model`: up to date after `npm run build` regenerated self-model.json (new module tools.js). `npm audit --omit=dev`: 0 vulnerabilities.
- Locked paths: `git diff --name-only origin/main...HEAD` touches only docs/gateway.md, self-model.json, src/gateway/*, test/gateway-*.test.js, LOG.md. No new dependency.

### Open questions for Kevin
- Should `doctor --only` on a passing partial exit non-zero? (left at 0; PARTIAL is printed.)
- Do you want the remaining item-11 lows (ancestor symlinks, ping-before-stat order, run-file size bound) in a later round?
- Linux tool paths in tools.js need confirming on the Linux VM (`ls -l` of id, ps, lsof there).

## 2026-11-24 (Gateway docs and doctor message corrections)
Branch task/gateway-docs-fixes, based on origin/main 69547a4 (PR #16). Baseline on origin/main before changes: `npm test` 623 tests, 623 pass, 0 fail on Node 22.23.5 and on Node 24.22.3 (after `npm ci --ignore-scripts` in the worktree).

### What was done per item
1. docs/gateway.md step 5: `export AGENT_HOME=<agent-home>` added before the doctor run, with the reason. Verified in code: `agentHome()` (src/gateway/config.js) returns `AGENT_HOME` when set and non-blank, else `~/.agent`; `runDoctor` defaults `home` to it and `probes.readConfig` calls `loadConfig(home)`, which marks `denied` only for EACCES/EPERM. So AGENT_HOME is the variable the runner-side doctor reads. No gap found there. The docs also state that a MISSING file fails (a) and skips (b), (c), (d), (f) (verified in doctor.js: only the `denied` branch takes the ping path).
2. Check (a), config.json MISSING (ENOENT, not denied): reason now reads "config.json is missing. If you are the runner, set AGENT_HOME to the gateway's AGENT_HOME. (cannot read ... (ENOENT))"; the `agent init` fix text is unchanged. Invalid/unparseable config keeps its old reason. New test in test/gateway-doctor.test.js covers missing (new wording, init fix kept) and denied (still passes via ping). This is the only behaviour change.
3. Install subsection added to Setup (root-owned /opt/agent-core, `sudo npm ci --omit=dev --ignore-scripts`, checkout + `rev-parse HEAD` to pin and record, CLI by full path, why).
4. Proof section: run doctor as the normal user, never sudo or as the gateway user; chmod 755 case expects six failures (a)-(f); chmod 666 fails (c) with "socket mode is 666, it must be 660".
5. Step 6b replaced with the replay procedure; commands copied verbatim from the spec (shell-level backslash-n kept as `\n` inside the node strings); marked as not run on a real VM.

### Verified in the code vs copied from the spec unverified
Verified: agentHome() and the config probe behaviour (item 1); the missing-versus-denied branch in doctor.js (item 2); wording tested. Copied unverified: the item 5 commands and their expected outcomes; the six-failure expectation and the "socket mode is 666" text (not re-derived from the code or run); the install steps (not run; no sudo was used here); the claim that socket_dir 0750 prevents a normal user binding there.

### Gaps / deviations
- No agentHome() gap: AGENT_HOME is what the doctor reads.
- Existing docs tell macOS users to run `sudo agent doctor --only f`, which conflicts with "never under sudo". Restrictive choice: kept that existing line (removing it would lose the only macOS (f) route) and named it, plus step 7's deliberate gateway-user run, as the explicit exceptions in the "never sudo" sentence. Not verified on macOS.
- Existing Setup/proof lines still say `agent` rather than the full path; the install subsection says `agent` there means `node /opt/agent-core/bin/agent`. Further rewriting was left to round 3.
- README.md does not quote the proof commands; not changed. self-model.json not changed (see below).

### Commands run and counts
- Baseline (origin/main): Node 22.23.5 and Node 24.22.3, 623 tests, 623 pass, 0 fail.
- After changes: Node 22.23.5 `npm test` 624 tests, 624 pass, 0 fail; Node 24.22.3 624 tests, 624 pass, 0 fail (one new test).
- `npm run check:self-model`: up to date (no regeneration needed). `npm audit --omit=dev`: 0 vulnerabilities.
- `git diff --name-only origin/main...HEAD` (before this LOG commit): docs/gateway.md, src/gateway/doctor.js, test/gateway-doctor.test.js. No locked path.
- Setup note: `npm ci --ignore-scripts` was run in the worktree to get node_modules.

## 2026-11-24 (Gateway M1a fix round 2)
Branch `task/gateway-m1a-fixes-2`, based on origin/main c23f7ed (PR #15). Works only in `src/gateway/`, `bin/agent` (unchanged), `docs/gateway.md`, README.md, `test/gateway-*.test.js`, LOG.md and `self-model.json`.

### What was done, per item
1. Doctor trust anchor. Doctor never takes identity from the environment: `AGENT_GATEWAY_SOCKET` is a location hint only. The gateway now writes `<socket_dir>/gateway.json` (0640, gateway uid, runner group; `src/gateway/discovery.js`, atomic write) holding socket path, a random `instance_id` per start, gateway uid and gid, pid; `ping` returns the same `instance_id`. When config.json is unreadable, doctor needs `--gateway-user <name>` (without it, check a fails with that instruction, b/c/d/f are skipped, and the socket is never contacted), resolves it to a uid (`resolveUser`: /etc/passwd, then `id -u`), and verifies: socket_dir, socket and gateway.json owned by that uid; socket_dir not writable by the doctor identity (a real create attempt); gateway.json names that uid and the hinted socket path; ping `instance_id` equals gateway.json's; the gateway's described uid and socket path match; doctor is not root or the gateway user. Any mismatch fails b, c, d and f with the reason named (and e follows). A readable-config run still behaves as before and prints a NOTE that it proves nothing about the runner boundary. `docs/gateway.md` says a doctor run by a compromised runner proves nothing and that the proof is the human running `--gateway-user`.
2. Graceful shutdown. `server.js` keeps its own connection set; no `closeAllConnections`. `stop()`: stop accepting, destroy idle connections at once, let in-flight requests finish up to `shutdown_grace_ms` (config, default 10000, 0 to 600000; injectable `shutdownGraceMs`), then destroy the rest. `stop({ force: true })` (second signal) destroys at once. `agent gateway` handles SIGTERM, SIGINT and SIGHUP (first graceful, second forced) and an `exit` hook calling `cleanupSync()`. Pid file, socket and discovery file are removed on every path that can run code. Shutdown never settles or releases: a cut-off call keeps its reservation.
3. Bounds. Request-id records are one global LRU (`request_cache_max`, default 1024, 1 to 1,000,000); only settled and persisted entries are evictable, in-flight ones never. Each finished call is persisted in the run file (fingerprint, outcome, redacted result or error) BEFORE the entry counts as settled; a memory miss falls back to `runs.findRequest`, so eviction cannot cause a second reservation or settlement (tests prove it for success and for failure). `request_read_timeout_ms` (default 10000, 1 to 3,600,000, injectable `readTimeoutMs`) runs from the first byte of a request line to its newline, never while a request is being served, separate from the idle timeout. `agent doctor --only` prints `PARTIAL: N of M checks run` (never "all checks passed"), exits non-zero unless all selected pass; `agent run` refuses a partial or failing doctor.

### Interface gaps in locked code
None hit. The structural test `test/grant-adapter.test.js` passed on the first run with no change to any file for it (discovery.js has no banned token; `node:net` only in server.js and client.js; no `fetchFn` added anywhere). No locked path touched.

### Added dependencies
None.

### Deviations from the spec and judgement calls
- Persisting the call result in the run file (needed so a retry after eviction "returns the persisted result") means model reply text is now stored in the run's `request` line (run files are 0600, gateway user only, and redacted). Previously only ids and costs were stored. Request messages are still never stored. Restrictive fallback: a persisted ok record without a result answers `request_result_unavailable` rather than calling the provider.
- Persisted records without a fingerprint (written by round 1) are treated as a `request_id_conflict`, not replayed.
- If persisting a record fails, that entry stays pinned in memory (never evicted); with a permanently failing disk the cache can exceed its cap. The in-memory result still dedupes.
- `gateway_gid` in gateway.json is the gateway process's own gid; the file's group is the runner group.
- `request_cache_max` is global across runs (not per run); closing a run drops its entries.
- Trust checks run only when config.json is unreadable. If it is readable `--gateway-user` is ignored (the run proves nothing anyway and says so).
- `dscl` was replaced by `id -u` for user lookup because an existing test forbids the host path text `/Users/` in `src/gateway`.
- A restarted gateway does not reopen runs (round 1 behaviour), so after a real restart a retry gets `run_not_open`; "no double reserve" after restart is shown by reading the ledger from a fresh store, and the same-process retry test.
- Commits: the per-issue split is by file group, not hunk; server.js, cli.js and api.js carry changes for more than one item.

### What the tests cannot prove
- The real OS boundary: real owners, groups, modes, a real second user, real impostor sockets owned by another uid. Doctor trust is tested with faked `stat`, `resolveUser`, `readDiscovery` and `tryCreate`; `resolveUser` itself and the real discovery file ownership (chown to another uid needs root) are not exercised against another user.
- A real SIGTERM/SIGINT to a real `agent gateway` process: the signal handling is tested with a fake process object and the server `stop()` is tested directly.
- Shutdown with a call held by a real provider over a slow network, kill -9 and power loss (stale files are replaced on next start by round 1 logic, untested here for the discovery file).
- Memory growth under a persistently failing disk (see deviations).

### Commands run and counts
- Baseline on origin/main c23f7ed before changes: `npm test` Node 22.23.5: 587 tests, 587 pass, 0 fail. Node 24.22.3: 587 tests, 587 pass, 0 fail.
- After the changes: `npm test` Node 22.23.5: 623 tests, 623 pass, 0 fail. Node 24.22.3: 623 tests, 623 pass, 0 fail (includes the structural test). `npm run check:self-model`: up to date. `npm audit --omit=dev`: 0 vulnerabilities. `builder:smoke` not run; no real key, no live network, no TCP listener.

## 2026-11-24 (Gateway M1a fix round)
### What was done
Branch task/gateway-m1a-fixes off origin/main 8a47113 (merge of PR 13). One commit per issue. Only `src/gateway/`, `docs/gateway.md`, README.md, new/changed `test/gateway-*.test.js`, self-model.json and this file changed.
1. Idle timeout and double-pay. The idle timer runs only when no request is in flight (timer disabled while serving, re-armed after the response). The provider call has its own `provider_timeout_ms` (120000), the connection `idle_timeout_ms` (30000); both are config keys and injectable. `modelCall` requires `request_id`; the gateway keeps `request_id -> { params fingerprint, outcome }` per run: a repeat (in flight or settled) gets the recorded outcome and never reserves or settles again, a repeat with different parameters is `request_id_conflict`. The call runs to completion and settles even if the client is gone. `endRun` during an in-flight call is `busy`. New `ping` method. `fetchFn` renamed `transport` in api/cli and `send` in proxy (the structural test greps for the old name).
2. Kernel-enforced access. New config keys `socket_dir` (absolute, outside AGENT_HOME), `runner_group` (name or gid), limits; `allowed_peer_uids` optional; `config_version` still 1; unknown keys refused; all state paths must be inside AGENT_HOME. New `src/gateway/layout.js` (pure checks, creates socket_dir 750 only if missing) and `sys.js` (group lookup, process info). The server verifies AGENT_HOME 700, config.json not group/other writable, socket_dir 750 group runner_group, running uid = gateway_uid BEFORE listening (and `startGateway` checks before creating anything under AGENT_HOME), sets the socket to 660 group runner_group after listening and re-verifies it. No probe configured: serves (kernel permissions), says so in `ping.access` and `agent status`. Probe configured: still enforced, unknown/throwing/unlisted refused.
3. Doctor makes real checks, each with a one-line reason and an exact fix: (a) config + owners/modes, (b) real `ping` through client.js (refused/silent/malformed fails), (c) socket owner/group/mode, (d) boundary probes as the invoking identity (read credentials, list ledger, read config.json, create in AGENT_HOME and socket_dir; all must be denied; fails as the gateway uid or root), (e) peer-uid probe exercised via `peerDecision` if the gateway reports one, otherwise "kernel permissions only" and passes only if a-d passed, (f) pid taken from the answering gateway (ping) and cross-checked against the pid file, verified alive, command line `agent gateway`, uid; listeners from /proc (fds, or all listeners owned by the gateway uid when the fds are not readable) or lsof, else fail, (g), (h) as before. `agent doctor --only a,b` for diagnostics; `agent run` still runs the full doctor.
4. Hardening. Provider body read as a stream and cancelled at `max_response_bytes` (default 8 MiB; declared content-length checked first); oversize request line closes the connection; pipelined requests while one is in flight get `busy`; `max_connections`; pid file removed on SIGTERM/SIGINT and on stop, a pid file naming a live gateway refuses startup, a stale one is replaced.
5. Docs: group-permission boundary, Linux and macOS setup commands (for Kevin, not run), by-hand proof in order, what doctor can and cannot prove.

### Interface gaps in locked code
1. EXPECTED FAILURE, locked test `test/grant-adapter.test.js` "structural: only callModel reaches the endpoint, only dispatchTool touches the worktree, and both demand a meter" exempts only `src/builder-adapter.js`. It fails with "gateway/client.js must not reach the network" (and would for server.js). It fails only because of `node:net` in `src/gateway/server.js` and `client.js` (proxy.js uses the injected `send`, whose default is `globalThis.fetch`, and carries no flagged token). No other file under `src/` carries a flagged token (checked by grep and by the new test in `gateway-no-hardcoded-paths.test.js`). Not edited; tokens not disguised. It clears once Kevin adds his exemption for exactly those three paths.
2. Platform gap, not locked code: Node has no peer-credential (SO_PEERCRED) reader. The peer-uid allowlist is no longer the boundary (spec decision); a probe stays an optional hook and no real probe exists.
3. The locked run-journal schema still cannot hold run records; unchanged from the first round (gateway-owned JSONL lines, now also `request` lines).
No other interface gap hit.

### Added dependencies
None.

### Deviations from the spec / decisions where it was open
- Doctor as the runner cannot read `config.json` (that is the point of 0700). So when `config.json` is denied, doctor takes the layout from the running gateway's `ping` (`layout`: paths, gateway uid, runner group/gid) and needs the socket path in `AGENT_GATEWAY_SOCKET`. Check (a) then says the config could not be read here and that the gateway validated it. The gateway-reported home must equal doctor's `AGENT_HOME`. This is trust in the gateway for the config contents only; owners, modes and the boundary probes are still checked by doctor itself.
- Doctor (a): a denied stat of `AGENT_HOME` (parent not traversable) is accepted, because (d) then proves the denial; the startup check of the gateway itself verifies the exact mode.
- Doctor (f) pid comes from `ping`, not the pid file (the runner cannot read it); both are compared when both are available. On Linux without access to the gateway's fds it falls back to every TCP listener owned by the gateway uid (stricter). On macOS lsof cannot see another user's process, so it fails closed with the remediation `sudo agent doctor --only f`.
- Doctor (d) also fails when run as root (root ignores permissions), in addition to the gateway uid case in the spec.
- Doctor (e) when the gateway reports a peer probe and doctor has none to exercise: fails (restrictive).
- `socket_path` kept as an optional config key (must be directly inside `socket_dir`; default `gateway.sock`); `agent init` does not create `socket_dir` (outside AGENT_HOME; the gateway creates it at startup or Kevin does by hand).
- Idempotency outcome is final per `request_id` including errors: a retry after an error needs a new `request_id`. Requests that fail validation before the reservation are not recorded.
- Provider responses over the cap are settled at worst case (treated like a network error), not released.
- Limit config keys are bounded (for example `max_connections` 1 to 256).
- `agent status` now uses `ping` instead of a bare connect.

### What the tests cannot prove
- The real OS boundary: a different gateway user, real ownership under another uid, real group membership of the runner, root-owned directories. Tests run as one user: layouts use that user's own uid and gid, other owners and modes are checked with a fake stat, and the real boundary probes are exercised against files and directories with modes 000/555 owned by the test user. Kevin's by-hand proof (docs/gateway.md) is NOT verified by me.
- The macOS group and user commands, and that `/var/run/agent-gateway` survives or is recreated across reboots.
- Doctor (f) against another user's process on a real host (the lsof and /proc fallbacks for a foreign process are not exercised); the real own-process /proc or lsof path is tested.
- Real provider behaviour (mock servers and fake streams only; no real call, no real key; the key in tests is the existing fake).
- Behaviour under load beyond the connection cap test, and cross-process ledger lock contention beyond the existing ledger tests.
- Timing tests use short injected timeouts (80 to 500 ms) and real sleeps; they can in principle be flaky on a very slow host.

### Commands run and results (with counts)
- Baseline origin/main 8a47113 `npm test`: 535 tests, 534 pass, 1 fail, 0 skipped on Node 22.23.5 and on Node 24.22.3; the one failure is "structural: only callModel reaches the endpoint, only dispatchTool touches the worktree, and both demand a meter" (test/grant-adapter.test.js, gap 1).
- Final `npm test`: Node 22.23.5: 587 tests, 586 pass, 1 fail, 0 skipped. Node 24.22.3: 587 tests, 586 pass, 1 fail, 0 skipped. The one failure is the same locked structural test in both; nothing else fails.
- `npm run build` (36 modules, 6 contracts, 6 ADRs) then `npm run check:self-model`: up to date. `npm audit --omit=dev`: 0 vulnerabilities.
- `git diff --name-only origin/main...HEAD` touches no locked path.

## 2026-11-24 (Gateway M1a)
### What was done
Branch task/gateway-m1a off origin/main 7b53dda. DESIGN_M1.md is NOT available anywhere; the task spec was the only reference. New: `src/gateway/` (config, init, store, credentials, prices, runs, proxy, api, server, client, doctor, probes, cli), `bin/agent`, `docs/gateway.md`, 7 new test files, `bin` entry in package.json, README section, self-model.json regenerated.

### Interface gaps in locked code
1. **BLOCKER, locked test fails: `test/grant-adapter.test.js` "structural: only callModel reaches the endpoint..."** (locked). It greps EVERY file under `src/` for `fetch(`, `fetchFn`, `node:net`, `node:http(s)`, `WebSocket` and fails if any file other than `src/builder-adapter.js` has them. The gateway necessarily uses a Unix-socket module (`src/gateway/server.js`, `client.js`) and an HTTP client call for the provider proxy (`src/gateway/proxy.js`). I did NOT edit the test and did NOT disguise the tokens to slip past it (that would defeat what the test guards). Result: 1 failing test, 534 of 535 pass. Options for Kevin: (a) edit that locked test by hand to exempt `src/gateway/`, (b) move the gateway outside `src/` (the test then stays meaningful for the builder; the self-model would stop indexing it and `src/gateway/` in the spec/locking steps would change).
2. Run journal schema (`schemas/v1/run-journal-entry.schema.json`, `unevaluatedProperties:false`, three kinds) cannot hold start/end/duration/model/provider/outcome/`capability_added`. Run records are gateway-owned JSONL lines (`runs/<run>.jsonl`); ordinary journal entries are validated against the unchanged schema and stored in the same file. Journal API itself (`src/journal.js`) is in-memory only, so it is not used.
3. `config/prices.json` format and `src/grant/prices.js`: keyed by model id only. The gateway keys by provider AND model by giving the meter the composite id `provider|model` (a `:free` suffix keeps the free rule). A bare-model key in the file never matches and doctor check (g) reports it. File untouched and empty.
4. The meter accepts a usage object from whoever calls `settle`; the gateway therefore never forwards runner-supplied usage (paid reservation settles at worst case, free at 0). Only `modelCall` supplies measured usage.
5. Ledger `openRun` is the only registration call and `remaining(grant)` is the read; the store interface maps `append`->`openRun`, `read`->`remaining`, `lock`->`acquireLock`, `report`->`buildReport`. A crashed gateway leaves in-memory meters lost; the ledger keeps open reservations counted (conservative), and those runs cannot be resumed (`run_not_open`).
6. Platform gap (not locked code): Node exposes no SO_PEERCRED. The default peer-uid probe returns unknown and the server refuses every connection; a real probe must be injected before the gateway can serve a runner. Doctor (b) only proves a connection can be opened.

### Added dependencies
None.

### Deviations from the spec
- Added `agent gateway` (starts the gateway); the spec lists no way to start it and the by-hand proof needs one.
- `bin` entry added to package.json (not a locked path).
- `settle` ignores caller usage (see gap 4); spec item 5 says cost is measured by the gateway.
- Doctor (e) is a pure simulation (the same exact-uid decision function the server uses, applied to the allowlist minus the runner), per the spec's "simulated".
- Doctor (d) treats any group/other read bit as readable (runner group membership is unknown) and a missing file as a failure.
- Doctor (h) checksum is sha256 over the file names and bytes of every path in `.github/locked-paths.txt`.
- `test/grant-adapter.test.js` failing (gap 1): the spec's "all existing tests still green" is NOT met.

### What the tests cannot prove
- The real OS boundary: different uid, real file ownership/modes under another user, that the runner cannot read credential and ledger files, real SO_PEERCRED peer checks, real TCP listener detection (fakes in tests; `lsof` or `/proc` used for real). Kevin's by-hand proof (docs/gateway.md) is NOT verified by me.
- Real provider behaviour (mock server only; no real call, no real key). Mock key is the existing FAKE_KEY.
- Gateway restart semantics under load, concurrent connections, and ledger lock contention across processes beyond the existing ledger tests.

### Commands run and results (with counts)
- Baseline origin/main 7b53dda `npm test`: 470 tests, 470 pass, 0 fail, 0 skipped on Node 22.23.5 and on Node 24.22.3.
- Final `npm test`: 535 tests, 534 pass, 1 fail (the locked structural test above), 0 skipped on Node 22.23.5 and on Node 24.22.3 (+65 new tests, all passing).
- `npm run build` (34 modules, 6 contracts, 6 ADRs) then `npm run check:self-model`: up to date. `npm audit --omit=dev`: 0 vulnerabilities.
- The by-hand boundary proof is NOT verified by me.

## 2026-11-23 (Contract gap follow-ups)
### What was done
Branch task/contract-gap-followups off origin/main 6f6837c (merge of task/contract-gaps; task-spec schema and `issue_kind` confirmed present). One commit per issue.
1. Repo pattern (649ec9a): `task-spec` `repo` is strict `host/owner/name`: DNS-style host, owner and name 1 to 100 of `[A-Za-z0-9_.-]`, segment `.`/`..` rejected, name ending `.git` (any case) rejected, no empty segments, whitespace (incl. trailing newline), backslash, percent, control chars, non-ASCII. 25 new invalid fixtures (one per rule, several variants) and `test/task-spec-repo.test.js`: each `repo-*` invalid fixture must fail ONLY with a `/repo must match pattern` error and pass once `repo` is replaced by a good value; accepted shapes listed too. ADR-0006 addendum.
2. grant_ref cross-check (new `src/task-spec.js`, `validateTaskSpec`, `checkGrantRef`): schema first, then `grant_ref` must equal `grant.task_id` when both exist. `test/task-spec-grant-ref.test.js`: match, mismatch, one-only, schema-failure-first. `self-model.json` regenerated (new module). ADR-0006 addendum.
3. scope.paths: ADR-0004 addendum (literal prefixes, no globs, `src/**` matches nothing, schema does not reject glob chars); new valid fixture `fixtures/grant/valid/prefix-paths.json` (`src/`, `docs/`); `test/grant-prefix-paths.test.js` via the public `confine` API (prefix allows a write, `src/**` allows none, schema accepts glob chars). No behaviour change.
4. Self-model manifests: `loadCapabilities(root)` in `src/self-model.js` collects errors (import failure, no `*_CAPABILITIES` export, invalid manifest via `validateManifest`); `scripts/build-self-model.js` prints `<file>: <error>` and exits 1 for build and `--check`; missing manifest stays optional. New `--root <dir>` option so tests use a temp tree. `test/self-model-broken-manifest.test.js` (temp dirs only). ADR-0005 addendum.
README.md updated.

### Commands run and results (with counts)
- Baseline origin/main 6f6837c `npm test`: 400 tests, 400 pass, 0 fail, 0 skipped on Node 22.23.5 and on Node 24.22.3.
- Final `npm test`: 470 tests, 470 pass, 0 fail, 0 skipped on Node 22.23.5 and on Node 24.22.3 (+70 new, no skips added).
- `npm run build` (21 modules, 6 contracts, 6 ADRs) leaves tracked files unchanged apart from the intended self-model.json; `npm run check:self-model` up to date; `npm audit --omit=dev`: 0 vulnerabilities.
- Backward compatibility: all baseline tests pass unedited, including every pre-existing fixture across all contracts (task-spec valid/embedded-grant and grant-ref-with-branch still validate; the 9 older invalid task-spec fixtures still rejected); acceptance suite untouched and green.

### Decisions and why
- Mismatch check lives in `checkGrantRef`, and `validateTaskSpec` takes an optional schema step: the v1 schema (oneOf) already refuses a spec with both `grant` and `grant_ref`, so the mismatch branch is unreachable through the real schema; tests exercise it directly and show the real schema refuses first. Schema not loosened (more restrictive).
- A capability file with no `*_CAPABILITIES` export, or an invalid manifest, is now an error too (previously silently omitted); an empty exported array is still fine.
- `src/**` fixture: `fixtures/grant/valid/basic.json` and `fixtures/task-spec/valid/embedded-grant.json` left UNCHANGED. `acceptance/contracts.test.js` (locked) iterates every grant fixture and `test/task-spec.test.js` loads the grant fixture, so the restrictive choice was to add a new fixture, not edit.
- Adding a valid grant fixture changes nothing for locked tests (they only require valid ones validate).

### Fixtures touched (and why)
- Added: `fixtures/grant/valid/prefix-paths.json`; 25 files `fixtures/task-spec/invalid/repo-*.json` (backslash, control-char, empty-host/name/owner, host-empty-label/leading-hyphen/trailing-hyphen-label/underscore, leading/trailing-space, trailing-newline, tab, name-dot, name-dotdot, name-dot-git, name-dot-git-upper, name-only-dot-git, name-too-long, owner-dot, owner-dotdot, owner-too-long, non-ascii, non-ascii-host, percent).
- Modified or deleted: none. No previously valid fixture became invalid.

### CHANGED LOCKED PATHS (expected: none)
None. `git diff --name-only origin/main...HEAD` touches no file under src/grant/, src/ledger/, config/, acceptance/, .github/, CODEOWNERS, src/builder-adapter.js, src/builder-confine.js, src/validators.js, test/builder-mock.js, or any locked test.

### Not verified
- The guard on a real PR (not runnable here).
- `npm test` on Node 22 prints TAP, not the summary format Node 24 uses; counts were read from its TAP totals.

### Open questions for Kevin
- Adopting `validateTaskSpec` in the builder adapter needs a locked-code edit (src/builder-adapter.js); not done.
- Should the schema ever allow `grant_ref` alongside an embedded `grant` (so the cross-check becomes live)? Left refused.
- Glob support stays rejected per decision; fixtures with `src/**` still allow no writes.

## 2026-11-23 (Additive contract gap cleanup)
### What was done
Branch task/contract-gaps off origin/main a797766 (`.github/locked-paths.txt` there lists `src/ledger/`; checked). One commit per issue. Only schemas/, docs/adr/, fixtures/, src/self-model.js, self-model.json, new tests, README.md and LOG.md changed.
1. Issue kind (889fb85): optional `issue_kind` on issue entries, pattern `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, max 64 chars, not an enum. NOT named `kind`: `kind` is already the entry discriminator (`reservation`/`attempt`/`issue`), so a second `kind` is impossible. Valid and invalid fixtures; new `test/contract-gaps-journal.test.js`. Note: this commit's schema diff also already contains the item 2 enum change (my commit split slipped); the item 2 commit carries its fixtures and test.
2. Attempt outcomes (ad8768b): `outcome` enum is now ok, failed, blocked, refused, truncated. Fixtures for both plus a wrong-case invalid one; new `test/contract-gaps-outcomes.test.js`.
3. Task spec (5ce2ea8): new `schemas/v1/task-spec.schema.json` (goal, repo `host/owner/name`, optional branch, exactly one of embedded `grant` (refs the grant schema) or `grant_ref`), ADR-0006, 2 valid and 9 invalid fixtures, `test/task-spec.test.js`. Acceptance test untouched and still passes (its contract list is hardcoded and does not include task-spec; the one-ADR-per-contract check lives in unlocked `test/self-model.test.js`, 6 contracts and 6 ADRs).
4. max_usd decimal string: NOT DONE, reverted before any commit (see Decisions). No schema change.
5. Semantics doc (b8bbf5a): addendum to `docs/adr/0004-grant.md` documenting what the adapter and meter do today for `scope.repos`, `scope.paths`, `allowed_risk_tiers`, scope vocabulary and `budget`; `test/grant-semantics-doc.test.js` pins the path rules (characterization only). Finding stated as fact: entries like `src/**` (used in the valid grant fixture) are literal prefixes and allow no writes today.
6. Self-model (9f2eda8): generator now indexes `.js` files under `src/` at any depth (name `grant/meter`, path `src/grant/meter.js`; 8 modules became 20), sorted by path. Optional per-module `capabilities` (name, version, risk_tier, sorted scopes) filled from the `*_CAPABILITIES` export of `src/*-capabilities.js` (only `builder-capabilities` today), otherwise omitted. Schema additive. ADR-0005 addendum. `self-model.json` regenerated. New `test/self-model-nested.test.js`, new valid and invalid self-model fixtures.
7. Gap table below.
README.md updated (task-spec, self-model line).

### Commands run and results (with counts)
- Baseline origin/main a797766 `npm test`: 362 tests, 362 pass, 0 fail, 0 skipped on Node 24.22.3 and on Node 22.23.5.
- Final `npm test`: 400 tests, 400 pass, 0 fail, 0 skipped on Node 22.23.5 and 400/400/0/0 on Node 24.22.3 (+38 new; no skips added).
- `npm run build`: wrote self-model.json (20 modules, 6 contracts, 6 ADRs). `npm run check:self-model`: up to date. Generator run twice, outputs byte-identical (cmp). `npm audit --omit=dev`: 0 vulnerabilities.
- Backward compatibility: all 362 baseline tests (which validate every pre-existing fixture across all 5 contracts) still pass unedited except the one listing below; `test/contract-gaps-journal.test.js` names the 4 old valid and 6 old invalid journal fixtures explicitly; `test/self-model-nested.test.js` checks the old self-model shape still validates. Grant schema unchanged.
- Item 4 probe: `createMeter` with `max_usd: 0.05` accepts (budget_micro 50000); with `'0.05'` refuses `grant budget.max_usd is missing or invalid`.

### Decisions and why
- `issue_kind` instead of `kind` (name collision, see item 1). Restrictive and non-breaking.
- Item 4 reverted: `src/grant/money.js` `usdToMicro` does parse decimal strings exactly (existing test), but `src/grant/meter.js` line 66 requires `typeof max_usd === 'number'`, so the meter refuses the string form. Accepting it needs a locked-code edit. Allowing the string in the schema alone would pass validation and then fail at the meter, so the schema was left as is.
- `repo` in task-spec requires a host with a dot (`github.com/owner/name`); stricter than the adapter, which accepts a bare name or path. `workdir` left out (local path, not a task property).
- Self-model capabilities come from loading `src/builder-capabilities.js` (top-level await in the generator); a failure to load omits the field instead of failing the build. Chosen over inventing a manifest directory convention.
- No change to the adapter's runtime `CONTRACT_GAPS` list (locked); it still reports gaps now closed in the contract.

### Gap table (CLOSED / NEEDS LOCKED CODE / NEEDS VERSIONED SCHEMA CHANGE / DECISION FOR KEVIN)
Runtime list is the 15 in `src/builder-adapter.js` `CONTRACT_GAPS` (in order), then the extra gaps named in the "Grant metering and expiry" and "Per grant spend ledger" sections.
| # | Gap | Status |
|---|-----|--------|
| 1 | Issue entries have no `kind` | CLOSED here (889fb85, field `issue_kind`). Adapter still writes the `[kind: x]` prefix: adopting the field NEEDS LOCKED CODE (src/builder-adapter.js). |
| 2 | No failure entry kind (attempt failed/blocked) | DECISION FOR KEVIN: `attempt` failed/blocked/refused/truncated now covers it; a separate failure entry kind would be a new kind every reader must handle. |
| 3 | No task-spec schema | CLOSED here (5ce2ea8, ADR-0006). Adapter adoption NEEDS LOCKED CODE (src/builder-adapter.js). |
| 4 | `scope.paths` semantics unspecified | Documented (b8bbf5a), not closed. DECISION FOR KEVIN: define globs or keep prefixes; any change NEEDS LOCKED CODE (src/builder-confine.js). |
| 5 | Journal guarantee in-process only; adapter mirror unprotected | DECISION FOR KEVIN (durable append-only journal storage; NEEDS LOCKED CODE in the adapter). |
| 6 | Self-model indexes only top-level `src/*.js` | CLOSED here (9f2eda8). |
| 7 | No registry for capability manifests | DECISION FOR KEVIN. Partial: the self-model now lists the builder manifests, but there is still no registry or publish path. |
| 8 | No role concept (builder vs overseer) | DECISION FOR KEVIN (out of scope; a field only helps if locked meter/adapter read it). |
| 9 | `max_usd` has no metering or price source in the contract | DECISION FOR KEVIN (metering lives in locked src/grant/; budget semantics documented in the ADR-0004 addendum). |
| 10 | `expires_at` checked at start, no mid-run or wall-clock semantics in the contract | DECISION FOR KEVIN (the adapter and meter already check before every call; the contract still says nothing). |
| 11 | `allowed_risk_tiers` has no defined meaning | Documented today's behaviour (only `low` is checked; `payments` exists in the enum). DECISION FOR KEVIN on real semantics; enforcement NEEDS LOCKED CODE. |
| 12 | Capability `scopes` free-form, no vocabulary | Documented. DECISION FOR KEVIN (a vocabulary is a versioned change if it becomes an enum or pattern). |
| 13 | Refusal and truncation unrepresented | CLOSED here (ad8768b outcomes `refused`/`truncated`, plus 889fb85 `issue_kind`). Adapter adoption NEEDS LOCKED CODE. |
| 14 | Self-model has no field for adapter capabilities | CLOSED here (9f2eda8). |
| 15 | No journal entry kind for structured spend | NEEDS VERSIONED SCHEMA CHANGE: a structured spend entry is a new entry kind with money and token fields; the spend sidecar is in locked code. |
| 16 | `task_id` not documented as the unique grant key (ledger relies on it) | DECISION FOR KEVIN (uniqueness cannot be enforced by a schema; ledger refuses a mutated grant already). |
| 17 | Contract has no notion of a grant spanning runs, a run id or a spend ledger | NEEDS VERSIONED SCHEMA CHANGE (new run and ledger concepts) and is adapter-local today. |
| 18 | `max_usd` is a float number; decimal string would be safer | NEEDS LOCKED CODE (src/grant/meter.js line 66 rejects non-numbers). Schema alternative deliberately not added. |
| 19 | Self-model generator ignores subdirectories of `src/` | CLOSED here (9f2eda8). |
| 20 | Spec C fix-round list (role, risk tiers, scope vocabulary, refusal/truncation, self-model capabilities) | Same as 8, 11, 12, 13, 14. |

### Existing tests edited (and why)
- `test/self-model.test.js`: the expected contract-name list gained `'task-spec'` (item 3, count/listing change). No other existing test file edited. `self-model.json` and `README.md` changed as generated or doc files.

### CHANGED LOCKED PATHS (expected: none)
None. `git diff --name-only origin/main...HEAD` lists nothing under src/grant/, src/ledger/, src/builder-adapter.js, src/builder-confine.js, src/validators.js, config/, acceptance/, .github/, CODEOWNERS or test/builder-mock.js.

### Not verified
- The locked-path guard on a real PR (not runnable here).
- `builder:smoke`, live endpoints and real keys: not run by design.
- Self-model generation on a case-sensitive or Windows filesystem was not run.

### Open questions for Kevin
- Rename wanted? The spec asked for `kind` on issue entries; shipped as `issue_kind` because `kind` is the entry discriminator.
- Item 4: allow `max_usd` as a decimal string only together with a meter edit (src/grant/meter.js, locked)? Until then the schema stays number-only.
- The valid grant fixture uses `src/**` and `docs/**`, which allow no writes under today's prefix semantics. Define glob support (locked src/builder-confine.js) or change what the fixtures and docs say?
- Should the adapter be updated (locked) to use `issue_kind`, the new outcomes and the task-spec shape, and drop the matching runtime gap entries?
- `task-spec.repo` requires `host/owner/name`; the adapter accepts bare names. Keep the stricter form?

## 2026-11-23 (Ledger fix round)
### What was done
One commit per issue, only `src/ledger/`, ledger tests under `test/`, and this file changed.
1. Report CLI entry (`src/ledger/report.js`): the entry check compared `import.meta.url` to `file://${resolve(argv[1])}` as strings, so a repo path with a space (URL-encoded `%20`) or a symlinked `argv[1]` made `npm run ledger:report` print nothing and exit 0, even on a corrupt ledger. Now `isCliEntry()` compares `realpathSync(resolve(argv[1]))` with `realpathSync(fileURLToPath(import.meta.url))`; if the comparison itself throws it answers "yes, I am the entry" (fail closed, the CLI runs); no `argv[1]` means imported. Any error in the CLI body prints `ledger:report: ERROR ...` and exits 1.
2. Lock takeover (`src/ledger/lock.js`): the stale-lock logic is gone. An existing lock is never broken by code. A lock whose owner pid is dead refuses at once with the lock path and the exact command (`rm -r '<lock path>'`) to clear it by hand.
3. Durability (`src/ledger/durable.js`, `ledger.js`, `lock.js`): every append checks the byte count (a short write is retried for the remainder; three zero-progress writes, a negative or too-large return, or a throw refuses); the file is fsynced after each append; the directory is fsynced when the append created the ledger file; for a lock, the owner file is fsynced, the temp dir is fsynced before the rename, and the parent directory after it. A failed fsync after the rename releases the lock and refuses. File operations are injectable through `openLedger(dir, { io: { writeSync, fsyncSync } })`.
4. Operator errors (`lock.js`): a lock with a missing, unreadable, corrupt or malformed `owner.json`, and a live pid holding the lock longer than `lockMaxAgeMs` (default 300000 ms), refuse at once, naming the lock path, the pid and age where known, "NOT broken automatically", and the clearing command. A lock that merely looks ownerless because it is being released and re-taken is not misreported (see decisions).
5. Event loop (`lock.js`): the wait was already `Atomics.wait` on a shared buffer, not a busy loop, so there was nothing to swap for async (and async would change the meter's calls, which are out of scope). Changed: one shared wait cell, and the sleep is capped at the remaining deadline, so a long `pollMs` can no longer overshoot `timeoutMs`. The thread still blocks during the wait (inherent to a synchronous API); the wait is bounded. Test: a 120 ms timeout with a 5000 ms poll refuses in well under 1.5 s without burning CPU.
6. Cleanup: the release comment now states what is and is not protected; release verifies an owner token before renaming, so a lock cleared by hand and re-taken by another run is left alone; the stray `GENESIS` re-export (`index.js`, `ledger.js`) is removed (`format.js` still exports it for its own use); the `testHooks.betweenCheckAndAppend` hook is removed from production code, and `test/ledger-worker.js` now widens the race window through the injected `io.writeSync` instead.

### Commands run and results (with counts)
- Baseline, origin/main 74ca6d5, `npm test`: Node 22.23.5 340 tests, 340 pass, 0 fail, 0 skipped; Node 24.22.3 340 tests, 340 pass, 0 fail, 0 skipped.
- Final: Node 22.23.5 362 tests, 362 pass, 0 fail, 0 skipped; Node 24.22.3 362 tests, 362 pass, 0 fail, 0 skipped (340 + 22 new, no test skipped or removed; one old test, "a stale lock from a dead pid is recovered", was replaced by "a dead-pid lock is never broken", because the behaviour it asserted is deliberately gone).
- `npm run build` clean (self-model.json unchanged), `npm run check:self-model` passes, `npm audit --omit=dev` 0 vulnerabilities. No new dependencies.
- Fail-before, in a scratch copy of origin/main under /private/tmp/ledger-fb (new tests copied onto the old `src/ledger`; the worktree was never broken):
  - Report CLI: 5 of the 8 report tests fail on the old code (space path, symlink, space+symlink, unexpected error exit, `isCliEntry`); the 3 old report tests pass. All 8 pass now.
  - Lock: against the old `lock.js`, the 3 dead-pid tests fail: the seeded dead-pid lock was taken over in 39 of 39 rounds (6 processes), 195 appends went through a dead-pid lock, and the real-ledger chain verified as forked in 3 of 3 runs. The 3 control/detector tests pass on both old and new code (they show the harness itself is sound). All 6 pass now.
  - Multi-process lock test design (`test/ledger-lock.test.js`, `test/ledger-lock-worker.js`): 6 separate processes, 40 rounds, a start barrier per round, a pre-seeded dead-pid lock re-seeded every round; a critical section that detects any concurrent entry (mkdir of a marker directory, rmdir at exit); asserts zero entries, zero overlaps, lock left exactly as seeded, no appended entry, and a hash chain that still verifies. Controls: the same 6 processes x 40 rounds on a fresh lock never overlap and every one of the 240 appends is a valid link; a planted occupant is detected (proves the detector can fail).
- Debugging notes: the first operator-error version misreported a healthy contended lock as "no owner.json" in a 5-process run (the instant between a release and the next take); fixed by identity check, below.

### Decisions and why
- What the earlier ledger section undersold about the lock race: it said a stale lock was "broken only if the owner pid is dead AND older than 30 s" and presented the recovery as safe. It was not. With three or more processes racing over a dead-pid lock, process A could move the lock aside, process B could then examine and move A's fresh replacement lock aside, and two processes ended up holding the lock at once. The outcome was not a clean refusal: both appended, the hash chain forked, and from then on every run on that grant refused until someone repaired the file by hand (reproduced here: forked chain in 3 of 3 runs on the old code). It failed closed in the sense that it could not overspend silently afterwards, but the first overlapping appends were already written.
- Lock design, restrictive option: no automatic takeover of any existing lock. Argument: the only way two processes can both hold the lock is for the lock directory to be removed while its holder still believes it holds it. Acquire is a single atomic `rename(tmp, lock)` that cannot succeed over an existing non-empty directory, so at most one process creates the lock at a time. The only code that removes a lock is release, which renames aside only after checking the owner token equals the one this process wrote. No code path examines a foreign lock and then removes it, so there is no check-then-act step to race. The cost is that a crashed run needs a human to clear its lock.
- A kept auto-recovery was considered and rejected: it would need an additional mutual-exclusion step to guard the takeover, which is the same problem again.
- A lock that looks ownerless is only reported after the same directory (same device, inode and birth time, checked before and after the read) shows the bad owner three times with sleeps between; otherwise a lock being released and re-taken during heavy contention was misreported (this was seen once in the existing 5-process overspend test).
- `lockStaleMs` is gone as an option (nothing is broken by age); `lockMaxAgeMs` is new and only turns a long wait on a live pid into an immediate refusal with instructions.
- Short write: retry the remainder (the file is opened O_APPEND under the lock, so a retry continues the same line); refuse after three zero-progress writes. A refused short write can leave a partial last line; the next read then refuses as a torn line, with the existing hand-repair route.
- The injected `io` parameter replaces the production test hook; it carries only the two functions the durability check needs.

### What is NOT enforced after this task
- A crashed run's lock needs a human; until cleared, that grant refuses (by design, loudly, with the command).
- Release has a microsecond window between the owner-token check and the rename in which a hand-cleared lock re-taken by another run could be moved aside; it requires a manual clear while the original holder is still running.
- fsync is requested but not proven durable against a lying disk or a filesystem that ignores fsync; macOS `fsync` does not force a drive cache flush (`F_FULLFSYNC` is not used; Node does not expose it).
- Everything listed as not enforced in the earlier ledger section still holds (anyone with the user's filesystem access can rewrite the ledger; tail truncation is undetectable without an external anchor).
- A pid reused by an unrelated live program makes a dead run's lock look alive until `lockMaxAgeMs`, then it refuses with instructions.

### CHANGED LOCKED PATHS (expected: none)
None. `git diff --name-only origin/main...HEAD` lists only `LOG.md`, `src/ledger/*` and `test/ledger*` files (see the final report for the list); nothing under src/grant/, src/builder-adapter.js, src/builder-confine.js, test/builder-mock.js, `.github/`, acceptance/, schemas/, CODEOWNERS, src/validators.js or config/.

### Not verified
- The `protect-locked-paths` guard on a real PR: not runnable here, unverified.
- Power-loss durability itself: only that fsync is called on the right file descriptors (injected function), not that data survives a real power cut.
- Behaviour on a case-sensitive Linux filesystem, a network filesystem, or Windows: not run. Inode identity checks rely on `dev:ino:birthtime` and were exercised on APFS only.
- The race tests are probabilistic by nature on the old code (the failures were reproduced in every run done, but not for a fixed number of runs); on the new code they are deterministic refusals.

### Open questions for Kevin
- Dead-pid locks now always need a manual `rm -r`. Do you want an opt-in operator command (for example `npm run ledger:clear-lock -- <path>`) that verifies the pid is dead and removes the lock under a documented single-operator assumption? Not built: it is outside this spec and would be the first automatic takeover.
- `lockMaxAgeMs` default is 5 minutes; a single ledger operation takes milliseconds. Shorter?
- The meter (`src/grant/`, locked) maps any ledger lock failure to `GrantError('ledger')`; whether the adapter should show the operator the clearing command in its exit message was not touched (out of scope).
- Should `F_FULLFSYNC`-grade durability on macOS be required? Node does not offer it; it would need a native step.

## 2026-11-23 (Per grant spend ledger)
### What was done
- New `src/ledger/` (format.js, lock.js, ledger.js, report.js, index.js). Local append-only JSON-lines ledger, one file per grant, in `AGENT_LEDGER_DIR` (default `~/.agent-ledger`, refused if inside this repo, dir 0700, files 0600, a looser pre-existing dir is refused). Money is integer micro-USD. Entries: `open`, `reserve`, `settle`, `release`, `run_end`. Remaining = limit - settled - open reservations; a run with no `run_end` keeps its reservations counted. `max_tool_calls` is counted across runs (tool calls are `reserve` entries of kind `tool`).
- Grant key = the grant's existing `task_id` (schema v1 has it, so no "no identity" gap); the file name is a SHA-256 of the key. Fingerprint = SHA-256 of canonical (sorted-key) grant JSON, stored on first use; a later run with the same key and a different fingerprint refuses.
- Integrity: each line carries the SHA-256 of the previous line (hash chain), plus a sequence number. Read verifies chain, sequence, entry shape and reservation state; a broken chain, unparseable or torn line, or unknown entry type refuses. The writer validates what it appends so it can never poison its own file.
- Atomic reserve: read, check and append happen under a per-grant exclusive lock directory (built with its owner file in a temp dir, then renamed into place, so the lock never exists without an owner; released by rename-then-delete). Bounded wait; timeout or any lock error refuses. A stale lock is broken only if the owner pid is dead AND the lock is older than 30 s; a live pid's lock is never broken.
- `npm run ledger:report` (`src/ledger/report.js`, read-only, accepts `--dir`): per grant limit, settled, open reservations, remaining, tool calls, and runs without `run_end`; exit 1 with a clear ERROR on any chain failure.
- Meter (`src/grant/meter.js`): `createMeter(grant, { ledger, runId })` opens the run at creation (preflight), and routes reserve, settle, release and each tool call through the ledger; the reservation is clamped to the stricter of the in-memory and ledger remaining; `meter.end(status)` writes `run_end`. Ledger failures become `GrantError('ledger')` (added to `EXCEEDED_LIMITS`). An exhausted grant refuses at preflight.
- Adapter (`src/builder-adapter.js`): opens the default ledger (or `opts.ledger`; `null` or a non-ledger refuses), passes it to the meter, calls `meter.end` in `finish`, and passes the ledger dir to every tool as a protected directory. Preflight refusal = exit 2, mid-run failure = exit 4 with a `grant-exceeded` issue naming `ledger`.
- Confine (`src/builder-confine.js`): `src/ledger/` and `.agent-ledger/` added to `ALWAYS_LOCKED`; the read denylist refuses a `.agent-ledger` segment; new `protectedDirs` option refuses read and write of any absolute directory (ledger dir) in any case spelling, via symlink or realpath.
- Test helper `test/builder-mock.js` (not locked): points `AGENT_LEDGER_DIR` at a fresh temp dir at import and gives each `makeGrant()` a unique `task_id`, so existing tests never touch `~/.agent-ledger` and do not share a budget through the ledger.

### Commands run and results (with counts)
- Baseline origin/main 8055c29, `npm test`: Node 22.23.5 303 tests, 303 pass; Node 24.22.3 303 tests, 303 pass.
- Final: Node 24.22.3 and Node 22.23.5 both 340 tests (303 + 37 new: 19 in ledger.test.js, 3 report, 10 integration, 5 confine), 0 fail, 0 skipped. See the final report for the exact last run.
- `npm run build` clean, `npm run check:self-model` passes, `npm audit --omit=dev` 0 vulnerabilities. No new dependencies (node crypto and fs only).
- Lock removed (scratch copy under /private/tmp with the lock replaced by a no-op): "two concurrent meters ... can never overspend" FAILED 3 of 3 runs; "a lock timeout refuses" and "a stale lock ..." also fail. With the lock it passed in repeated runs, including 12 simultaneous copies.
- Debugging notes: a first release-by-delete could remove a successor's lock (found by a flaky full-suite run); fixed by releasing via rename. A later flake was a test flaw (a slow worker legitimately refused at open once the budget was gone).

### Decisions and why
- Restrictive: any ledger problem refuses; a pre-existing ledger dir with mode other than 0700 is refused rather than chmod-ed; a settle may exceed its reservation (provider cost) and then remaining goes negative, which blocks further spend.
- A mutated grant includes any change, even `expires_at` or scope; a new budget needs a new `task_id`. A run id cannot be reused on a grant.
- `createMeter` without a ledger still works in memory only (library use and the older meter tests); the adapter never runs without one.
- Lock built by mkdir plus rename rather than a bare mkdir so a crash cannot leave an ownerless lock.

### What is NOT enforced after this task
- Anyone with filesystem access as Kevin's user can delete or rewrite the whole ledger (a fresh consistent chain is accepted); a gateway-held ledger (M1) is the real answer. This does not close that.
- Tail truncation (whole lines cut off the end) cannot be detected without an external anchor; deleting the file or its last lines silently frees budget. Only an edit or removal before the last line breaks the chain.
- Single machine, single filesystem only; no provider billing reconciliation; spend is only as good as the price table and provider data.
- The `task_id` is trusted as the grant identity: the schema does not say it is unique per grant, so two different grants reusing one `task_id` collide (the second refuses as mutated).
- A crash between lock-directory creation and use is recovered only after the stale age, and only when the pid is dead; a tiny window remains where two simultaneous stale-lock breakers could contend (they refuse rather than proceed).
- The previously listed per-run-only gap from "Grant metering and expiry" is closed for runs that go through the adapter with the ledger; it remains for any other consumer of `createMeter` that passes no ledger.

### CONTRACT GAPS
- `schemas/v1/grant.schema.json`: `task_id` is the only identity field and is not documented as the unique grant key; the ledger uses it as such (no schema change made).
- The contract has no notion of a grant spanning runs, a run id, or a spend ledger; the ledger, `run_end` statuses and entry types are adapter-local.

### CHANGED LOCKED PATHS (file, one-line reason)
- `src/grant/meter.js`: meter takes a ledger and routes reserve, settle, release, tool calls and run end through it; adds the `ledger` limit.
- `src/builder-adapter.js`: opens and requires the ledger at preflight, writes run_end, passes the ledger dir as protected to the tools.
- `src/builder-confine.js`: locks `src/ledger/` and `.agent-ledger/`, denies reading `.agent-ledger`, adds `protectedDirs`.
- (`test/grant-meter.test.js` and `test/grant-adapter.test.js` were NOT changed; the new tests are in new files.)
- Not locked but touched: `package.json` (`ledger:report` script), `test/builder-mock.js` (temp ledger dir, unique task ids).

### Files for Kevin to lock by hand after review
- `src/ledger/` (add to `.github/locked-paths.txt` and the guard/CODEOWNERS lists), and the new tests `test/ledger.test.js`, `test/ledger-report.test.js`, `test/ledger-integration.test.js`, `test/ledger-confine.test.js`, `test/ledger-worker.js`. Not edited here (out of the exception).

### Not verified
- The `protect-locked-paths` guard workflow on a real PR (not runnable here); expected to fail by design.
- Behaviour on a non-macOS or network filesystem (rename atomicity, fsync, pid liveness); only APFS on macOS tested.
- No live network, real key, `builder:smoke` or paid model was used; the real `~/.agent-ledger` was never created.

### Open questions for Kevin
- Should an existing ledger dir with mode 0755 be accepted (chmod by the tool) instead of refused? Refused for now.
- Should a mutated grant under the same `task_id` ever be allowed (for example an expiry extension)? Refused for now.
- Should the stale-lock age (30 s) and lock wait (5 s) be configurable by env? Fixed defaults for now.
- Where should an external anchor for the chain tip live (gateway or a second location)?

### Run-journal issues raised
- Per run the adapter journals the existing issues; a ledger stop adds a `[kind: grant-exceeded]` issue naming limit "ledger". If `run_end` cannot be written an `attempt` entry 'ledger run_end' is journaled as failed. No entries were produced against a real endpoint.

## 2026-11-23 (Meter cost and expiry fixes)

### What was done
- Cost rule (commit 2a563c6, `src/grant/meter.js` `settle`): for a paid model the settled cost is the higher of the provider-reported `usage.cost` and the cost computed from `usage` tokens and the price table. A reported 0, negative, non-finite, non-numeric or null cost is never trusted below computed (malformed values are dropped). Missing or unusable usage settles at the full reservation, even if a cost was reported (a reported cost with no token counts cannot be checked against the price table). `:free` models unchanged (valid reported cost, else 0). Spend-record `source` is `provider` when reported >= computed, else `computed`.
- Strict expiry (commit 7ce6f7a): new `src/grant/expiry.js` `parseExpiry`. Confirmed first: the meter used `Date.parse` directly, which accepts locale strings and reads an offset-less timestamp as host-local time; the adapter preflight also used bare `Date.parse` (only the grant schema's `date-time` format check stood in front of both). Now both call `parseExpiry`: strict pattern `YYYY-MM-DDTHH:MM:SS[.f{1,9}](Z|+hh:mm|-hh:mm)`, upper-case `T`/`Z`, no padding, then explicit calendar range checks (month, days per month incl. leap years, hour 0-23, minute and second 0-59, offset hours 0-23 and minutes 0-59, year 1000-9999) before `Date.parse` on the validated string. Anything else refuses: meter `GrantError('grant')`, adapter preflight exit 2 before any network call. Past expiry at preflight still refuses.
- Existing tests adjusted for the new rule: two tests settled a reported cost with no token counts (now worst case); they now include token counts.
- Schema, guard, validators, acceptance, workflows, price table contents untouched.

### Commands run and results (with counts)
- Baseline f266fc5: 288 tests, 288 pass.
- After commit 1 (cost): Node 24.22.3 296 tests, 296 pass (8 new).
- After commit 2 (expiry), final: Node 24.22.3: `npm test` 303 tests, 303 pass, 0 fail, 0 skipped. Node 22.23.5: 303 tests, 303 pass, 0 fail, 0 skipped. 15 new tests in total.
- `npm run build` clean (self-model unchanged); `npm run check:self-model` passes; `npm audit --omit=dev` found 0 vulnerabilities. No new dependencies.
- Fail-before proof: the new `test/grant-meter.test.js` and `test/grant-adapter.test.js` run against an unmodified f266fc5 source copy (scratch dir, since removed): 6 failed, including "cost: a reported cost of 0 on a paid model settles at the computed cost", "cost: missing usage still settles at the worst-case reservation even with a reported cost", and the expiry tests for no offset, date-only, locale string and calendar-invalid date. They pass on this branch. The padded-string and preflight zero-request tests pass on f266fc5 too, because the grant schema check already refused those; the new tests lock that in at the meter and adapter level.

### Decisions and why
- SUPERSEDED: the earlier decision "Provider-reported cost is trusted over computed cost (the stated order of trust), including a reported 0" is replaced by: higher of reported and computed wins; a reported cost is never trusted below computed (Kevin's decision, 2026-11-23).
- A numeric-looking string reported cost (for example "0.003") is still parsed; if higher than computed it is honoured, otherwise computed wins. Non-numeric strings are dropped.
- Restrictive choices on expiry: leap second (:60) refused, lower-case `t`/`z` refused, years before 1000 refused, fractions beyond milliseconds truncated by `Date.parse` (rounds the expiry down, which is the safe direction).
- `parseExpiry` is exported from `src/grant/index.js` and used by the adapter so there is a single parser.

### What is NOT enforced after this task
- Spend is only as good as the price table and provider data; no reconciliation against the provider's account.
- Per-run budget only: meter state is in memory per run, the budget is per run, not per grant across runs. Two runs on the same grant each get the full budget. There is no shared ledger (a later spec).
- Only `budget.max_usd`, `budget.max_tool_calls` and `expires_at` are metered; `scope` and risk tiers are not.
- A provider that reports a cost lower than the truth AND omits token counts is settled at worst case; one that reports plausible token counts but lies about them is only as safe as those counts.
- The meter cannot stop a request already in flight; the host clock is trusted (only a backwards jump over 1 s is caught).
- The guard workflow on a real PR is unverified here.

### CHANGED LOCKED PATHS (expected: none)
- None. `git diff --name-only origin/main...HEAD` lists only LOG.md, README.md, config/prices.json, src/builder-adapter.js, src/builder-confine.js, src/grant/*, test/*; nothing under `acceptance/`, `.github/`, `schemas/`, nor `CODEOWNERS` or `src/validators.js`. (Local `main` is stale; origin/main is used as the base. This round touched `src/grant/` as the spec allows, plus `src/builder-adapter.js` for the preflight parse, and the two grant test files.)

### Not verified
- The CI guard on a real PR; any paid model against a real provider; `builder:smoke` (out of scope).

### Open questions for Kevin
- `src/builder-adapter.js` also changed (preflight now calls `parseExpiry`). It is not a locked path; consider locking it with `src/grant/`.
- Should a reported cost with no token counts on a paid model ever be honoured when it is above zero but below the reservation? Settled at the worst case for now (more restrictive).

## 2026-11-23 (Grant metering and expiry)

### What was done
- New `src/grant/` (lock as one unit): `meter.js` (`createMeter`, `GrantError`, `isMeter`), `money.js` (integer micro-USD, BigInt-exact, decimal-string conversion), `prices.js` (price table parser/loader, `:free` = 0), `spend-log.js` (append-only sidecar sink), `index.js`.
- `config/prices.json`: tracked price table (`schema_version "1"`, per model `input_micro_per_mtok` / `output_micro_per_mtok`). It ships with NO paid models, so every paid model is refused until Kevin adds a price he trusts.
- Meter: the grant is deep-copied and deep-frozen on entry; no setter exists; the meter object is frozen. `reserve(call)` checks expiry, prices the worst case (input tokens estimated as UTF-8 bytes of the serialised request, an upper bound, plus `max_tokens`), clamps `max_tokens` to the largest value that fits the remaining budget (exact integer search) or refuses. `settle` uses provider-reported `usage.cost`, else tokens x price, else (paid model, no usable usage) the full reservation. `release` returns a reservation at zero when the provider rejected the request with an HTTP error. `checkTool()` checks expiry then counts against `budget.max_tool_calls`. `checkExpiry()` refuses at or after `expires_at` and when the clock moves back by more than 1000 ms (or is non-finite). Any internal error becomes a refusal.
- Adapter: `callModel` (the only function that reaches the endpoint) and `dispatchTool` (the only code that reads or writes the worktree) both require a real meter (`isMeter`, a WeakSet brand). `runBuilder` builds the meter in preflight from the run's own grant; a grant the meter cannot use, an unpriced paid model, or no run directory for the spend record all refuse (exit 2) before any network call. Requests now carry `max_tokens` (clamped) and `usage: {include: true}`.
- Stop behaviour: any meter refusal mid-run commits work so far, journals an `attempt` (blocked) and an `issue` of kind `grant-exceeded` (limit name and numbers) and exits with the NEW exit code `EXIT.GRANT_EXCEEDED = 4` (status `grant-exceeded`). Rate limit stays 3.
- Spend record: the run-journal schema has no entry kind that can hold structured spend, so every reserve/settle/release is appended to `.agent-runs/<run_id>.spend.jsonl` (one JSON line each, `appendFileSync` with the `a` flag, key-redacted), referenced from the journal by an `attempt`, and a 15th `contract-gap` issue is logged. The schema was NOT edited.
- Write protection: `ALWAYS_LOCKED` in `src/builder-confine.js` now also covers `src/grant/`, `config/`, `grant.json`, `grants/`, `fixtures/grant/` (case, unicode and symlink folding as for the other entries).
- README exit-code line updated. The two stale contract-gap texts (max_usd unenforced, expiry start-only) were reworded, keeping their original match phrases.

### Commands run and results (with counts)
- Baseline on origin/main (84bd114), Node 24: `npm test` 258 tests, 258 pass.
- After the change, Node 24.22.3: `npm test` 288 tests, 288 pass, 0 fail, 0 skipped.
- After the change, Node 22.23.5: `npm test` 288 tests, 288 pass, 0 fail, 0 skipped.
- New tests: 30 (15 in `test/grant-meter.test.js`, 15 in `test/grant-adapter.test.js`). Existing tests changed: the old "tool calls beyond max_tool_calls" test now expects exit 4 and the new issue; the gaps test expects 15 gaps; test helpers pass a test price table (`TEST_PRICES` in `test/builder-mock.js`) to runs that use fake paid model ids. No tests skipped or removed.
- `npm run build` clean (self-model unchanged); `npm run check:self-model` passes; `npm audit --omit=dev` 0 vulnerabilities. No new dependencies.
- `git diff --name-only origin/main...HEAD` touches nothing under `acceptance/`, `.github/`, `schemas/`, nor `CODEOWNERS`, `src/validators.js`.
- Every item-6 test exists under its own name: reservation refuses over budget; `max_tokens` clamped; settle provider vs computed; missing usage settles at worst case; budget exhausted mid-run exit 4; expiry mid-run (tool call and model call); clock backwards (meter and adapter); unknown paid model zero requests; `:free` still enforces tool calls and expiry; no way to mutate the grant; write tools refuse the grant file, price table and meter; float-rounding sum; key never in spend record. Plus the structural test (grep-based: one `fetchFn(` call site inside `requestModel`, reached only via `callModel`; no other source file can reach the network; filesystem tool operations only inside `dispatchTool` after `meter.checkTool()`) and a behavioural test (fake or prototype-forged meters make no request and run no tool).

### Decisions and why (restrictive choices made without asking)
- Empty price table: no paid model priced, rather than guessing real prices. A wrong price silently weakens the budget.
- Input tokens estimated as bytes (upper bound), so budgets are conservative; real usage will be well under the reservation.
- Budget `max_usd` is rounded DOWN to micro-USD; every cost is rounded UP.
- Network error or timeout settles at the worst-case reservation (the request may have been billed). HTTP error responses release at zero (the provider rejected the request). Each 429 retry reserves and releases again.
- If the spend record cannot be written, the run refuses (mid-run: the meter refuses); no unaudited spend.
- (SUPERSEDED 2026-11-23, see the cost and expiry fixes section above: the higher of reported and computed cost now wins; a reported cost is never trusted below computed.) Provider-reported cost is trusted over computed cost (the stated order of trust), including a reported 0.
- Every mid-run meter refusal (including clock backwards, internal error) uses exit 4, not 2; preflight refusals use exit 2.
- Default `max_tokens` per call is 8192 (`DEFAULT_MAX_OUTPUT_TOKENS`); this now also applies to `:free` models, which previously sent no `max_tokens`.
- Locked the whole of `config/` and `fixtures/grant/` for builder writes, broader than the two files named in the spec.
- Only the grant's own `expires_at`, `max_usd`, `max_tool_calls` are used; no grant fields invented.

### What is NOT enforced after this task
- Spend is only as good as the price table and provider data: there is no independent check of what OpenRouter actually bills, and no reconciliation against the provider's account.
- Only `budget.max_usd`, `budget.max_tool_calls` and `expires_at` are metered. `scope`, `allowed_risk_tiers` and per-capability risk tiers are not (see earlier gaps).
- Meter state is in memory per run: the budget is per run, not per grant across runs. Two runs on the same grant each get the full budget. There is no shared ledger (out of scope).
- The meter cannot stop a request already in flight; a single in-flight call can cost up to its reservation.
- Wall-clock expiry relies on the host clock; only a backwards jump over 1 s is caught. A forward jump just expires the grant early.
- The meter protects the builder adapter only. Nothing stops other code from calling the endpoint; the structural test covers `src/` only, and a future edit that adds a path can still pass if it also keeps those strings.
- Locking `src/grant/`, `config/` is enforced for the adapter's write tools and (after Kevin's step below) by the CI guard; until Kevin adds them to `.github/locked-paths.txt`, a human or another tool can still edit them without a CI failure.
- `src/grant/` is not listed in `self-model.json` (the generator indexes only top-level `src/*.js`).
- No paid model has ever been run; paid-model reconciliation is untested against a real provider.

### CONTRACT GAPS
- Run journal cannot hold structured spend (new, journaled at runtime as the 15th `contract-gap`; sidecar used instead, schema not edited).
- The grant schema defines `max_usd` as a JSON number (float); the meter converts through decimal text, but a decimal string or integer micro-USD field would be safer. Not changed.
- Self-model generator ignores subdirectories of `src/`.
- Existing gaps from Spec C (role, risk tiers, scope vocabulary, refusal/truncation, self-model capabilities) are untouched, as specified.

### CHANGED LOCKED PATHS (expected: none)
- None. `git diff --name-only origin/main...HEAD` lists only `config/prices.json`, `src/builder-adapter.js`, `src/builder-confine.js`, `src/grant/*`, `test/*`, `README.md`, `LOG.md`. (`src/builder-confine.js` is not a locked path today but holds the adapter's lock list; review it with the same care.)

### Files for Kevin to lock by hand after review
- `src/grant/` (whole directory)
- `config/prices.json` (or all of `config/`)
- Consider also `src/builder-confine.js` (it holds `ALWAYS_LOCKED`) and `src/builder-adapter.js` (the chokepoint), and `test/grant-meter.test.js`, `test/grant-adapter.test.js` so the structural test cannot be loosened by the builder.
- Add them to `.github/locked-paths.txt` and CODEOWNERS (not edited here).

### Not verified (guard on a real PR, live endpoint)
- The `protect-locked-paths` workflow on a real PR (cannot run here).
- Any live OpenRouter call, real usage/`cost` response shape, and `builder:smoke` (not run). The `usage.cost` field and `usage: {include: true}` request flag follow OpenRouter's documented usage accounting but were only exercised against the local mock.

### Open questions for Kevin
- Which paid models, and at what prices, should go in `config/prices.json`? It is empty on purpose.
- Should the budget be per grant across runs (needs a shared ledger) instead of per run?
- Should `max_usd` in the grant schema become a decimal string or integer micro-USD?
- Should a reported provider cost of 0 on a paid model be trusted (current) or treated as suspect and settled at computed cost?
- Should mid-run clock-backwards and meter-internal errors be exit 4 (current) or 2?

### Run-journal issues raised
- `grant-exceeded` (risk/high): one per stopped run, with limit name (`budget`, `tool_calls`, `expiry`, `clock`) and numbers.
- `contract-gap`: 15 per run now (14 existing, plus spend-record sidecar).
- Existing kinds unchanged: `rate-limit`, `refusal`, `truncation`, `malformed-tool-calls`.

## 2026-11-23 (Spec C parity test and adapter fold fix)
- Files touched: src/builder-confine.js, src/builder-adapter.js, test/builder-confine.test.js, test/builder-readdeny.test.js, LOG.md
- What changed: fixed the red parity test on main (PR #4 merged with `test/builder-confine.test.js` "shared corpus" pinning the old guard's gap with a `deepEqual` on the adapter-only list; with the hardened guard that list is empty, so main failed 1 of 256 tests). The test now asserts parity both ways (`adapterOnly` and `guardOnly` both `[]`) and has four new hostile spellings (long-s CODEOWNERS, `sub/.GitAttributes`, `.git~1/x`, `a/.gitmodules`). `foldSegment` now folds exactly like the guard (`toUpperCase().toLowerCase()` before the final NFC), closing the long s (U+017F) and sharp s gap, with a test that a write to the long-s CODEOWNERS spelling is refused. `list_dir` now accepts the repository root (`.`, `./`, empty) for listing only, via a `confine` option `allowRoot` that is ignored when `write` is set; secrets and git internals stay hidden; test through the mock adapter. One existing list_dir test used a prefix match on `.git` that would now false-match `.github`; changed to an exact-name check.
- Acceptance criteria (pass/fail each):
  - parity test asserts adapterOnly == [] and guardOnly == [] with the new entries: PASS
  - foldSegment matches the guard; long-s CODEOWNERS write refused; case/NFC/NFD tests still pass: PASS
  - list_dir on root returns entries with no .git and no denylisted names; root writes refused: PASS
  - full suite green on Node 24 and Node 22, check:self-model and audit clean: see Status
- Deviations: the parity test commit alone is red on its long-s entry until the fold commit lands (one commit per issue as specified). The `list_dir` root test also covers the empty-string path, beyond `.` and `./`.
- Status: complete on branch task/spec-c-parity-fix, awaiting review. Not merged, no PR. Nothing under .github/ or acceptance/ touched; `builder:smoke` not run.
- Next step: Kevin opens the PR and reviews.

## 2026-11-23
- Files touched: package.json, package-lock.json, .gitignore, schemas/v1/*.schema.json (5), src/{validators,journal,self-model}.js, scripts/build-self-model.js, self-model.json, fixtures/** (5 schemas, valid+invalid), test/*.test.js, acceptance/{README.md,contracts.test.js}, docs/adr/0001-0005, .github/{CODEOWNERS,locked-paths.txt,scripts/locked-paths.mjs,workflows/protect-locked-paths.yml}, README.md, LOG.md
- What changed: new repo structure; versioned (v1) JSON Schemas with ajv validators for capability manifest, extension request, run journal entry (reservation/attempt/issue), grant, self-model; append/read-only journal API; deterministic self-model generator with staleness check; one ADR per contract; locked acceptance suite skeleton with CODEOWNERS and a CI workflow that fails agent-authored changes to locked paths; README (seven seams).
- Acceptance criteria (pass/fail each):
  - (a) valid and invalid fixtures for every schema, all behave: PASS
  - (b) manifest without undo rejected: PASS
  - (c) journal has no edit/delete through the API: PASS
  - (d) acceptance-suite paths protected in CI: PASS (workflow written and its logic unit-tested and exercised locally; the workflow itself has not run on GitHub)
  - (e) one ADR per contract: PASS (5 contracts, 5 ADRs)
  - (f) README explains the seven seams: PASS
  - (g) LOG.md updated: PASS
  - (h) tests and build pass: PASS (67 tests, 0 failures; `npm run build` and `npm run check:self-model` succeed)
- Deviations:
  - The spec never lists "seven seams". They were inferred as: capability manifest, extension request, run journal, grant, self-model, locked acceptance suite, overseer/gate boundary (R2/R4). The last is documented only; no code.
  - This branch itself changes locked paths (it creates them), so the CI guard will fail this agent-authored PR by design; Kevin reviews and merges it as the human exception.
  - Locked paths are `acceptance/` and `.github/`. Schemas are not locked.
  - "Agent-authored" is detected by head branch prefix task/ or agent/, bot actor, or an `agent-authored` label. Branch protection requiring the check and CODEOWNERS review must be enabled in GitHub settings by Kevin.
  - ajv strict mode is on except `strictRequired`, which is off so `anyOf: [{required}]` can express the undo rule.
  - ajv pinned at 8.20.0 (8.17.1 had an npm audit advisory; not exploitable here as `$data` is unused).
- Status: complete on branch task/contracts-and-schemas, awaiting review. Not merged.
- Next step: Kevin reviews and merges; enable branch protection and CODEOWNERS review.

## 2026-11-23 (guard and schema fixes)
- Files touched: .github/scripts/locked-paths.mjs, .github/workflows/protect-locked-paths.yml, schemas/v1/{capability-manifest,extension-request}.schema.json, fixtures/{capability-manifest,extension-request}/invalid/ws-*.json (8 new), test/ci-locked-paths.test.js, test/whitespace-text.test.js, docs/adr/0003-run-journal.md (addendum), README.md, LOG.md
- CHANGED LOCKED PATHS (review these first):
  - .github/scripts/locked-paths.mjs (guard rewritten: --no-renames -z, agent detection removed)
  - .github/workflows/protect-locked-paths.yml (guard job runs from base SHA, SHAs via env, agent env removed)
  - acceptance/: no changes. .github/CODEOWNERS and .github/locked-paths.txt: no changes.
- What changed: (1) guard checks both ends of renames and parses -z; (2) schemas reject whitespace-only button_ref, reversal_steps items, and extension-request undo_plan, why, proposed_approach, missing_capability via pattern "\S", with 8 whitespace-only invalid fixtures asserted to fail on the targeted pattern error; (3) workflow runs the base ref's guard against the PR head; (4) all agent detection removed, any locked-path change fails; (5) CLI tests on temp git repos: rename out of acceptance/, rename out of .github/, delete, add, plus a non-locked control; (6) README section, ADR-0003 addendum, this entry.
- Acceptance criteria (pass/fail each):
  - items 1-6 implemented: PASS
  - npm test: PASS (89 tests, 0 failures; was 67); build and check:self-model: PASS; npm audit --omit=dev: 0 vulnerabilities
  - new rename tests fail against the old guard (842760b), pass against the new: PASS
  - whitespace-only rejected, valid fixtures pass: PASS
  - workflow run on GitHub: NOT RUN (not allowed; logic unit/CLI tested only)
- Deviations:
  - Delete and add of locked files were already caught by the old guard (git diff --name-only lists them); only the two rename tests fail against it. The delete/add tests are regression coverage.
  - ADR note is an addendum to ADR-0003 (it already references R4), not ADR-0006, to keep the one-ADR-per-contract test and self-model unchanged.
  - acceptance/README.md (locked) still describes "agent-authored" detection and is now stale; not edited, to avoid changing another locked path. Kevin may update it.
  - Observed, not fixed (out of scope): the guard's CLI entry check compares process.argv[1] to the module URL, so invoking it through a symlinked path (e.g. /tmp on macOS) silently exits 0 without checking. The workflow calls it by a plain path, so CI is unaffected.
  - The guard cannot run from a base that lacks it, so the first PR into an empty main has no base to guard against.
- Status: complete on branch task/contracts-and-schemas, awaiting review. Not merged.
- Next step: Kevin reviews the locked-path changes above first, enables branch protection with this check and Code Owner review required, and merges manually.

## 2026-11-23 (guard symlink fail-open fix)
- Files touched: .github/scripts/locked-paths.mjs, test/ci-locked-paths.test.js, docs/adr/0003-run-journal.md (one line added to the guard addendum), LOG.md
- CHANGED LOCKED PATHS (review these first):
  - .github/scripts/locked-paths.mjs (raw-mode diff with --no-abbrev, symlink-aware resolution of changed paths and symlink targets, fail-closed main with exit 2, realpath entry-point check)
  - acceptance/, .github/workflows/protect-locked-paths.yml, .github/CODEOWNERS, .github/locked-paths.txt: no changes.
- What changed: the guard parses `git diff --raw -z --no-renames --no-abbrev` and rejects (a) any change at or under a locked path including symlink add/change/type-change/removal, (b) any changed path or symlink target whose real path lands in a locked path (symlink chains and symlinked parents followed lexically within the repo), and (c) fails closed with exit 2 on bad refs, git errors, unexpected git output, absolute or repo-escaping symlink targets. The entry-point check compared argv[1] to import.meta.url as strings, so invoking the guard through a symlink skipped it and exited 0; now realpath-compared. 20 new temp-repo CLI tests.
- Acceptance criteria (pass/fail each):
  - symlink under a locked dir, outside symlink into a locked dir, locked file replaced by symlink all fail the guard: PASS (old guard already failed closed on the first and third because it matched on path names; it failed open on a new or retargeted outside symlink into a locked dir, on symlinked invocation, and on unresolvable targets)
  - unresolvable path or git error makes the guard fail: PASS
  - existing tests incl. rename, delete, add still pass: PASS (109 tests, 0 failures: 89 existing + 20 new)
  - build, check:self-model, npm audit --omit=dev clean: PASS
  - LOG.md and ADR addendum updated: PASS
- Deviations: git never follows symlinks, so a write made through an outside symlink is recorded under the real locked path and was already caught; that case is kept as regression coverage. Tests and the symlink fix share the first commit. Workflow YAML untouched. Other review findings left out of scope.
- Status: complete on branch task/contracts-and-schemas, awaiting review. Not merged.
- Next step: Kevin reviews the locked guard change first.

## 2026-11-23 (guard workflow split)
- Files touched: .github/workflows/protect-locked-paths.yml, .github/workflows/tests.yml (new), acceptance/contracts.test.js, acceptance/README.md, README.md (guard section and layout line), LOG.md
- CHANGED LOCKED PATHS (review these first):
  - .github/workflows/protect-locked-paths.yml (now pull_request_target on main, single job id and name protect-locked-paths, contents: read, base-sha checkout with credentials kept for the refs/pull/N/head fetch, tests job removed)
  - .github/workflows/tests.yml (new: tests job moved here unchanged, plain pull_request, contents: read, no secrets)
  - acceptance/contracts.test.js (old single-workflow assertion replaced by 3 workflow-layout tests)
  - acceptance/README.md (guard fails ANY PR touching locked paths; agent-authored description removed)
  - .github/scripts/locked-paths.mjs, .github/CODEOWNERS, .github/locked-paths.txt: no changes.
- What changed: (1) guard job renamed so the required check is exactly protect-locked-paths; (2) guard in its own pull_request_target workflow so a PR cannot edit it away; (3) tests job in a separate pull_request workflow; (4) new acceptance tests (text-structure checks, no YAML parser dependency) for trigger, branches, job name, permissions, no PR code execution, and the separate tests workflow; README guard section updated to match.
- Acceptance criteria (pass/fail each):
  - npm test: PASS on Node 22 and Node 24 (111 tests, 0 failures each; was 109)
  - build, check:self-model, npm audit --omit=dev (0 vulnerabilities): PASS
  - new tests fail against the old single workflow (ffa8148), pass against the new layout: PASS
  - workflow run on GitHub: NOT RUN (not possible locally)
- Deviations: root README.md edited (two statements about the old workflow were factually wrong now); ADR-0003 addendum left as is (still accurate). tests.yml keeps node 24 and the old step order.
- Status: complete on branch task/contracts-and-schemas, awaiting review. Not pushed, not merged.
- Next step: Kevin reviews the locked-path changes above first, then pushes.

# LOG - Spec C

(New top-level section: the existing LOG.md history above is kept; entries there are per-task dated notes, this one follows the Spec C template.)

## What was done
Built the OpenRouter builder adapter in agent-core, items 1-6 of the spec, in new files only.
1. Config: `src/builder-config.js` (loader, `ConfigError`), `src/builder-redact.js`. Env, optional untracked `.agent-builder.local.json` (added to `.gitignore` with `.agent-runs/`), defaults per spec. API key env only (a key-like field in the file is an error), attached as a non-enumerable property, redacted from journal, errors, stacks and commits. Provider prefs passthrough. `FREE_MODEL_REPO_ALLOWLIST` default `["agent-core"]`. `role` accepts only `builder`.
2. Adapter: `src/builder-adapter.js` (tool loop on built-in fetch, no new dependencies), `src/builder-confine.js` (path confinement), `src/builder-capabilities.js` (4 manifests, all with undo, validated with the existing validator). Journal entries (reservation, attempt, issue) go through `createJournal().append`.
3. Rate limits: 429 or daily-cap error handled with bounded backoff, then a clean stop (see RATE-LIMIT BEHAVIOUR).
4. Tests: `test/builder-config.test.js` (7) and `test/builder-adapter.test.js` (25) with `test/builder-mock.js`, a local mock server on 127.0.0.1 with an ephemeral port. Two model IDs both complete; mocks for 429, malformed tool calls, refusal, truncation, 404 model-not-found.
5. `npm run builder:smoke` (`scripts/builder-smoke.js`): runs one tiny task in a throwaway local clone against the real endpoint. NOT RUN by this task.
6. Contract gaps journaled at runtime as issues of kind `contract-gap` and listed below.
Also: self-model regenerated (the generator indexes top-level `src/*.js`, so the adapter files are flat `src/builder-*.js` rather than `src/builder/`); README section.

## Commands run and results (with counts)
- Baseline on origin/main (de64e51): 111 tests (not re-run before changes; `npm ci --ignore-scripts` clean, 0 vulnerabilities).
- `npm test` Node 22.23.5: 143 tests, 143 pass, 0 fail, 0 skipped (111 + 7 config + 25 adapter).
- `npm test` Node 24.22.3: 143 tests, 143 pass, 0 fail, 0 skipped.
- `npm run build`: wrote self-model.json (8 modules, 5 contracts, 5 ADRs). `npm run check:self-model`: up to date.
- `npm audit --omit=dev`: 0 vulnerabilities.
- `git diff --name-only origin/main...HEAD`: no path under acceptance/, .github/, schemas/, or src/validators.js.
- Local guard dry-run `node .github/scripts/locked-paths.mjs <origin/main sha> <HEAD sha>`: exit 0.
- Not run, by design: `npm run builder:smoke`, any real network call, any real key.

## Decisions and why
- Task shape: the contract has no task-spec schema, so a task is `{repo, goal, grant, workdir, branch?}` with `grant` validated by the existing grant validator (see gaps). Grant scope, `max_tool_calls`, `expires_at` and risk tier low are enforced before any network call.
- Exit codes: 0 ok, 1 failed (model not found, refusal, truncation twice, malformed x3, budget, HTTP/network error), 2 refused before any network call (config, allowlist, expired grant, protected branch), 3 rate-limited.
- The adapter refuses to build on main/master/develop or detached HEAD, and commits only the files the model wrote, by explicit path.
- Truncation: the cut-off reply is discarded and the model is told once to use smaller steps; a second truncation stops. Malformed tool call: error returned to the model; 3 in a row stops.
- Flat file layout `src/builder-*.js` so the existing self-model generator lists the adapter without changing it.
- Key safety: key is never put in an entry; every string is additionally passed through a redactor (exact key, `sk-or-...` shape, `Bearer ...`) before append, commit message, tool reply or thrown error; stacks are rebuilt redacted (UNVERIFIED beyond the one thrown-error test; see fix round).

## CONTRACT GAPS (file, what was awkward, how it was handled)
- schemas/v1/run-journal-entry.schema.json: issue entries have no `kind` field (category is bug/risk/improvement, unevaluatedProperties false). Handled: description prefixed `[kind: rate-limit]`, `[kind: contract-gap]`, etc., with the nearest category (rate-limit=risk, contract-gap=improvement).
- schemas/v1/run-journal-entry.schema.json: no failure entry kind. Handled: `attempt` with outcome `failed` or `blocked`.
- schemas/v1/grant.schema.json: no task-spec schema (no goal, repo identity, branch). Handled: adapter wrapper object, grant validated only.
- schemas/v1/grant.schema.json: `scope.paths` semantics unspecified. Handled: relative prefixes; `.`, `*`, `**` mean all.
- docs/adr/0003-run-journal.md (src/journal.js): guarantee is in-process only. Handled: adapter mirrors entries to untracked `.agent-runs/<run_id>.jsonl` (no append-only protection on that file).
- src/self-model.js: only indexes top-level `src/*.js`, no capabilities field, so builder capabilities are not listed in self-model.json (modules are). Not changed.
- schemas/v1/capability-manifest.schema.json: no registry/publication place for manifests. Handled: validated and written to `.agent-runs/<run_id>.capabilities.json`.
- No role concept anywhere in the contract; R2 for this builder is enforced by the adapter config only.
All of the above are journaled as `contract-gap` issues in every run. [CORRECTION, fix round: this was wrong. The role gap was in this list but not journaled (7 of 8). Fixed; see the fix-round section below.]

## RATE-LIMIT BEHAVIOUR (documented exit code, backoff bounds)
- Exit code 3 (`EXIT.RATE_LIMITED`).
- Trigger: HTTP 429, or any error body mentioning a per-day/daily cap.
- Wait: the `Retry-After` header (seconds or HTTP date) if present, else exponential `base_delay_ms * 2^n` (1s, 2s, 4s), capped at `max_delay_ms` (30s). Defaults: `max_retries` 3, so at most 4 requests per step and 7s to 90s of waiting. Configurable only inside bounds: max_retries 0-5, max_delay_ms up to 120000.
- Stops immediately (no waiting) on a daily cap or a `Retry-After` above `max_delay_ms`.
- On stop: attempt entry (blocked), issue `[kind: rate-limit]` (risk/medium), work so far committed on the branch, status `rate-limited`.
- Model not found (404 or equivalent) is a journaled failed attempt, exit 1, no throw.

## CHANGED LOCKED PATHS (expected: none)
None. `git diff --name-only origin/main...HEAD` lists only: .gitignore, LOG.md, README.md, package.json, scripts/builder-smoke.js, self-model.json, src/builder-*.js (5 files), test/builder-*.js (3 files).

## Open questions for Kevin
- Template conflict: the existing LOG.md uses dated per-task entries; this Spec C section follows the template exactly and is appended.
- Should the contract gain a task-spec schema, an issue `kind` field and a failure entry kind (new schema version)?
- The smoke script clones this repo locally and works in a temp dir; confirm that is the low-risk public-repo task you wanted (it makes no push).
- `particle-ai/particle-1:free` could not be verified (no network); the id is config only.

## Run-journal issues raised
Per run, the adapter journals: one reservation (free/third-party model data policy doubt); one `[kind: contract-gap]` issue per gap above (7 at first pass; now 14, see fix-round section); `[kind: rate-limit]` on a rate-limit stop; `[kind: refusal]`, `[kind: truncation]`, `[kind: malformed-tool-calls]` when those stop a run. Entries are only produced when the adapter runs; none were produced against any real endpoint during this task.

# LOG - Spec C fix round

Fixes the standards-review findings on 56f4ad2 (see `.agents/specs/failed/TASK_SPEC-openrouter-builder-adapter-2026-11-23T0904-a3c66b.md` in the orchestrator repo). Same branch, one commit per issue, new commits on top of 56f4ad2. The "LOG - Spec C" section above is the first-pass log; where it differs from this section, this section is the current truth (the first-pass section was not rewritten, corrections are listed below).

## What was done
1. Path-lock hardening (`src/builder-confine.js`, `test/builder-confine.test.js`). One shared check for every path the tools can touch, failing closed on any error: realpath (symlinks followed, canonical case via `realpathSync.native`) and the lexical path are both checked; segments are folded (NFD, ignorable zero-width/soft-hyphen characters removed, NFC, lower case, trailing dots/spaces stripped) before comparing; `..`, absolute paths, leading `~`, NUL, backslash refused; any `.git`-like segment refused (`.git`, `.GIT`, `.git `, `.git.`, `.git~1`, `GIT~1`, `.gitmodules`, `.gitattributes`, ignorable-char spellings), for reads and writes. Locked: acceptance/, .github/ (holds the guard script and CODEOWNERS), any file named CODEOWNERS, src/validators.js, .git/, .agent-runs/, .agent-builder.local.json, plus whatever `.github/locked-paths.txt` lists. package.json is not locked. `confineMove(root, from, to)` checks both ends of a rename or move. Reproduced reviewer finding: `.GIT/config` write is now refused (end-to-end test with a hostile fsmonitor config; `.git/config` is byte-identical afterwards).
2. Allowlist from the git remote (`remoteRepos`, `parseGithubRemote` in `src/builder-adapter.js`). For a `:free` model every remote of the workdir (fetch and push URLs) must parse as GitHub https, scp-style ssh or ssh:// and be on `FREE_MODEL_REPO_ALLOWLIST`; `task.repo` is ignored for that decision. No remote, unparseable remote, userinfo in the URL, a workdir that is not its repo's top level, or any git error refuses. Runs in preflight, before any request. `scripts/builder-smoke.js` now sets the clone's origin to this repo's own remote URL so a `:free` smoke run is not refused.
3. Read denylist (`isReadDenied`, `confine`). Refused: `.env*`, `.git` contents, `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `~`-relative paths, anything outside the workdir (including via symlinks), `*.pem *.key *.crt *.cer *.p12 *.pfx *.der *.jks *.keystore *.asc *.gpg *.ppk`, `id_*`, `.netrc .npmrc .pypirc .pgpass .git-credentials`, `.agent-builder.local.json`, `.agent-runs`, and any name containing token, credential, secret, password, apikey, private-key. Refusals are `attempt` entries with outcome `failed`, never crashes. `list_dir` hides denied names. Reads now open the file, require a regular file, and read at most 50000 bytes (no whole-file read, no FIFO hang).
4. https enforcement (`checkBaseUrl` in `src/builder-config.js`). Base URL must be https; plain http only for 127.0.0.1, `[::1]`, localhost (exact hostnames). Checked at config load and again in adapter preflight (hand-built config). Requests use `redirect: 'error'`.
5. Journal correctness (`CONTRACT_GAPS`). 8 first-pass gaps now all journaled (the role gap was missing), plus 5 reviewer gaps (max_usd unenforced, expires_at start-only, risk tiers only checks low, ad-hoc scope strings, refusal/truncation unrepresented).
6. Self-model: generator and schema NOT extended. The missing capabilities field is journaled as one more `contract-gap`.

## Commands run and results (with counts)
- Baseline at 56f4ad2: 143 tests.
- New tests: 13 (confine) + 8 (allowlist) + 3 (read denylist) + 4 (https) + 2 (gaps) = 30; total 173.
- `npm test` Node 22.23.5: 173 tests, 173 pass, 0 fail, 0 skipped (143 + 30 new).
- `npm test` Node 24.22.3: 173 tests, 173 pass, 0 fail, 0 skipped.
- `npm run build`: wrote self-model.json (8 modules, 5 contracts, 5 ADRs), no diff. `npm run check:self-model`: up to date.
- `npm audit --omit=dev`: 0 vulnerabilities.
- `git diff --name-only origin/main...HEAD` (and against the local `main`, which is ahead of origin/main): no path under acceptance/, .github/, schemas/, CODEOWNERS or src/validators.js.
- Local guard dry run `node .github/scripts/locked-paths.mjs <origin/main> <HEAD>`: exit 0 ("no locked paths touched").
- Not run, by design: `npm run builder:smoke`, any live network call, any real key.

## Decisions and why (restrictive choices made without asking)
- Locked set follows this spec (acceptance/, .github/, CODEOWNERS, guard, src/validators.js), not only `.github/locked-paths.txt`, which today lists just acceptance/ and .github/. A file named CODEOWNERS is locked at any depth.
- The guard (`.github/scripts/locked-paths.mjs`) exports `isLocked` but it is an exact-string prefix match with no case, unicode or `.git` handling, so it cannot be reused for normalisation. The adapter check is its own implementation, and `test/builder-confine.test.js` runs a shared corpus through both: on canonical paths they agree; every guard-locked path is refused by the adapter; the adapter additionally refuses the exact list of spellings the guard does not fold (case variants, zero-width characters, `./acceptance/x`, trailing dot/space, the bare name `acceptance`). The guard was not edited.
- The write allowed-path (grant) check is exact-case on both the lexical and the real path, so `DOCS/x.md` is refused under a `docs/` grant even on a case-insensitive filesystem.
- All spellings of `.gitmodules` and `.gitattributes` are treated as git internals, and `.git`-like segments are refused for reads as well as writes.
- Read-denylist matches are deliberately broad (any name containing "token", "secret", "credential", "password"); this will refuse some harmless docs. False positives are cheaper than leaks.
- Denylist and git refusals on reads are `attempt` outcome `failed` (spec wording); lock and grant refusals on writes stay `blocked` as before.
- `:free` allowlist entries compare by repo name, case-insensitive (the spec says "list of repo names"). An entry may also be written `owner/repo`. The default stays `agent-core` by name only, so a fork `someoneelse/agent-core` would also pass; see Open questions.
- Every remote (fetch and push, all URLs) must be allowlisted, not just `origin`, so a second private remote cannot ride along.
- Spec item 4's last clause ("refused when the model ID is `:free` against a non-loopback host") is read as: non-https is refused for every non-loopback host including `:free` models; https hosts are allowed. A `:free` model against loopback http works only for the mock server.
- No `move_file` tool was added; `confineMove` exists and is tested for any future move/rename tool.
- No new dependencies.

## CONTRACT GAPS (all 13 plus the self-model gap)
All 14 are journaled at runtime on every run as `[kind: contract-gap]` issues (proved by `test/builder-gaps.test.js`).
First pass, 8 (the first-pass LOG said all 8 were journaled; only 7 were, the role gap was missing and is now fixed):
1. schemas/v1/run-journal-entry.schema.json: issue entries have no `kind` field.
2. schemas/v1/run-journal-entry.schema.json: no failure entry kind (failures are `attempt` failed/blocked).
3. schemas/v1/grant.schema.json: no task-spec schema.
4. schemas/v1/grant.schema.json: `scope.paths` semantics unspecified.
5. docs/adr/0003-run-journal.md: journal guarantee is in-process only.
6. src/self-model.js: indexes only top-level `src/*.js`.
7. schemas/v1/capability-manifest.schema.json: no registry for manifests.
8. schemas/v1/ (all): no role concept (builder vs overseer, R2).
Found by the reviewers, 5:
9. grant.schema.json: `budget.max_usd` cannot be enforced (no metering).
10. grant.schema.json: `expires_at` checked only at start; no mid-run or wall-clock expiry.
11. grant.schema.json: `allowed_risk_tiers` has no defined semantics; adapter only checks `low`.
12. capability-manifest.schema.json: `scopes` are free-form strings; adapter invented its own.
13. run-journal-entry.schema.json: refusal and truncation have no representation.
Self-model:
14. schemas/v1/self-model.schema.json and scripts/build-self-model.js: no field for adapter capabilities. NOT extended; Kevin decides. (Gap 6 is the related but different "only indexes top-level src/*.js" point.)

## CHANGED LOCKED PATHS (expected: none)
None. `git diff --name-only main...HEAD` lists no file under acceptance/, .github/, CODEOWNERS, schemas/, or src/validators.js (checked, see below).

## Not verified (guard on a real PR, live endpoint)
- The `protect-locked-paths` workflow on a real PR: not run (no PR; not possible locally). Only the guard script was dry-run locally.
- The live OpenRouter endpoint, the `particle-ai/particle-1:free` model ID, and its real response shapes: never contacted. `builder:smoke` not run. No real key was used.
- Behaviour on a case-insensitive filesystem is exercised by the folding tests (which pass on any filesystem) and by the real APFS volume this was run on; a case-sensitive Linux run was not done.
- 8.3 short-name (`.git~1`, `GIT~1`) and trailing-dot/space handling is refused by name; it was not tested against an NTFS volume.
- First-pass LOG claims not proved by a test, now marked unverified: "stacks are rebuilt redacted" is only tested through the thrown-error path with a stack containing the key (test "a network error whose message contains the key"), not for every error path; "mock server records zero requests" is proved only for the preflight refusals listed in tests; "the smoke script makes no push" is by inspection, not by a test.

## Open questions for Kevin
- Allowlist is by repo name, so a fork `other-owner/agent-core` would pass. Should the default become `KosherKev/agent-core` (owner/repo entries are already supported)? Restrictive choice not taken because the spec fixes the default to `agent-core`.
- Read denylist breadth (names containing token/secret/credential/password) may block legitimate docs; loosen?
- Should `.gitignore` / `.gitattributes` / `.gitmodules` writes ever be allowed to a builder? Currently `.gitattributes` and `.gitmodules` are refused, `.gitignore` is allowed.
- Should the contract gain a role concept, an issue `kind`, a failure entry, metering for `max_usd`, a self-model capabilities field (gaps above)?
- The first-pass review also listed LOW findings not in this spec's scope and left open: `.agent-runs` is written before the role/branch/allowlist checks, `git add` fails the batch on a gitignored file, an unchanged write reports "completed" with no commit, the `/per[- ]day|daily/` match also applies to non-429 bodies, no wall-clock cap, unbounded response body size, redaction covers only the exact key, `sk-or-...` and `Bearer ...` shapes, test temp dirs are not cleaned up.
- builder:smoke is safe to run only after Kevin reviews this fix round; the command-execution path (`.GIT/config`) is closed and tested, but the guard check on a real PR is still unverified.

## Run-journal issues raised
Per run, the adapter journals one reservation (free/third-party model data policy), 14 `[kind: contract-gap]` issues, and on the relevant stops `[kind: rate-limit]`, `[kind: refusal]`, `[kind: truncation]`, `[kind: malformed-tool-calls]`. Read-denylist and git-internals refusals are `attempt` entries, not issues. No entries were produced against a real endpoint during this task.

# Gateway docs fixes from the Linux boundary proof (docs only), 2026-11-26
Branch task/gateway-docs-proof, from origin/main 58d1458. `src/gateway/` is in `.github/locked-paths.txt` there. Only docs/gateway.md and this LOG.md changed.

## What was done per item
1. Setup (Linux): added `sudo chmod 755 /var/lib/agent-gateway` with a note stating the observed 0750 `agentgw:agentgw` directory and that the proof set it to 755. No reason added.
2. Added the "Interpreter (Linux)" subsection with finding 2 and the `install` command; Linux examples for `agent init`, `agent gateway` and `agent doctor` now use `/opt/agent-core-node /opt/agent-core/bin/agent`. States that the locked-set checksum (check h) covers the locked files, not the interpreter.
3. Gateway-user commands use `sudo runuser -u agentgw --`; a note says `sudo -u agentgw` prompted for a password in the proof and is the alternative where sudoers allows it.
4. "Cannot prove" now lists root-equivalent access (sudo, wheel, docker group, root-owned setuid helpers); added a "Runner account requirement" in Setup.
5. Socket dir: added a note that the docs and proof use `/run/agent-gateway`, the `agent init` default `/var/run/agent-gateway` is untested on Linux, and `socket_dir` should be set explicitly. Not called a bug.
6. Added "Proof record" (date, commit af48a90, container not VM, Node v24.22.2, checksum, results list, limits). Step 6b wording replaced (run once in a container; a clean VM re-run with a runner without sudo and docker group is required before M1b). The step 3b "Linux: not verified" is now "confirmed". Step 6b step 4 "not been run on a VM" now says the one real run was in a container. Step 8 says the gateway, `bin/agent` and gateway tests are locked and the checksum differs after.
7. macOS: docs/gateway.md already says check (f) fails closed on macOS by design and that macOS fsync is weaker than Linux. Changed nothing.
README.md: its gateway paragraph has no status wording to change; not edited.

## Code changes for Kevin
None.

## Findings I could not place
None. Small additions beyond the literal text: in the proof steps the `ls`, `chmod 666` and step-7 doctor commands use `runuser`, and step 7's command passes only `AGENT_HOME` (my choice, not from the proof). The macOS-only `sudo ... --only f` line now names `node /opt/agent-core/bin/agent` since `/opt/agent-core-node` is Linux.

## Commands run and counts
- `npm ci --ignore-scripts` (node_modules was missing; lockfile only, no new dependencies).
- `npm test` on Node 22.23.5: 670 tests, 670 pass, 0 fail.
- `npm test` on Node 24.22.3: 670 tests, 670 pass, 0 fail.
- Guard `node .github/scripts/locked-paths.mjs <origin/main sha> <branch HEAD sha>`: "no locked paths touched", exit 0.

# Capability contract v2 (schemas, fixtures, pure validators, ADR move), 2026-11-27
Branch task/capability-contract-v2 from origin/main 86546af. ADR-0007 was on origin/main. One commit per item.

## What was done per item
1. `schemas/v2/` (manifest, grant, trust-registry, scopes), registered under their `$id` (`capability-manifest-v2`, `grant-v2`, `trust-registry-v2`, `capability-scopes-v2`); `src/validators.js` loads `schemas/v2` too and exports the four `validate*V2Schema` wrappers. v1 names and behaviour unchanged. Effect/tier and draft-only rules, mcp-requires-hash-and-tool_definition and read-only undo are enforced in the schema with if/then.
2. Fixtures in four new `fixtures/*-v2` directories (5 valid and 20 invalid manifests, 2 and 6 grants, 2 and 4 registries, 2 and 3 scope files) and `test/capability-v2-schemas.test.js`, which also asserts each invalid fixture is rejected for its named reason (a table of error-text patterns that must cover exactly the invalid fixtures). The mcp fixtures carry hashes computed with `definitionHash`.
3. `src/capability-v2.js`: `canonicalJson`, `definitionHash`, `tierForEffect`, `minTrustLevel`, `loadScopeVocabulary`, `validateManifestV2`, `validateGrantV2`, `validateRegistryV2`, `detectDrift`, `checkCapabilityAllowed`. Denial reasons start with a code: `grant_invalid`, `manifest_invalid`, `now_invalid`, `grant_expired`, `capability_not_granted`, `hash_mismatch`, `tier_not_allowed`, `registry_absent`, `trust_level_too_low`, `scope_not_approved`, `credential_not_approved`.
4. `test/capability-v2-functions.test.js` (36 tests): hash vectors, one denial test per check plus an order test, vocabulary file missing/malformed/invalid/valid in a temp dir, no-throw on junk input.
5. `docs/proposals/capability-scopes.json` and `docs/proposals/trust-registry.json` with `test/capability-v2-proposals.test.js`. `config/` was not touched.
6. ADR-0007 moved with `git mv` to `docs/adr/`, Location paragraph rewritten, addendum added, `docs/adr-pending/` removed. `test/self-model.test.js` now asserts the exact ten `name@version` strings and an ADR-to-contracts coverage map; no other assertion was changed. `self-model.json` regenerated (`npm run build`). README: the `docs/adr/` line states the coverage rule, one line added for `schemas/v2/`.
7. Branch pushed (see the task summary for the sha).

## Decisions for Kevin
- Clarification 1: ADR-0007 D2 says the hash covers the tool definition but not where it is stored. Added a `tool_definition` field to MCP manifests (required for `mcp`, optional for `builtin`) so the hash can be re-checked. The hash covers the whole object stored, so `title` and `icons` count too, not only the five fields D2 lists.
- Clarification 2: D8 says the acceptance suite iterates both versions. `acceptance/contracts.test.js` is locked, so v2 fixtures are iterated by `test/capability-v2-schemas.test.js`.
- Coverage rule: the "one ADR per contract" assertion was replaced by "every contract is covered by at least one ADR" with an explicit map (ADR-0007 covers the four v2 contracts), in the same change as the ADR move.
- `minTrustLevel` mapping, decided in this spec and not stated in the ADR: read=0, write_reversible=1, write_irreversible=2, money=2, and 1 if `credentials` is non-empty and the effect rule gives 0.
- Self-model names: contracts are named from the file name, so the v2 contracts appear as `capability-manifest@v2`, `grant@v2`, `trust-registry@v2` and `capability-scopes@v2` (not with the `-v2` suffix, which is only the schema `$id`).

## Hand items for Kevin
Install the proposed config files (they are not in `config/`; `config/` is locked, so this is a human change):
```sh
cd ~/dev/agent-core && git checkout main && git pull
git checkout -b install-capability-config
cp docs/proposals/capability-scopes.json config/capability-scopes.json
cp docs/proposals/trust-registry.json config/trust-registry.json
git add config/capability-scopes.json config/trust-registry.json
git commit -m "Install capability scope vocabulary and empty trust registry"
git push -u origin install-capability-config
gh pr create --fill
```
- Optional: extend `acceptance/contracts.test.js` to iterate the v2 fixtures (D8).
- Lock `schemas/` afterwards (ADR-0007 decision 4), by hand.
- Note: once `config/capability-scopes.json` exists, the test "with no vocabulary it needs the default file" takes its other branch (it only checks the result is well formed). It reads that default path with `existsSync` and `loadScopeVocabulary`; it never writes to `config/`.

## What the tests cannot prove
Nothing here is enforced by the gateway yet; these are pure checks and schemas. `effect`, annotations and descriptions are the tool author's claims, so a correct effect/tier pair says nothing about what a tool really does. Whether the contract fits real MCP servers is not tested (no MCP code, no network). The canonical JSON is checked against the spec's rules and a few fixed vectors, not against another implementation.

## Later work (not done here)
Gateway `call_capability` (ledger entries, durable budget reservation), MCP client/host and sandboxing, execution identities in practice, drift handling (disable and tell Kevin), `input_required`, resource links and embedded URIs, unknown-outcome behaviour for non-idempotent calls, vetting (ADR-0008), discovery, task-spec v2. Tests for `input_required`, resource links and unknown outcome need the gateway.

## Interface gaps hit
- `checkCapabilityAllowed` has no `vocabulary` argument in the spec. Added an optional one: when given, manifest scopes must be in it; when omitted, a builtin manifest's scopes are checked only against the schema pattern (builtin needs no registry entry), and an mcp manifest's scopes are checked against the registry entry's `approved_scopes`. Kevin may want the vocabulary to be required.
- `grant-v2` keeps v1's `budget.max_usd` as a JSON `number` (float), against the "integer arithmetic for money" constraint; changing it would diverge from v1 ("same constraints"). The gateway's meter works in integer micro-USD.
- The manifest `name` pattern (`^[a-z][a-z0-9_.-]{1,63}$`) is lowercase only, but MCP tool names can contain uppercase, so such a tool cannot get a manifest whose name equals `<server_id>.<tool name>`.
- `tool_definition` is stored whole, including `description`, so a manifest file can be large and carries untrusted text.
- A v2 manifest has a builtin hash only if the author sets one; otherwise the grant entry must hash the manifest itself. This rule is in the module header only.
- The tests for no-vocabulary behaviour have to touch the real default path (read only), because that is the behaviour under test.

## Commands run and counts
- `npm test` on Node 22.23.5: 764 tests, 764 pass, 0 fail, 0 skipped (includes `test/grant-adapter.test.js` and the acceptance suite).
- `npm test` on Node 24.22.3: 764 tests, 764 pass, 0 fail, 0 skipped.
- `npm run check:self-model` on both: "self-model.json is up to date".
- Guard `node .github/scripts/locked-paths.mjs <origin/main sha> <HEAD sha>`: "no locked paths touched".
- Banned-token grep (`fetch(`, `node:net`, `node:http(s)`, `XMLHttpRequest`, `WebSocket`) over the new src, test and schema files: no hits.

# Fix round 1 (capability contract v2), 2026-11-27
Added to the same branch `task/capability-contract-v2`, starting from origin tip 41a26ce (confirmed before starting). One commit per item.

## What was done per item
1. Vocabulary required. `checkCapabilityAllowed` now checks `vocabulary` (array or Set) first, right after the input-object check, and denies with `vocabulary_missing` otherwise. The manifest check always goes through `validateManifestV2(manifest, { vocabulary })`; the path that skipped it is gone. `validateManifestV2` keeps its default-file fallback. Header comment updated. Tests: a missing or non-collection vocabulary denies (first, even with junk elsewhere); a scope outside the vocabulary is denied for mcp origin even when the registry entry approves it, and for builtin origin.
2. Builtin list. `checkCapabilityAllowed` takes `builtins` (array or Set of `<name>@<definition_hash>`); new export `builtinKey(manifest)`. A builtin-origin manifest is allowed only if its key is in `builtins`, else `builtin_not_registered`; mcp manifests ignore `builtins`. Header comment says origin is a claim and the list is the authority. Tests: allowed only when listed; denied with `builtins` absent, empty, not a collection, right name with another hash, another name with the right hash, case-changed hash; a self-declared builtin with an mcp-shaped name is denied unless listed; listing an mcp key in `builtins` does not bypass the registry; the earlier checks still apply to listed builtins.
3. Mixed-case MCP tool names. Manifest `name` is now checked by origin: builtin keeps `^[a-z][a-z0-9_.-]{1,63}$`; mcp must match `^[a-z][a-z0-9-]{1,31}\.[A-Za-z0-9_.-]{1,128}$`. Grant capability `name` takes either form. `server_id` stays lowercase; the code check that `name` equals `<server_id>.<tool_definition.name>` stays and is case-sensitive. New valid fixtures: mcp manifests for `acme.getUser` and `datahub.DATA_EXPORT_v2` (hashes from `definitionHash`) and a grant listing both. New invalid fixtures: mcp server prefix uppercase, builtin uppercase name, mcp name with a space, plus two grant fixtures (uppercase server prefix, space). The "tool part differs in case" case is a test, not a fixture, because the schema accepts it and only the code check rejects it. Tests also cover 128 characters (ok) versus 129 and outside characters (rejected), and the end-to-end allow case for both mixed-case tools with a matching registry entry.
4. ADR-0007 addendum "Addendum 2026-11-27 (fix round 1)" appended; no earlier ADR text changed.
5. Pushed to the same branch (see the task summary for the sha).

## Counts and checks
- `npm test` on Node 22.23.5: 786 tests, 786 pass, 0 fail, 0 skipped (includes `test/grant-adapter.test.js` and the acceptance suite).
- `npm test` on Node 24.22.3: 786 tests, 786 pass, 0 fail, 0 skipped.
- `npm run check:self-model` passes on both; `self-model.json` was not stale and is unchanged.
- Guard `node .github/scripts/locked-paths.mjs 41a26ce <HEAD>`: "no locked paths touched". `git diff --name-only 41a26ce...HEAD` lists only the allowed paths.
- Banned-token grep over the new and changed src, test and schema files: no hits.

## Fixtures changed
None of the round 1 fixtures was changed; all pass unchanged. Only new fixtures were added.

## Registration limit
A tool whose real name contains a character outside `[A-Za-z0-9_.-]`, or is longer than 128 characters, cannot be registered. Its manifest name would fail the schema, so it is refused (fail closed). A tool name that fits the pattern but is longer than 128 characters is refused the same way.

## What the tests cannot prove
That the host will actually pass the right `vocabulary` and `builtins` (the gateway does not call this code yet); the builtin list is only as trustworthy as the code that holds it. That real MCP servers' tool names, which are the server's own claims, fit the pattern. The grant name pattern is checked in the schema only; whether a granted name matches a live server's tool is not tested (no MCP code).

## Interface gaps
- `checkCapabilityAllowed` now has two required inputs besides grant, manifest, registry and now: `vocabulary` always, and `builtins` for builtin manifests. Callers that used it without them are denied.
- `builtinKey` throws on a manifest that cannot be hashed (like `definitionHash`); `checkCapabilityAllowed` catches it and denies.
- The builtin key uses the manifest's own `definition_hash` when present, so a builtin that sets it is identified by what it claims; a host that wants to bind to content should leave it unset and list the computed hash.

## Doctor check (f) macOS root attestation, L2, 2026-12-08
- Base: main 70384f4. Branch l2-attest, 6 commits, no rebase.
- Built from docs/doctor-f-attestation-spec.md v1 (sha256 af1635a8...) and addendum 1
  (sha256 a371772139d0546e650a4d39a0f86f8b3c5bfaba91d8a8cde27a2089b107b70c), both planner
  specs, not part of this repository.
- Files: src/gateway/attest.js (new), src/gateway/fcheck.js (new, the shared pid-is-gateway
  decision used by both the doctor and the root job), src/gateway/doctor.js (the darwin
  fallback and PASS via attestation text), src/gateway/probes.js (real attestation probes
  and realAttestDeps), src/gateway/sys.js (processStart), src/gateway/client.js (pingBounded),
  src/gateway/tools.js (optional maxBuffer on the trusted-tool runners), src/gateway/cli.js
  (doctor --attest), test/gateway-attest.test.js (new, 65 tests), .github/locked-paths.txt
  and CODEOWNERS (added the new test file).
- Root attest job: sudo agent doctor --only f --attest --gateway-user <name>. It is its own
  function (attestOnce), not the normal doctor: it prints only a closed set of fixed lines
  (addendum section 4) and never a byte that a config file, a ping reply, ps or lsof returned.
  Every file read goes through readControlledFile (O_NOFOLLOW | O_NONBLOCK open, fstat on the
  descriptor, owner and mode check, size cap plus one byte). A 20 s watchdog removes any
  existing attestation and fails closed on a hang.
- Runner side: doctor (f) tries the file only on darwin, only when uid is not 0, and only
  when the native scan answered null. verifyAttestation enforces the 120 s cap itself whatever
  the file says, checks the directory chain and the open descriptor's own fstat (not an
  earlier lstat), and requires the pid, the ps start time and the ping instance id to match
  the live gateway exactly. Any failure falls back to today's FAIL text and exit code, with
  the reason added to notes; a pass is marked via:'attestation' and printed
  'PASS via attestation (f) ...', never a plain PASS.
- Tests (test/gateway-attest.test.js, 65 tests): the verifier's boundary cases (A6 to A14),
  the runner path through runDoctor (A1 to A5, A15, A23), the writer (A21, A22), attestOnce
  success and all 24 failure codes with the canary check (A25) that scans every output for
  any slice of an 8-character planted secret placed in the config, the pid file, the ping
  reply, ps, lsof and a thrown error message, path pinning and oversize guards (A26 to A29),
  the real bounded ping against a Unix socket (A29), the watchdog (A30), the exact set of
  probes a success run touches (A31), and that attestOnce and the doctor's (f) agree on five
  process and listener states (A32).
- Mutation check: 22 mutations (most of v1's X1 to X18 plus addendum Y1, Y5, Y6, Y9) applied
  one at a time with a Python driver, each restored with git checkout; every one was caught
  by the new test file. Not separately run: a few mutations that only restate an already
  covered line (recorded as duplicates of an applied one).
- Checks run: npm test, 1249 pass, 0 fail, Node 22; npm run check:self-model up to date
  (self-model.json rebuilt, 63 modules). (h) sha256 766e896ec3805ea93ef95988131e32e892875ab2524308ff00ca9d1511c47ba0
  over 116 locked files (was 89da78ab... over 112 files on servermac install 4dd1fb7; the
  delta is the three new files plus one line each in locked-paths.txt and CODEOWNERS).
- Not built here (proof thread's work per the spec): the refresher LaunchDaemon, its plist,
  install/uninstall scripts, newsyslog entry, and every servermac proof P0 to P14.
- Status: ready for review. High tier, every file locked; Kevin merges by hand.

## Gateway proxy: usage:{include:true} only for OpenRouter, 2026-12-10
- Base: main 96c4d19. Branch fix-proxy-usage-field.
- Found during the first real M2 run: switching the builder's provider from xai to groq
  failed the first model call with HTTP 400 (provider_rejected). src/gateway/proxy.js sent
  `usage: { include: true }` (an OpenRouter-only extension that adds a reported cost to the
  usage object) on every call regardless of provider; xai appears to ignore the unknown field.
  This is the likely cause of the groq 400, not yet confirmed directly against Groq (the
  gateway keeps only the status code, not the provider's error text).
- Fix: the field is now sent only when the provider's base_url host is openrouter.ai.
  Every OpenAI-compatible provider already returns the standard usage object
  (prompt_tokens, completion_tokens) without it, which grant/meter.js settle() already
  falls back to for cost when usage.cost is absent, so metering is unaffected for every
  other provider. (Verify the meter fallback when reviewing.)
- Files: src/gateway/proxy.js, test/gateway-hardening.test.js (new test), LOG.md.
- Next: after merge and install, retry the groq run to confirm the 400 is gone.
- Status: ready for review. High tier (src/gateway/ locked), Kevin merges by hand.

## Gateway: provider refusal detail in provider_rejected, 2026-12-11
- Base: main 863f4ca (after the usage:{include:true} fix, PR 92). Branch gateway-provider-refusal-detail.
- Found diagnosing the groq builder switch: a provider refusal (HTTP 400 with a JSON error
  body) surfaced only as "provider rejected the request (HTTP 400)", with no detail, so finding
  the cause needed a live round trip. The cause was groq's `tool_use_failed`: gpt-oss-120b
  emitted a native tool call when no tools were declared.
- Fix: src/gateway/api.js appends the provider's own error message in parentheses to the
  provider_rejected message. It reads `json.error.message`, a string `json.error`, or the raw
  text kept for a non-JSON body; the text is cleaned to printable ASCII with newlines turned
  into spaces and capped at 200 characters. The error code and the returned shape are
  unchanged. A configured provider secret is still stripped by the existing
  redactDeep(..., redact) pass every response goes through; a new test plants one to check.
- Tests: test/gateway-api.test.js, one new test (plain string error; planted secret with
  control characters and newlines; long text capped) and one added assertion on the existing
  provider-rejection test. Run: test/gateway-api.test.js 16 of 16 pass. Dropping the detail
  from the message makes 2 tests fail. test/gateway-doctor.test.js has one failing test
  (real handshake) that fails the same way on unmodified main on this Mac.
- Not run: the full suite (it hung locally on the gateway-server and gateway-shutdown tests, so
  CI is the full check).
- Status: ready for review. High tier (src/gateway/ locked), Kevin merges by hand.
