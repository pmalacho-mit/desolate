#!/bin/bash
# A Mac's side of a move against a real box, on one Linux machine: the box is this machine's
# `desolate`, set up by `desolate box add` over its own ssh, and the Mac is the end-to-end tests'
# stack in containers (tests/v3/t2/25-move.test.ts, with the variables given to this). Then which
# files go and stay, and whose the domain is, with no stack (26-move-files, 27-move-stages).
#
# What it cannot show: the Mac's files are on this machine's disk, not on a share of Apple's
# hypervisor, and are copied whole, not cloned.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[ "$(id -u)" != 0 ] || { echo "run this as an ordinary user with sudo" >&2; exit 1; }
# Two bases, and four copies of what the times are taken with.
sudo rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc
mkdir -p ~/.ssh && chmod 700 ~/.ssh
[ -e ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub >>~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
sudo systemctl start ssh
ssh-keyscan -t ed25519 localhost 2>/dev/null >>~/.ssh/known_hosts
# What the box's own VMs said, if this fails: nothing else of theirs is kept.
trap '[ $? = 0 ] && [ -z "${MOVE_FILES:-}" ] || { systemctl list-units --all --no-pager "desolate*" "dsl*"; sudo journalctl --no-pager -n 300 -u "desolate*" -u "dsl*"; bash tests/v3/box/root-logs.sh; free -m; df -h /; uptime; }' EXIT
# The stand-in root VM reaches no private address, as the real one: on an AWS runner the machine's
# own resolver is one, and a container is given the machine's.
had=$(sudo cat /etc/docker/daemon.json 2>/dev/null || echo '{}')
jq '.dns = ["1.1.1.1", "8.8.8.8"]' <<<"$had" | sudo tee /etc/docker/daemon.json >/dev/null
sudo systemctl restart docker
docker build -q -t desolate/base:latest -f release/image/Dockerfile release
if [ -n "${MOVE_PORTS:-}" ]; then
  # Its pages, in this machine's browser (28-box-ports): that alone.
  MOVE_BOX="$(id -un)@localhost" tests/v3/run.sh t2 tests/v3/t2/28-box-ports.test.ts
  exit
fi
MOVE_BOX="$(id -un)@localhost" tests/v3/run.sh t2 tests/v3/t2/25-move.test.ts
[ -n "${MOVE_FILES:-}${MOVE_ONLY:-}" ] || tests/v3/run.sh t2 tests/v3/t2/26-move-files.test.ts tests/v3/t2/27-move-stages.test.ts
