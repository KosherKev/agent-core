#!/bin/bash
# agent-core one-command run (BOARD N1, specs/one-command-run-spec.md). Run as root, by hand, on the Linux host where the gateway runs:
#
#   agent-task "<goal>"                 (a scratch task; task id t-<yyyymmdd>-<hhmmss>, UTC)
#   agent-task --id <task-id> "<goal>"
#   agent-task --path <file or dir/> [--path ...] "<goal>"   (a scoped task: edit and add files under those paths, widen-runs spec)
#   agent-task --hand-merge --path mcp-servers/<id>/ ... "<goal>"   (N5: may take a tier-high path, a new MCP server; the run stops at
#                                                                  the pull request, which only a human merges)
#
# From the Mac, one line:  caffeinate -i limactl shell mcp-proof sudo agent-task "<goal>"
#
# Steps: refuse unless root on a terminal with the gateway active, no merge hold, no merge with an unknown outcome and (in live mode)
# the day's cap not used; fetch GitHub's main (https://<run config repo>.git) into a root-owned cache and hand it to the runner's origin.git as a bundle; make the task
# as the runner; copy grant.json and spec.txt into a root-owned folder (read as the runner, so a symlink reaches nothing more than the
# runner can read); show the gateway's own approve screen (the one approval: Kevin types y); run the task as the runner; print a summary.
# It never approves by itself (no --yes), never edits config.json, never sets or releases a hold and never resolves a merge.
# The fetch need not be trusted: the gateway re-reads GitHub's main at push time and refuses a branch that is not built on it.
set -euo pipefail
die() { echo "agent-task: $*" >&2; exit 1; }
say() { echo "agent-task: $*"; }

# Paths. AGENT_TASK_* overrides exist for the tests only; sudo's env_reset drops them in normal use.
I="${AGENT_TASK_INSTALL:-/opt/agent-core-current}"
N="${AGENT_TASK_NODE:-/opt/agent-core-node}"
H="${AGENT_TASK_HOME:-/var/lib/agent-gateway/agent-home}"
R="${AGENT_TASK_RUNNER_ROOT:-/home/agentrun/real}"
S="${AGENT_TASK_STATE:-/var/lib/agent-task}"
SOCK="${AGENT_TASK_SOCKET:-/run/agent-gateway/gateway.sock}"
GWU=agentgw; RUNU=agentrun

USAGE='usage: agent-task [--id <task-id>] [--hand-merge] [--path <file or dir/> ...] "<goal>"'
ID=''; GOAL=''; PATHS=(); HAND=0
HX="${AGENT_TASK_HISTORY_DIR:-/opt/agent-docs/agent-core-history}"
RX="${AGENT_TASK_RUNS_DIR:-/opt/agent-docs/agent-core-runs}"
while [ $# -gt 0 ]; do
  case "$1" in
    --id) [ $# -ge 2 ] || die "$USAGE"; ID="$2"; shift 2 ;;
    --path) [ $# -ge 2 ] || die "$USAGE"; PATHS+=("$2"); shift 2 ;;
    --hand-merge) HAND=1; shift ;;
    --*) die "$USAGE (unknown option $1)" ;;
    *) [ -z "$GOAL" ] || die "$USAGE (put the goal in one pair of quotes)"; GOAL="$1"; shift ;;
  esac
done
[[ "$GOAL" =~ [^[:space:]] ]] || die "$USAGE (the goal is empty)"
[ "${#PATHS[@]}" -le 10 ] || die "at most 10 --path entries"
for p in "${PATHS[@]}"; do [[ "$p" =~ ^[A-Za-z0-9._/-]{1,200}$ ]] || die "a --path may hold only letters, digits, . _ - and / (a directory ends with /)"; done
# the paths go to makeTask as JSON (null for a scratch task); task.js checks each one (locked, agent-read, tier, scratch folder)
[ "$HAND" = 0 ] || [ "${#PATHS[@]}" -gt 0 ] || die "--hand-merge needs at least one --path"
if [ "${#PATHS[@]}" -eq 0 ]; then PATHS_JSON=null; else PATHS_JSON="[$(printf '"%s",' "${PATHS[@]}" | sed 's/,$//')]"; fi
[ -n "$ID" ] || ID="t-$(date -u +%Y%m%d-%H%M%S)"
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{2,60}$ ]] || die "the task id must be 3 to 61 of a-z, 0-9 and -, starting with a letter or digit"

# ---- 1. refusals, before anything is written or spent ----
[ "$(id -u)" = 0 ] || die "run as root"
[ -t 0 ] && [ -t 1 ] || die "needs a terminal: the approval asks you to type y"
systemctl is-active --quiet agent-gateway || die "the gateway (agent-gateway) is not active"
[ -x "$N" ] && [ -f "$I/bin/agent" ] && [ -f "$I/src/run/task.js" ] || die "no install at $I (or no node at $N)"
[ -d "$R/origin.git" ] && [ -f "$R/run-config.json" ] || die "no runner origin.git or run-config.json under $R"
[ ! -e "$R/tasks/$ID" ] || die "task $ID already exists ($R/tasks/$ID); pick another --id"

state() {
  runuser -u "$GWU" -- env AGENT_HOME="$H" AGENT_TASK_I="$I" "$N" --input-type=module -e '
    const I = process.env.AGENT_TASK_I;
    const { loadConfig } = await import(I + "/src/gateway/config.js");
    const { readHold, scanMerges, countForDay, dayKey } = await import(I + "/src/gateway/mergelog.js");
    const l = loadConfig(process.env.AGENT_HOME);
    if (!l.valid) { console.log("error=config"); process.exit(0); }
    const c = l.config; let s;
    try { s = scanMerges(c.runs_dir); } catch { console.log("error=merge_records"); process.exit(0); }
    const live = c.github.merge_mode === "live";
    console.log(`mode=${c.github.merge_mode} live_repos=${c.github.live_repos.join(",") || "none"} today=${countForDay(s, dayKey(Date.now()))} cap=${c.github.max_merges_per_day} hold=${readHold(c.home) ? "on" : "none"} unknown=${s.pending.length + s.unconfirmed.length} live=${live ? 1 : 0}`);'
}
field() { sed -n "s/.*\b$1=\([^ ]*\).*/\1/p" <<<"$ST"; }
ST="$(state)" || die "could not read the gateway's state"
case "$ST" in error=*) die "could not read the gateway's state (${ST#error=})" ;; esac
say "gateway: $ST"
[ "$(field hold)" = none ] || die "a merge hold is set; nothing was started (agent merge:release when you mean it)"
[ "$(field unknown)" = 0 ] || die "a merge with an unknown outcome is unresolved; nothing was started (docs/merge-runbook.md, agent merge:resolve)"
if [ "$(field live)" = 1 ] && [ "$(field today)" -ge "$(field cap)" ]; then die "today's merge cap is used ($(field today) of $(field cap), UTC day); nothing was started"; fi

# ---- 2. fresh main: GitHub's main into a root-owned cache, then into the runner's origin.git as a bundle ----
# The GitHub address comes from the run config's repo (github.com/<owner>/<repo>); its clone_url must be the runner's own origin.git, which
# the runner clones from and this step refreshes (the runner has no network).
RC_LINE="$(runuser -u "$RUNU" -- env AGENT_RUN_CONFIG="$R/run-config.json" AGENT_TASK_I="$I" "$N" --input-type=module -e 'const c = (await import(process.env.AGENT_TASK_I + "/src/run/config.js")).loadRunConfig(); console.log(JSON.stringify(c.repo) + "\n" + JSON.stringify(c.clone_url))')" || die "could not read the run config"
REPO="$(sed -n '1s/^"\(.*\)"$/\1/p' <<<"$RC_LINE")"; CLONE="$(sed -n '2s/^"\(.*\)"$/\1/p' <<<"$RC_LINE")"
[[ "$REPO" =~ ^github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "the run config's repo is not github.com/<owner>/<repo>"
[ "$CLONE" = "$R/origin.git" ] || die "the run config's clone_url must be the runner's origin.git ($R/origin.git); it is not"
URL="https://$REPO.git"
install -d -o root -g root -m 0755 "$S" "$S/tasks"
[ -d "$S/main.git" ] || git init -q --bare "$S/main.git"
git -C "$S/main.git" fetch -q --no-tags "$URL" +refs/heads/main:refs/heads/main || die "could not fetch main from $URL"
MAIN="$(git -C "$S/main.git" rev-parse refs/heads/main)"
rm -f "$S/main.bundle"; git -C "$S/main.git" bundle create -q "$S/main.bundle" refs/heads/main; chmod 0644 "$S/main.bundle"
runuser -u "$RUNU" -- git -C "$R/origin.git" fetch -q "$S/main.bundle" +refs/heads/main:refs/heads/main || die "could not update the runner's origin.git"
[ "$(runuser -u "$RUNU" -- git -C "$R/origin.git" rev-parse refs/heads/main)" = "$MAIN" ] || die "the runner's origin.git does not show the fetched main"
say "main: $MAIN"
# a scoped task: each --path is on that main as what it says (a directory ends with /, a file is a regular file), so a typo stops here,
# before the task is made or approved; the runner checks again in its own clone, and task.js checks locked, agent-read, tier and scratch
for p in "${PATHS[@]}"; do
  q="${p%/}"
  E="$(git -C "$S/main.git" ls-tree refs/heads/main -- "$q")" || die "could not read --path $p on main"
  # a hand-merge task (N5) creates its server folder and test, so a path it names may be missing on main
  if [ -z "$E" ] && [ "$HAND" = 1 ]; then say "--path $p is new (not on main)"; continue; fi
  [ -n "$E" ] && [ "$(wc -l <<<"$E")" -eq 1 ] && [ "${E#*$'\t'}" = "$q" ] || die "--path $p is not on main ($MAIN)"
  M="${E%% *}"; Y="$(cut -d' ' -f2 <<<"$E")"
  if [ "${p: -1}" = / ]; then [ "$Y" = tree ] || die "--path $p is not a directory on main"
  else [ "$Y" = blob ] && [ "$M" != 120000 ] || die "--path $p is not a regular file on main (a directory needs a trailing /)"; fi
done

# the commit history for the repo-history capability (N5): written only when its folder exists (made root-owned by hand at install), as
# one text file the server reads; a merge commit lists the files it changed against its first parent. A failure here stops nothing.
if [ -d "$HX" ] && [ ! -L "$HX" ]; then
  if git -C "$S/main.git" log --no-color --diff-merges=first-parent --format='commit %H %cs %s' --name-status refs/heads/main >"$HX/.history.txt.new" \
     && [ "$(wc -c <"$HX/.history.txt.new")" -le 5000000 ]; then
    chmod 0644 "$HX/.history.txt.new"; mv -f "$HX/.history.txt.new" "$HX/history.txt"; say "history: $HX/history.txt ($(grep -c '^commit ' "$HX/history.txt") commits)"
  else rm -f "$HX/.history.txt.new"; say "history: not written (git log failed or over 5 MB); the old file stays"; fi
fi

# the runs export for the run-history capability (N7): written only when its folder exists (made root-owned by hand at install). The runner,
# which owns the reports, reads them and prints one cleaned JSON line per earlier run, newest first (src/run/runexport.js: no diffs, prompts,
# model replies, tokens, spend or paths); root only checks the size and writes the file. This run is not in it yet. A failure here stops nothing.
if [ -d "$RX" ] && [ ! -L "$RX" ]; then
  if runuser -u "$RUNU" -- env HOME=/home/agentrun AGENT_HOME="$H" AGENT_RUN_CONFIG="$R/run-config.json" AGENT_TASK_I="$I" AGENT_TASK_TASKS="$R/tasks" "$N" --input-type=module -e '
       const e = process.env; const { join } = await import("node:path");
       const c = (await import(e.AGENT_TASK_I + "/src/run/config.js")).loadRunConfig();
       process.stdout.write((await import(e.AGENT_TASK_I + "/src/run/runexport.js")).exportRuns({ reportsDir: join(c.workdir_root, "reports"), tasksDir: e.AGENT_TASK_TASKS }).text);' >"$RX/.runs.jsonl.new" \
     && [ "$(wc -c <"$RX/.runs.jsonl.new")" -le 2000000 ]; then
    chmod 0644 "$RX/.runs.jsonl.new"; mv -f "$RX/.runs.jsonl.new" "$RX/runs.jsonl"; say "runs: $RX/runs.jsonl ($(wc -l <"$RX/runs.jsonl") runs)"
  else rm -f "$RX/.runs.jsonl.new"; say "runs: not written (the export failed or is over 2 MB); the old file stays"; fi
fi

# ---- 3. the task, made by the runner ----
runuser -u "$RUNU" -- env HOME=/home/agentrun AGENT_HOME="$H" AGENT_RUN_CONFIG="$R/run-config.json" AGENT_TASK_I="$I" AGENT_TASK_ID="$ID" AGENT_TASK_GOAL="$GOAL" AGENT_TASK_DIR="$R/tasks/$ID" AGENT_TASK_PATHS="$PATHS_JSON" AGENT_TASK_HAND="$HAND" "$N" --input-type=module -e '
  const e = process.env;
  const t = await import(e.AGENT_TASK_I + "/src/run/task.js"); const c = await import(e.AGENT_TASK_I + "/src/run/config.js");
  let r;
  try { r = t.makeTask({ task_id: e.AGENT_TASK_ID, goal: e.AGENT_TASK_GOAL, dir: e.AGENT_TASK_DIR, config: c.loadRunConfig(), paths: JSON.parse(e.AGENT_TASK_PATHS), handMerge: e.AGENT_TASK_HAND === "1" }); }
  catch (err) { console.error(`agent-task: ${String(err && err.message).slice(0, 300)}`); process.exit(1); }
  console.log(`agent-task: task ${r.task_id} goal sha256 ${r.goal_sha256}`);' || die "could not make the task (the reason is on the line above)"

# ---- 4. a root-owned copy for the approval ----
T="$S/tasks/$ID"
install -d -o root -g root -m 0755 "$T"
for f in grant.json spec.txt; do
  runuser -u "$RUNU" -- cat -- "$R/tasks/$ID/$f" >"$T/$f.new" || die "could not copy $f"
  chmod 0644 "$T/$f.new"; mv -f "$T/$f.new" "$T/$f"
done

# ---- 5. the one approval: the gateway's own screen, answered by Kevin ----
runuser -u "$GWU" -- env AGENT_HOME="$H" "$N" "$I/bin/agent" grant approve "$T/grant.json" --spec "$T/spec.txt" || die "not approved; nothing was run (task $ID kept in $R/tasks/$ID for the record)"

# ---- 6. the run ----
set +e
runuser -u "$RUNU" -- env HOME=/home/agentrun AGENT_HOME="$H" AGENT_GATEWAY_SOCKET="$SOCK" AGENT_RUN_CONFIG="$R/run-config.json" "$N" "$I/bin/agent" run "$R/tasks/$ID" --gateway-user "$GWU" 2>&1 | tee "$T/run.log"
RC=${PIPESTATUS[0]}
set -e

# ---- 7. summary ----
echo "---- agent-task summary: task $ID, exit $RC ----"
REPORT="$(sed -n 's/^report: //p' "$T/run.log" | tail -n 1)"
if [ -n "$REPORT" ]; then runuser -u "$RUNU" -- grep -E '^(LIVE MERGE|outcome|detail|changed|hand merge|request|stop|pr|review|decision [0-9]+ \(final\))' -- "$REPORT" | head -n 20 || true; fi
ST="$(state)" && say "gateway after: $ST" || say "could not read the gateway's state after the run"
exit "$RC"
