#!/bin/bash
# At boot, as root, before any VM: each reader's view of the shared files, and the root VM's
# network. It reads nothing that anyone but root can write.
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

# The root VM's network: its own loopback, and a way out that is not a way in to this machine.
N=desolate-root
if ! ip netns list | grep -qw $N; then
  ip netns add $N
  ip link add dslroot type veth peer name eth0 netns $N
  ip addr add 10.213.47.1/30 dev dslroot && ip link set dslroot up
  ip -n $N addr add 10.213.47.2/30 dev eth0
  ip -n $N link set lo up && ip -n $N link set eth0 up
  ip -n $N route add default via 10.213.47.1
fi
sysctl -qw net.ipv4.ip_forward=1
nft -f - <<'NFT'
table inet desolate
delete table inet desolate
table inet desolate {
  chain to_host { type filter hook input priority -10; iifname "dslroot" drop; }
  chain way_out { type nat hook postrouting priority 100; ip saddr 10.213.47.2 masquerade; }
}
NFT
# Docker's forward chain drops what is not its own.
if command -v iptables >/dev/null && iptables -S FORWARD | grep -q '^-P FORWARD DROP'; then
  iptables -C FORWARD -i dslroot -j ACCEPT 2>/dev/null || iptables -I FORWARD -i dslroot -j ACCEPT
  iptables -C FORWARD -o dslroot -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null ||
    iptables -I FORWARD -o dslroot -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
fi
