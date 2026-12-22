#!/bin/bash
# agent-core VM service: the one-command root install of the gateway service, the egress rules units, the allowlist proxy, the
# watcher and its sender (VM service spec, egress allowlist spec). Run as root, by hand, on the Linux host where the gateway runs.
#
#   install-service.sh --tree /opt/agent-core-b
#
# It points /opt/agent-core-current at the tree, writes /etc/agent-core/egress.conf from /etc/passwd if that file is missing
# (gateway = agentgw, runner = agentrun, proxy = agentproxy, mcp = every agentmcp-* user; an existing file without a proxy line
# gets one), writes the allowlist /etc/agent-core/egress-allow.conf if missing (the four hosts of decision E6), writes the gateway's
# hosts file /etc/agent-core/gateway-hosts from the allowlist, makes the ntfy topic and gateway-up ping files root-only (the watcher
# no longer reads them), copies the unit files and the tmpfiles line, makes the socket folder, reloads systemd and enables the
# units, and links /usr/local/sbin/agent-task to the current install's deploy/run/agent-task.sh. It starts nothing: the proof's next step does that.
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
for f in bin/agent deploy/gateway/agent-egress.sh deploy/gateway/agent-gateway.service deploy/watch/watch.mjs deploy/watch/notify.sh deploy/egress-proxy/sni-proxy.mjs deploy/run/agent-task.sh; do
  [ -f "$TREE/$f" ] || die "$TREE has no $f (an install older than the VM service?)"
done
[ -x /opt/agent-core-node ] || die "/opt/agent-core-node is missing"
for u in agentgw agentrun agentproxy; do getent passwd "$u" >/dev/null || die "user $u is missing"; done
getent group agent-runner >/dev/null || die "group agent-runner is missing"

ln -sfn "$TREE" /opt/agent-core-current.new && mv -Tf /opt/agent-core-current.new /opt/agent-core-current
echo "install-service: /opt/agent-core-current -> $(readlink /opt/agent-core-current)"

install -d -o root -g root -m 0755 /etc/agent-core
if [ ! -e /etc/agent-core/egress.conf ]; then
  {
    echo "# written by install-service.sh from /etc/passwd; see deploy/gateway/egress.conf.example"
    echo "gateway $(id -u agentgw)"
    echo "runner $(id -u agentrun)"
    echo "proxy $(id -u agentproxy)"
    getent passwd | awk -F: '$1 ~ /^agentmcp-/ { print "mcp", $3 }' | sort -k2n
  } >/etc/agent-core/egress.conf.new
  chmod 0644 /etc/agent-core/egress.conf.new && mv -f /etc/agent-core/egress.conf.new /etc/agent-core/egress.conf
  echo "install-service: wrote /etc/agent-core/egress.conf"
else
  echo "install-service: kept the existing /etc/agent-core/egress.conf"
  if ! grep -Eq '^[[:space:]]*proxy[[:space:]]' /etc/agent-core/egress.conf; then
    echo "proxy $(id -u agentproxy)" >>/etc/agent-core/egress.conf
    echo "install-service: added the proxy line to /etc/agent-core/egress.conf"
  fi
fi
grep -v '^#' /etc/agent-core/egress.conf

if [ ! -e /etc/agent-core/egress-allow.conf ]; then
  printf '%s\n' "# the gateway's egress allowlist (decision E6): exact names, port 443 only; edit by hand, then restart agent-egress-proxy" \
    "allow 443 api.github.com" "allow 443 github.com" "allow 443 openrouter.ai" "allow 443 api.x.ai" >/etc/agent-core/egress-allow.conf.new
  chmod 0644 /etc/agent-core/egress-allow.conf.new && mv -f /etc/agent-core/egress-allow.conf.new /etc/agent-core/egress-allow.conf
  echo "install-service: wrote /etc/agent-core/egress-allow.conf"
else
  echo "install-service: kept the existing /etc/agent-core/egress-allow.conf"
fi
/opt/agent-core-node "$TREE/deploy/egress-proxy/sni-proxy.mjs" --check-list /etc/agent-core/egress-allow.conf || die "the allowlist is not valid"
{
  echo "# written by install-service.sh from /etc/agent-core/egress-allow.conf: the gateway's only names (no DNS for the gateway)"
  echo "127.0.0.1 localhost"
  echo "::1 localhost ip6-localhost ip6-loopback"
  awk '$1 == "allow" { print "192.0.2.1", $3 }' /etc/agent-core/egress-allow.conf
} >/etc/agent-core/gateway-hosts.new
chmod 0644 /etc/agent-core/gateway-hosts.new && mv -f /etc/agent-core/gateway-hosts.new /etc/agent-core/gateway-hosts
echo "install-service: wrote /etc/agent-core/gateway-hosts"
for f in /etc/agent-core/ntfy-topic /etc/agent-core/hc-gateway-up; do
  if [ -f "$f" ]; then chown root:root "$f" && chmod 0400 "$f" && echo "install-service: $f is now root-only"; fi
done

G="$TREE/deploy/gateway"; W="$TREE/deploy/watch"
P="$TREE/deploy/egress-proxy"
for u in "$G/agent-gateway.service" "$G/agent-gateway-egress.service" "$G/agent-egress.service" "$G/agent-egress-verify.service" "$G/agent-egress-verify.timer" "$W/agent-core-watch.service" "$W/agent-core-notify.service" "$W/agent-core-notify.timer" "$P/agent-egress-proxy.service"; do
  install -o root -g root -m 0644 "$u" "/etc/systemd/system/$(basename "$u")"
done
install -o root -g root -m 0644 "$G/agent-gateway.tmpfiles.conf" /etc/tmpfiles.d/agent-gateway.conf
systemd-tmpfiles --create /etc/tmpfiles.d/agent-gateway.conf
systemctl daemon-reload
systemctl enable agent-egress.service agent-egress-proxy.service agent-gateway.service agent-egress-verify.timer agent-core-watch.service agent-core-notify.timer
# the one-command run (specs/one-command-run-spec.md): follows /opt/agent-core-current, so a rollback rolls it back too
ln -sfn /opt/agent-core-current/deploy/run/agent-task.sh /usr/local/sbin/agent-task.new && mv -Tf /usr/local/sbin/agent-task.new /usr/local/sbin/agent-task
echo "install-service: /usr/local/sbin/agent-task -> $(readlink /usr/local/sbin/agent-task)"
echo "install-service: units installed and enabled, nothing started"
