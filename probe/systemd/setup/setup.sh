#!/bin/bash
# The one step run as root: users, folders, units, and the permission to start them by name.
# `setup.sh DOMAINS VMS` makes that many numbered places (each below 100). Every folder a unit
# is given has only root-owned folders above it. Run again after an update of these files.
set -euo pipefail
D=${1:-8} V=${2:-8} HERE=$(cd "$(dirname "$0")" && pwd)
LIB=/usr/local/libexec/desolate SHARE=/usr/local/share/desolate S=/srv/desolate ETC=/etc/systemd/system
nn() { seq -f %02g 1 "$1"; }

install -d /etc/sysusers.d /etc/polkit-1/rules.d

# Users: desolate's own; the owner of every shared file on the disk; one for each VM.
{
  echo 'u desolate 48500 "desolate" /var/lib/desolate /bin/bash'
  echo 'u dsl-files 48000 "desolate, shared files" / -'
  echo 'u dsl-root 48001 "desolate, root VM" / -'
  for d in $(nn "$D"); do for v in $(nn "$V"); do
    echo "u dsl-$d$v $((49000 + 100 * 10#$d + 10#$v)) \"desolate, VM $d-$v\" / -"
  done; done
} >/etc/sysusers.d/desolate.conf
systemd-sysusers /etc/sysusers.d/desolate.conf
install -d -o desolate -g desolate -m 0700 /var/lib/desolate

# Folders. files/ is open to nobody but root: each reader has a view of it (ready.sh).
install -d -m 0755 $S $S/images $S/release $S/vm $S/files/domains
chmod 0700 $S/files
place() { # a VM's own: its state; what desolate gives it; its link; what it shows desolate
  install -d -m 0755 "$S/vm/$1"
  install -d -o "$2" -g "$2" -m 0700 "$S/vm/$1/state"
  install -d -o desolate -g desolate -m 0755 "$S/vm/$1/conf" "$S/vm/$1/link"
  install -d -o "$2" -g desolate -m 2750 "$S/vm/$1/out"
}
place root dsl-root
for d in $(nn "$D"); do
  install -d -m 0755 "$S/files/domains/$d"
  for f in repos outbox inbox cache mirrors; do install -d -o dsl-files -g dsl-files "$S/files/domains/$d/$f"; done
  for v in $(nn "$V"); do place "$d-$v" "dsl-$d$v"; done
done
install -d -o dsl-files -g dsl-files $S/files/clones

# Programs and the units' root folder, all root's.
install -d $LIB $SHARE/vhost-user $SHARE/root/{usr,etc,proc,sys,dev,run,tmp,var/tmp,vm,conf,link,out,images,shares/{release,domains,clones,repos,outbox,inbox,cache,mirrors}}
install -m 0755 "$HERE"/{ready.sh,run-vm.sh,virtiofsd.sh} $LIB/
for l in bin sbin lib lib64; do ln -sfn "usr/$l" "$SHARE/root/$l"; done
echo "{\"type\": \"fs\", \"binary\": \"$LIB/virtiofsd.sh\"}" >$SHARE/vhost-user/10-desolate.json
printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' >$SHARE/resolv.conf

# Units: one template for each domain's number, so that a name says both (%j the domain, %i the VM).
install -d $ETC/desolate-.service.d
put() { install -m 0644 "$HERE/$1" "$2.new" && mv "$2.new" "$2"; } # never away: see desolate.rules
put hold.conf $ETC/desolate-.service.d/10-hold.conf
for u in desolate-root.service dsl-ready.service; do put $u $ETC/$u; done
for d in $(nn "$D"); do for u in ws wipe; do put "desolate-$u@.service" "$ETC/desolate-$u-$d@.service"; done; done
systemctl daemon-reload
systemctl enable --quiet dsl-ready.service
systemctl restart dsl-ready.service

# The permission: these names, each of which has a unit file here, to start and to stop.
names() { nn "$1" | paste -sd'|'; }
sed -e "s/@DOMAINS@/$(names "$D")/" -e "s/@VMS@/$(names "$V")/" "$HERE/desolate.rules" >/etc/polkit-1/rules.d/50-desolate.rules
