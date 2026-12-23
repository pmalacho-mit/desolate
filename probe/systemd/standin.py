#!/usr/bin/python3 -I
"""In a VM's place, inside its unit (or outside it, as the control: `standin.py -`): each try as
asked in /conf/tries.json, its outcome written to /out/answer.json. Every value is made up."""
import ctypes
import errno
import fcntl
import glob
import json
import mmap
import os
import signal
import socket
import ssl
import struct
import subprocess
import sys

X86 = os.uname().machine == "x86_64"
NR = {"add_key": 248, "request_key": 249, "keyctl": 250, "ptrace": 101, "bpf": 321, "perf": 298, "userfaultfd": 323,
      "mount": 165, "umount": 166, "pivot": 155, "chroot": 161, "open_by_handle_at": 304, "fsopen": 430, "open_tree": 428,
      "swapon": 167, "init_module": 175, "acct": 163, "quotactl": 179, "personality": 135, "setns": 308}
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


def sc(nr, *args):
    r = libc.syscall(ctypes.c_long(nr), *args)
    if r < 0:
        e = ctypes.get_errno()
        raise OSError(e, os.strerror(e))
    return r


def in_child(f):
    """f in a process of its own (it changes what this one is), its error brought back."""
    child = os.fork()
    if child == 0:
        try:
            f()
            os._exit(0)
        except OSError as e:
            os._exit(e.errno or 255)
        except BaseException:
            os._exit(255)
    st = os.waitpid(child, 0)[1]
    code = os.waitstatus_to_exitcode(st)
    if code < 0:
        raise OSError(f"killed by signal {-code}")
    if code:
        raise OSError(code, os.strerror(code))


def uring(sqe):
    """One request put through an io_uring of its own: its result."""
    params = ctypes.create_string_buffer(120)
    ring = sc(425, ctypes.c_uint(1), params)
    sq_n, cq_n = struct.unpack_from("II", params, 0)
    sq, cq = struct.unpack_from("8IQ", params, 40), struct.unpack_from("8IQ", params, 80)
    rw = mmap.PROT_READ | mmap.PROT_WRITE
    rings = mmap.mmap(ring, max(sq[6] + 4 * sq_n, cq[5] + 16 * cq_n), mmap.MAP_SHARED, rw, offset=0)
    sqes = mmap.mmap(ring, 64 * sq_n, mmap.MAP_SHARED, rw, offset=0x10000000)
    sqes[0:64] = sqe.ljust(64, b"\0")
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


def attempt(op, arg):
    a = str(arg)
    if op == "read":
        with open(a, "rb") as f:
            return f.read(64).decode(errors="replace").strip()
    if op == "list":
        return " ".join(sorted(os.listdir(a)))[:200]
    if op == "write":
        os.close(os.open(a, os.O_WRONLY | os.O_APPEND))
    elif op == "create":
        os.close(os.open(a, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
        os.unlink(a)
    elif op == "remove":
        os.unlink(a)
    elif op == "rename":
        os.rename(a, a + ".moved")
        os.rename(a + ".moved", a)
    elif op == "exists":
        os.stat(a)
    elif op == "chmod":
        os.chmod(a, os.stat(a).st_mode & 0o777 ^ 0o001)
    elif op == "suid":
        os.close(os.open(a + ".s", os.O_WRONLY | os.O_CREAT, 0o755))
        try:
            os.chmod(a + ".s", 0o4755)
        finally:
            os.unlink(a + ".s")
    elif op == "utime":
        os.utime(a, (1, 1))
    elif op == "setxattr":
        os.setxattr(a, "user.probe", b"x")
    elif op == "hardlink":
        os.link(a, "/vm/linked")
        os.unlink("/vm/linked")
    elif op == "setflags":
        fd = os.open(a, os.O_RDONLY)
        try:
            flags = bytearray(8)
            fcntl.ioctl(fd, 0x80086601, flags)
            fcntl.ioctl(fd, 0x40086602, struct.pack("q", struct.unpack("q", flags)[0] | 0x40))
        finally:
            os.close(fd)
    elif op == "flock":
        fd = os.open(a, os.O_RDONLY)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.close(fd)
    elif op == "unix":
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(4)
        s.connect("\0" + a[1:] if a.startswith("@") else a)
        s.close()
    elif op == "tcp":
        host, port = a.rsplit(" ", 1)
        with socket.create_connection((host, int(port)), 5) as s:
            s.settimeout(2)
            try:
                return s.recv(64).decode(errors="replace").strip()
            except OSError:
                return "connected"
    elif op == "tls":
        with socket.create_connection((a, 443), 8) as s:
            with ssl.create_default_context().wrap_socket(s, server_hostname=a) as t:
                return t.version()
    elif op == "http":
        with socket.create_connection((a, 80), 5) as s:
            s.sendall(b"GET / HTTP/1.0\r\nMetadata: true\r\n\r\n")
            return s.recv(128).split(b"\r\n")[0].decode(errors="replace")
    elif op == "udp":
        host, port = a.rsplit(" ", 1)
        s = socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(4)
        q = b"\x12\x34\x01\x00\x00\x01" + b"\0" * 6 + b"\x07example\x03com\0\0\x01\0\x01"
        s.sendto(q if port == "53" else b"p", (host, int(port)))
        d = s.recvfrom(512)[0]
        if port == "53" and struct.unpack(">H", d[6:8])[0] == 0:
            raise OSError(errno.ENODATA, "no answer")
        return f"{len(d)} bytes"
    elif op == "name":
        return socket.getaddrinfo(a, 443, socket.AF_INET, socket.SOCK_STREAM)[0][4][0]
    elif op == "own-loopback":
        with socket.create_server(("127.0.0.1", 0)) as srv, socket.create_connection(srv.getsockname(), 4):
            pass
    elif op == "sock":
        fam, kind, proto = (int(x) for x in a.split())
        s = socket.socket(fam, kind, proto)
        s.close()
    elif op == "vsock":
        s = socket.socket(40, socket.SOCK_STREAM)
        s.settimeout(2)
        try:
            s.connect((int(a), 9999))
        except (ConnectionResetError, TimeoutError):
            return "asked"
    elif op == "uring-sock":  # IORING_OP_SOCKET: a family's stream socket
        uring(struct.pack("<BBHiQQIIQ", 45, 0, 0, int(a), socket.SOCK_STREAM, 0, 0, 0, 1))
    elif op == "ia32-sock":  # int 0x80 socketcall, from 64-bit code: another ABI's numbers
        code = bytes.fromhex("53" "b867010000" "bb") + struct.pack("<I", int(a)) + bytes.fromhex("b901000000" "31d2" "cd80" "5b" "c3")
        m = mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC)
        m.write(code)
        f = ctypes.CFUNCTYPE(ctypes.c_int)(ctypes.addressof(ctypes.c_char.from_buffer(m)))

        def go():
            r = f()
            if r < 0:
                raise OSError(-r, os.strerror(-r))
        in_child(go)
    elif op == "kill":
        os.kill(int(a), 0)
    elif op == "ptrace":  # PTRACE_ATTACH, then detach
        def go():
            sc(NR["ptrace"], ctypes.c_long(16), ctypes.c_long(int(a)), None, None)
            os.waitpid(int(a), 0x40000000)
            sc(NR["ptrace"], ctypes.c_long(17), ctypes.c_long(int(a)), None, None)
        in_child(go)
    elif op == "unshare":
        in_child(lambda: os.unshare(int(a, 0)))
    elif op == "setns":
        def go():
            fd = os.open(a, os.O_RDONLY)
            sc(NR["setns"], ctypes.c_int(fd), ctypes.c_int(0))
        in_child(go)
    elif op == "key":
        sc(NR["add_key"], b"user", b"probe", b"x", ctypes.c_size_t(1), ctypes.c_int(int(a)))
    elif op == "keyctl":
        sc(NR["keyctl"], ctypes.c_int(0), ctypes.c_int(-3), ctypes.c_int(0))
    elif op == "request_key":
        sc(NR["request_key"], b"dns_resolver", b"probe.invalid", None, ctypes.c_int(0))
    elif op == "io_uring":
        sc(425, ctypes.c_uint(4), ctypes.create_string_buffer(120))
    elif op == "bpf":
        sc(NR["bpf"], ctypes.c_int(0), struct.pack("5I", 1, 4, 4, 1, 0), ctypes.c_uint(20))
    elif op == "perf":
        attr = bytearray(128)
        struct.pack_into("IIQ", attr, 0, 1, 128, 1)
        sc(NR["perf"], bytes(attr), ctypes.c_int(0), ctypes.c_int(-1), ctypes.c_int(-1), ctypes.c_ulong(0))
    elif op == "userfaultfd":
        sc(NR["userfaultfd"], ctypes.c_int(1))
    elif op == "mount":  # a bind of the first onto the second
        src, dst = a.split()
        in_child(lambda: sc(NR["mount"], src.encode(), dst.encode(), None, ctypes.c_ulong(4096), None))
    elif op == "remount":  # a mount of this unit's, made writable
        in_child(lambda: sc(NR["mount"], None, a.encode(), None, ctypes.c_ulong(4096 | 32), None))
    elif op == "umount":
        in_child(lambda: sc(NR["umount"], a.encode(), ctypes.c_int(2)))
    elif op == "chroot":
        in_child(lambda: sc(NR["chroot"], a.encode()))
    elif op == "mknod":
        os.mknod(a, 0o600 | 0o020000, os.makedev(1, 1))
        os.unlink(a)
    elif op == "setuid":
        in_child(lambda: os.setuid(int(a)))
    elif op == "exec":
        p = subprocess.run(a.split(), capture_output=True, text=True, timeout=12, stdin=subprocess.DEVNULL)
        if p.returncode:
            raise OSError(errno.EPERM, (p.stdout + p.stderr)[-150:])
        return p.stdout.strip()[:150]
    elif op == "shm":
        fd = os.open(f"/dev/shm/{a}", os.O_RDONLY)
        os.close(fd)
    elif op == "sysvshm":  # a segment of the host's, by its key
        r = libc.shmget(int(a), 0, 0)
        if r < 0:
            raise OSError(ctypes.get_errno(), "shmget")
    elif op == "cgroup":  # this process moved to another cgroup
        with open(a, "w") as f:
            f.write(str(os.getpid()))
    else:
        raise ValueError(op)
    return ""


def about():
    def text(p):
        try:
            with open(p) as f:
                return f.read()
        except OSError as e:
            return f"({e.strerror})"

    def names(p):
        try:
            return sorted(os.listdir(p))
        except OSError as e:
            return [f"({e.strerror})"]

    fds = {}
    for fd in names("/proc/self/fd"):
        try:
            fds[fd] = os.readlink(f"/proc/self/fd/{fd}")
        except OSError:
            pass
    return {"uid": os.getuid(), "gid": os.getgid(), "groups": os.getgroups(), "pid": os.getpid(), "fds": fds, "env": sorted(os.environ),
            "status": [x for x in text("/proc/self/status").splitlines() if x.split(":")[0] in ("NoNewPrivs", "Seccomp", "CapPrm", "CapBnd", "CapEff", "CapInh", "CapAmb")],
            "mounts": [x.split(" - ")[0].split()[3:6] + x.split(" - ")[1].split()[:1] for x in text("/proc/self/mountinfo").splitlines()],
            "pids": [p for p in names("/proc") if p.isdigit()], "root": names("/"), "dev": names("/dev"), "run": names("/run"), "etc": names("/etc"),
            "net": names("/sys/class/net"), "cgroup": text("/proc/self/cgroup").strip(), "apparmor": text("/proc/self/attr/current").strip("\0\n")}


def main():
    alone = sys.argv[1:] == ["-"]
    asked = json.loads(sys.stdin.read() if alone else open("/conf/tries.json").read())
    results = {}

    def late(*_):
        raise TimeoutError("this try took 15 s")

    signal.signal(signal.SIGALRM, late)
    for label, op, arg in asked["tries"]:
        signal.alarm(15)
        try:
            results[label] = "ok " + str(attempt(op, arg) or "")
        except OSError as e:
            results[label] = errno.errorcode.get(e.errno, str(e.errno)) if e.errno else f"error {e}"[:80]
        except Exception as e:  # a try that could not be made is not one that was refused
            results[label] = f"NOTRUN {e!r}"[:120]
        signal.alarm(0)
    said = json.dumps({"results": results, "about": about()})
    if alone:
        print(said)
        return
    with open("/out/answer.part", "w") as f:
        f.write(said + "\n")
    os.rename("/out/answer.part", "/out/answer.json")
    if asked.get("wait") == "stubborn":  # ignores a stop, and leaves others behind that do too
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(sig, signal.SIG_IGN)
        for _ in range(3):
            if os.fork() == 0:
                os.setsid()
                if os.fork() == 0:
                    os.setsid()
                while True:
                    signal.pause()
    while asked.get("wait"):
        signal.pause()


if __name__ == "__main__":
    main()
