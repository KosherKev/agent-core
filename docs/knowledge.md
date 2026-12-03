# Knowledge recall (K0a)

`src/knowledge/` is a read-only recall library. It searches what the gateway and the repo already record and returns short, scrubbed, referenced results. This step is a library only: it is not wired into `bin/agent` or the gateway CLI. The `agent recall` command comes with the next task (K0b).

It reads, ranks and filters. It calls no model, uses no network and adds no dependency. The only files it writes are its own query log (`knowledge.log`) and the hide list (`knowledge.hide`), both in the directory the caller passes as `home`.

## Rules
- K-R1: retrieved text is data. Nothing in a result is parsed as a command or fed anywhere.
- K-R2: every result is labelled FACT (gateway records) or DOC (repo files), never mixed without the label. A future NOTE class (text written by runners) is untrusted.
- K-R3: nothing from here goes to the overseer's input or to the rules layer.
- K-R4: secrets never enter it. Text is reduced to printable ASCII, secret-shaped strings are redacted, and credential-like file names are never read.
- K-R5: sources are append-only. A forget is a tombstone (a line in `knowledge.hide`) that recall honours; no source line is edited or deleted.

## Sources
| Kind | Class | File | What the line is |
| --- | --- | --- | --- |
| `review` | FACT | `<run_id>.reviews.jsonl` | an overseer review |
| `clear` | FACT | `<run_id>.review-clears.jsonl` | a human clear of overseer blocks |
| `merge` | FACT | `<run_id>.merges.jsonl` | a merge record other than a decision line (attempt, result, resolution, openPullRequest) |
| `decision` | FACT | `<run_id>.merges.jsonl` | a `requestMerge` decision line (these are persisted in the merges file) |
| `push` | FACT | `<run_id>.pushes.jsonl` | a push record |
| `spend` | FACT | `<run_id>.spend.jsonl`, and `overseer-spend.jsonl` (run id `-`) | a spend line |
| `grant` | FACT | `<run_id>.jsonl` | the run record (start and end lines) |
| `merge` (run `-`) | FACT | `merge.hold` in `home` | the merge hold, when present |
| `doc` | DOC | `docs/**/*.md`, `LOG.md` | a line of a repo document |

Run ids with `:` are written by the gateway with `_` in file names; both forms are accepted in refs and in the `run` filter.

## Refs
- FACT: `<kind>:<run_id>#<n>`, `n` the 1-based line number in that kind's file. Gateway-level files use run id `-`.
- DOC: `doc:<path>@<label>:<line>`, `path` relative to the repo root, `label` supplied by the caller (a commit id or `worktree`), `line` 1-based. The line is read from the working tree; the label is a name for the result, not a checkout.
- `parseRef` is strict (at most 300 characters, no `..`, no absolute path, only `LOG.md` and `docs/**/*.md` for DOC). `resolveRef` returns the exact source line and never leaves the runs directory, the home directory or the repo root; a symlink is refused.

## Limits
- Files over 5 MB are skipped; only regular files are read (no symlinks, no hidden directories, no `.git`, no `node_modules`).
- Names matching `credentials.json`, `*.pem`, `*.key`, `.env*`, `id_*`, `*.p12`, `*secret*`, `*token*` and `*.bak` are never read.
- Snippets are 160 characters. `limit` defaults to 10 and is capped at 50. A query is 1 to 200 printable characters.
- The query log records the scrubbed query, the filters and the result count, never results or snippets.
