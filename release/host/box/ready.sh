#!/bin/bash
# At boot, as root, before any VM: each reader's view of the shared files, and the networks of the
# two VMs that have one. It reads nothing that anyone but root can write. Done again, it changes
# nothing a running VM uses.
set -euo pipefail
S=/srv/desolate R=/run/desolate
install -d -m 0755 $R
install -d -m 0700 $R/view $R/mine
chgrp desolate $R/mine && chmod 0750 $R/mine
# Every file is dsl-files' on the disk, and the reader's own in its view.
view() { # where user what
  local id; id=$(id -u "$2")
  mkdir -p "$1"
  mountpoint -q "$1" || mount -o "bind,nosuid,nodev,X-mount.idmap=u:48000:$id:1 g:48000:$id:1" "$3" "$1"
}
for f in domains clones; do
  view $R/mine/$f desolate $S/files/$f
  view $R/view/root/$f dsl-root $S/files/$f
done
for vm in "$S"/vm/[0-9][0-9]-[0-9][0-9]; do
  n=${vm##*/}
  view "$R/view/$n" "dsl-${n/-/}" "$S/files/domains/${n%-*}"
done
# What a VM leaves in its out/ is the VM's: desolate looks at it here, where no link is followed.
mkdir -p $R/mine/vm
mountpoint -q $R/mine/vm || mount -o bind,nosuid,nodev,noexec,nosymfollow $S/vm $R/mine/vm

# A network each for the root VM and the base: its own loopback, and a way out that is not a way in
# to this machine.
net() { # name number
  local n=desolate-$1 at=10.213.47.$2 to=10.213.47.$(($2 + 1))
  ip netns list | grep -qw "$n" && return
  ip netns add "$n"
  ip link add "dsl$1" type veth peer name eth0 netns "$n"
  ip addr add "$at/30" dev "dsl$1" && ip link set "dsl$1" up
  ip -n "$n" addr add "$to/30" dev eth0
  ip -n "$n" link set lo up && ip -n "$n" link set eth0 up
  ip -n "$n" route add default via "$at"
}
net root 1
net base 5
sysctl -qw net.ipv4.ip_forward=1
nft -f - <<'NFT'
table inet desolate
delete table inet desolate
table inet desolate {
  chain to_host { type filter hook input priority -10; iifname { "dslroot", "dslbase" } drop; }
  chain way_out { type nat hook postrouting priority 100; ip saddr 10.213.47.0/29 masquerade; }
}
NFT
# Docker's forward chain drops what is not its own.
if command -v iptables >/dev/null && iptables -S FORWARD | grep -q '^-P FORWARD DROP'; then
  for way in '-i dsl+' '-o dsl+ -m conntrack --ctstate RELATED,ESTABLISHED'; do
    # shellcheck disable=SC2086 # the words of a rule
    iptables -C FORWARD $way -j ACCEPT 2>/dev/null || iptables -I FORWARD $way -j ACCEPT
  done
fi
