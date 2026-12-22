#!/usr/bin/python3 -I
"""Each of the helper's rules taken away in turn, to show that confine-test.py notices: the test
must fail with it gone. Usage: mutate.py <name> (it edits release/host/vm/confine.py in place)."""
import sys

F = "release/host/vm/confine.py"
M = {
    "qemu-whole-folder": [('jail("qemu", vm, {"files": files, "cwd": vm}, [real] + args)',
                           'jail("qemu", vm, {"files": files + [(vm, "rw")], "cwd": vm}, [real] + args)')],
    "host-dev-and-var": [('    fresh("devpts", "/dev/pts", MS_NOSUID | MS_NOEXEC, "newinstance,ptmxmode=0666,mode=0620")',
                          '    put("/dev/pts", "/dev/pts")\n    put("/var/tmp", "/var/tmp")'),
                         ('        fresh("tmpfs", "/dev/shm", MS_NOSUID | MS_NODEV, "mode=1777")', '        put("/dev/shm", "/dev/shm")')],
    "read-only-classic-list": [("        seccomp({**{nr: EROFS for nr in METADATA}, **{nr: ENOSYS for nr in IO_URING}}, IOCTLS)",
                                "        seccomp({nr: EROFS for nr in METADATA[:-1]})")],
    "no-user-namespace-rule": [('    for nr in (NR["unshare"], NR["clone"]):', "    for nr in ():"), ("{**errors, CLONE3: ENOSYS}", "{**errors}")],
    "no-pid-namespace": [('"--mount", "--pid", "--fork", "--kill-child"', '"--mount", "--fork", "--kill-child"'),
                         ('    fresh("proc", "/proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, None)', '    put("/proc", "/proc")')],
    "no-pid-namespace-no-signal-scope": [('"--mount", "--pid", "--fork", "--kill-child"', '"--mount", "--fork", "--kill-child"'),
                                         ('    fresh("proc", "/proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, None)', '    put("/proc", "/proc")'),
                                         ('attr = struct.pack("QQQ", self.all, 0, 3)', 'attr = struct.pack("QQQ", self.all, 0, 1)')],
    "unrecognised-virtiofsd-runs": [("        fail(f\"refused to run virtiofsd as {shlex.join(args)}: not how Lima starts a share's\")",
                                     "        os.execv(real, [real] + args)")],
    "jail-outlives-wrapper": [("        libc.prctl(1, signal.SIGKILL, 0, 0, 0)", "        pass")],
}
s = open(F).read()
for old, new in M[sys.argv[1]]:
    assert s.count(old) == 1, old
    s = s.replace(old, new)
open(F, "w").write(s)
