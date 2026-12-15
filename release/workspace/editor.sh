#!/bin/bash
# Start this workspace's editor (P1: the editor is inside the boundary). Run as the
# workspace's user, by start.sh, on every start. Idempotent.
#   editor.sh <this workspace's editor hostname> [<ms since the epoch>] [new]
#
# With a time: the host's last retiring of the tokens (host/retired.ts; a reloaded tab may
# have sent the old one's cookie to another program). A token not made since is made again,
# and the server restarted to take it. "Since" is the host's own number, kept beside the
# token (token.epoch), never this VM's clock: a resumed VM's clock may be behind the Mac's.
#
# Two processes, both on this VM's loopback:
#   codium-server   the pinned VSCodium server baked into the image (pins.env), port 31580.
#                   It runs in the project's devcontainer when there is one it can run in,
#                   and in the VM itself otherwise.
#   editor-gate.ts  in front of it, port 31581, always in the VM: the only one the host's
#                   forwarder reaches
set -euo pipefail
NAME=${1:?usage: editor.sh <editor hostname> [<ms since the epoch>] [new]}
RETIRED=${2:-0}
# `new`: the VM was just started (host/workspaces.ts), and its token is made new.
NEW=${3:-}
case "$RETIRED" in *[!0-9]*) echo "editor.sh: not a time: $RETIRED" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")" && pwd)
SRV=/opt/desolate/editor/bin/codium-server
DATA="$HOME/.desolate-editor"
SERVER_PORT=31580
GATE_PORT=31581
if [ ! -x "$SRV" ]; then
  echo "editor: this image has no editor: $(cat /opt/desolate/EDITOR-MISSING 2>/dev/null || echo "$SRV is missing")" >&2
  exit 3
fi
umask 077
mkdir -p "$DATA/extensions" "$DATA/data/Machine"
# The connection token: made here once, read by the host when it prints the editor's URL.
EPOCH=$(cat "$DATA/token.epoch" 2>/dev/null || true)
case "$EPOCH" in ''|*[!0-9]*) EPOCH=0 ;; esac
RENEW=0
if [ -s "$DATA/token" ] && { [ "$EPOCH" -lt "$RETIRED" ] || [ "$NEW" = new ]; }; then
  rm -f "$DATA/token"
  RENEW=1
fi
[ -s "$DATA/token" ] || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$DATA/token"
[ "$RETIRED" -gt "$EPOCH" ] && printf '%s\n' "$RETIRED" >"$DATA/token.epoch"

listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# WHERE the server runs. In the project's devcontainer when it can: there the editor's
# language servers, tasks and terminal see the project's own toolchain, as in v2. That
# needs a glibc container (the server is a glibc program) whose loopback is the VM's, or
# reaches it: a single container on the VM's network, or a compose service whose listeners
# the VM mirrors (bridge.ts; .bridge is set only when that is up). Either way the server is
# on a loopback, behind the gate. Otherwise in the VM, with a terminal that enters the
# container (enter.sh).
STATE=/run/desolate/devcontainer.json
WHERE=vm
if [ "$(jq -r '.state == "up" and .glibc and (.hostNetwork or (.compose and .bridge != null))' "$STATE" 2>/dev/null)" = true ]; then
  WHERE=$(jq -r .containerId "$STATE")
fi
if [ "$WHERE" = vm ]; then
  node --disable-warning=ExperimentalWarning "$HERE/editor-settings.ts" "$DATA/data/Machine/settings.json" enter "$STATE"
else
  # In the container the editor's files are its user's alone, in $DATA/container, bound at
  # /desolate/editor-data: that user keeps the image's number, not the VM user's, so this side
  # reaches them only through docker. A spec whose user changed gets the folder given over.
  U=$(jq -r .remoteUser "$STATE")
  UID_IN=$(docker exec -u "$U" "$WHERE" id -u)
  [ "$(stat -c %u "$DATA/container")" = "$UID_IN" ] || docker exec -u 0 "$WHERE" chown -R "$UID_IN" /desolate/editor-data
  docker exec -u "$U" "$WHERE" mkdir -p /desolate/editor-data/extensions /desolate/editor-data/data/Machine
  docker exec -u "$U" "$WHERE" /opt/desolate/editor/node --disable-warning=ExperimentalWarning \
    /desolate/release/workspace/editor-settings.ts /desolate/editor-data/data/Machine/settings.json plain "$STATE"
fi
HAVE=$(cat "$DATA/server.where" 2>/dev/null || true)
if listening "$SERVER_PORT" && { [ "$HAVE" != "$WHERE" ] || [ "$RENEW" = 1 ]; }; then
  # It is running in the other place (the devcontainer appeared, changed or went), or with a
  # retired token: stop it.
  # The process GROUP: codium-server is a launcher whose node child holds the port.
  [ "$HAVE" != vm ] && [ -n "$HAVE" ] && docker exec -u 0 "$HAVE" sh -c 'kill -- -"$(cat /desolate/editor-data/server.pid)"' 2>/dev/null || true
  [ -s "$DATA/server.pid" ] && kill -- -"$(cat "$DATA/server.pid")" 2>/dev/null || true
  pkill -f "server-main.js --host 127.0.0.1 --port $SERVER_PORT" 2>/dev/null || true
  for _ in $(seq 1 50); do listening "$SERVER_PORT" || break; sleep 0.2; done
fi
if ! listening "$SERVER_PORT"; then
  FLAGS="--host 127.0.0.1 --port $SERVER_PORT --disable-workspace-trust --telemetry-level off --accept-server-license-terms"
  if [ "$WHERE" = vm ]; then
    # shellcheck disable=SC2086
    setsid nohup "$SRV" $FLAGS --connection-token-file "$DATA/token" \
      --extensions-dir "$DATA/extensions" --server-data-dir "$DATA" >"$DATA/server.log" 2>&1 </dev/null &
    echo $! >"$DATA/server.pid"
  else
    # The gate and the host keep reading the VM's token; the server reads its own copy.
    docker exec -i -u "$U" "$WHERE" sh -c 'umask 077; cat >/desolate/editor-data/token' <"$DATA/token"
    docker exec -d -u "$U" -w "$(jq -r .folder "$STATE")" "$WHERE" sh -c "
      echo \$\$ >/desolate/editor-data/server.pid
      exec setsid $SRV $FLAGS --connection-token-file /desolate/editor-data/token \
        --extensions-dir /desolate/editor-data/extensions --server-data-dir /desolate/editor-data \
        >/desolate/editor-data/server.log 2>&1 </dev/null"
  fi
  printf '%s' "$WHERE" >"$DATA/server.where"
fi
# The extensions the spec asks for (customizations.*.extensions), from Open VSX, through
# the domain's proxy. In the background: a refused or slow registry never holds up a start.
EXTENSIONS=$(jq -r '.extensions // [] | .[]' "$STATE" 2>/dev/null || true)
if [ -n "$EXTENSIONS" ]; then
  (
    for id in $EXTENSIONS; do
      if [ "$WHERE" = vm ]; then
        "$SRV" --install-extension "$id" --extensions-dir "$DATA/extensions" --server-data-dir "$DATA"
      else
        docker exec -u "$(jq -r .remoteUser "$STATE")" "$WHERE" "$SRV" --install-extension "$id" --extensions-dir /desolate/editor-data/extensions --server-data-dir /desolate/editor-data
      fi || echo "desolate: extension unavailable (Open VSX, through the domain's proxy): $id"
    done >"$DATA/extensions.log" 2>&1 </dev/null &
  )
fi
# The gate is restarted if the name it answers to, or its own code, has changed.
GATE_ID="$NAME $(cat "$HERE/editor-gate.ts" "$HERE/../shared/gate.ts" | sha256sum | cut -c1-16)"
if ! listening "$GATE_PORT" || [ "$(cat "$DATA/gate.host" 2>/dev/null)" != "$GATE_ID" ]; then
  [ -s "$DATA/gate.pid" ] && kill "$(cat "$DATA/gate.pid")" 2>/dev/null || true
  for _ in $(seq 1 20); do listening "$GATE_PORT" || break; sleep 0.1; done
  setsid nohup node --disable-warning=ExperimentalWarning "$HERE/editor-gate.ts" "$NAME" "$GATE_PORT" "$SERVER_PORT" "$DATA/token" >"$DATA/gate.log" 2>&1 </dev/null &
  echo $! >"$DATA/gate.pid"
  printf '%s' "$GATE_ID" >"$DATA/gate.host"
fi
# Both listening: started. One of them gone: it failed, and says why in its log. Both
# still starting after a minute (a first start in a devcontainer can be slow): nothing is
# stopped, and the start goes on without waiting for them. The host says the editor is still
# starting; it is there once it listens (`desolate editor`, the dashboard).
server_alive() { pgrep -f -- "--host 127.0.0.1 --port $SERVER_PORT" >/dev/null; }
gate_alive() { [ -s "$DATA/gate.pid" ] && kill -0 "$(cat "$DATA/gate.pid")" 2>/dev/null; }
began=$SECONDS
until listening "$SERVER_PORT" && listening "$GATE_PORT"; do
  if ! listening "$SERVER_PORT" && ! server_alive; then
    if [ "$WHERE" = vm ]; then
      echo "editor: its server stopped before it listened; see $DATA/server.log" >&2
      tail -5 "$DATA/server.log" >&2 || true
    else
      echo "editor: its server stopped before it listened; see /desolate/editor-data/server.log in the devcontainer" >&2
      docker exec -u 0 "$WHERE" tail -5 /desolate/editor-data/server.log >&2 || true
    fi
    exit 1
  fi
  if ! listening "$GATE_PORT" && ! gate_alive; then
    echo "editor: its gate stopped before it listened; see $DATA/gate.log" >&2
    tail -5 "$DATA/gate.log" >&2 || true
    exit 1
  fi
  if [ $((SECONDS - began)) -ge 60 ]; then
    echo "editor: still starting"
    exit 0
  fi
  sleep 0.2
done
