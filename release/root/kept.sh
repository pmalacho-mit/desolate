#!/bin/bash
# Keep one service running: start it, and when it ends, start it again. root/start.sh runs one
# of these for each service it keeps (rootd, the state service and the CLI channel, as the
# root's user; the pusher and the reviewer, as root), with its output in the service's log.
#
#   kept.sh <name> <always|once> <count file, or ""> <command...>
#   kept.sh log <file> <command...>
#
#   always  the service is meant never to end: every end is a failure.
#   once    the service answers one request and ends with 0 (pusher.ts, reviewer.ts): then it
#           is started again at once, and any other end is a failure.
#   log     <command>, in this process's place (its pid is this one's), its output and errors
#           in <file>: every log on the root VM's disk is written this way (start.sh, and the
#           proxies, proxy/as-proxy.ts spawnAsProxy).
#
# A failure is said in the log, with when and how, and counted in <count file> (start.sh reads
# it: a service that failed while start.sh waited for its socket did not start). The next
# start then waits: 1 s, and while the service keeps failing within a minute of its start, 2,
# 4, doubling up to once a minute. One that stayed up longer waits 1 s again.
#
# Before, a service was started again every 2 s (or twice a second) for ever: one that could
# not start wrote 43,200 lines a day or more in its log, and whatever the crash itself
# prints each time, until the disk was full. A minute, both times: a service that was up that
# long did not fail to start; and what kept one from starting (a full disk, a share not there
# yet) is found mended within a minute.
#
# A log is held to its bound by what writes it: once it has MOST bytes, <file> becomes
# <file>.1 (the one before goes) and a new <file> is begun. What a service is made to say is a
# domain's to drive (a workspace that wrote junk requests had rootd write a line for each: 1.4
# to 5 GB a day into the disk every domain's pushes and imports need), and no reader of a log
# needs more than its last few MiB. The writer is this shell and dd, about 4 MB beside the
# service; a node one would be 36 MB for each log. dd (GNU's, the root VM's, given bs=)
# writes each read of the service's output to the file as it reads it: nothing holds a byte
# between the service and its log. (BSD dd gathers short reads until its count ends.)
# (head -c holds its output while it runs, GNU's as BSD's: the pusher's "pushed" sat
# unwritten while the Mac waited for it.) One dd serves READS reads, of at most 64 KiB each,
# and the size is checked before each dd: so a file is at most MOST + READS x 64 KiB
# (20 MiB) before it is moved, both files 40 MiB, and the move falls between two writes.
# Processes: 1,000 lines written 3 ms apart started 16 dd, where a dd for each read started
# 967; 40 MiB at once took about 1 s on an M1. The writer is
# given no terminal's hang-up, and nothing of the caller's output, and lives through the
# TERM start.sh sends the service's whole group: it ends when the log has no writer left,
# so what the service says as it ends (rootd's counts) is written.
set -u
MOST=16777216 READS=64
if [ "$1" = log ]; then
  file=$2
  shift 2
  writes() {
    exec >/dev/null 2>&1
    trap '' HUP TERM
    umask 027
    export LC_ALL=C
    : >>"$file"
    # 0640 whoever made it: the umask gives a new file that, and leaves a file that was there
    # as it was (a root VM whose logs an older desolate made 0644 kept them readable by every
    # domain's proxies). The file before it too, if it was moved before its mode was set. A
    # file not there, or not this user's to change, is left as it is: the writer goes on.
    chmod 0640 "$file" "$file.1"
    size=$(wc -c <"$file") || size=0
    while :; do
      [ "$size" -lt "$MOST" ] || { mv -f "$file" "$file.1"; size=0; }
      said=$(dd bs=65536 count=$READS 2>&1 >>"$file")
      # The count begins a line: before it, GNU dd says a short read's size, given count=
      # ("dd: warning: partial read (8192 bytes)"), and the log taken by it was never moved.
      [[ $said =~ $'\n'([0-9]+)\ bytes ]] && size=$((size + BASH_REMATCH[1]))
      # "<whole>+<short> records in", GNU's and BSD's dd alike: fewer than READS reads, and
      # the input has ended. (A write that failed, on a full disk, still counts its read: the
      # writer goes on.)
      [[ $said =~ ([0-9]+)\+([0-9]+)\ records\ in ]] || exit 0
      [ $((BASH_REMATCH[1] + BASH_REMATCH[2])) -eq "$READS" ] || exit 0
    done
  }
  exec > >(writes) 2>&1
  exec "$@"
fi
name=$1 ends=$2 count=$3
shift 3
pause=0 failures=0
while :; do
  started=$SECONDS
  "$@"
  code=$?
  if [ "$ends" = once ] && [ "$code" = 0 ]; then pause=0; continue; fi
  if [ "$pause" = 0 ] || [ $((SECONDS - started)) -ge 60 ]; then pause=1; else pause=$((pause * 2)); fi
  [ "$pause" -le 60 ] || pause=60
  failures=$((failures + 1))
  [ -z "$count" ] || echo "$failures" >"$count"
  echo "$name: ended with $code at $(date -u +%FT%TZ), $((SECONDS - started)) s after it started (the next start waits $pause s); starting it again" >&2
  sleep "$pause"
done
