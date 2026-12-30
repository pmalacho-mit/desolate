#!/bin/sh
# What Lima runs as a share's virtiofsd: the unit is the sandbox, so it needs none of its own.
[ "$*" != --version ] || exec /usr/libexec/virtiofsd --version
exec /usr/libexec/virtiofsd --sandbox none --inode-file-handles=never "$@"
