#!/bin/bash
# Inside a VM's network namespace (only loopback): the inner ends of the VM's ssh forward and
# its link, as unix sockets in folder $4, then Lima's start with the rest of the arguments.
vm=$1 port=$2 link=$3 b=$4
shift 4
ip -o addr >"$b/ns-addresses.txt"
setsid socat "UNIX-LISTEN:$b/ssh.sock,fork,unlink-early" "TCP:127.0.0.1:$port" </dev/null >/dev/null 2>&1 &
setsid socat "TCP-LISTEN:$link,bind=127.0.0.1,reuseaddr,fork" "UNIX-CONNECT:$b/link.sock" </dev/null >/dev/null 2>&1 &
exec limactl start --tty=false "$@" "$vm"
