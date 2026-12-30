#!/bin/bash
# The one step of a Linux box that runs as root: what desolate's VMs need there, as users,
# folders, systemd units and the permission to start those by name. After it desolate runs as the
# ordinary user `desolate`, with no other privilege.
#   sudo setup.sh [<domains> <VMs of each>]     so many numbered places, 8 of 8 unless said
# Run it from a copy that is yours: not from /srv/desolate/release, which desolate's user writes.
# Run it again after an update that changes these files (desolate doctor says when): a running
# VM is left alone. Every folder a unit is given has only root's folders above it, so nothing but
# root can put a link in the place of one: systemd follows links there, as root.
set -euo pipefail
export LC_ALL=C
HERE=$(cd "$(dirname "$0")" && pwd)
LIB=/usr/local/libexec/desolate TOOLS=/usr/local/lib/desolate SHARE=/usr/local/share/desolate
S=/srv/desolate ETC=/etc/systemd/system
refuse() { printf 'setup.sh: %s\n  fix: %s\n' "$1" "$2" >&2; exit 1; }
[ "$(id -u)" = 0 ] || refuse "it is not run as root" "sudo $0"
[ "$(uname -m)" = x86_64 ] || refuse "only x86_64 has been tried, and this machine is $(uname -m)" "use an x86_64 machine"
[ "$(systemctl --version | awk 'NR == 1 { print $2 }')" -ge 255 ] || refuse "systemd here is older than 255" "use Ubuntu 24.04 or newer"
if [ $# = 0 ] && [ -f $SHARE/setup ]; then read -r D V _ <$SHARE/setup; else D=${1:-8} V=${2:-8}; fi
[[ $D =~ ^[1-9][0-9]?$ && $V =~ ^[1-9][0-9]?$ ]] || refuse "how many places: two numbers from 1 to 99" "sudo $0 8 8"
nn() { seq -f %02g 1 "$1"; }

# Programs: Ubuntu's own packages; Lima and node by sha256. (Lima's is not in pins.env, which is
# what a VM's image is made of: a new Lima there would have every Mac provision its base again.)
LIMA_VERSION=2.3.0 LIMA_SHA256_x64=cc8ba97f1c801b899f7c9eda9919dfc4ce4fa2c140c53e5add15aa2d0a1936f9
packages=(qemu-system-x86 qemu-utils ovmf ipxe-qemu virtiofsd socat nftables polkitd openssh-client lsof curl ca-certificates xz-utils)
if [ "$(dpkg-query -W -f '${Status}\n' "${packages[@]}" 2>/dev/null | grep -c '^install ok installed$')" != ${#packages[@]} ]; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${packages[@]}" >/dev/null
fi
# shellcheck disable=SC1091
. "$HERE/../../pins.env"
tool() { # name version url sha256 strip
  local at="/usr/local/lib/desolate/${1:?}-${2:?}" got
  if [ ! -d "$at" ]; then
    got=$(mktemp)
    curl -fsSL -o "$got" "$3" && echo "$4  $got" | sha256sum -c --quiet || refuse "$1 $2 did not come, or is not the pinned one" "run this again when $3 can be reached"
    install -d "$at.new"
    tar -C "$at.new" --strip-components="$5" --no-same-owner -xf "$got" && mv "$at.new" "$at"
    rm -f "$got"
  fi
  ln -sfn "$at" "$TOOLS/$1"
}
# shellcheck disable=SC2154
tool node "$NODE_VERSION" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$NODE_SHA256_x64" 1
tool lima "$LIMA_VERSION" "https://github.com/lima-vm/lima/releases/download/v$LIMA_VERSION/lima-$LIMA_VERSION-Linux-x86_64.tar.gz" "$LIMA_SHA256_x64" 0

# Users: desolate's own; the owner of every shared file on the disk; one for each VM, so that
# what gets out of one finds no process or file of another's.
install -d /etc/sysusers.d /etc/polkit-1/rules.d
{
  echo 'u desolate 48500 "desolate" /var/lib/desolate /bin/bash'
  echo 'u dsl-files 48000 "desolate, shared files" / -'
  echo 'u dsl-root 48001 "desolate, root VM" / -'
  echo 'u dsl-base 48002 "desolate, base VM" / -'
  for d in $(nn "$D"); do for v in $(nn "$V"); do
    echo "u dsl-$d$v $((49000 + 100 * 10#$d + 10#$v)) \"desolate, VM $d-$v\" / -"
  done; done
} >/etc/sysusers.d/desolate.conf
systemd-sysusers /etc/sysusers.d/desolate.conf
install -d -o desolate -g desolate -m 0700 /var/lib/desolate

# Folders. files/ is open to nobody but root: each reader has a view of it (ready.sh). Disk has no
# limit, as memory has (desolate.slice): VMs and shared files grow as far as this machine has room.
install -d -m 0755 $S $S/vm $S/files/domains
chmod 0700 $S/files
install -d -o desolate -g desolate -m 0755 $S/release
place() { # a VM's own: its state; what desolate gives it; its link to desolate; what it shows desolate
  install -d -m 0755 "$S/vm/$1"
  install -d -o "$2" -g "$2" -m 0700 "$S/vm/$1/state"
  install -d -o desolate -g desolate -m 0755 "$S/vm/$1/conf"
  # (Its group's alone: a workspace's link is as good as its proxy, and has no token here.)
  install -d -o desolate -g "$2" -m 2750 "$S/vm/$1/link"
  install -d -o "$2" -g desolate -m 2750 "$S/vm/$1/out"
}
place root dsl-root
place base dsl-base
# The base VM's disk, as every other VM is made from it: that one writes it, all of them read it.
install -d -o dsl-base -g dsl-base -m 0755 $S/vm/base/image
files() { install -d -o dsl-files -g dsl-files "$@"; }
files $S/files/clones
for d in $(nn "$D"); do
  at=$S/files/domains/$d
  install -d -m 0755 "$at"
  # root/: what the root VM alone writes of a domain, and where the Mac's layout has it.
  files "$at"/{repos,outbox,inbox,cache,mirrors,root}
  ln -sfn root/domain.json "$at/domain.json" && ln -sfn root/workspaces "$at/workspaces"
  for v in $(nn "$V"); do place "$d-$v" "dsl-$d$v"; done
done

# Programs of ours, and the units' root folder, all root's.
install -d $LIB $SHARE/vhost-user $SHARE/root/{usr,etc,proc,sys,dev,run,tmp,var/tmp,vm,conf,link,out,base,image,shares/{release,domains,clones,repos,outbox,inbox,cache,mirrors}}
install -m 0755 "$HERE"/{ready.sh,run-vm.sh,virtiofsd.sh} $LIB/
for l in bin sbin lib lib64; do ln -sfn "usr/$l" "$SHARE/root/$l"; done
echo "{\"type\": \"fs\", \"binary\": \"$LIB/virtiofsd.sh\"}" >$SHARE/vhost-user/10-desolate.json
# The root VM's resolvers: public ones, since it reaches no address of this machine's networks.
printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' >$SHARE/resolv.conf
# shellcheck disable=SC2016
printf '#!/bin/sh\nPATH=%s/node/bin:$PATH exec %s/release/cli.sh "$@"\n' $TOOLS $S >/usr/local/bin/desolate
chmod 0755 /usr/local/bin/desolate
# A library's update restarts the services that use it: a VM is not one to restart unasked.
install -d /etc/needrestart/conf.d
# shellcheck disable=SC2016
echo '$nrconf{override_rc}{qr(^desolate-)} = 0;' >/etc/needrestart/conf.d/desolate.conf

# Units: one template for each domain's number, so that a name says both (%j the domain, %i the
# VM). Each is replaced by a rename, never away for a moment: desolate.rules says why.
install -d $ETC/desolate-.service.d
put() { install -m 0644 "$HERE/$1" "$2.new" && mv "$2.new" "$2"; }
put hold.conf $ETC/desolate-.service.d/10-hold.conf
for u in desolate-root.service desolate-base.service dsl-ready.service desolate.slice; do put $u $ETC/$u; done
for d in $(nn "$D"); do put desolate-ws@.service "$ETC/desolate-ws-$d@.service"; done
systemctl daemon-reload
# (Not restarted: the VMs' units require it, and would be stopped.)
$LIB/ready.sh
systemctl enable --quiet --now dsl-ready.service

# The permission, last: the names above, to start and to stop.
names() { nn "$1" | paste -sd'|'; }
sed -e "s/@DOMAINS@/$(names "$D")/" -e "s/@VMS@/$(names "$V")/" "$HERE/desolate.rules" >/etc/polkit-1/rules.d/50-desolate.rules
# What was installed, for doctor to hold against its own release.
echo "$D $V $(cat "$HERE"/* | sha256sum | cut -d" " -f1)" >$SHARE/setup
echo "setup.sh: ready: $D domains, $V VMs of each, as the user desolate"
