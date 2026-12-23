#!/bin/sh
# A VM, as its own user, inside its unit: Lima, and the two ways across its network's edge, as
# sockets: its ssh (out), its link to desolate (in). /conf/lima.yaml is desolate's; nothing in
# it can widen what the unit gives.
set -eu
# systemd goes on without a setting that this machine's kernel or its own version does not have.
held() { grep -q "^$1:[[:space:]]*$2\$" /proc/self/status || { echo "this unit does not hold: $1" >&2; exit 1; }; }
held NoNewPrivs 1 && held Seccomp 2 && held CapBnd 0000000000000000
[ "$(sed -n 's/^ *\([^ ]*\):.*/\1/p' /proc/net/dev | sort | paste -sd' ')" = "${NETWORK:-lo}" ] || { echo "this unit's network is not its own" >&2; exit 1; }

umask 007
socat UNIX-LISTEN:/out/ssh.sock,fork,unlink-early,mode=0660 TCP:127.0.0.1:22022 &
[ ! -S /link/proxy.sock ] || socat TCP-LISTEN:22023,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/link/proxy.sock &
umask 022
[ -d "$LIMA_HOME/vm" ] || limactl create --tty=false --name=vm /conf/lima.yaml
exec limactl start --tty=false --foreground --timeout 10m vm
