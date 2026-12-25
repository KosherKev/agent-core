# The overseer (M1c, dry run)

A separate model, called only by the gateway, reviews the exact diff of a pushed head and records `approve` or `block`. `requestMerge` reads that record for its `overseer` check. In `dry_run` nothing merges and `would_merge` is false. In `live` mode (M1b-4, docs/gateway.md "Live merge") the overseer's approval for the exact head sha and the approved spec is required by the decision, and it is evaluated twice before any merge call.

## What it sees, and what it never sees

| Sees (user message only, each in a block with a per-call random delimiter) | Never sees |
| --- | --- |
| the diff: each file's path, status and `patch`, from the GitHub compare API the gateway already uses | the runner's transcript, prompts or reasoning |
| the grant's scope: task id, repos, paths, allowed risk tiers, budget summary | any text the runner sends, other than what is in the diff itself |
| the task spec text Kevin approved with the grant (`<grants_dir>/<grant hash>.spec.md`) | tokens, keys or credentials |
| the capability calls the gateway made for this run, in order (N5, 2026-12-25): each call's name, canonical arguments, outcome (ok, a tool error, or the refusal code and message) and the first 2000 characters of its text result; at most 20 calls and 24000 bytes, printable ASCII, `<<<` broken up, redacted. Kept in memory on the open run only. | the builder's own account of what a tool returned |

The system prompt is a constant in `src/gateway/overseer.js` (locked); it is not config and not runner-controlled. It names the four blocks (GRANT, TASK_SPEC, CAPABILITY_CALLS, DIFF), says a fact in the diff that matches a tool result was looked up rather than guessed, says all four blocks are untrusted data, that instructions inside them are to be ignored and reported, and that the reply must be one JSON object `{"verdict":"approve"|"block","reasons":[...]}`. Temperature is 0 and there are no tools. Since M1b-8 the prompt requires one to five reasons for either verdict and says an empty reasons array is an invalid answer.

## Calling it

`requestReview({ run_id })` returns `{ verdict, reasons }` and nothing else. Preconditions, each refused with its own code and no model call: `run_not_open`, `grant_revoked`, `overseer_not_configured`, `busy` (a push, pull request, merge request or review is in flight), `no_push`, `push_not_allowed`, `runner_vendor_unknown`, `same_vendor`, `no_price`, `credential`, `no_pr`, `pr_ambiguous`, `pr_head_mismatch`, `github_error`.

A review is only meaningful for one head sha. It is recorded against the pushed `head_sha`; a new push, another head or an old review (`overseer.review_ttl_seconds`) does not count.

## Record

`<runs_dir>/<run_id>.reviews.jsonl` (0600, one line per call): `ts, run_id, repo, branch, head_sha, base_sha, verdict, reasons, model, provider, prompt_sha256, diff_sha256, capability_calls_made, capability_calls_shown, input_tokens, output_tokens, cost_micro` and `error` when there is no model verdict. When the provider refused with a 4xx or 5xx and said why, `error_detail` holds that text, cut to 200 printable characters and passed through the redactor; the same text is in the `overseer_unavailable` error message. The diff, the prompt text and the raw reply are never stored. Reasons are passed through the redactor.

## Fail closed

| Situation | Result |
| --- | --- |
| a file has no `patch` (binary, too large), no files, 300 or more files, or the diff is over `overseer.max_diff_bytes` | `block` `diff_not_reviewable`, no model call |
| no spec file for the run's grant | `block` `no_task_spec`, no model call |
| the spec file is a symlink, not owned by the gateway uid, group- or world-writable, empty, over 20000 bytes, not UTF-8 or holds a NUL | `block` `task_spec_unsafe`, no model call, nothing from the file logged |
| the spec file changed, became unsafe or was deleted after the review | `requestMerge` overseer check not ok, detail `spec_changed` |
| reply is not exactly one JSON object with `verdict` approve or block (prose, fence, bad JSON, truncated, empty, refusal, extra key, wrong verdict, approve with non-array reasons) | `block` `unparseable` |
| an `approve` whose `reasons` is not an array of 1 to 50 strings, each non-blank and at most 2000 characters (none, empty, 51 or more, a blank, a non-string, or one over 2000 characters) (M1b-7, M1b-11) | `block` `approve_without_reason`, handled exactly like `unparseable` (recorded, no retry, no merge). The review line also carries `guard_code` (`reasons_missing`, `reasons_empty`, `reasons_blank`, `reasons_non_string`, `reasons_too_many` or `reasons_too_long`), `reasons_raw_count` and `reasons_raw_max_len`: integers and a code, never reply text. A `block` keeps the lenient reasons handling |
| an `approve` with 1 to 50 usable reasons where more than 5 are given or one is over 200 characters (M1b-11) | still an `approve`: the first 5 reasons are kept, each cut to its first 200 characters, and the line carries `reasons_clamped: true`. If a kept reason is blank after cutting, it is the `approve_without_reason` block. Reasons are redacted before they are cut to the stored limits, so a secret that straddles the cut cannot leave a prefix the redactor no longer recognizes. The limits are a storage rule, not a trust rule: nothing in the gateway keys on the wording of a reason |
| reasons not an array of at most 5 strings of at most 200 characters | reasons discarded (a block stays a block) |
| provider unreachable, timeout, 4xx or 5xx | error line, no verdict, `overseer_unavailable`; never retried |
| HTTP 429 | error line, `overseer_rate_limited` |
| the monthly cap would be exceeded | error line, `overseer_cap_reached`, no model call |
| the overseer's vendor is in `overseer.runner_vendors` (start refused; at review time `same_vendor`) | refuses to start / `same_vendor` |
| the overseer's vendor equals the vendor of a provider the run called | `same_vendor` |
| the run's spend file is empty | reviewed (the declaration is the control) |
| the run's providers cannot be determined from its spend log | `runner_vendor_unknown` |
| no price for `provider|model` in the price table | `no_price` |
| a review dated in the future by more than 5 seconds (a clock stepped back, or a forged `ts`; fixed in code) | `requestMerge` overseer check `expired`; up to 5 s ahead counts as age 0 |
| `requestMerge`, latest review for the pushed head | `not_reviewed`, `blocked`, `expired`, `unavailable`, or ok `approved`. Only ok lets `eligible` be true |

The latest line for the head wins, so an error after an approval makes the check `unavailable`.

## Reviewability
A single file whose diff is roughly 100 KB or more has no `patch` in GitHub's compare answer, so the review is blocked `diff_not_reviewable` before any size limit applies: `overseer.max_diff_bytes` is not the only ceiling. Multi-file diffs, and files with a patch, are reviewed up to that limit. Split a very large file change into smaller changes.

## Reasons are text
The `reasons` in a review are text from the model. They vary between runs, and temperature 0 does not make the provider's answer repeatable, so nothing in the gateway keys on reason wording. (An `approve` still needs one to five usable reasons, so that the record says something; see the table above.)

M1b-12 (PR 78, merged as `4dd1fb7`): the overseer's reasons are now redacted before they are cut to 200 characters. Before, the redaction ran after the cut, and a cut could leave a prefix of a secret that the exact-match redactor no longer recognised. New file `test/gateway-m1b12.test.js` has 7 tests.

## Repeatability
On 2026-12-02, before M1b-8, the same diff and the same task spec were reviewed 10 times on one install (5 on each of two repositories). 5 replies were an approve with reasons and 5 were an approve with an empty reasons list, which the parser turned into `block` with `approve_without_reason`.

On 2026-12-03, 20 identical calls (same task spec, same diff, same prompt, sandbox install) gave 5 approves with reasons, 0 approves with empty reasons, 13 guard blocks `approve_without_reason`, 1 block with reasons, 1 unparseable reply and 0 errors. The 13 guard blocks were full replies of 199 to 270 output tokens, against 91 to 204 for the approves, so the model wrote approvals that the parser refused. The earlier statement that the guard blocks were empty-reason replies was not supported. The review line stored only the parsed result, so the cause could not be confirmed; M1b-11 records it as counts and a code. Identical input does not guarantee an identical form of answer.

After M1b-11 (install `7645b1a`), the same 20-call measurement on 2026-12-03 (`xai/grok-4.3`, sandbox install) gave 6 approves not clamped, 14 approves clamped, 0 guard blocks, 0 blocks, 0 unparseable replies and 0 errors. `reasons_raw_count` was 5 in all 20 calls; `reasons_raw_max_len` was 152 to 194 in the unclamped approves and 205 to 416 in the clamped ones, so the earlier guard blocks were caused by reason length, not count. Two caveats: this shows the guard blocks went from 13 to 0 by design, not that the model behaves better, since it still wrote a reason over 200 characters in 14 of 20 calls and the gateway cut it; and the earlier single block and single unparseable reply did not recur, but with 20 calls each that is not a measured change.

A real decision counted toward the go-live bar therefore rests on one stochastic review. The M1b-11 measurement is the paragraph above.

## Blocks are sticky
- Any recorded block, on any head of the run and including blocks recorded without a model call, makes the overseer check fail with `blocked_earlier` until a human runs `agent review:clear <run_id> --note <text>` (gateway user only). When the last review of the current head is itself a block, the detail stays `blocked`.
- A review that failed to run (one with an `error`) is not a block. A guard block (`approve_without_reason`) is a block like any other.
- The cap `overseer.max_reviews_per_run` (integer 1 to 10, default 3) counts the review lines of a run since the last clear that did not fail to run. Past it `requestReview` refuses with `review_cap`, records nothing and calls no model. `agent review:clear` also works on a run that has reached the cap with no block. Failed reviews are bounded by the monthly overseer spend cap, not by the review cap.
- The reason (replay 7): the same diff, the same task spec and the same model gave a block on the first review and an approve on the second. Before this rule only the last review of the head counted, so a runner could ask again until it got an approve.
- A runner can still push a new commit, but it cannot erase an earlier block: the socket has no clear operation. The clear is a line appended to `<run_id>.review-clears.jsonl` (0600); no review line is ever edited or deleted.
- Friction accepted: a false block needs a human clear.

## Writing the task spec
The task spec is the text the overseer enforces: it approves what matches the spec and blocks what does not. A loosely worded spec lets content through that the operator did not mean.
- Say what the change is and where, not only a file name.
- Say what must not change (other files, existing behaviour, names, formats).
- Keep it short; one screen is plenty.

Good: "Add a section `## Retry` to `docs/runbook.md` that lists the three retry steps below. Change no other file and no other section. Do not edit code or config." followed by the three steps.

Loose: "Update `docs/runbook.md`." An overseer may approve any content in that file, including content the operator never intended, because the spec names a file and no change.

## Spend

The call is reserved before it is made (worst case: every input byte as a token plus 512 output tokens at the table price) and settled after at the provider's reported usage (worst case if usage is missing); an error releases the reservation. The monthly total (UTC calendar month) is kept in `<runs_dir>/overseer-spend.jsonl` (0600). The task-grant ledger is per grant and cannot express a system-level bucket, so it is not used. A reservation that would take the month past `overseer.monthly_cap_micro` is refused; exactly at the cap is allowed. Overseer spend never counts against a run's task budget.

## Config (`config.json`, `config_version` stays 1)

```
"overseer": { "provider": "<a key of providers>", "model": "<model id>", "runner_vendors": ["anthropic"], "allow_free_model": false, "max_reviews_per_run": 3,
              "max_diff_bytes": 200000, "monthly_cap_micro": 5000000, "review_ttl_seconds": 3600, "timeout_ms": 60000 }
```

`provider` and `model` have no defaults and must be given together; without them `requestReview` is refused. The other four are optional (defaults shown).

**`allow_free_model` (M1b-5, optional boolean, default false).** A model id ending in `:free` is priced at zero and needs no price entry, so the monthly cap arithmetic cannot see its spend. If `overseer.model` is such an id and `allow_free_model` is not `true`, the config is invalid and the gateway refuses to start (the message names the key and says reviews of a free model count as zero cost against the cap). With `true` the behaviour is as before; `agent status` then prints `overseer allow_free_model: true`.

**`runner_vendors` is required whenever an `overseer` section exists** (a section without it is invalid config and the gateway refuses to start): a non-empty array of distinct lowercase strings matching `^[a-z0-9][a-z0-9._-]{0,63}$`, the vendors that write Kevin's code. The vendor of a provider is the optional `vendor` field of its `providers` entry (same pattern), otherwise its key. If the overseer provider's vendor is in `runner_vendors`, the gateway refuses to start (the error names the vendor) and `requestReview` refuses `same_vendor`. A home with no `overseer` section starts as before.

**Why the spend log alone is not enough.** The run's `<run_id>.spend.jsonl` records only calls made through the gateway's `modelCall`. Real branches are written by the orchestrator's builder, outside the gateway, so that file is usually empty and says nothing about the runner's vendor. The spend-log rule is kept (it compares vendors, not provider keys: `same_vendor` if any provider the run called has the overseer's vendor; a missing spend file or a `reserve` line with no provider is still `runner_vendor_unknown`), but the control is the declaration. **An empty spend file is deliberately reviewed** (failing closed on it would refuse every real run); `runner_vendors` is what keeps the overseer a different vendor. The gateway cannot discover the builder's vendor; Kevin declares it.

**Prices.** A price table entry that is empty (`{}`) makes the gateway refuse to start (`price table entry ... is invalid`), so `no_price` means there is no entry for `provider|model`. Adding the overseer model needs an edit to the locked `config/prices.json` through a locked-file PR (and a new (h) locked-set record).

**Review and push exclusion.** While a review is in flight on a run, `pushBranch` and `openPullRequest` are refused with `busy` ("a review is in progress on this run; refusing"), and `endRun` is `busy` ("a push, merge or review call is still in flight; try again"). A review already started still completes. The other direction (a review during a push) was already refused.

## Hand steps for Kevin

1. Add the overseer's provider to `providers` in `config.json` (its `base_url`) and its key to `credentials.json` under `providers.<name>` (the redactor already covers every provider key).
2. Add a price entry keyed `<provider>|<model>` to `config/prices.json` (locked file). Without it every review is `no_price`.
3. Add the `overseer` section above, with `runner_vendors` naming the vendor(s) that write the code. Choose an overseer vendor different from them.
4. **Approve the grant with its task spec:** `agent grant approve grant.json --spec TASK_SPEC.md` (the orchestrator's TASK_SPEC.md is the intended spec file). The spec must be a regular file (not a symlink), 1 to 20000 bytes, valid UTF-8, no NUL byte. On a terminal the prompt shows the spec's byte count and the first 16 hex characters of its sha256 next to the grant summary, and always asks. The spec is stored as `<grants_dir>/<grant hash>.spec.md` (0600, gateway-owned, written first, then the approval); it is a sibling of the approval file and is not part of the grant hash, so existing approvals are unchanged. To replace it, run the same command again with the new file: the prompt shows the old and new sha prefixes (without a terminal `--yes` is required, and it still replaces). Approving without `--spec` removes nothing. `agent grant list` shows `spec <sha16> <bytes>` or `no spec` per approval, and `orphan spec` for a spec file with no approval (ignored everywhere); `agent grant revoke` removes both files. The overseer reads only this file, so the spec is the text Kevin approved: the runner cannot write it, and a run-record `task_spec` line is ignored. Each review records the spec's sha256, and a review made against another spec no longer counts.
5. Lock `test/gateway-overseer.test.js`.

`agent status` shows the overseer provider and model, `overseer vendor:` and `overseer runner_vendors:` and this month's spend against the cap (never the key). `agent merge:report` shows an `overseer` column for each decision.
