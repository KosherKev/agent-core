#!/bin/bash
# agent-core test sandbox: the root install (specs/run-tests-spec.md R1-R2, proof S0). Run as root, by hand, on the Linux host
# where the gateway runs, after install-service.sh has made the tree current:
#
#   install-test-service.sh [--tree /opt/agent-core-current]
#
# It checks the sandbox user (uid and gid 2040, made by hand first), the gateway's MCP group and the MCP host's egress check,
# installs the socket folder, the socket and the service template from the tree, puts the egress REJECT rules for uid 2040 in
# place (not persistent: run 'deploy/mcp/install-server.sh egress-on 2040' after a reboot), and starts the socket.
# The units run /opt/agent-core-current/deploy/test/test-runner.mjs, so a later install-service.sh --tree switch moves the
# sandbox with the rest. It writes nothing else and never touches the gateway's home.
set -euo pipefail
die() { echo "install-test-service: $*" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || die "Linux only"
[ "$(id -u)" = 0 ] || die "run as root"
TREE=/opt/agent-core-current
while [ $# -gt 0 ]; do
  case "$1" in
    --tree) [ $# -ge 2 ] || die "usage: install-test-service.sh [--tree <install>]"; TREE="$2"; shift 2 ;;
    *) die "usage: install-test-service.sh [--tree <install>]" ;;
  esac
done
U=2040; NAME=agenttest
[ "$(id -u "$NAME" 2>/dev/null || true)" = "$U" ] && [ "$(id -g "$NAME" 2>/dev/null || true)" = "$U" ] || die "user $NAME with uid and gid $U is missing; make it first: groupadd -g $U $NAME && useradd --system --uid $U --gid $U --no-create-home --home-dir / --shell /usr/sbin/nologin $NAME"
getent group agentgw-mcp >/dev/null || die "group agentgw-mcp is missing (the MCP host makes it; install an MCP server first)"
id -nG agentgw 2>/dev/null | tr ' ' '\n' | grep -qx agentgw-mcp || die "the gateway user agentgw is not in group agentgw-mcp"
[ -x /opt/agent-mcp/bin/egress-check.sh ] || die "/opt/agent-mcp/bin/egress-check.sh is missing (the MCP host installs it)"
[ -f /etc/systemd/system/agent-mcp-egress@.service ] || die "agent-mcp-egress@.service is missing (the MCP host installs it)"
for f in deploy/test/test-runner.mjs deploy/test/agent-test.socket deploy/test/agent-test@.service deploy/test/agent-test.tmpfiles.conf deploy/mcp/install-server.sh; do
  [ -f "$TREE/$f" ] && [ ! -L "$TREE/$f" ] || die "$TREE/$f is missing"
done
[ "$(stat -c %U "$TREE/deploy/test/test-runner.mjs")" = root ] || die "$TREE is not root-owned"
[ -x /opt/agent-core-node ] || die "/opt/agent-core-node is missing"
[ -d /var/lib/agent-task/main.git ] || echo "install-test-service: note: /var/lib/agent-task/main.git is not there yet (agent-task makes it on its first run); runs with a base commit fail until then"

install -o root -g root -m 0644 "$TREE/deploy/test/agent-test.tmpfiles.conf" /etc/tmpfiles.d/agent-test.conf
systemd-tmpfiles --create /etc/tmpfiles.d/agent-test.conf
install -o root -g root -m 0644 "$TREE/deploy/test/agent-test.socket" /etc/systemd/system/agent-test.socket
install -o root -g root -m 0644 "$TREE/deploy/test/agent-test@.service" /etc/systemd/system/agent-test@.service
"$TREE/deploy/mcp/install-server.sh" egress-on "$U"
systemctl daemon-reload
systemctl enable agent-test.socket >/dev/null 2>&1
systemctl restart agent-test.socket
systemctl is-active --quiet agent-test.socket || die "agent-test.socket did not start (journalctl -u agent-test.socket)"
echo "install-test-service: agent-test.socket active on /run/agent-test/test.sock ($(stat -c '%U:%G %a' /run/agent-test/test.sock)); sandbox uid $U"
