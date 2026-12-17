#!/bin/bash
# Exit 0 only if both the IPv4 and IPv6 owner REJECT rules exist for the uid given. Run as root by agent-mcp-egress@<uid>,
# in the host network namespace. Installed by install-server.sh at /opt/agent-mcp/bin/egress-check.sh.
u="$1"; [[ "$u" =~ ^[0-9]+$ ]] || { echo "egress-check: bad uid" >&2; exit 2; }
for t in /usr/sbin/iptables /usr/sbin/ip6tables; do
  "$t" -C OUTPUT -m owner --uid-owner "$u" -m conntrack --ctstate NEW -j REJECT 2>/dev/null || { echo "egress-check: no REJECT rule for uid $u in $t; refusing to start" >&2; exit 1; }
done
echo "egress-check: rules present for uid $u"
