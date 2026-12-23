#!/bin/bash
# The checks that need no VM, on another Ubuntu than the runner's: its own cloud image, as
# published, booted here with KVM. other-host.sh NAME URL SHA256 STEP...
set -uo pipefail
NAME=$1 URL=$2 SHA=$3; shift 3
HERE=$(cd "$(dirname "$0")" && pwd) OUT=${GITHUB_WORKSPACE:?}/probe-out W=$HOME/other-host
mkdir -p "$OUT" "$W" && cd "$W" || exit 1
curl -fsSL -o base.img "$URL" && echo "$SHA  base.img" | sha256sum -c || exit 1
qemu-img create -q -f qcow2 -b base.img -F qcow2 disk.img 30G
ssh-keygen -q -t ed25519 -N '' -f key
cat >user-data <<UD
#cloud-config
users: [{name: probe, sudo: 'ALL=(ALL) NOPASSWD:ALL', shell: /bin/bash, ssh_authorized_keys: ['$(cat key.pub)']}]
UD
echo 'instance-id: probe' >meta-data
genisoimage -quiet -output seed.iso -volid cidata -joliet -rock user-data meta-data
qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 13G -display none -serial file:"$OUT/console-$NAME.log" -daemonize \
  -drive file=disk.img,if=virtio -drive file=seed.iso,if=virtio,format=raw,readonly=on \
  -nic user,model=virtio,hostfwd=tcp:127.0.0.1:2222-:22
S="ssh -i key -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 probe@127.0.0.1"
for _ in $(seq 60); do $S true 2>/dev/null && break; sleep 3; done
$S 'cloud-init status --wait' || true
tar -C "$HERE" -cz . | $S 'mkdir -p probe && tar -C probe -xz' || exit 1
$S 'uname -r; systemctl --version | head -1; ls -l /dev/kvm'
for step in "$@"; do
  [ "$step" != vms ] || $S 'sudo bash probe/packages.sh' 2>&1 | tail -n 5
  timeout 6000 $S "sudo PROBE_OUT=/var/tmp/probe-out PROBE_VMS=01-01 PROBE_WAIT=3600 PROBE_NO_KVM=1 python3 -B probe/check.py $step" 2>&1 | cut -c1-600
done
mkdir -p "$OUT/$NAME" && $S 'sudo tar -C /var/tmp/probe-out -cz .' | tar -C "$OUT/$NAME" -xz
