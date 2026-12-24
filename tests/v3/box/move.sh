#!/bin/bash
# A Mac's side of a move against a real box, on one Linux machine: the box is this machine's
# `desolate`, set up by `desolate box add` over its own ssh, and the Mac is the end-to-end tests'
# stack in containers (tests/v3/t2/25-move.test.ts). Its last test takes the times: 100,000 files,
# 2 GB, with no delay on the line and with 40 ms there and back.
#
# The Mac's files are on this machine's disk, not on a share as a Mac's are: its times say what a
# line and a box cost, not what a Mac's share does.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[ "$(id -u)" != 0 ] || { echo "run this as an ordinary user with sudo" >&2; exit 1; }
sudo chmod 666 /dev/kvm
# Two bases, four copies of 2 GB.
sudo rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc
mkdir -p -m 700 ~/.ssh
[ -e ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub >>~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
sudo systemctl start ssh
ssh-keyscan -t ed25519 localhost 2>/dev/null >>~/.ssh/known_hosts
docker build -q -t desolate/base:latest -f release/image/Dockerfile release
MOVE_BOX="$(id -un)@localhost" MOVE_FILES="${1:-100000}" tests/v3/run.sh t2 25-move
