# The test sandbox (run_tests, part 1)

specs/run-tests-spec.md, decided 2026-12-25 (R1-R8). Part 1 is the sandbox and its fence probes. Part 2 (the gateway's `runTests` call and the builder's `run_tests` tool) comes after part 1 is proven and merged. Until then nothing calls the sandbox but the probes.

## What it is
- `agent-test.socket` listens on `/run/agent-test/test.sock` (root:agentgw-mcp 0660, folder 0750), so only the gateway's group can connect. One process per connection, one connection at a time.
- `agent-test@.service` runs `deploy/test/test-runner.mjs` as uid/gid 2040 (agenttest):
  - fenced in: no network (a private namespace plus the host's REJECT rules for uid 2040), /run hidden, no /home;
  - unreachable: the gateway home, /etc/agent-core, the approved task copies and the other services' state;
  - writable: only a private 192 MB /tmp;
  - limits: 512 MB of memory, 64 tasks, a 90 s hard stop.
- A request is one JSON line: `{ base_sha, path, files }`. The runner unpacks `base_sha` from the root-owned mirror `/var/lib/agent-task/main.git` (or starts from an empty tree when it's null), lays the files over it, links `node_modules` from the install read-only, and runs `node --test <path>` for at most 60 s. It answers with one JSON line: `{ ok, passed, failed, timeout, failing, output, ms }` or `{ error, message }`.
- Only a test file under `test/` ending in `.test.js` or `.test.mjs` runs. Files are plain repository paths (no `..`, `.git` or `node_modules`), at most 50 files and 400 KB.

## Install (root, on the gateway host, after install-service.sh)
```
groupadd -g 2040 agenttest && useradd --system --uid 2040 --gid 2040 --no-create-home --home-dir / --shell /usr/sbin/nologin agenttest
/opt/agent-core-current/deploy/test/install-test-service.sh
```
The egress rules for uid 2040 don't survive a reboot: run `/opt/agent-core-current/deploy/mcp/install-server.sh egress-on 2040` again after one. Until then, the service refuses to start, because it requires `agent-mcp-egress@2040.service`.

## Probes (no model)
```
systemd-run --quiet --pipe --wait --collect --uid=2010 --gid=2010 -p SupplementaryGroups=agentgw-mcp /opt/agent-core-node /opt/agent-core-current/deploy/test/probe.mjs --base <a commit in the mirror>
```
Every line should say PASS, and the last line should be `probes: N passed, 0 failed`. The fence probe is one test file with 12 subtests, each of which passes only if the sandbox holds.

## Undo
`systemctl disable --now agent-test.socket`, then remove `/etc/systemd/system/agent-test.socket`, `agent-test@.service` and `/etc/tmpfiles.d/agent-test.conf`, then `systemctl daemon-reload`. In part 2 the builder's run_tests tool then answers tests_unavailable and the build goes on without it; CI still decides.

## The builder's side (run_tests, part 2)
A scoped run whose paths reach `test/` gets one more tool: `{"tool":"run_tests","path":"test/<file>.test.js"}`. The run loop sends the test file, the task's base commit and the scoped files as they are in its clone to the gateway method `runTests`. The gateway checks them against the grant (the test file and every file must sit inside the scope paths, at most 50 files and 400 KB), sends them to this sandbox, and keeps one `tests_run` line in the run file with the files' sha256 (never the files) and, for a failing run, the failing tests' names and first messages (redacted, at most 20).

- **Limits:** 6 runs a build (both the builder and the gateway count), 60 s a run, 6000 characters of output back to the model.
- **Push-back:** a plain-text finish with a test file the run wrote that hasn't passed since the last change to any file is sent back, with the number of test runs left. It ends the run with `tests_failed_locally` (nothing pushed, no PR) when the test runs are used up, or on a second plain-text reply in a row with no tool call between. A failed test result ends by telling the model to fix and run the test again. The no-change push-back follows the same two-in-a-row rule.
- **Same test failing twice:** from the second failing run of a test (same file and test name), the result also tells the model to check what that test expects against the task goal, and to fix the test instead of the code when the goal doesn't ask for it. The report's `tests` block counts these as `nudges`, and the run's attempt line says `nudged`.
- **Sandbox down:** the model gets `tests_unavailable`, the push-back is lifted, and CI decides as before.
- **What the overseer sees:** each run as a capability entry named `run_tests (builder-run in a sandbox, not CI)` with the file and the counts. Never the output.
- **Output room:** a hand-merge build asks for `max_tokens` 16384; other builds keep the configured value.

CI stays the merge gate: no merge check reads a `tests_run` line.
