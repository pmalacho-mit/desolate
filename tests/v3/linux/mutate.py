#!/usr/bin/python3 -I
"""Each of the helper's newer rules taken away in turn, to show that confine-test.py notices: the
test must fail with it gone. Usage: mutate.py <name> [file] (it edits release/host/vm/confine.py)."""
import sys

F = sys.argv[2] if len(sys.argv) > 2 else "release/host/vm/confine.py"
M = {
    "uring-allowed": [("**{nr: ENOSYS for nr in IO_URING}, ", "")],
    "lima-env-passed": [('    env = {**cfg["env"], "PATH"', '    env = {**os.environ, **cfg["env"], "PATH"')],
    "jail-env-passed": [('json.dumps(plan), "--"] + cmd, {})', 'json.dumps(plan), "--"] + cmd, os.environ)')],
    "writable-keeps": [("                syscall(MOUNT_SETATTR, ", "                0 and syscall(MOUNT_SETATTR, ")],
    "qemu-img-unjailed": [(', ("qemu-img", "qemu-img", img_real)]', "]")],
    "virtiofsd-not-watched": [('    exit_as(watched(lambda: jail("virtiofsd", vm, plan, out), [s.detach(), fd], agent))',
                               '    jail("virtiofsd", vm, plan, out)')],
    "any-protocol": [("pick(16, FAMILIES, pick(32, PROTOCOLS, ALLOW, ERRNO | EPROTONOSUPPORT), ERRNO | EAFNOSUPPORT)",
                      "pick(16, FAMILIES, ALLOW, ERRNO | EAFNOSUPPORT)")],
    "read-only-posix-locks": [("IOCTLS, LOCKS)", "IOCTLS, [1024])")],
}
s = open(F).read()
for old, new in M[sys.argv[1]]:
    assert s.count(old) == 1, old
    s = s.replace(old, new)
open(F, "w").write(s)
