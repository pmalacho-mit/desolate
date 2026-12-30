#!/bin/bash
# check.py's steps on another Ubuntu than the runner's: its own cloud image, as published, booted
# here with KVM.   other-host.sh <url> <sha256> <step>...
set -euo pipefail
URL=$1 SHA=$2; shift 2
ROOT=$(cd "$(dirname "$0")/../../.." && pwd) OUT=${BOX_OUT:?} W=$HOME/other-host
mkdir -p "$OUT" "$W" && cd "$W"
curl -fsSL -o base.img "$URL" && echo "$SHA  base.img" | sha256sum -c
qemu-img create -q -f qcow2 -b base.img -F qcow2 disk.img 30G
ssh-keygen -q -t ed25519 -N '' -f key
printf '#cloud-config\nusers: [{name: person, sudo: "ALL=(ALL) NOPASSWD:ALL", shell: /bin/bash, ssh_authorized_keys: ["%s"]}]\n' "$(cat key.pub)" >user-data
echo 'instance-id: box' >meta-data
genisoimage -quiet -output seed.iso -volid cidata -joliet -rock user-data meta-data
qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 8G -display none -serial file:"$OUT/console.log" -daemonize \
  -drive file=disk.img,if=virtio -drive file=seed.iso,if=virtio,format=raw,readonly=on \
  -nic user,model=virtio,hostfwd=tcp:127.0.0.1:2222-:22
on() { ssh -i key -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 person@127.0.0.1 "$@"; }
for _ in $(seq 60); do on true 2>/dev/null && break; sleep 3; done
on 'cloud-init status --wait' || true
tar -C "$ROOT" -cz release tests/v3/box | on 'mkdir box && tar -C box -xz'
code=0
on "sudo BOX_OUT=/var/tmp/box-out python3 -B box/tests/v3/box/check.py $*" || code=$?
on 'sudo tar -C /var/tmp/box-out -cz .' | tar -C "$OUT" -xz
exit "$code"
