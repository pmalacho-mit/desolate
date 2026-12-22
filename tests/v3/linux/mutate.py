#!/usr/bin/python3 -I
"""Each of the helper's newer rules taken away in turn, to show that confine-test.py notices: the
test must fail with it gone. Usage: mutate.py <name> (it edits release/host/vm/confine.py)."""
import sys

F = "release/host/vm/confine.py"
M = {
    "any-socket-family": [("    for nr in (NR[\"socket\"], NR[\"socketpair\"]):  # the family", "    for nr in ():  # the family")],
    "no-keyring-rule": [(", **{nr: EPERM for nr in NR[\"keys\"]}}", "}")],
    "virtiofsd-host-network": [('    if plan["net"] == NO_NET:\n        ns.insert(-1, "--net")', "")],
    "no-landlock-tcp": [("        handled = sum(", "        handled = 0 and sum("), ("            for port in net[kind] or []:", "            for port in []:")],
    "qemu-binds-anywhere": [('    net = {"bind": [int(fwd[1])],', '    net = {"bind": None,')],
    "qemu-any-network": [(r'fullmatch(r"user,id=net0,net=[0-9./]+,dhcpstart=[0-9.]+,hostfwd=tcp:127\.0\.0\.1:([0-9]+)-:22"',
                          r'fullmatch(r"user,.*hostfwd=tcp:[0-9.]*:([0-9]+)-:22"')],
    "lima-env-kept": [('           if not k.startswith(("XDG_", "QEMU_")) and k not in ("DBUS_SESSION_BUS_ADDRESS", "TMPDIR")}', '           if k != "DBUS_SESSION_BUS_ADDRESS"}'),
                      ("    env.update(cfg[\"env\"])\n", "")],
    "vhost-user-kept": [('    for d in [os.path.join(cfg["env"]["HOME"], ".local/share/qemu/vhost-user"), VHOST_USER]:', "    for d in []:")],
    "inheritable-kept": [('    syscall(NR["capset"], ctypes.c_char_p(struct.pack("Ii", 0x20080522, 0)), zero)', "    pass")],
    "read-only-locks-allowed": [(', NR["flock"]: EPERM}, IOCTLS, [F_SETLEASE])', "}, IOCTLS)")],
    "share-by-real-path": [('if s["location"] == args[3]', 'if s["path"] == args[3]')],
}
s = open(F).read()
for old, new in M[sys.argv[1]]:
    assert s.count(old) == 1, old
    s = s.replace(old, new)
open(F, "w").write(s)
