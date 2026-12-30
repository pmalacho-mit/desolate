#!/bin/sh
# A VM, as its own user, inside its unit: Lima, and the two ways across its network's edge, as
# sockets: its ssh (out), its link to desolate (in). /conf/lima.yaml is desolate's; nothing in
# it can widen what the unit gives.
set -eu
# systemd goes on without a setting that this machine's kernel or its own version does not have.
held() { grep -q "^$1:[[:space:]]*$2\$" /proc/self/status || { echo "this unit does not hold: $1" >&2; exit 1; }; }
held NoNewPrivs 1 && held Seccomp 2 && held CapBnd 0000000000000000
[ "$(sed -n 's/^ *\([^ ]*\):.*/\1/p' /proc/net/dev | sort | paste -sd' ')" = "${NETWORK:-lo}" ] || { echo "this unit's network is not its own" >&2; exit 1; }

# Started with no lima.yaml: the VM is gone, and its place is emptied for the next. Only its own
# user can (desolate writes the file before each start, and takes it away to remove the VM).
if [ ! -f /conf/lima.yaml ]; then
  find /vm /out /image -mindepth 1 -delete
  exec touch /out/emptied
fi
umask 007
socat UNIX-LISTEN:/out/ssh.sock,fork,backlog=128,unlink-early,mode=0660 TCP:127.0.0.1:22022 &
# (The guest's 192.168.5.2 is this loopback. Asked for at each connection: desolate listens there
# once the VM is up, and anew when its daemon starts again.)
socat TCP-LISTEN:22023,bind=127.0.0.1,reuseaddr,fork,backlog=128 UNIX-CONNECT:/link/proxy.sock &
umask 022
PATH=/usr/local/lib/desolate/lima/bin:$PATH
# Lima's copy follows desolate's file at each start: its size, its shares.
if [ -d "$LIMA_HOME/vm" ]; then cp /conf/lima.yaml "$LIMA_HOME/vm/lima.yaml"
else limactl create --tty=false --name=vm /conf/lima.yaml; fi
exec limactl start --tty=false --foreground --timeout 30m vm
