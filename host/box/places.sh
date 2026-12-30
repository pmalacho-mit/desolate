#!/bin/bash
# In a box's root VM, as root: each domain's numbered place shown where the root's code has it on a
# Mac, by the domain's name. Run by the host at each start of the VM and when a domain gets its
# place, or a repository. A bind mount, not a link: the root refuses a link on its way (outbox.ts).
#   places.sh on <domain>=<number>...     places.sh off <domain>=<number>
#   places.sh drop <number> <owner>/<repo>     a repository's mirror, gone from the place
set -euo pipefail
P=/desolate/places VERB=$1
shift
on() { mountpoint -q "$2" || { mkdir -p "$1" "$2" && mount --bind "$1" "$2"; }; }
off() { ! mountpoint -q "$2" || umount -l "$2"; [ ! -d "$2" ] || rmdir "$2"; }
if [ "$VERB" = drop ]; then
  off "" "/desolate/mirrors/$2.git"
  [ ! -d "$P/$1/mirrors/$2.git" ] || find "$P/$1/mirrors/$2.git" -delete
  exit
fi
for pair in "$@"; do
  name=${pair%=*} at=$P/${pair#*=}
  for mirror in "$at"/mirrors/*/*.git; do
    [ ! -d "$mirror" ] || "$VERB" "$mirror" "/desolate/mirrors/${mirror#"$at/mirrors/"}"
  done
  [ "$VERB" = off ] || on "$at/root" "/desolate/domains/$name"
  for f in repos outbox inbox cache; do "$VERB" "$at/$f" "/desolate/domains/$name/$f"; done
  [ "$VERB" = on ] || off "$at/root" "/desolate/domains/$name"
done
