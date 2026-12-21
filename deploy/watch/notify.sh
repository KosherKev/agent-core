#!/bin/bash
# agent-core VM service: the root sender for the watcher's outbox (egress allowlist spec, decision E4). The watcher runs as the
# gateway user with no network and appends lines to /var/lib/agent-watch/outbox:
#   "<priority 1-5> <message>"   a fixed-template message for the phone (the same character set the watcher's templates enforce)
#   "PING"                       the gateway-up dead-man ping is due
# Every 30 seconds (agent-core-notify.timer) this takes the outbox into its own root-only folder, checks each line again, sends
# messages to the ntfy topic and at most one ping per batch to the gateway-up check, and keeps failed lines for the next run.
# The topic and the ping URL are root-only files: the gateway cannot read them. Both go to curl on stdin, never on a command line.
# The paths below can be moved only by the AGENT_NOTIFY_* variables, which the tests set; systemd starts this with a clean environment.
set -uo pipefail
OUTBOX=${AGENT_NOTIFY_OUTBOX:-/var/lib/agent-watch/outbox}
SPOOL=${AGENT_NOTIFY_SPOOL:-/var/lib/agent-notify}
TOPIC_FILE=${AGENT_NOTIFY_TOPIC:-/etc/agent-core/ntfy-topic}
PING_FILE=${AGENT_NOTIFY_PING:-/etc/agent-core/hc-gateway-up}
CURL=${AGENT_NOTIFY_CURL:-/usr/bin/curl}
OWNER=${AGENT_NOTIFY_OWNER:-$(id -u agentgw 2>/dev/null)}
MAX_BYTES=262144
MAX_RETRY=200
say() { echo "agent-notify: $*"; }
[[ "${OWNER:-}" =~ ^[0-9]+$ ]] || { say "no owner uid for the outbox (user agentgw missing?)"; exit 2; }
[ -d "$SPOOL" ] && [ ! -L "$SPOOL" ] || { say "no spool folder at $SPOOL"; exit 2; }
umask 077

work="$SPOOL/work.$$"; batch="$SPOOL/batch.$$"; retry="$SPOOL/retry"
trap 'rm -f -- "$work" "$batch"' EXIT
: >"$work"
[ -f "$retry" ] && [ ! -L "$retry" ] && cat -- "$retry" >>"$work"
# Take the outbox: a rename moves the name, so a symbolic link stays a link and is refused below, in a folder only root can change.
if [ -e "$OUTBOX" ] || [ -L "$OUTBOX" ]; then
  if mv -f -- "$OUTBOX" "$batch" 2>/dev/null; then
    if [ -L "$batch" ] || [ ! -f "$batch" ]; then say "the outbox was not a plain file; dropped"
    elif [ "$(stat -c '%u %h' -- "$batch")" != "$OWNER 1" ]; then say "the outbox had the wrong owner or more than one link; dropped"
    else head -c "$MAX_BYTES" -- "$batch" >>"$work"; [ "$(stat -c %s -- "$batch")" -le "$MAX_BYTES" ] || say "the outbox was over $MAX_BYTES bytes; the rest was dropped"
    fi
    rm -f -- "$batch"
  else say "could not take the outbox"
  fi
fi
[ -s "$work" ] || exit 0

topic=$(head -n 1 -- "$TOPIC_FILE" 2>/dev/null || true)
[[ "$topic" =~ ^https://[A-Za-z0-9.-]+/[A-Za-z0-9_-]+$ ]] || topic=''
ping=$(head -n 1 -- "$PING_FILE" 2>/dev/null || true)
[[ "$ping" =~ ^https://[A-Za-z0-9.-]+/[A-Za-z0-9/_-]+$ ]] || ping=''

sent=0; pinged=0; pingres=none; dropped=0; kept=()
while IFS= read -r line || [ -n "$line" ]; do
  if [ "$line" = PING ]; then
    [ "$pinged" = 1 ] && continue
    pinged=1
    if [ -n "$ping" ] && printf 'url = "%s"\n' "$ping" | "$CURL" -K - -fsS -m 10 -o /dev/null 2>/dev/null; then pingres=yes; else pingres=failed; kept+=(PING); fi
  elif [[ "$line" =~ ^([1-5])\ ([A-Za-z0-9\ =._-]{1,220})$ ]]; then
    p=${BASH_REMATCH[1]}; m=${BASH_REMATCH[2]}
    if [ -n "$topic" ] && printf 'url = "%s"\nheader = "Title: agent-core watcher"\nheader = "Priority: %s"\ndata = "%s"\n' "$topic" "$p" "$m" | "$CURL" -K - -fsS -m 10 -o /dev/null 2>/dev/null; then sent=$((sent + 1)); else kept+=("$line"); fi
  else dropped=$((dropped + 1))
  fi
done <"$work"

if [ "${#kept[@]}" -gt 0 ]; then printf '%s\n' "${kept[@]}" | tail -n "$MAX_RETRY" >"$retry.new" && mv -f -- "$retry.new" "$retry"; else rm -f -- "$retry"; fi
[ -n "$topic" ] || say "no usable ntfy topic file; messages kept for the next run"
say "sent $sent, ping $pingres, dropped $dropped, kept ${#kept[@]}"
