#!/bin/bash
# agent-core VM service: the host egress rules for the gateway, its allowlist proxy, the runner and the MCP server uids
# (VM service spec 2, egress allowlist spec). Run from the install tree; reads root-owned /etc/agent-core/egress.conf.
#
#   agent-egress.sh apply    build the rules from the conf (idempotent), then check them. Run at boot by agent-egress.service.
#   agent-egress.sh check    exit 0 only if everything below is in place. Run before every gateway start (agent-gateway-egress.service).
#   agent-egress.sh verify   check; on a miss stop the gateway (fail closed). Ping the vm-alive check either way. Run by the timer.
#
# The rules (filter: IPv4 and IPv6 alike; nat: IPv4):
#   chain AGENT-REAL, jumped to from OUTPUT:
#     REJECT any uid but the gateway opening a connection to 127.0.0.1 (::1) port 8443 (the proxy is the gateway's alone);
#     gateway uid to 127.0.0.1 port 8443 RETURN, then gateway uid REJECT for everything else, lo included: no DNS (not even the
#     local stub resolver), no direct 443; its 443 is redirected to the proxy below, and its own sockets are unix sockets;
#     lo RETURN;
#     proxy uid DNS (udp and tcp 53) and tcp 443 RETURN, then NEW REJECT;
#     runner uid NEW REJECT.
#   nat chain AGENT-REAL-NAT, jumped to first from nat OUTPUT: gateway uid tcp 443 REDIRECT to port 8443 (the SNI proxy).
#   Each MCP uid: the same owner REJECT rule in OUTPUT that install-server.sh egress-on writes, so each server's own check passes.
# check also needs: the proxy unit active, and every host the gateway's config.json names on the proxy's list.
# The paths below can be moved only by the AGENT_EGRESS_* variables, which the tests set; systemd starts this with a clean
# environment. Output is fixed text with uids, table names and checked host names only.
set -uo pipefail
CONF=${AGENT_EGRESS_CONF:-/etc/agent-core/egress.conf}
IPT=${AGENT_EGRESS_IPTABLES:-/usr/sbin/iptables}
IP6T=${AGENT_EGRESS_IP6TABLES:-/usr/sbin/ip6tables}
SYSTEMCTL=${AGENT_EGRESS_SYSTEMCTL:-/usr/bin/systemctl}
CURL=${AGENT_EGRESS_CURL:-/usr/bin/curl}
PING_FILE=${AGENT_EGRESS_PING_FILE:-/etc/agent-core/hc-vm-alive}
NODE=${AGENT_EGRESS_NODE:-/opt/agent-core-node}
PROXY_JS=${AGENT_EGRESS_PROXY_JS:-/opt/agent-core-current/deploy/egress-proxy/sni-proxy.mjs}
GW_CONFIG=${AGENT_EGRESS_GW_CONFIG:-/var/lib/agent-gateway/agent-home/config.json}
ALLOW=${AGENT_EGRESS_ALLOW:-/etc/agent-core/egress-allow.conf}
CHAIN=AGENT-REAL
NCHAIN=AGENT-REAL-NAT
PROXY_PORT=8443
say() { echo "agent-egress: $*"; }
MODE=''
fail_closed() { "$SYSTEMCTL" stop agent-gateway.service && say "stopped agent-gateway (fail closed)" || say "could not stop agent-gateway"; ping_vm_alive /fail; }
# In verify mode a bad or missing conf also stops the gateway: the rules cannot be checked, so they count as missing.
die() { echo "agent-egress: $*" >&2; [ "$MODE" = verify ] && fail_closed; exit 2; }

GW=''; RUN=''; PRX=''; MCP=()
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
      proxy) [ -z "$PRX" ] || die "conf line $n: a second proxy line"; PRX=$uid ;;
      mcp) MCP+=("$uid") ;;
      *) die "conf line $n: unknown word (use gateway, runner, proxy or mcp)" ;;
    esac
  done <"$CONF"
  [ -n "$GW" ] || die "conf has no gateway line"
  [ -n "$RUN" ] || die "conf has no runner line"
  [ -n "$PRX" ] || die "conf has no proxy line (the allowlist proxy's uid)"
}

# the chain's rules, one per line, in order
# The proxy rules match the destination, not "-o lo": after the nat REDIRECT the packet goes to 127.0.0.1, but the filter table still
# sees the output device of the original route (eth0), so an "-o lo" rule never matched it (egress allowlist proof X5).
# The guard refuses NEW connections only: "! --uid-owner" also matches packets with no owning socket (a closing connection's
# last ACKs), which must not be rejected.
chain_rules() {
  local lo; [ "${1:-4}" = 6 ] && lo='::1' || lo='127.0.0.1'
  echo "-d $lo -p tcp --dport $PROXY_PORT -m conntrack --ctstate NEW -m owner ! --uid-owner $GW -j REJECT"
  echo "-d $lo -m owner --uid-owner $GW -p tcp --dport $PROXY_PORT -j RETURN"
  echo "-m owner --uid-owner $GW -j REJECT"
  echo "-o lo -j RETURN"
  echo "-m owner --uid-owner $PRX -p udp --dport 53 -j RETURN"
  echo "-m owner --uid-owner $PRX -p tcp --dport 53 -j RETURN"
  echo "-m owner --uid-owner $PRX -p tcp --dport 443 -j RETURN"
  echo "-m owner --uid-owner $PRX -m conntrack --ctstate NEW -j REJECT"
  echo "-m owner --uid-owner $RUN -m conntrack --ctstate NEW -j REJECT"
}
CHAIN_COUNT=9
nat_rule() { echo "-m owner --uid-owner $GW -p tcp --dport 443 -j REDIRECT --to-ports $PROXY_PORT"; }
mcp_rule() { echo "-m owner --uid-owner $1 -m conntrack --ctstate NEW -j REJECT"; }

apply_table() {
  local t="$1" fam="$2" r
  "$t" -N "$CHAIN" 2>/dev/null; "$t" -F "$CHAIN" || return 1
  while IFS= read -r r; do
    # shellcheck disable=SC2086
    "$t" -A "$CHAIN" $r || return 1
  done < <(chain_rules "$fam")
  for u in "${MCP[@]}"; do
    # shellcheck disable=SC2046
    "$t" -C OUTPUT $(mcp_rule "$u") 2>/dev/null || "$t" -I OUTPUT 1 $(mcp_rule "$u") || return 1
  done
  "$t" -C OUTPUT -j "$CHAIN" 2>/dev/null || "$t" -I OUTPUT 1 -j "$CHAIN" || return 1
}

apply_nat() {
  "$IPT" -t nat -N "$NCHAIN" 2>/dev/null; "$IPT" -t nat -F "$NCHAIN" || return 1
  # shellcheck disable=SC2046
  "$IPT" -t nat -A "$NCHAIN" $(nat_rule) || return 1
  "$IPT" -t nat -C OUTPUT -j "$NCHAIN" 2>/dev/null || "$IPT" -t nat -I OUTPUT 1 -j "$NCHAIN" || return 1
}

# Every rule present, the chain holds nothing else, and in OUTPUT nothing but REJECT rules comes before the jump.
check_table() {
  local t="$1" name="$2" r jumped=0 line fam=4
  [ "$name" = ipv6 ] && fam=6
  "$t" -S "$CHAIN" >/dev/null 2>&1 || { say "$name: chain $CHAIN is missing"; return 1; }
  while IFS= read -r r; do
    # shellcheck disable=SC2086
    "$t" -C "$CHAIN" $r 2>/dev/null || { say "$name: a rule is missing from $CHAIN"; return 1; }
  done < <(chain_rules "$fam")
  [ "$("$t" -S "$CHAIN" | grep -c '^-A ')" = "$CHAIN_COUNT" ] || { say "$name: $CHAIN holds rules it should not"; return 1; }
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

# The redirect present, the nat chain holds nothing else, and nat OUTPUT jumps to it before any other rule.
check_nat() {
  "$IPT" -t nat -S "$NCHAIN" >/dev/null 2>&1 || { say "ipv4: nat chain $NCHAIN is missing"; return 1; }
  # shellcheck disable=SC2046
  "$IPT" -t nat -C "$NCHAIN" $(nat_rule) 2>/dev/null || { say "ipv4: the redirect to the proxy is missing"; return 1; }
  [ "$("$IPT" -t nat -S "$NCHAIN" | grep -c '^-A ')" = 1 ] || { say "ipv4: $NCHAIN holds rules it should not"; return 1; }
  [ "$("$IPT" -t nat -S OUTPUT | grep '^-A ' | head -n 1)" = "-A OUTPUT -j $NCHAIN" ] || { say "ipv4: nat OUTPUT does not jump to $NCHAIN first"; return 1; }
}

check_proxy() {
  "$SYSTEMCTL" is-active --quiet agent-egress-proxy.service || { say "the allowlist proxy (agent-egress-proxy) is not active"; return 1; }
  local out rc line
  out=$("$NODE" "$PROXY_JS" --check-config "$GW_CONFIG" "$ALLOW" 2>/dev/null); rc=$?
  [ "$rc" = 0 ] && return 0
  while IFS= read -r line; do [ -n "$line" ] && say "allowlist: $line"; done <<<"$out"
  say "the gateway config names a host that is not on the allowlist, or a file is unreadable"; return 1
}

check_all() { check_table "$IPT" ipv4 && check_table "$IP6T" ipv6 && check_nat && check_proxy; }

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
    apply_table "$IPT" 4 || die "could not apply the ipv4 rules"
    apply_table "$IP6T" 6 || die "could not apply the ipv6 rules"
    apply_nat || die "could not apply the ipv4 nat redirect"
    { check_table "$IPT" ipv4 && check_table "$IP6T" ipv6 && check_nat; } || exit 1
    # the proxy and its list are checked by check and verify: at boot the proxy starts after this unit
    say "rules in place: gateway $GW, proxy $PRX, runner $RUN, mcp ${MCP[*]:-none}" ;;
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
