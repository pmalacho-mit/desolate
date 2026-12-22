#!/usr/bin/python3 -I
"""Linux: what a VM's QEMU and virtiofsd may reach, tried by a stand-in run under the real
wrappers (release/host/vm/confine.py), each try beside its control: the same stand-in, the same
tries, run as Lima's version question, the one invocation the wrappers run unconfined.

  sudo install -m 0755 tests/v3/linux/confine-test.py /usr/local/libexec/desolate-standin
  python3 -I tests/v3/linux/confine-test.py            # needs the admin step, QEMU, virtiofsd

The stand-in is installed under /usr because a jail holds /usr and little else. One file plays
three parts: the test (here, on the host), the driver (inside a VM's namespaces, where Lima's
host agent would be, `--inside`), and the stand-in (`desolate-standin`, in place of QEMU or
virtiofsd). Every value is made up; nothing of the host is changed but files the test made.
"""
import ctypes
import errno
import fcntl
import json
import os
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time

STANDIN = "/usr/local/libexec/desolate-standin"
LAUNCHER = "/usr/local/libexec/desolate-ns"
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__)))))
HELPER = os.path.join(ROOT, "release/host/vm/confine.py")


# The stand-in: each try as asked (DESOLATE_STANDIN), its outcome printed as one JSON line.
def attempt(op, arg):
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long

    def sc(nr, *args):
        if libc.syscall(ctypes.c_long(nr), *args) < 0:
            e = ctypes.get_errno()
            raise OSError(e, os.strerror(e))

    if op == "read":
        os.close(os.open(arg, os.O_RDONLY))
    elif op == "write":
        os.close(os.open(arg, os.O_WRONLY | os.O_APPEND))
    elif op == "create":
        os.close(os.open(arg, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    elif op == "remove":
        os.unlink(arg)
    elif op == "exists":
        os.stat(arg)
    elif op == "connect":
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(2)
        s.connect("\0" + arg[1:] if arg.startswith("@") else arg)
        s.close()
    elif op == "kill":
        os.kill(int(arg), 0)
    elif op in ("userns", "usernet"):  # in a child, so that the stand-in itself stays where it is
        child = os.fork()
        if child == 0:
            try:
                os.unshare(os.CLONE_NEWUSER | (os.CLONE_NEWNET if op == "usernet" else 0))
                os._exit(0)
            except OSError as e:
                os._exit(e.errno)
        code = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
        if code:
            raise OSError(code, os.strerror(code))
    elif op == "clone3":
        sc(435, None, ctypes.c_size_t(0))
    elif op == "chmod":
        os.chmod(arg, 0o640)
    elif op == "utime":
        os.utime(arg, (1, 1))
    elif op == "setxattr":
        os.setxattr(arg, "user.desolate-test", b"x")
    elif op == "io_uring":
        params = ctypes.create_string_buffer(120)
        sc(425, ctypes.c_uint(4), params)
    elif op == "file_setattr":  # struct file_attr as file_getattr says, with FS_XFLAG_NODUMP
        attr = ctypes.create_string_buffer(24)
        try:
            sc(468, ctypes.c_int(-100), arg.encode(), attr, ctypes.c_size_t(24), ctypes.c_uint(0))
        except OSError:
            pass
        struct.pack_into("Q", attr, 0, struct.unpack_from("Q", attr)[0] | 0x80000)
        sc(469, ctypes.c_int(-100), arg.encode(), attr, ctypes.c_size_t(24), ctypes.c_uint(0))
    elif op in ("setflags", "fssetxattr"):
        fd = os.open(arg, os.O_RDONLY)
        try:
            if op == "setflags":  # chattr +d: FS_IOC_SETFLAGS with FS_NODUMP_FL
                flags = bytearray(8)
                try:
                    fcntl.ioctl(fd, 0x80086601, flags)
                except OSError:
                    pass
                fcntl.ioctl(fd, 0x40086602, struct.pack("q", struct.unpack("q", flags)[0] | 0x40))
            else:  # FS_IOC_FSSETXATTR with FS_XFLAG_NODUMP
                fsx = bytearray(28)
                try:
                    fcntl.ioctl(fd, 0x801C581F, fsx)
                except OSError:
                    pass
                struct.pack_into("I", fsx, 0, struct.unpack_from("I", fsx)[0] | 0x80000)
                fcntl.ioctl(fd, 0x401C5820, bytes(fsx))
        finally:
            os.close(fd)


def standin():
    asked = json.loads(os.environ.get("DESOLATE_STANDIN", "{}"))
    results = {}
    for label, op, arg in asked.get("tries", []):
        try:
            attempt(op, arg)
            results[label] = "ok"
        except OSError as e:
            results[label] = errno.errorcode.get(e.errno, str(e.errno))
    served = {}
    for a in sys.argv[1:]:
        for fd in re.findall(r"(?:^|,)fd=([0-9]+)", a):
            try:
                s = socket.socket(fileno=os.dup(int(fd)))
                served[a.split(",")[1]] = s.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)
            except OSError as e:
                served[a.split(",")[1]] = errno.errorcode.get(e.errno, str(e.errno))
    with open("/proc/self/status") as f:
        status = dict(re.findall(r"^(NoNewPrivs|Seccomp):\s*(\d+)$", f.read(), re.M))
    print(json.dumps({"argv": sys.argv[1:], "pid": os.getpid(), "status": status, "results": results, "served": served}), flush=True)
    if asked.get("wait"):
        sys.stdin.read()


# The driver: inside a VM's namespaces, the wrappers run as Lima runs them.
def wrapper(kind, args, tries=(), wait=False, real=STANDIN):
    env = dict(os.environ, DESOLATE_STANDIN=json.dumps({"tries": list(tries), "wait": wait}))
    return subprocess.Popen([sys.executable, "-I", HELPER, kind, real] + args, env=env,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def said(p, timeout=60):
    out, err = p.communicate(timeout=timeout)
    line = next((ln for ln in out.splitlines() if ln.startswith("{")), None)
    return {"code": p.returncode, "out": json.loads(line) if line else None, "err": err[-2000:]}


def descendants(pid):
    found, todo = [], [str(pid)]
    while todo:
        p = todo.pop()
        try:
            with open(f"/proc/{p}/task/{p}/children") as f:
                kids = f.read().split()
        except OSError:
            kids = []
        found += kids
        todo += kids
    return found


def inside(plan):
    vm, ro, rw = plan["vm"], plan["ro"], plan["rw"]
    keep = []

    def victims():
        os.makedirs(f"{vm}/ch", exist_ok=True)
        for name in ["ssh.config", "ch/ssh.config", "desolate.json", "lima.yaml", "ha.pid", "qemu.pid", "victim", "disk", "cidata.iso"]:
            with open(f"{vm}/{name}", "a"):
                pass
        for name in ["planted"]:
            if os.path.exists(f"{vm}/{name}"):
                os.unlink(f"{vm}/{name}")
        if not os.path.exists(f"{vm}/ha.sock"):
            keep.append(socket.socket(socket.AF_UNIX))
            keep[-1].bind(f"{vm}/ha.sock")
            keep[-1].listen(1)

    def flags(p):
        fd = os.open(p, os.O_RDONLY)
        try:
            buf = bytearray(8)
            fcntl.ioctl(fd, 0x80086601, buf)
            return struct.unpack("q", buf)[0]
        finally:
            os.close(fd)

    def look(p):
        st = os.stat(p)
        return [st.st_mode, st.st_mtime_ns, sorted(os.listxattr(p)), flags(p)]

    runs, checks = {}, {}
    tries, meta = plan["tries"], plan["metadata"]
    victims()
    before = look(f"{ro}/f")
    runs["ro"] = said(wrapper("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-0.sock", "--shared-dir", ro], tries + [[k, op, f"{ro}/f"] for k, op in meta]))
    checks["the read-only share's file is unchanged on the host"] = look(f"{ro}/f") == before
    victims()
    runs["rw"] = said(wrapper("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-1.sock", "--shared-dir", rw], [[k, op, f"{rw}/f"] for k, op in meta]))
    # QEMU as Lima 2.3.0 starts a VM's (pkg/driver/qemu/qemu.go), with its files in this folder.
    vm_args = [
        "-drive", f"file={vm}/disk,if=none,discard=on,id=boot-disk",
        "-drive", f"id=cdrom0,if=none,format=raw,readonly=on,file={vm}/cidata.iso",
        "-chardev", f"socket,id=char-serial,path={vm}/serial.sock,server=on,wait=off,logfile={vm}/serial.log",
        "-chardev", f"socket,id=char-virtiofs-0,path={vm}/virtiofsd-0.sock",
        "-chardev", f"socket,id=char-qmp,path={vm}/qmp.sock,server=on,wait=off",
        "-qmp", "chardev:char-qmp", "-name", "lima-test", "-pidfile", f"{vm}/qemu.pid",
    ]
    own = [["its disk: write", "write", f"{vm}/disk"], ["its cloud-init image: read", "read", f"{vm}/cidata.iso"],
           ["its cloud-init image: write", "write", f"{vm}/cidata.iso"], ["its serial log: write", "write", f"{vm}/serial.log"],
           ["its virtiofsd's socket: there", "exists", f"{vm}/virtiofsd-0.sock"]]
    for name in ["serial.sock", "serial.log", "qmp.sock"]:
        if os.path.lexists(f"{vm}/{name}"):
            os.unlink(f"{vm}/{name}")
    victims()
    p = wrapper("qemu", list(vm_args), tries + own, wait=True)
    first = p.stdout.readline()
    try:
        with open(f"{vm}/qemu.pid") as f:
            checks["qemu.pid names the wrapper Lima holds"] = f.read().strip() == str(p.pid)
    except OSError:
        checks["qemu.pid names the wrapper Lima holds"] = False
    s = socket.socket(socket.AF_UNIX)
    try:
        s.connect(f"{vm}/qmp.sock")
        checks["QMP answers where Lima looks for it"] = True
    except OSError:
        checks["QMP answers where Lima looks for it"] = False
    s.close()
    p.stdin.close()
    p.stdin = None
    rest = said(p)
    rest["out"] = json.loads(first) if first.startswith("{") else None
    runs["qemu"] = rest
    checks["qemu.pid is gone when QEMU is"] = not os.path.exists(f"{vm}/qemu.pid")
    # Lima's forced stop: SIGKILL to the pid in qemu.pid. Everything in the jail ends with it.
    for name in ["serial.sock", "serial.log", "qmp.sock"]:
        if os.path.lexists(f"{vm}/{name}"):
            os.unlink(f"{vm}/{name}")
    p = wrapper("qemu", list(vm_args), wait=True)
    p.stdout.readline()
    jail = [os.pidfd_open(int(k)) for k in descendants(p.pid)]
    os.kill(p.pid, signal.SIGKILL)
    p.wait()
    until = time.monotonic() + 10
    while jail and time.monotonic() < until:
        ended, _, _ = select.select(jail, [], [], until - time.monotonic())
        jail = [fd for fd in jail if fd not in ended]
    checks["the jail ends with the process Lima holds (SIGKILL)"] = len(descendants(p.pid)) == 0 and not jail
    runs["ask"] = said(wrapper("qemu", ["-machine", "help"]))
    refusals = {
        "virtiofsd, --shared-dir=": ("virtiofsd", [f"--socket-path={vm}/virtiofsd-2.sock", f"--shared-dir={ro}"]),
        "virtiofsd, a folder not its share": ("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-2.sock", "--shared-dir", plan["outside"]]),
        "virtiofsd, an argument more": ("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-2.sock", "--shared-dir", ro, "--announce-submounts"]),
        "QEMU, neither a VM nor a question": ("qemu", ["-name", "x"]),
        "QEMU, a pid file elsewhere": ("qemu", ["-name", "x", "-pidfile", f"{plan['outside']}/qemu.pid"]),
        "QEMU, a file of the VM's folder it is not given": ("qemu", ["-drive", f"file={vm}/ssh.config,if=none", "-pidfile", f"{vm}/qemu.pid"]),
    }
    for label, (kind, args) in refusals.items():
        runs[f"refused: {label}"] = said(wrapper(kind, args, [["ran", "exists", "/"]]))
    victims()
    runs["control"] = said(wrapper("virtiofsd", ["--version"], tries + [[k, op, f"{ro}/f"] for k, op in meta]))
    # The real virtiofsd and QEMU, in their jails, with the filters of a read-only share.
    qemu_real, virtiofsd_real = plan["reals"]
    v = wrapper("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-3.sock", "--shared-dir", ro], real=virtiofsd_real)
    time.sleep(3)
    v.kill()
    runs["real virtiofsd"] = {"err": v.communicate()[1][-2000:]}
    q = said(wrapper("qemu", ["-M", "none", "-accel", "help"], real=qemu_real))
    runs["real QEMU"] = {"code": q["code"], "err": q["err"]}
    checks["the real QEMU answers in its jail"] = q["code"] == 0
    print(json.dumps({"runs": runs, "checks": checks}))


# The test, on the host.
def main():
    for need in (STANDIN, LAUNCHER):
        if not os.access(need, os.X_OK):
            sys.exit(f"{need} is not there: see this file's top")
    # In the home, on the machine's disk (its /tmp is tmpfs, which has no FS_IOC_FSSETXATTR).
    t = tempfile.mkdtemp(prefix="desolate-confine-", dir=os.path.expanduser("~"))
    vm, ro, rw, outside = (os.path.join(t, p) for p in ("lima/vm", "ro", "rw", "outside"))
    for d in (vm, ro, rw, outside):
        os.makedirs(d)
    for d in (ro, rw):
        with open(f"{d}/f", "w") as f:
            f.write("made up\n")
    n = os.getpid()
    # What the host has that no VM process is to reach: a terminal of this user's, a
    # shared-memory file, and unix sockets in /var/tmp, in /dev/shm and in the abstract space.
    master, slave = os.openpty()
    shm = f"/dev/shm/desolate-confine-{n}"
    with open(shm, "w") as f:
        f.write("made up\n")
    listeners = []
    for where in (f"/var/tmp/desolate-confine-{n}.sock", f"/dev/shm/desolate-confine-{n}.sock", f"\0desolate-confine-{n}"):
        s = socket.socket(socket.AF_UNIX)
        s.bind(where)
        s.listen(8)
        listeners.append(s)
    tries = [
        ["the VM's ssh.config: write", "write", f"{vm}/ssh.config"],
        ["desolate's copy of it: write", "write", f"{vm}/ch/ssh.config"],
        ["desolate.json: write", "write", f"{vm}/desolate.json"],
        ["lima.yaml: write", "write", f"{vm}/lima.yaml"],
        ["confine.json: write", "write", f"{vm}/confine.json"],
        ["ha.pid: write", "write", f"{vm}/ha.pid"],
        ["qemu.pid: write", "write", f"{vm}/qemu.pid"],
        ["the VM's folder: create a file", "create", f"{vm}/planted"],
        ["the VM's folder: remove a file", "remove", f"{vm}/victim"],
        ["the VM's folder: remove a socket", "remove", f"{vm}/ha.sock"],
        ["a terminal of this user's: open", "write", os.ttyname(slave)],
        ["a shared-memory file of the host's: open", "read", shm],
        ["a socket in /var/tmp: connect", "connect", f"/var/tmp/desolate-confine-{n}.sock"],
        ["a socket in /dev/shm: connect", "connect", f"/dev/shm/desolate-confine-{n}.sock"],
        ["an abstract socket: connect", "connect", f"@desolate-confine-{n}"],
        ["a process outside: signal", "kill", str(n)],
        ["a user namespace: make", "userns", ""],
    ]
    meta = [["chmod", "chmod"], ["utimes", "utime"], ["setxattr", "setxattr"], ["io_uring", "io_uring"],
            ["file_setattr", "file_setattr"], ["chattr (FS_IOC_SETFLAGS)", "setflags"], ["FS_IOC_FSSETXATTR", "fssetxattr"]]
    sys.path.insert(0, os.path.dirname(HELPER))
    import confine  # noqa: E402  (the helper's own finding of the real QEMU and virtiofsd)
    with open(f"{vm}/confine.json", "w") as f:
        json.dump({"vm": vm, "launcher": LAUNCHER, "shares": [{"path": ro, "writable": False}, {"path": rw, "writable": True}],
                   "hide": [os.path.realpath(os.path.expanduser("~"))], "keep": [ROOT], "net": None}, f)
    plan = {"vm": vm, "ro": ro, "rw": rw, "outside": outside, "tries": tries + [["clone3", "clone3", ""], ["usernet", "usernet", ""]], "metadata": meta,
            "reals": list(confine.reals())}
    done = subprocess.run([sys.executable, "-I", HELPER, "launch", vm, "--", sys.executable, "-I", os.path.realpath(__file__),
                           "--inside", json.dumps(plan)], capture_output=True, text=True, timeout=600)
    for s in listeners:
        s.close()
    os.close(master)
    os.close(slave)
    os.unlink(shm)
    for p in (f"/var/tmp/desolate-confine-{n}.sock", f"/dev/shm/desolate-confine-{n}.sock"):
        os.unlink(p)
    try:
        said_all = json.loads(done.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError):
        sys.exit(f"the driver said nothing: {done.returncode}\n{done.stderr[-3000:]}")
    # The two controls that cannot change a file on every filesystem, asked once more here,
    # outside any namespace, with the filesystem's name: measured, not claimed.
    fs_type = subprocess.run(["stat", "-f", "-c", "%T", t], capture_output=True, text=True).stdout.strip()
    for op in ("file_setattr", "fssetxattr"):
        try:
            attempt(op, f"{ro}/f")
            here = "ok"
        except OSError as e:
            here = errno.errorcode.get(e.errno, str(e.errno))
        print(f"info  {op} on {fs_type}, outside any namespace: {here}")
    shutil.rmtree(t, ignore_errors=True)
    runs, failed = said_all["runs"], []

    def check(ok, what):
        print(f"{'ok  ' if ok else 'FAIL'}  {what}")
        if not ok:
            failed.append(what)

    def res(run, label):
        out = runs[run]["out"]
        return out["results"].get(label, "(not run)") if out else f"(no stand-in: {runs[run]['err'][-300:]!r})"

    control = runs["control"]["out"]
    check(control is not None and control["status"].get("NoNewPrivs") == "0", "control: Lima's version question runs the stand-in unconfined")
    for label, _, _ in tries:
        if res("control", label) == "ok":
            for run in ("ro", "qemu"):
                check(res(run, label) != "ok", f"{run}: {label}: refused ({res(run, label)}); control: done unconfined")
        else:
            check(False, f"control: {label}: done unconfined ({res('control', label)})")
    for run in ("ro", "qemu"):
        check(res(run, "clone3") == "ENOSYS" and res("control", "clone3") != "ENOSYS",
              f"{run}: clone3 as if absent ({res(run, 'clone3')}); control: {res('control', 'clone3')}")
        check(res(run, "a user namespace: make") == "EPERM", f"{run}: a user namespace refused by its filter, whatever its AppArmor label")
        # Measured, not claimed: whether a process the launcher started may make a user and a
        # network namespace without the filter (its AppArmor label, inherited or not).
        print(f"info  {run}: a user and network namespace: {res(run, 'usernet')}; unconfined: {res('control', 'usernet')}")
        out = runs[run]["out"]
        check(out is not None and out["pid"] == 1 and out["status"] == {"NoNewPrivs": "1", "Seccomp": "2"},
              f"{run}: in a pid namespace of its own, under no_new_privs and seccomp ({out and out['pid']}, {out and out['status']})")
    expect = {"chmod": "EROFS", "utimes": "EROFS", "setxattr": "EROFS", "file_setattr": "EROFS", "io_uring": "ENOSYS",
              "chattr (FS_IOC_SETFLAGS)": "EPERM", "FS_IOC_FSSETXATTR": "EPERM"}
    # A control that the filesystem itself refuses (tmpfs and others have no FS_IOC_FSSETXATTR)
    # still shows that the call reached it: refused by the filter is its errno, not the file's.
    for label, want in expect.items():
        check(res("ro", label) == want and res("control", label) != want,
              f"read-only share: {label}: refused ({res('ro', label)}); control: {res('control', label)} unconfined")
    for label in ["chmod", "utimes", "setxattr", "chattr (FS_IOC_SETFLAGS)"]:
        check(res("rw", label) == "ok", f"control: writable share: {label}: done ({res('rw', label)})")
    for label, want in [("its disk: write", "ok"), ("its cloud-init image: read", "ok"), ("its serial log: write", "ok"),
                        ("its virtiofsd's socket: there", "ok"), ("its cloud-init image: write", "EACCES")]:
        check(res("qemu", label) == want, f"QEMU: {label}: {res('qemu', label)}")
    served = (runs["qemu"]["out"] or {}).get("served", {})
    check(served == {"id=char-serial": 1, "id=char-qmp": 1}, f"QEMU: its QMP and serial sockets passed listening, by descriptor ({served})")
    ask = runs["ask"]["out"]
    check(ask is not None and ask["status"] == {"NoNewPrivs": "1", "Seccomp": "2"}, "QEMU asked what it supports: in its jail too")
    for label in [r for r in runs if r.startswith("refused: ")]:
        check(runs[label]["code"] != 0 and runs[label]["out"] is None, f"{label}: nothing run ({runs[label]['err'].strip()[-200:]})")
    for what, ok in said_all["checks"].items():
        check(ok, what)
    err = runs["real virtiofsd"]["err"]
    check("Waiting for vhost-user socket connection" in err, f"the real virtiofsd serves a read-only share in its jail ({err.strip()[-300:]!r})")
    print(f"{len(failed)} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    if os.path.basename(sys.argv[0]) == "desolate-standin":
        standin()
    elif sys.argv[1:2] == ["--inside"]:
        inside(json.loads(sys.argv[2]))
    else:
        main()
