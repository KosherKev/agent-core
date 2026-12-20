#!/bin/bash
# agent-core VM service: the host egress rules for the gateway, the runner and the MCP server uids (VM service spec 2).
# Installed root-owned at /opt/agent-core-ops/agent-egress.sh. Reads one root-owned file, /etc/agent-core/egress.conf.
#
#   agent-egress.sh apply    build the rules from the conf (idempotent), then check them. Run at boot by agent-egress.service.
#   agent-egress.sh check    exit 0 only if every rule is in place. Run before the gateway starts (agent-gateway.service).
#   agent-egress.sh verify   check; on a miss stop the gateway (fail closed). Ping the vm-alive check either way. Run by the timer.
#
# The rules (IPv4 and IPv6 alike):
#   chain AGENT-REAL, jumped to from OUTPUT: lo RETURN; gateway uid DNS (udp and tcp 53) and tcp 443 RETURN; gateway uid NEW REJECT;
#   runner uid NEW REJECT. Each MCP uid: the same owner REJECT rule in OUTPUT that install-server.sh egress-on writes, so each
#   server's own egress check (agent-mcp-egress@<uid>) passes too.
# The paths below can be moved only by the AGENT_EGRESS_* variables, which the tests set; systemd starts this with a clean
# environment. Output is fixed text with uids and table names only.
set -uo pipefail
CONF=${AGENT_EGRESS_CONF:-/etc/agent-core/egress.conf}
IPT=${AGENT_EGRESS_IPTABLES:-/usr/sbin/iptables}
IP6T=${AGENT_EGRESS_IP6TABLES:-/usr/sbin/ip6tables}
SYSTEMCTL=${AGENT_EGRESS_SYSTEMCTL:-/usr/bin/systemctl}
CURL=${AGENT_EGRESS_CURL:-/usr/bin/curl}
PING_FILE=${AGENT_EGRESS_PING_FILE:-/etc/agent-core/hc-vm-alive}
CHAIN=AGENT-REAL
say() { echo "agent-egress: $*"; }
MODE=''
fail_closed() { "$SYSTEMCTL" stop agent-gateway.service && say "stopped agent-gateway (fail closed)" || say "could not stop agent-gateway"; ping_vm_alive /fail; }
# In verify mode a bad or missing conf also stops the gateway: the rules cannot be checked, so they count as missing.
die() { echo "agent-egress: $*" >&2; [ "$MODE" = verify ] && fail_closed; exit 2; }

GW=''; RUN=''; MCP=()
parse_conf() {
  [ -f "$CONF" ] && [ ! -L "$CONF" ] || die "no conf file at $CONF"
  local n=0 kind uid extra seen=' '
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1)); line=${line%%#*}; [[ "$line" =~ ^[[:space:]]*$ ]] && continue
    read -r kind uid extra <<<"$line"
    [ -z "${extra:-}" ] || die "conf line $n: more than two words"
    [[ "${uid:-}" =~ ^[1-9][0-9]{0,6}$ ]] || die "conf line $n: the uid must be a positive number"
    case "$seen" in *" $uid "*) die "conf line $n: uid $uid is listed twice" ;; esac
    seen="$seen$uid "
    case "$kind" in
      gateway) [ -z "$GW" ] || die "conf line $n: a second gateway line"; GW=$uid ;;
      runner) [ -z "$RUN" ] || die "conf line $n: a second runner line"; RUN=$uid ;;
      mcp) MCP+=("$uid") ;;
      *) die "conf line $n: unknown word (use gateway, runner or mcp)" ;;
    esac
  done <"$CONF"
  [ -n "$GW" ] || die "conf has no gateway line"
  [ -n "$RUN" ] || die "conf has no runner line"
}

# the chain's rules, one per line, in order
chain_rules() {
  echo "-o lo -j RETURN"
  echo "-m owner --uid-owner $GW -p udp --dport 53 -j RETURN"
  echo "-m owner --uid-owner $GW -p tcp --dport 53 -j RETURN"
  echo "-m owner --uid-owner $GW -p tcp --dport 443 -j RETURN"
  echo "-m owner --uid-owner $GW -m conntrack --ctstate NEW -j REJECT"
  echo "-m owner --uid-owner $RUN -m conntrack --ctstate NEW -j REJECT"
}
mcp_rule() { echo "-m owner --uid-owner $1 -m conntrack --ctstate NEW -j REJECT"; }

apply_table() {
  local t="$1" r
  "$t" -N "$CHAIN" 2>/dev/null; "$t" -F "$CHAIN" || return 1
  while IFS= read -r r; do
    # shellcheck disable=SC2086
    "$t" -A "$CHAIN" $r || return 1
  done < <(chain_rules)
  for u in "${MCP[@]}"; do
    # shellcheck disable=SC2046
    "$t" -C OUTPUT $(mcp_rule "$u") 2>/dev/null || "$t" -I OUTPUT 1 $(mcp_rule "$u") || return 1
  done
  "$t" -C OUTPUT -j "$CHAIN" 2>/dev/null || "$t" -I OUTPUT 1 -j "$CHAIN" || return 1
}

# Every rule present, the chain holds nothing else, and in OUTPUT nothing but REJECT rules comes before the jump.
check_table() {
  local t="$1" name="$2" r jumped=0 line
  "$t" -S "$CHAIN" >/dev/null 2>&1 || { say "$name: chain $CHAIN is missing"; return 1; }
  while IFS= read -r r; do
    # shellcheck disable=SC2086
    "$t" -C "$CHAIN" $r 2>/dev/null || { say "$name: a rule is missing from $CHAIN"; return 1; }
  done < <(chain_rules)
  [ "$("$t" -S "$CHAIN" | grep -c '^-A ')" = 6 ] || { say "$name: $CHAIN holds rules it should not"; return 1; }
  for u in "${MCP[@]}"; do
    # shellcheck disable=SC2046
    "$t" -C OUTPUT $(mcp_rule "$u") 2>/dev/null || { say "$name: no REJECT rule for mcp uid $u"; return 1; }
  done
  while IFS= read -r line; do
    case "$line" in
      "-A OUTPUT -j $CHAIN") jumped=1; break ;;
      "-A OUTPUT "*" -j REJECT"*) ;;
      "-A OUTPUT "*) say "$name: a rule other than REJECT comes before the $CHAIN jump in OUTPUT"; return 1 ;;
    esac
  done < <("$t" -S OUTPUT)
  [ "$jumped" = 1 ] || { say "$name: OUTPUT does not jump to $CHAIN"; return 1; }
}

check_all() { check_table "$IPT" ipv4 && check_table "$IP6T" ipv6; }

ping_vm_alive() {
  local suffix="$1" u
  [ -f "$PING_FILE" ] || { say "no vm-alive ping file; not pinging"; return 0; }
  u=$(head -n 1 "$PING_FILE")
  [[ "$u" =~ ^https://[A-Za-z0-9.-]+/[A-Za-z0-9/_-]+$ ]] || { say "vm-alive ping file does not hold a plain https URL; not pinging"; return 0; }
  # the URL is the secret: it goes to curl on stdin (printf is a shell builtin), never on a command line
  if printf 'url = "%s%s"\n' "$u" "$suffix" | "$CURL" -K - -fsS -m 10 --retry 2 -o /dev/null 2>/dev/null; then say "vm-alive pinged${suffix:+ ($suffix)}"; else say "vm-alive ping failed"; fi
  return 0
}

cmd="${1:-}"
case "$cmd" in
  apply)
    parse_conf
    apply_table "$IPT" || die "could not apply the ipv4 rules"
    apply_table "$IP6T" || die "could not apply the ipv6 rules"
    check_all || exit 1
    say "rules in place: gateway $GW, runner $RUN, mcp ${MCP[*]:-none}" ;;
  check)
    parse_conf
    check_all || { say "refusing: egress rules are not all in place"; exit 1; }
    say "rules in place" ;;
  verify)
    MODE=verify; parse_conf
    if check_all; then ping_vm_alive ''; say "rules in place"
    else
      fail_closed; exit 1
    fi ;;
  *) die "usage: agent-egress.sh apply | check | verify" ;;
esac
