#!/bin/bash
# agent-core MCP host: the one-command root install of one pinned local MCP server (MCP host spec 4.1, build spec 4.8).
#
#   install-server.sh install --id <server_id> --uid <uid> --tree <built dir> --entry <file in the tree> --manifest <manifest.json>
#                             [--runtime /opt/agent-core-node] [--lockfile package-lock.json] [--arg /opt/agent-docs/<dir>]
#   install-server.sh egress-on <uid>     put the owner REJECT rules back (they do not survive a reboot)
#   install-server.sh activate --id <server_id> --uid <uid> --entry <file> --manifest <manifest.json>
#                             [--runtime ...] [--lockfile ...] [--arg ...]
#                             N6 version rollback: point the units at a commit folder that is already installed under
#                             /opt/agent-mcp/<id>/<commit>/ (the manifest's pinned_commit), after checking it against the manifest
#                             like install does, then restart the socket. It copies nothing. Use the manifest of the install tree
#                             the gateway runs, so the unit and the pin agree; if they don't, calls end in capability_drift.
#
# Run as root, by hand, on the Linux host where the gateway runs. It never installs dependencies: build the tree on a
# disposable box with install scripts disabled, then point --tree at it. It checks the tree against the manifest
# (server_id, pinned_commit, lockfile_sha256), copies it root-owned to /opt/agent-mcp/<id>/<commit>/, installs the shim
# by its sha256, renders the socket and server units, the socket directory and the egress rules, and starts the socket.
# It writes nothing under the repo's config/: the registry entry and the manifest store are hand-written, locked files.
# --arg is the docs folder setting: one path given to the server as its argument (the shim passes it on). It is accepted
# only as a real, root-owned directory under /opt/agent-docs/ with letters, digits and ._- in its name, so it can never
# point outside the docs folder or carry anything a unit file would read as more than one path.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
die() { echo "install-server: $*" >&2; exit 1; }
[ "$(uname -s)" = Linux ] || die "Linux only"
[ "$(id -u)" = 0 ] || die "run as root"

rule() { echo -m owner --uid-owner "$1" -m conntrack --ctstate NEW -j REJECT; }
egress_on() {
  local u="$1"
  for t in /usr/sbin/iptables /usr/sbin/ip6tables; do
    # shellcheck disable=SC2046
    "$t" -C OUTPUT $(rule "$u") 2>/dev/null || "$t" -I OUTPUT 1 $(rule "$u")
  done
  echo "egress REJECT rules in place for uid $u (IPv4 and IPv6; not persistent: run 'install-server.sh egress-on $u' after a reboot)"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  egress-on)
    [[ "${1:-}" =~ ^[0-9]+$ ]] || die "usage: install-server.sh egress-on <uid>"
    egress_on "$1"; exit 0 ;;
  install|activate) ;;
  *) die "usage: install-server.sh install --id ... | activate --id ... | egress-on <uid> (see the top of this file)" ;;
esac

ID= UIDN= TREE= ENTRY= MANIFEST= RUNTIME=/opt/agent-core-node LOCKFILE=package-lock.json ARG= ARG_SET=
while [ $# -gt 0 ]; do
  case "$1" in
    --id) ID="$2" ;; --uid) UIDN="$2" ;; --tree) TREE="$2" ;; --entry) ENTRY="$2" ;; --manifest) MANIFEST="$2" ;;
    --runtime) RUNTIME="$2" ;; --lockfile) LOCKFILE="$2" ;; --arg) ARG="$2"; ARG_SET=1 ;;
    *) die "unknown argument $1" ;;
  esac
  shift 2 || die "$1 needs a value"
done

# The values go into unit files, so each is held to a narrow pattern first.
[[ "$ID" =~ ^[a-z][a-z0-9-]{1,31}$ ]] || die "--id must match ^[a-z][a-z0-9-]{1,31}$ (the registry server_id)"
[[ "$UIDN" =~ ^[0-9]+$ ]] && [ "$UIDN" -ge 1000 ] || die "--uid must be a number of at least 1000"
[[ "$ENTRY" =~ ^[A-Za-z0-9._/-]+$ ]] && [[ "$ENTRY" != /* ]] && [[ "$ENTRY" != *..* ]] || die "--entry must be a plain relative path inside the tree"
[[ "$LOCKFILE" =~ ^[A-Za-z0-9._-]+$ ]] || die "--lockfile must be a file name"
[[ "$RUNTIME" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "--runtime must be an absolute path"
if [ "$cmd" = install ]; then
  [ -d "$TREE" ] && [ ! -L "$TREE" ] || die "--tree must be a directory (not a symlink)"
  [ -f "$TREE/$ENTRY" ] && [ ! -L "$TREE/$ENTRY" ] || die "the entry file $ENTRY is not a regular file in the tree"
else
  [ -z "$TREE" ] || die "activate takes no --tree: it uses the commit folder already under /opt/agent-mcp/<id>/"
fi
[ -f "$MANIFEST" ] || die "--manifest must be a file"
ARGS=
if [ -n "$ARG_SET" ]; then
  [[ "$ARG" =~ ^/opt/agent-docs/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] || die "--arg must be an absolute path under /opt/agent-docs/ (letters, digits and ._- only, no trailing /)"
  [[ "$ARG" != *..* ]] || die "--arg must not hold .."
  [ -d "$ARG" ] && [ ! -L "$ARG" ] && [ "$(realpath -e "$ARG")" = "$ARG" ] || die "--arg $ARG must be a real directory with no symlink in its path"
  # A symlink's own mode is always 0777, so links are held only to root ownership (the server never follows them).
  [ -z "$(find "$ARG" \( ! -user root -o \( ! -type l -perm /022 \) \) -print -quit)" ] || die "everything under --arg must be root-owned and not group or world writable"
  ARGS=" $ARG"
fi

# Users and groups: made by hand beforehand, so a typo cannot create a new account.
getent group agentgw-mcp >/dev/null || die "group agentgw-mcp is missing (it holds the gateway user only)"
USERN="agentmcp-$ID"
[ "$(id -u "$USERN" 2>/dev/null || true)" = "$UIDN" ] || die "user $USERN with uid $UIDN is missing; make it first: useradd --system --uid $UIDN --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin $USERN"
id -nG "$USERN" | tr ' ' '\n' | grep -qx agentgw-mcp && die "$USERN must not be in agentgw-mcp"

# The runtime and every directory above it: root-owned, not group or world writable (M1a found group-writable nvm dirs).
p="$RUNTIME"
while :; do
  [ -e "$p" ] || die "$p is missing"
  read -r own mode < <(stat -Lc '%u %a' "$p")
  [ "$own" = 0 ] || die "$p is not owned by root"
  (( (8#$mode & 8#022) == 0 )) || die "$p is group or world writable (mode $mode)"
  [ "$p" = / ] && break
  p=$(dirname "$p")
done

# The manifest pins the commit and the lockfile.
read -r M_KIND M_SID COMMIT M_LOCK < <("$RUNTIME" -e '
  const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const o = m.origin || {};
  console.log([o.kind, o.server_id, o.pinned_commit, o.lockfile_sha256].map((v) => String(v)).join(" "));' "$MANIFEST")
[ "$M_KIND" = mcp ] || die "the manifest origin.kind is not mcp"
[ "$M_SID" = "$ID" ] || die "the manifest names server $M_SID, not $ID"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "the manifest has no 40-hex pinned_commit"
DEST="/opt/agent-mcp/$ID/$COMMIT"
if [ "$cmd" = activate ]; then
  # The folder must be one install made: a real root-owned directory, nothing in it group or world writable, the entry a regular file.
  [ -d "$DEST" ] && [ ! -L "$DEST" ] || die "$DEST is not installed; activate only switches to a commit folder that install made"
  [ -z "$(find "$DEST" \( ! -user root -o \( ! -type l -perm /022 \) \) -print -quit)" ] || die "everything under $DEST must be root-owned and not group or world writable"
  [ -f "$DEST/$ENTRY" ] && [ ! -L "$DEST/$ENTRY" ] || die "the entry file $ENTRY is not a regular file in $DEST"
  TREE="$DEST"
fi
[ -f "$TREE/$LOCKFILE" ] || die "the tree has no $LOCKFILE"
LOCK_SHA=$(sha256sum "$TREE/$LOCKFILE" | cut -d' ' -f1)
[ "$LOCK_SHA" = "$M_LOCK" ] || die "$LOCKFILE sha256 $LOCK_SHA differs from the manifest's lockfile_sha256 $M_LOCK"
if git -C "$TREE" rev-parse HEAD >/dev/null 2>&1; then
  [ "$(git -C "$TREE" rev-parse HEAD)" = "$COMMIT" ] || die "the tree is a git checkout at another commit than $COMMIT"
fi

if [ "$cmd" = install ]; then
[ -e "$DEST" ] && die "$DEST already exists; remove it by hand first if you mean to reinstall (or use activate to switch to it)"
[ -z "$(find "$TREE" -type l -lname '/*' -print -quit)" ] || die "the tree has a symlink to an absolute path; refusing"
[ -z "$(find "$TREE" -type l -lname '*..*' -print -quit)" ] || die "the tree has a symlink that climbs with ..; refusing"

echo "installing server $ID (uid $UIDN) at commit $COMMIT, lockfile sha256 $LOCK_SHA${ARG_SET:+, argument $ARG}"
SHIMSHA=$(sha256sum "$HERE/shim.mjs" | cut -d' ' -f1)
install -d -o root -g root -m 0755 /opt/agent-mcp /opt/agent-mcp/bin /opt/agent-mcp/shim "/opt/agent-mcp/shim/$SHIMSHA" "/opt/agent-mcp/$ID"
install -o root -g root -m 0644 "$HERE/shim.mjs" "/opt/agent-mcp/shim/$SHIMSHA/shim.mjs"
install -o root -g root -m 0755 "$HERE/egress-check.sh" /opt/agent-mcp/bin/egress-check.sh
cp -R --no-dereference --no-preserve=ownership,mode "$TREE" "$DEST.tmp"
chown -R -h root:root "$DEST.tmp"
find "$DEST.tmp" -type d -exec chmod 0755 {} +
find "$DEST.tmp" -type f -exec chmod 0644 {} +
mv "$DEST.tmp" "$DEST"
[ -z "$(find /opt/agent-mcp -perm /022 ! -type l -print -quit)" ] || die "something under /opt/agent-mcp is group or world writable"
else
  echo "activating server $ID (uid $UIDN) at installed commit $COMMIT, lockfile sha256 $LOCK_SHA${ARG_SET:+, argument $ARG}"
  SHIMSHA=$(sha256sum "$HERE/shim.mjs" | cut -d' ' -f1)
  [ -f "/opt/agent-mcp/shim/$SHIMSHA/shim.mjs" ] || die "the shim $SHIMSHA is not installed; run install once from this tree first"
fi

render() { sed -e "s|@ID@|$ID|g" -e "s|@UID@|$UIDN|g" -e "s|@SHIMSHA@|$SHIMSHA|g" -e "s|@COMMIT@|$COMMIT|g" -e "s|@ENTRY@|$ENTRY|g" -e "s|@RUNTIME@|$RUNTIME|g" -e "s|@ARGS@|$ARGS|g" "$1"; }
install -d -o root -g root -m 0755 "/var/lib/agent-mcp" "/var/lib/agent-mcp/$ID"
install -o root -g root -m 0644 "$HERE/agent-mcp.tmpfiles.conf" /etc/tmpfiles.d/agent-mcp.conf
printf 'd /run/agent-mcp/%s 0750 root agentgw-mcp -\n' "$ID" > "/etc/tmpfiles.d/agent-mcp-$ID.conf"
chmod 0644 "/etc/tmpfiles.d/agent-mcp-$ID.conf"
systemd-tmpfiles --create /etc/tmpfiles.d/agent-mcp.conf "/etc/tmpfiles.d/agent-mcp-$ID.conf"
render "$HERE/agent-mcp@.socket.in" > "/etc/systemd/system/agent-mcp-$ID.socket"
render "$HERE/agent-mcp@.service.in" > "/etc/systemd/system/agent-mcp-$ID.service"
install -o root -g root -m 0644 "$HERE/agent-mcp-egress@.service" /etc/systemd/system/agent-mcp-egress@.service
chmod 0644 "/etc/systemd/system/agent-mcp-$ID.socket" "/etc/systemd/system/agent-mcp-$ID.service"
grep -q '@[A-Z]*@' "/etc/systemd/system/agent-mcp-$ID.service" "/etc/systemd/system/agent-mcp-$ID.socket" && die "a placeholder was left in a unit"

egress_on "$UIDN"
systemctl daemon-reload
systemd-analyze verify "/etc/systemd/system/agent-mcp-$ID.socket" "/etc/systemd/system/agent-mcp-$ID.service" || die "systemd-analyze verify reported problems (above)"
systemctl start "agent-mcp-egress@$UIDN.service" || die "the egress check failed for uid $UIDN"
if [ "$cmd" = activate ]; then
  # a running server process is the old commit's code: stop it, then restart the socket so the next connection starts the new one
  systemctl stop "agent-mcp-$ID.service" || true
  systemctl enable "agent-mcp-$ID.socket"
  systemctl restart "agent-mcp-$ID.socket"
else
  systemctl enable --now "agent-mcp-$ID.socket"
fi
stat -c '%n %U:%G %a %F' /run/agent-mcp "/run/agent-mcp/$ID" "/run/agent-mcp/$ID/mcp.sock"
echo "unit sha256: $(sha256sum "/etc/systemd/system/agent-mcp-$ID.service" | cut -d' ' -f1)  shim sha256: $SHIMSHA"
echo "done. Not done here, by hand: the registry entry (registry_file) and the manifest store (<capabilities_dir>/$ID/<tool>.json), both locked."
