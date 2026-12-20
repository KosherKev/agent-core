#!/bin/bash
# agent-core VM service: the one-command root install of the gateway service, the egress rules units and the watcher
# (VM service spec, "Files and locks"). Run as root, by hand, on the Linux host where the gateway runs.
#
#   install-service.sh --tree /opt/agent-core-b
#
# It points /opt/agent-core-current at the tree, writes /etc/agent-core/egress.conf from /etc/passwd if that file is missing
# (gateway = agentgw, runner = agentrun, mcp = every agentmcp-* user) and prints it, copies the unit files and the tmpfiles line,
# makes the socket folder, reloads systemd and enables the units. It starts nothing: the proof's next step does that.
# It writes no secrets: the ntfy topic and the two Healthchecks ping URLs are typed by hand into /etc/agent-core (see the proof).
set -euo pipefail
die() { echo "install-service: $*" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || die "Linux only"
[ "$(id -u)" = 0 ] || die "run as root"
TREE=''
while [ $# -gt 0 ]; do
  case "$1" in
    --tree) TREE="${2:-}"; shift 2 ;;
    *) die "usage: install-service.sh --tree /opt/agent-core-<name>" ;;
  esac
done
[[ "$TREE" =~ ^/opt/agent-core-[A-Za-z0-9._-]+$ ]] || die "--tree must be /opt/agent-core-<name>"
[ "$TREE" != /opt/agent-core-current ] && [ "$TREE" != /opt/agent-core-node ] && [ "$TREE" != /opt/agent-core-ops ] || die "--tree must be an install, not $TREE"
[ -d "$TREE" ] && [ ! -L "$TREE" ] || die "$TREE is not a directory"
[ "$(stat -c %u "$TREE")" = 0 ] || die "$TREE is not root-owned"
for f in bin/agent deploy/gateway/agent-egress.sh deploy/gateway/agent-gateway.service deploy/watch/watch.mjs; do
  [ -f "$TREE/$f" ] || die "$TREE has no $f (an install older than the VM service?)"
done
[ -x /opt/agent-core-node ] || die "/opt/agent-core-node is missing"
for u in agentgw agentrun; do getent passwd "$u" >/dev/null || die "user $u is missing"; done
getent group agent-runner >/dev/null || die "group agent-runner is missing"

ln -sfn "$TREE" /opt/agent-core-current.new && mv -Tf /opt/agent-core-current.new /opt/agent-core-current
echo "install-service: /opt/agent-core-current -> $(readlink /opt/agent-core-current)"

install -d -o root -g root -m 0755 /etc/agent-core
if [ ! -e /etc/agent-core/egress.conf ]; then
  {
    echo "# written by install-service.sh from /etc/passwd; see deploy/gateway/egress.conf.example"
    echo "gateway $(id -u agentgw)"
    echo "runner $(id -u agentrun)"
    getent passwd | awk -F: '$1 ~ /^agentmcp-/ { print "mcp", $3 }' | sort -k2n
  } >/etc/agent-core/egress.conf.new
  chmod 0644 /etc/agent-core/egress.conf.new && mv -f /etc/agent-core/egress.conf.new /etc/agent-core/egress.conf
  echo "install-service: wrote /etc/agent-core/egress.conf"
else
  echo "install-service: kept the existing /etc/agent-core/egress.conf"
fi
grep -v '^#' /etc/agent-core/egress.conf

G="$TREE/deploy/gateway"; W="$TREE/deploy/watch"
for u in "$G/agent-gateway.service" "$G/agent-gateway-egress.service" "$G/agent-egress.service" "$G/agent-egress-verify.service" "$G/agent-egress-verify.timer" "$W/agent-core-watch.service"; do
  install -o root -g root -m 0644 "$u" "/etc/systemd/system/$(basename "$u")"
done
install -o root -g root -m 0644 "$G/agent-gateway.tmpfiles.conf" /etc/tmpfiles.d/agent-gateway.conf
systemd-tmpfiles --create /etc/tmpfiles.d/agent-gateway.conf
systemctl daemon-reload
systemctl enable agent-egress.service agent-gateway.service agent-egress-verify.timer agent-core-watch.service
echo "install-service: units installed and enabled, nothing started"
