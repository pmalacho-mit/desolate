#!/bin/bash
# What a desolate VM image contains. One script, two callers:
#   - image/build.sh, in a chroot of a fresh debootstrap (Linux hosts, CI, the agent's sandbox);
#   - the Lima backend, on the first boot of a pinned Ubuntu cloud image (a Mac).
# Run as root inside the target. Idempotent. Root and workspace VMs boot the same image:
# what a VM is, is decided by what the host starts in it, never by the image.
#
#   DESOLATE_IMAGE_KIND=vm|container   container: no kernel, no cloud-init (the fake backend)
#   DESOLATE_IMAGE_EDITOR=none         leave the editor server out, and say so in the image
#                                      (build.sh --no-editor: a builder with no route to
#                                      GitHub's releases and no editor to stage). Without it,
#                                      an editor that cannot be had fails the provisioning.
#   /opt/desolate-stage/               optional pre-fetched tools (see "stage" below), for a
#                                      builder with no route to nodejs.org or GitHub
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive LC_ALL=C
# Quiet and repeatable: no service restarts offered after each apt step, no npm notices.
export NEEDRESTART_SUSPEND=1 NPM_CONFIG_UPDATE_NOTIFIER=false
KIND=${DESOLATE_IMAGE_KIND:-vm}
EDITOR_SERVER=${DESOLATE_IMAGE_EDITOR:-}
[ -z "$EDITOR_SERVER" ] || [ "$EDITOR_SERVER" = none ] || { echo "provision: DESOLATE_IMAGE_EDITOR is none or unset, not '$EDITOR_SERVER'" >&2; exit 64; }
HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
. "$HERE/../pins.env"
STAGE=/opt/desolate-stage
case "$(uname -m)" in
  aarch64|arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "provision: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
say() { printf '==> %s\n' "$*"; }
pin() { eval "printf '%s' \"\${$1_$ARCH:-}\""; }
# fetch <url> <sha256> <dest>: download and verify, or refuse.
# A download has no time limit: it takes what the link takes, and whoever started the
# provisioning decides how long that may be. What ends it is a link that has stopped: no
# connection within 30 s, or nothing received for 60 s (curl: under 1 byte a second for 60).
# Those are the only timers, both against a remote server, and neither counts time in which
# bytes arrive. (Before: the editor server's download ended after 600 s however it was going,
# and on a slow link that built an image with no editor, without a word; node's had no bound
# at all, and a link that stopped held the provisioning for as long as its caller allowed.)
# A download that did not finish is tried again, four times in all, and each time that is
# said (on stderr, which the host shows): a passing fault passes, and one that is there four
# times running is for whoever is provisioning to see.
fetch() {
  [ -n "$2" ] || { echo "provision: no checksum pinned for $1; refusing to fetch it unverified" >&2; exit 1; }
  local try code
  for try in 1 2 3 4; do
    rm -f "$3"
    code=0
    curl -fsSL --connect-timeout 30 --speed-limit 1 --speed-time 60 -o "$3" "$1" || code=$?
    [ "$code" != 0 ] || break
    echo "provision: $1 did not come (try $try of 4; curl ended with $code: 28 is a link that stopped, 6 and 7 no route to it)" >&2
    [ "$try" = 4 ] || sleep 2
  done
  [ "$code" = 0 ] || { rm -f "$3"; return 1; }
  echo "$2  $3" | sha256sum -c - >/dev/null || { echo "provision: checksum mismatch for $1" >&2; rm -f "$3"; exit 1; }
}

# (Apt can wait without end on a mirror that has stopped: 40 minutes is a slow line's whole install.)
apt() {
  local code=0
  timeout 2400 apt-get "$@" || code=$?
  [ "$code" != 124 ] || echo "provision: apt-get $1 did not end in 40 minutes: the package mirror or the line to it stopped. Run the same command again" >&2
  return "$code"
}

say "packages"
apt update -qq
apt install -y -qq --no-install-recommends \
  systemd systemd-sysv dbus udev kmod sudo openssh-server openssh-client ca-certificates curl \
  git git-lfs jq iproute2 iputils-ping nftables dnsmasq-base python3 python3-venv xz-utils \
  less procps psmisc locales netbase socat rsync file bc \
  docker.io docker-buildx docker-compose-v2 >/dev/null
if [ "$KIND" = vm ]; then
  apt install -y -qq --no-install-recommends \
    linux-image-virtual initramfs-tools cloud-init cloud-guest-utils e2fsprogs \
    sshfs fuse3 netplan.io systemd-resolved systemd-timesyncd >/dev/null
fi
apt-get clean

say "node $NODE_VERSION"
if ! /usr/local/bin/node --version 2>/dev/null | grep -qx "v$NODE_VERSION"; then
  if [ -x "$STAGE/node/bin/node" ]; then
    # A staged node need not be the pinned version (the sandbox has no route to nodejs.org),
    # so its version is recorded and `doctor` reports the difference.
    cp -a "$STAGE/node/bin/node" /usr/local/bin/node
    rm -rf /usr/local/lib/node_modules/npm
    mkdir -p /usr/local/lib/node_modules
    cp -a "$STAGE/node/lib/node_modules/npm" /usr/local/lib/node_modules/npm
    ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
    ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
  else
    fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.xz" "$(pin NODE_SHA256)" /tmp/node.tar.xz
    # --no-same-owner: as root, tar keeps the archive's owner (uid 1001 for node's), and
    # /usr/local/bin and node itself, which root runs, would belong to a uid anyone made
    # later could be given (release/docs/incidents.md).
    tar -xJ -C /usr/local --strip-components=1 --no-same-owner -f /tmp/node.tar.xz
    rm -f /tmp/node.tar.xz
  fi
fi
node --version

# The two tools below come from package registries. Each is installed from a lock in
# image/locks that names every package it needs by its hash, so what the registry serves
# today must be what was locked (P6); a version number alone left every dependency to be
# whatever was newest at build time. Re-lock deliberately: image/locks/README.md.
say "devcontainer CLI $DEVCONTAINERS_CLI_VERSION"
grep -q "\"@devcontainers/cli\": \"$DEVCONTAINERS_CLI_VERSION\"" "$HERE/locks/devcontainer-cli/package.json" \
  || { echo "provision: image/locks/devcontainer-cli is not for the pinned version $DEVCONTAINERS_CLI_VERSION" >&2; exit 1; }
if ! devcontainer --version 2>/dev/null | grep -qx "$DEVCONTAINERS_CLI_VERSION"; then
  rm -rf /opt/desolate/devcontainer-cli && mkdir -p /opt/desolate/devcontainer-cli
  cp "$HERE/locks/devcontainer-cli/package.json" "$HERE/locks/devcontainer-cli/package-lock.json" /opt/desolate/devcontainer-cli/
  # ci: only what the lock says, each checked against its integrity; no install scripts.
  npm ci --prefix /opt/desolate/devcontainer-cli --ignore-scripts --loglevel=error --no-fund --no-audit
  rm -f /usr/local/bin/devcontainer
  npm uninstall -g --loglevel=error @devcontainers/cli >/dev/null 2>&1 || true
  ln -sf /opt/desolate/devcontainer-cli/node_modules/@devcontainers/cli/devcontainer.js /usr/local/bin/devcontainer
fi

say "mitmproxy $MITMPROXY_VERSION (the root's proxies)"
if ! /opt/desolate/proxy-venv/bin/mitmdump --version 2>/dev/null | grep -q "Mitmproxy: $MITMPROXY_VERSION"; then
  mkdir -p /opt/desolate
  grep -qx "mitmproxy==$MITMPROXY_VERSION \\\\" "$HERE/locks/mitmproxy.txt" \
    || { echo "provision: image/locks/mitmproxy.txt is not for the pinned version $MITMPROXY_VERSION" >&2; exit 1; }
  rm -rf /opt/desolate/proxy-venv
  python3 -m venv /opt/desolate/proxy-venv
  # Every package, mitmproxy's dependencies included, by hash. Wheels where there are any.
  /opt/desolate/proxy-venv/bin/pip install --quiet --disable-pip-version-check --no-deps --require-hashes --prefer-binary -r "$HERE/locks/mitmproxy.txt"
fi

say "git-subrepo $GIT_SUBREPO_VERSION (for desolate upstream)"
if [ ! -f /opt/git-subrepo/lib/git-subrepo ]; then
  if [ -d "$STAGE/git-subrepo/lib" ]; then
    cp -a "$STAGE/git-subrepo" /opt/git-subrepo
  else
    git init --quiet /opt/git-subrepo
    git -C /opt/git-subrepo fetch --quiet --depth 1 https://github.com/ingydotnet/git-subrepo "$GIT_SUBREPO_COMMIT"
    git -C /opt/git-subrepo checkout --quiet FETCH_HEAD
    [ "$(git -C /opt/git-subrepo rev-parse HEAD)" = "$GIT_SUBREPO_COMMIT" ]
    rm -rf /opt/git-subrepo/.git
  fi
fi

say "editor server (VSCodium $VSCODIUM_VERSION)"
if [ ! -x /opt/desolate/editor/bin/codium-server ]; then
  if [ -d "$STAGE/editor/bin" ]; then
    mkdir -p /opt/desolate && cp -a "$STAGE/editor" /opt/desolate/editor
  elif [ "$EDITOR_SERVER" = none ]; then
    # Asked for (build.sh --no-editor: the agent's sandbox, which has no route to the release).
    # The image is usable for everything but P1's editor, and says so, with how to have one:
    # nothing may claim an editor that is not there. (workspace/editor.sh shows this file.)
    mkdir -p /opt/desolate
    echo "this image was built without the editor server (image/build.sh --no-editor, or DESOLATE_IMAGE_EDITOR=none). To have it: build the image again where github.com can be reached, or with --editor-from <a directory holding VSCodium's server, $VSCODIUM_VERSION>" >/opt/desolate/EDITOR-MISSING
    echo "    NOT INSTALLED: the editor server, as asked (DESOLATE_IMAGE_EDITOR=none)"
  else
    url="https://github.com/VSCodium/vscodium/releases/download/$VSCODIUM_VERSION/vscodium-reh-web-linux-$ARCH-$VSCODIUM_VERSION.tar.gz"
    # It comes, and is the pinned one, or the provisioning fails and says what to do. An image
    # is never made without its editor by a download that failed: only by being asked (above).
    fetch "$url" "$(pin VSCODIUM_SHA256)" /tmp/reh.tar.gz || {
      if [ "$KIND" = container ]; then how="docker build --build-arg DESOLATE_IMAGE_EDITOR=none ... for an image without one"
      else how="image/build.sh --editor-from <dir>, or --no-editor for an image without one"; fi
      echo "provision: no editor server, so no image. Run this again when github.com can be reached (on a Mac: desolate bootstrap). A builder that cannot reach it: $how." >&2
      exit 1
    }
    mkdir -p /opt/desolate/editor && tar -xz -C /opt/desolate/editor -f /tmp/reh.tar.gz && rm -f /tmp/reh.tar.gz
  fi
fi
# (An image provisioned again, now with its editor, no longer says it has none.)
[ ! -x /opt/desolate/editor/bin/codium-server ] || rm -f /opt/desolate/EDITOR-MISSING

say "git: system settings a domain clone needs (section 4.2)"
git lfs install --system >/dev/null
# safe.directory for the mirrors is set per VM, by exact path, by workspace/start.sh: the
# image's git (2.43) ignores "<dir>/*", so a pattern here would be config that does nothing.
git config --system init.defaultBranch main
git config --system protocol.file.allow always

say "desolate's directories and identity"
mkdir -p /desolate /workspaces /run/desolate /var/lib/desolate
# image=: what this was provisioned from (host/image.ts), given by the host that ran this;
# a VM whose image= differs from the host's desolate is older than it, and is provisioned
# again (bootstrap).
printf 'kind=%s\nnode=%s\nbuilt=%s\n' "$KIND" "$(node --version)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >/opt/desolate/image-info
if [[ ${DESOLATE_IMAGE_FINGERPRINT:-} =~ ^[0-9a-f]{16}$ ]]; then echo "image=$DESOLATE_IMAGE_FINGERPRINT" >>/opt/desolate/image-info; fi
# dockerd is started by the workspace role, not at boot: the root VM runs no containers.
systemctl disable docker.service docker.socket containerd.service >/dev/null 2>&1 || true
rm -rf "$STAGE"
say "done"
