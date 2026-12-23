#!/bin/sh
# A VM, as its own user, inside its unit: Lima, and the two ways across its network's edge, as
# sockets: its ssh (out), its link to desolate (in). /conf/lima.yaml is desolate's; nothing in
# it can widen what the unit gives.
set -eu
umask 007
socat UNIX-LISTEN:/out/ssh.sock,fork,unlink-early,mode=0660 TCP:127.0.0.1:22022 &
[ ! -S /link/proxy.sock ] || socat TCP-LISTEN:22023,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/link/proxy.sock &
umask 022
[ -d "$LIMA_HOME/vm" ] || limactl create --tty=false --name=vm /conf/lima.yaml
exec limactl start --tty=false --foreground --timeout 10m vm
