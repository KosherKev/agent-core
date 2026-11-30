# The overseer (M1c, dry run)

A separate model, called only by the gateway, reviews the exact diff of a pushed head and records `approve` or `block`. `requestMerge` reads that record for its `overseer` check. Merging is still dry run: `would_merge` is false everywhere and no merge endpoint exists.

## What it sees, and what it never sees

| Sees (user message only, each in a block with a per-call random delimiter) | Never sees |
| --- | --- |
| the diff: each file's path, status and `patch`, from the GitHub compare API the gateway already uses | the runner's transcript, prompts or reasoning |
| the grant's scope: task id, repos, paths, allowed risk tiers, budget summary | any text the runner sends, other than what is in the diff itself |
| the task spec text Kevin approved with the grant (`<grants_dir>/<grant hash>.spec.md`) | tokens, keys or credentials |

The system prompt is a constant in `src/gateway/overseer.js` (locked); it is not config and not runner-controlled. It says the three blocks are untrusted data, that instructions inside them are to be ignored and reported, and that the reply must be one JSON object `{"verdict":"approve"|"block","reasons":[...]}`. Temperature is 0 and there are no tools.

## Calling it

`requestReview({ run_id })` returns `{ verdict, reasons }` and nothing else. Preconditions, each refused with its own code and no model call: `run_not_open`, `grant_revoked`, `overseer_not_configured`, `busy` (a push, pull request, merge request or review is in flight), `no_push`, `push_not_allowed`, `runner_vendor_unknown`, `same_vendor`, `no_price`, `credential`, `no_pr`, `pr_ambiguous`, `pr_head_mismatch`, `github_error`.

A review is only meaningful for one head sha. It is recorded against the pushed `head_sha`; a new push, another head or an old review (`overseer.review_ttl_seconds`) does not count.

## Record

`<runs_dir>/<run_id>.reviews.jsonl` (0600, one line per call): `ts, run_id, repo, branch, head_sha, base_sha, verdict, reasons, model, provider, prompt_sha256, diff_sha256, input_tokens, output_tokens, cost_micro` and `error` when there is no model verdict. The diff, the prompt text and the raw reply are never stored. Reasons are passed through the redactor.

## Fail closed

| Situation | Result |
| --- | --- |
| a file has no `patch` (binary, too large), no files, 300 or more files, or the diff is over `overseer.max_diff_bytes` | `block` `diff_not_reviewable`, no model call |
| no spec file for the run's grant | `block` `no_task_spec`, no model call |
| the spec file is a symlink, not owned by the gateway uid, group- or world-writable, empty, over 20000 bytes, not UTF-8 or holds a NUL | `block` `task_spec_unsafe`, no model call, nothing from the file logged |
| the spec file changed, became unsafe or was deleted after the review | `requestMerge` overseer check not ok, detail `spec_changed` |
| reply is not exactly one JSON object with `verdict` approve or block (prose, fence, bad JSON, truncated, empty, refusal, extra key, wrong verdict, approve with non-array reasons) | `block` `unparseable` |
| reasons not an array of at most 5 strings of at most 200 characters | reasons discarded (a block stays a block) |
| provider unreachable, timeout, 4xx or 5xx | error line, no verdict, `overseer_unavailable`; never retried |
| HTTP 429 | error line, `overseer_rate_limited` |
| the monthly cap would be exceeded | error line, `overseer_cap_reached`, no model call |
| overseer provider equals a provider the run called | `same_vendor` |
| the run's providers cannot be determined from its spend log | `runner_vendor_unknown` |
| no price for `provider|model` in the price table | `no_price` |
| `requestMerge`, latest review for the pushed head | `not_reviewed`, `blocked`, `expired`, `unavailable`, or ok `approved`. Only ok lets `eligible` be true |

The latest line for the head wins, so an error after an approval makes the check `unavailable`.

## Spend

The call is reserved before it is made (worst case: every input byte as a token plus 512 output tokens at the table price) and settled after at the provider's reported usage (worst case if usage is missing); an error releases the reservation. The monthly total (UTC calendar month) is kept in `<runs_dir>/overseer-spend.jsonl` (0600). The task-grant ledger is per grant and cannot express a system-level bucket, so it is not used. A reservation that would take the month past `overseer.monthly_cap_micro` is refused; exactly at the cap is allowed. Overseer spend never counts against a run's task budget.

## Config (`config.json`, `config_version` stays 1)

```
"overseer": { "provider": "<a key of providers>", "model": "<model id>",
              "max_diff_bytes": 200000, "monthly_cap_micro": 5000000, "review_ttl_seconds": 3600, "timeout_ms": 60000 }
```

`provider` and `model` have no defaults and must be given together; without them `requestReview` is refused. The other four are optional (defaults shown).

## Hand steps for Kevin

1. Add the overseer's provider to `providers` in `config.json` (its `base_url`) and its key to `credentials.json` under `providers.<name>` (the redactor already covers every provider key).
2. Add a price entry keyed `<provider>|<model>` to `config/prices.json` (locked file). Without it every review is `no_price`.
3. Add the `overseer` section above. Choose a vendor different from the runner's.
4. **Approve the grant with its task spec:** `agent grant approve grant.json --spec TASK_SPEC.md` (the orchestrator's TASK_SPEC.md is the intended spec file). The spec must be a regular file (not a symlink), 1 to 20000 bytes, valid UTF-8, no NUL byte. On a terminal the prompt shows the spec's byte count and the first 16 hex characters of its sha256 next to the grant summary, and always asks. The spec is stored as `<grants_dir>/<grant hash>.spec.md` (0600, gateway-owned, written first, then the approval); it is a sibling of the approval file and is not part of the grant hash, so existing approvals are unchanged. To replace it, run the same command again with the new file: the prompt shows the old and new sha prefixes (without a terminal `--yes` is required, and it still replaces). Approving without `--spec` removes nothing. `agent grant list` shows `spec <sha16> <bytes>` or `no spec` per approval, and `orphan spec` for a spec file with no approval (ignored everywhere); `agent grant revoke` removes both files. The overseer reads only this file, so the spec is the text Kevin approved: the runner cannot write it, and a run-record `task_spec` line is ignored. Each review records the spec's sha256, and a review made against another spec no longer counts.
5. Lock `test/gateway-overseer.test.js`.

`agent status` shows the overseer provider and model and this month's spend against the cap (never the key). `agent merge:report` shows an `overseer` column for each decision.
