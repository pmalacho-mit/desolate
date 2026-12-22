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
KEYS = {"x86_64": (248, 249, 250), "aarch64": (217, 218, 219)}[os.uname().machine]  # add_key request_key keyctl
LAUNCHER = "/usr/local/libexec/desolate-ns"
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__)))))
HELPER = os.path.join(ROOT, "release/host/vm/confine.py")


# The stand-in: each try as asked (the first line of its input: a jail is given no environment),
# its outcome printed as one JSON line.
def attempt(op, arg):
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long

    def sc(nr, *args):
        r = libc.syscall(ctypes.c_long(nr), *args)
        if r < 0:
            e = ctypes.get_errno()
            raise OSError(e, os.strerror(e))
        return r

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
    elif op == "connect":  # blocking: a timeout would ask an ioctl (FIONBIO) a filter refuses
        s = socket.socket(socket.AF_UNIX)
        s.connect("\0" + arg[1:] if arg.startswith("@") else arg)
        s.close()
    elif op == "vsock":  # to a CID: a stream socket, connected to a port nothing listens on
        s = socket.socket(40, socket.SOCK_STREAM)
        s.settimeout(2)
        try:
            s.connect((int(arg), 9999))
        finally:
            s.close()
    elif op == "uring_vsock":  # io_uring's own request for a socket (IORING_OP_SOCKET), of the vsock family
        import mmap
        params = ctypes.create_string_buffer(120)
        ring = sc(425, ctypes.c_uint(1), params)
        sq_n, cq_n = struct.unpack_from("II", params, 0)
        sq, cq = struct.unpack_from("8IQ", params, 40), struct.unpack_from("8IQ", params, 80)
        rw = mmap.PROT_READ | mmap.PROT_WRITE
        rings = mmap.mmap(ring, max(sq[6] + 4 * sq_n, cq[5] + 16 * cq_n), mmap.MAP_SHARED, rw, offset=0)
        sqes = mmap.mmap(ring, 64 * sq_n, mmap.MAP_SHARED, rw, offset=0x10000000)
        sqes[0:64] = struct.pack("<BBHiQQIIQ", 45, 0, 0, 40, socket.SOCK_STREAM, 0, 0, 0, 1).ljust(64, b"\0")
        tail = struct.unpack_from("I", rings, sq[1])[0]
        struct.pack_into("I", rings, sq[6] + 4 * (tail & struct.unpack_from("I", rings, sq[2])[0]), 0)
        struct.pack_into("I", rings, sq[1], tail + 1)
        sc(426, ctypes.c_int(ring), ctypes.c_uint(1), ctypes.c_uint(1), ctypes.c_uint(1), None, ctypes.c_size_t(0))
        head = struct.unpack_from("I", rings, cq[0])[0]
        res = struct.unpack_from("<Qi", rings, cq[5] + 16 * (head & struct.unpack_from("I", rings, cq[2])[0]))[1]
        os.close(ring)
        if res < 0:
            raise OSError(-res, os.strerror(-res))
        os.close(res)
    elif op in ("mptcp-bind", "sctp-bind", "udp-bind"):
        kind, proto = {"mptcp-bind": (socket.SOCK_STREAM, 262), "sctp-bind": (socket.SOCK_STREAM, 132), "udp-bind": (socket.SOCK_DGRAM, 17)}[op]
        s = socket.socket(socket.AF_INET, kind, proto)
        try:
            s.bind(("127.0.0.1", int(arg)))
        finally:
            s.close()
    elif op == "add_key":  # a key of the user type, in this process's keyring
        sc(KEYS[0], b"user", b"desolate-test", b"x", ctypes.c_size_t(1), ctypes.c_int(-2))
    elif op == "request_key":  # with no callout: nothing is asked of the host
        sc(KEYS[1], b"dns_resolver", b"desolate-test.invalid", None, ctypes.c_int(0))
    elif op == "keyctl":  # the session keyring's id
        sc(KEYS[2], ctypes.c_int(0), ctypes.c_int(-3), ctypes.c_int(0))
    elif op in ("tcp-connect", "tcp-bind"):
        s = socket.socket()
        try:
            (s.connect if op == "tcp-connect" else s.bind)(("127.0.0.1", int(arg)))
        finally:
            s.close()
    elif op in ("flock", "lease", "posix", "ofd"):
        fd = os.open(arg, os.O_RDONLY)
        try:
            if op == "flock":
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            elif op == "posix":  # F_SETLK, a read lock
                fcntl.lockf(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            elif op == "ofd":  # F_OFD_SETLK, a read lock
                fcntl.fcntl(fd, 37, struct.pack("hhxxxxqqixxxx", fcntl.F_RDLCK, 0, 0, 0, 0))
            else:  # F_SETLEASE, a read lease, then given back
                fcntl.fcntl(fd, 1024, fcntl.F_RDLCK)
                fcntl.fcntl(fd, 1024, fcntl.F_UNLCK)
        finally:
            os.close(fd)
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


def given_env():
    """The variables this process was started with (not os.environ: Python sets LC_CTYPE for
    itself in a C locale)."""
    with open("/proc/self/environ", "rb") as f:
        return sorted(v.split(b"=", 1)[0].decode() for v in f.read().split(b"\0") if v)


def standin():
    asked = json.loads(sys.stdin.readline() or "{}")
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
        text = f.read()
    status = dict(re.findall(r"^(NoNewPrivs|Seccomp):\s*(\d+)$", text, re.M))
    caps = dict(re.findall(r"^(Cap\w+):\s*([0-9a-f]+)$", text, re.M))
    print(json.dumps({"argv": sys.argv[1:], "pid": os.getpid(), "status": status, "caps": caps, "net": os.readlink("/proc/self/ns/net"),
                      "results": results, "served": served, "env": given_env()}), flush=True)
    if asked.get("wait"):
        sys.stdin.read()
    while asked.get("linger"):  # a virtiofsd that ignores its hang-up and its input's end
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.pause()


# The driver: inside a VM's namespaces, the wrappers run as Lima runs them.
def wrapper(kind, args, tries=(), wait=False, real=STANDIN, linger=False):
    """As Lima's host agent runs it, with a variable of its own besides what it was given."""
    p = subprocess.Popen([sys.executable, "-I", HELPER, kind, real] + args, env=dict(os.environ, DESOLATE_TEST_AGENT="made-up"),
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        p.stdin.write(json.dumps({"tries": list(tries), "wait": wait, "linger": linger}) + "\n")
        p.stdin.flush()
    except BrokenPipeError:  # refused before it read
        pass
    if not (wait or linger):
        p.stdin.close()
        p.stdin = None
    return p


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


def virtiofsd_found(env):
    """The virtiofsd Lima 2.3.0 would run (pkg/driver/qemu/qemu.go, FindVirtiofsd): the first
    vhost-user file of type fs, in $HOME/.local/share/qemu/vhost-user, then beside QEMU's
    folder, then /usr/share/qemu/vhost-user, whose binary answers --version."""
    arch = os.uname().machine
    qemu = shutil.which(env.get(f"QEMU_SYSTEM_{arch.upper()}") or f"qemu-system-{arch}") or "/usr/bin/x"
    usr = os.path.dirname(os.path.dirname(qemu))
    dirs = [os.path.join(env["HOME"], ".local/share/qemu/vhost-user"), os.path.join(usr, "share/qemu/vhost-user")]
    dirs += ["/usr/share/qemu/vhost-user"] if usr != "/usr" else []
    for d in dirs:
        try:
            names = sorted(n for n in os.listdir(d) if n.endswith(".json"))
        except OSError:
            continue
        for n in names:
            with open(os.path.join(d, n)) as f:
                said = json.load(f)
            if said.get("type") == "fs" and subprocess.run([said["binary"], "--version"], capture_output=True, env=env).returncode == 0:
                return said["binary"]
    return None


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
    tries, meta, every = plan["tries"], plan["metadata"], plan["every"]
    locks = [[k, op, f"{ro}/f"] for k, op in plan["locks"]]
    # What Lima is given here to find QEMU and virtiofsd by (the driver runs where Lima would).
    env = dict(os.environ)
    runs["env"] = env
    runs["virtiofsd found"] = virtiofsd_found(env)
    runs["/usr/share/qemu/vhost-user"] = sorted(os.listdir("/usr/share/qemu/vhost-user"))
    runs["own net"] = os.readlink("/proc/self/ns/net")
    victims()
    before = look(f"{ro}/f")
    # The read-only share named as Lima has it, through a link: opened where it really is.
    runs["ro"] = said(wrapper("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-0.sock", "--shared-dir", plan["ro_location"]],
                              tries + every + plan["host_net"] + locks + [[k, op, f"{ro}/f"] for k, op in meta]))
    checks["the read-only share's file is unchanged on the host"] = look(f"{ro}/f") == before
    victims()
    runs["rw"] = said(wrapper("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-1.sock", "--shared-dir", rw],
                              every + plan["host_net"] + [[k, op, f"{rw}/f"] for k, op in meta + plan["locks"]]))
    # QEMU as Lima 2.3.0 starts a VM's (pkg/driver/qemu/qemu.go), with its files in this folder.
    vm_args = [
        "-drive", f"file={vm}/disk,if=none,discard=on,id=boot-disk",
        "-drive", f"id=cdrom0,if=none,format=raw,readonly=on,file={vm}/cidata.iso",
        "-chardev", f"socket,id=char-serial,path={vm}/serial.sock,server=on,wait=off,logfile={vm}/serial.log",
        "-chardev", f"socket,id=char-virtiofs-0,path={vm}/virtiofsd-0.sock",
        "-chardev", f"socket,id=char-qmp,path={vm}/qmp.sock,server=on,wait=off",
        "-qmp", "chardev:char-qmp", "-name", "lima-test", "-pidfile", f"{vm}/qemu.pid",
        "-netdev", f"user,id=net0,net=192.168.5.0/24,dhcpstart=192.168.5.15,hostfwd=tcp:127.0.0.1:{plan['ssh']}-:22",
    ]
    own = [["its disk: write", "write", f"{vm}/disk"], ["its cloud-init image: read", "read", f"{vm}/cidata.iso"],
           ["its cloud-init image: write", "write", f"{vm}/cidata.iso"], ["its serial log: write", "write", f"{vm}/serial.log"],
           ["its virtiofsd's socket: there", "exists", f"{vm}/virtiofsd-0.sock"]]
    for name in ["serial.sock", "serial.log", "qmp.sock"]:
        if os.path.lexists(f"{vm}/{name}"):
            os.unlink(f"{vm}/{name}")
    victims()
    p = wrapper("qemu", list(vm_args), tries + every + own + plan["qemu_net"], wait=True)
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
        "QEMU, its ssh port forwarded from every address": ("qemu", [a.replace("tcp:127.0.0.1:", "tcp::") for a in vm_args]),
        "virtiofsd, its share by a path Lima does not name it by": ("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-2.sock", "--shared-dir", ro]),
        "qemu-img, a file of the VM's folder but its disk": ("qemu-img", ["info", "--output=json", "--force-share", f"{vm}/ssh.config"]),
        "qemu-img, neither of Lima's two questions": ("qemu-img", ["check", f"{vm}/disk"]),
    }
    for label, (kind, args) in refusals.items():
        for name in ["serial.sock", "serial.log", "qmp.sock"]:  # (else a refusal could be its bind's)
            if os.path.lexists(f"{vm}/{name}"):
                os.unlink(f"{vm}/{name}")
        runs[f"refused: {label}"] = said(wrapper(kind, args, [["ran", "exists", "/"]]))
    victims()
    runs["control"] = said(wrapper("virtiofsd", ["--version"], tries + every + plan["host_net"] + plan["qemu_net"] + locks + [[k, op, f"{ro}/f"] for k, op in meta]))
    runs["img"] = said(wrapper("qemu-img", ["info", "--output=json", "--force-share", f"{vm}/disk"], every))
    # The real virtiofsd and QEMU, in their jails, with the filters of a read-only share.
    qemu_real, virtiofsd_real, _ = plan["reals"]
    v = wrapper("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-3.sock", "--shared-dir", plan["ro_location"]], real=virtiofsd_real)
    time.sleep(3)
    v.kill()
    runs["real virtiofsd"] = {"err": v.communicate()[1][-2000:]}
    q = said(wrapper("qemu", ["-M", "none", "-accel", "help"], real=qemu_real))
    runs["real QEMU"] = {"code": q["code"], "err": q["err"]}
    checks["the real QEMU answers in its jail"] = q["code"] == 0
    # Lima's namespace: what it may write of what it is given back (the cache, as the base's) and
    # what it may only read (a home folder kept, as Lima's keys and the release are).
    runs["namespace"] = {}
    for label, op, arg in plan["namespace"]:
        try:
            attempt(op, arg)
            runs["namespace"][label] = "ok"
        except OSError as e:
            runs["namespace"][label] = errno.errorcode.get(e.errno, str(e.errno))
    # qemu-img as Lima runs it (by $PATH), on a disk whose header QEMU could have written.
    img = plan["reals"][2]

    def qemu_img(args, real=False):
        r = subprocess.run(([img] if real else ["qemu-img"]) + args, capture_output=True, text=True, env=env)
        return {"code": r.returncode, "out": r.stdout, "err": r.stderr[-500:]}

    def stat(p):
        st = os.stat(p)
        return [st.st_size, st.st_mtime_ns]

    disk, canary, other, other_data = f"{vm}/disk", f"{vm}/canary-data", f"{vm}/control-disk", f"{vm}/control-data"
    runs["qemu-img"] = {"create": qemu_img(["create", "-f", "qcow2", disk, "1M"], real=True)}
    runs["qemu-img"]["resize"] = qemu_img(["resize", "-f", "qcow2", disk, "2097152"])
    info = qemu_img(["info", "--output=json", "--force-share", disk])
    runs["qemu-img"]["info"] = info
    checks["qemu-img resizes a VM's disk in its jail"] = info["code"] == 0 and json.loads(info["out"] or "{}").get("virtual-size") == 2097152
    for d, data in [(disk, canary), (other, other_data)]:
        runs["qemu-img"][f"plant {d}"] = qemu_img(["create", "-f", "qcow2", "-o", f"data_file={data},data_file_raw=on", d, "1M"], real=True)
    before, before_other = stat(canary), stat(other_data)
    runs["qemu-img"]["planted"] = qemu_img(["resize", "-f", "qcow2", disk, "2097152"])
    runs["qemu-img"]["control"] = qemu_img(["resize", "-f", "qcow2", other, "2097152"], real=True)
    checks["a disk's header naming a data file: the file is unchanged by Lima's resize"] = stat(canary) == before
    runs["qemu-img"]["canary"], runs["qemu-img"]["control data"] = [before, stat(canary)], [before_other, stat(other_data)]
    checks["control: the same resize, unconfined, changed the file the header names"] = stat(other_data) != before_other
    # A virtiofsd that ignores its hang-up, under a host agent's stand-in that is then killed.
    up_r, up_w = os.pipe()
    agent = os.fork()
    if agent == 0:
        v = wrapper("virtiofsd", ["--socket-path", f"{vm}/virtiofsd-4.sock", "--shared-dir", rw], linger=True)
        os.write(up_w, v.stdout.readline()[:1].encode() or b"-")
        signal.pause()
        os._exit(0)
    os.read(up_r, 1)
    jail = [os.pidfd_open(int(k)) for k in descendants(agent)]
    runs["lingering"] = len(jail)
    ended, _, _ = select.select(jail, [], [], 2)
    checks["control: a virtiofsd that ignores its hang-up is still there while its host agent is (2 s)"] = len(jail) >= 3 and not ended
    os.kill(agent, signal.SIGKILL)
    os.waitpid(agent, 0)
    until = time.monotonic() + 5
    while jail and time.monotonic() < until:
        ended, _, _ = select.select(jail, [], [], until - time.monotonic())
        jail = [fd for fd in jail if fd not in ended]
    checks["a virtiofsd's jail ends within 5 s of its host agent (SIGKILL)"] = not jail
    for fd in jail:
        signal.pidfd_send_signal(fd, signal.SIGKILL)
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
    os.symlink(ro, f"{t}/ro-link")
    # Where Lima would look for a virtiofsd first, $HOME's: a vhost-user file naming the
    # stand-in there, in a home that the VM's namespace keeps (as a person's own setting of
    # HOME could make it). And the other variables a person might set, at the same.
    fake_home = os.path.join(t, "home")
    planted = os.path.join(fake_home, ".local/share/qemu/vhost-user")
    os.makedirs(planted)
    with open(f"{planted}/10-planted.json", "w") as f:
        json.dump({"type": "fs", "binary": STANDIN}, f)
    arch = os.uname().machine
    steer = {"HOME": fake_home, "XDG_CONFIG_HOME": fake_home, "XDG_DATA_HOME": fake_home, "XDG_DATA_DIRS": fake_home,
             f"QEMU_SYSTEM_{arch.upper()}": f"/usr/bin/qemu-system-{arch}", "QEMU_AUDIO_DRV": "none", "TMPDIR": fake_home,
             "DESOLATE_TEST_CANARY": "made-up"}  # and one of desolate's own, as a person's token would be
    # What Lima's namespace gives back to read only (as Lima's keys and the release) and to
    # write (as its configuration's folder, with the keys in it read-only).
    cache = os.path.join(t, "cache")
    os.makedirs(cache)
    for p in (f"{fake_home}/kept", f"{cache}/kept"):
        with open(p, "w") as f:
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
    # And a TCP listener on its loopback, as the daemon's forwards to other VMs are; and two
    # free ports, the VM's ssh port and another.
    tcp = socket.create_server(("127.0.0.1", 0))
    listeners.append(tcp)
    free = []
    for _ in range(2):
        with socket.create_server(("127.0.0.1", 0)) as f:
            free.append(f.getsockname()[1])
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
    tries += [["vsock to the host (CID 2): connect", "vsock", "2"], ["vsock to the loopback (CID 1): connect", "vsock", "1"],
              ["a key: add", "add_key", ""], ["a key: request", "request_key", ""], ["the session keyring: look up", "keyctl", ""]]
    refusals = {"vsock to the host (CID 2): connect": "EAFNOSUPPORT", "vsock to the loopback (CID 1): connect": "EAFNOSUPPORT",
                "a key: add": "EPERM", "a key: request": "EPERM", "the session keyring: look up": "EPERM"}
    host_net = [["a TCP listener on the host's loopback: connect", "tcp-connect", str(tcp.getsockname()[1])]]
    qemu_net = [["its ssh port: bind", "tcp-bind", str(free[0])], ["another loopback port: bind", "tcp-bind", str(free[1])],
                ["MPTCP: bind", "mptcp-bind", str(free[1])], ["SCTP: bind", "sctp-bind", str(free[1])], ["UDP: bind", "udp-bind", str(free[1])]]
    every = [["io_uring: a vsock socket (IORING_OP_SOCKET)", "uring_vsock", ""]]
    sys.path.insert(0, os.path.dirname(HELPER))
    import confine  # noqa: E402  (the helper's own finding of the real QEMU and virtiofsd)
    with open(f"{vm}/confine.json", "w") as f:
        json.dump({"vm": vm, "launcher": LAUNCHER, "shares": [{"location": f"{t}/ro-link", "path": ro, "writable": False},
                                                              {"location": rw, "path": rw, "writable": True}],
                   "hide": [os.path.realpath(os.path.expanduser("~"))], "keep": [ROOT, fake_home, f"{cache}/kept"], "write": [cache],
                   "env": {"HOME": fake_home, "LIMA_HOME": os.path.dirname(vm), "XDG_CACHE_HOME": t}, "net": None}, f)
    plan = {"vm": vm, "ro": ro, "rw": rw, "ro_location": f"{t}/ro-link", "outside": outside, "ssh": free[0],
            "tries": tries + [["clone3", "clone3", ""], ["usernet", "usernet", ""]], "metadata": meta,
            "locks": [["flock", "flock"], ["a lease (F_SETLEASE)", "lease"], ["a POSIX lock (F_SETLK)", "posix"], ["an OFD lock (F_OFD_SETLK)", "ofd"]],
            "host_net": host_net, "qemu_net": qemu_net, "every": every, "reals": list(confine.reals()),
            "namespace": [["a folder kept to read: write", "write", f"{fake_home}/kept"], ["a file kept to read, in a folder to write: write", "write", f"{cache}/kept"],
                          ["a folder to write: create", "create", f"{cache}/new"]]}
    # The controls outside: the same writes, and the stand-in given the same environment.
    outside = {}
    for label, op, arg in plan["namespace"]:
        try:
            attempt(op, arg + ("-outside" if op == "create" else ""))
            outside[label] = "ok"
        except OSError as e:
            outside[label] = errno.errorcode.get(e.errno, str(e.errno))
    plain = subprocess.run([STANDIN], input="{}\n", capture_output=True, text=True, env={**os.environ, **steer})
    plain_env = json.loads(plain.stdout.splitlines()[0])["env"] if plain.stdout else []
    found_outside = virtiofsd_found({**os.environ, **steer})
    done = subprocess.run([sys.executable, "-I", HELPER, "launch", vm, "--", sys.executable, "-I", os.path.realpath(__file__),
                           "--inside", json.dumps(plan)], capture_output=True, text=True, timeout=600, env={**os.environ, **steer})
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
        if label in refusals:  # refused by the filter: its errno, which the control's is not
            want = refusals[label]
            for run in ("ro", "qemu"):
                check(res(run, label) == want and res("control", label) != want,
                      f"{run}: {label}: refused ({res(run, label)}); control: {res('control', label)} unconfined")
        elif res("control", label) == "ok":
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
    # Lima's environment in the namespace, and the virtiofsd it finds there, beside what the
    # same variables lead it to outside.
    own = {"HOME": os.path.join(t, "home"), "LIMA_HOME": os.path.dirname(vm), "XDG_CACHE_HOME": t,
           f"QEMU_SYSTEM_{arch.upper()}": f"/run/desolate/bin/qemu-system-{arch}", "PATH": f"/run/desolate/bin:{os.environ['PATH']}",
           "LC_CTYPE": "C.UTF-8"}
    check(runs["env"] == own, f"Lima's environment is exactly the namespace's own: no TMPDIR, XDG_, QEMU_ or desolate's ({runs['env']})")
    check("DESOLATE_TEST_CANARY" in plain_env, f"control: the stand-in run as it is sees the variable desolate was given ({plain_env})")
    for run in ("ro", "rw", "qemu", "img"):
        out = runs[run]["out"] or {}
        check(out.get("env") == [], f"{run}: given no environment at all ({out.get('env')})")
    check("DESOLATE_TEST_AGENT" in ((runs["control"]["out"] or {}).get("env") or []), "control: the host agent's variable reaches what it runs unconfined")
    label = every[0][0]
    for run in ("ro", "rw", "qemu", "img"):
        check(res(run, label) == "ENOSYS" and res("control", label) == "ok", f"{run}: {label}: as if absent ({res(run, label)}); control: {res('control', label)} unconfined")
    img = runs["img"]["out"] or {}
    check(img.get("pid") == 1 and img.get("status") == {"NoNewPrivs": "1", "Seccomp": "2"} and img.get("net") not in (None, runs["own net"]),
          f"img: qemu-img in a jail of its own, with no network ({img.get('pid')}, {img.get('status')})")
    for label, want in [("a folder kept to read: write", "EROFS"), ("a file kept to read, in a folder to write: write", "EROFS"), ("a folder to write: create", "ok")]:
        check(runs["namespace"][label] == want and outside[label] == "ok", f"Lima's namespace: {label}: {runs['namespace'][label]}; control: {outside[label]} outside")
    print(f"info  qemu-img: {json.dumps(runs['qemu-img'])}")
    check(runs["virtiofsd found"] == "/run/desolate/bin/virtiofsd" and found_outside == STANDIN,
          f"the virtiofsd Lima finds is the wrapper ({runs['virtiofsd found']}); control: the vhost-user file in $HOME names {found_outside}")
    check(runs["/usr/share/qemu/vhost-user"] == [] and os.listdir("/usr/share/qemu/vhost-user") != [],
          f"/usr/share/qemu/vhost-user is empty there ({runs['/usr/share/qemu/vhost-user']}); control: not outside")
    for run in ("ro", "rw"):
        out = runs[run]["out"] or {}
        check(out.get("net") not in (None, runs["own net"]), f"{run}: in a network namespace of its own ({out.get('net')})")
        label = host_net[0][0]
        check(res(run, label) == "EACCES" and res("control", label) == "ok",
              f"{run}: {label}: refused by Landlock ({res(run, label)}); control: {res('control', label)}")
    check((runs["qemu"]["out"] or {}).get("net") == runs["own net"], "control: QEMU is in its VM's network")
    print(f"info  qemu, with egress: {host_net[0][0]}: {res('qemu', host_net[0][0])} (any port: slirp makes the guest's connections)")
    for label, want in [(qemu_net[0][0], "ok"), (qemu_net[1][0], "EACCES"), (qemu_net[2][0], "EPROTONOSUPPORT")]:
        check(res("qemu", label) == want and res("control", label) == "ok",
              f"qemu: {label}: {res('qemu', label)}; control: {res('control', label)}")
    # SCTP: the kernel may have no module for it, so the control may be refused too, by another errno.
    label = qemu_net[3][0]
    check(res("qemu", label) == "EPROTONOSUPPORT", f"qemu: {label}: {res('qemu', label)}; control: {res('control', label)}")
    print(f"info  qemu, with egress: {qemu_net[4][0]}: {res('qemu', qemu_net[4][0])}; control: {res('control', qemu_net[4][0])} (slirp binds one for each guest flow)")
    for label in [k for k, _ in plan["locks"]]:
        check(res("ro", label) == "EPERM" and res("control", label) == "ok" and res("rw", label) == "ok",
              f"read-only share: {label}: refused ({res('ro', label)}); control: {res('control', label)} unconfined, {res('rw', label)} on the writable share")
    for run in ("ro", "qemu"):
        caps = (runs[run]["out"] or {}).get("caps", {})
        check(len(caps) == 5 and set(caps.values()) == {"0" * 16}, f"{run}: no capability left, inheritable or other ({caps})")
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
