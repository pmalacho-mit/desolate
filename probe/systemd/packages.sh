#!/bin/bash
# What the real VMs need: QEMU, virtiofsd and Lima 2.3.0, by sha256.
set -euo pipefail
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends qemu-system-x86 ovmf qemu-utils ipxe-qemu virtiofsd socat curl "$@" >/dev/null
curl -fsSL -o /var/tmp/lima.tgz https://github.com/lima-vm/lima/releases/download/v2.3.0/lima-2.3.0-Linux-x86_64.tar.gz
echo "cc8ba97f1c801b899f7c9eda9919dfc4ce4fa2c140c53e5add15aa2d0a1936f9  /var/tmp/lima.tgz" | sha256sum -c
tar -C /usr/local -xzf /var/tmp/lima.tgz
