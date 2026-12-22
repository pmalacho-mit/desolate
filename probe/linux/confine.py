#!/usr/bin/env python3
"""Landlock, seccomp and share-descriptor helper for the Linux host-confinement probe.

Measures whether a process on a Linux host can be held, from outside a VM, to:
  - exactly the shares a VM is given, each with its access (Landlock filesystem rules,
    attached to the descriptor of each share opened without following any link);
  - a few TCP ports (Landlock network rules, ABI 4 and later);
  - TCP sockets only (a seccomp filter on socket()).

Modes:
  confine.py abi                              print the Landlock ABI (0: none)
  confine.py run [rules] -- cmd ...           run cmd under the rules given
  confine.py qemu REAL args...                stand between Lima and QEMU
  confine.py virtiofsd REAL args...           stand between Lima and virtiofsd
  confine.py as INSTDIR qemu|virtiofsd -- cmd run cmd under the rules that VM's process gets
  confine.py tfo HOST PORT                    open a TCP connection with sendto(MSG_FASTOPEN)

Rules for `run`: --rx P, --ro P, --rw P (paths), --connect PORT, --bind PORT,
--net (handle TCP even with no port allowed), --seccomp, --scope (ABI 6 scopes).

The wrappers read probe-confine.json in the VM's Lima directory; with none they change
nothing and exec the real program.
"""
import ctypes
import json
import os
import platform
import socket
import struct
import sys
import time

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
libc.prctl.restype = ctypes.c_int

ARCH = platform.machine()
# Landlock's and openat2's numbers are the same on x86_64 and aarch64 (the shared table).
SYS_CREATE, SYS_ADD, SYS_RESTRICT = 444, 445, 446
SYS_SOCKET = {"x86_64": 41, "aarch64": 198}[ARCH]
SYS_IO_URING_SETUP = 425
AUDIT_ARCH = {"x86_64": 0xC000003E, "aarch64": 0xC00000B7}[ARCH]

FS = dict(
    EXECUTE=1 << 0, WRITE_FILE=1 << 1, READ_FILE=1 << 2, READ_DIR=1 << 3,
    REMOVE_DIR=1 << 4, REMOVE_FILE=1 << 5, MAKE_CHAR=1 << 6, MAKE_DIR=1 << 7,
    MAKE_REG=1 << 8, MAKE_SOCK=1 << 9, MAKE_FIFO=1 << 10, MAKE_BLOCK=1 << 11,
    MAKE_SYM=1 << 12, REFER=1 << 13, TRUNCATE=1 << 14, IOCTL_DEV=1 << 15,
)
FILE_ONLY = FS["EXECUTE"] | FS["WRITE_FILE"] | FS["READ_FILE"] | FS["TRUNCATE"] | FS["IOCTL_DEV"]
RO = FS["READ_FILE"] | FS["READ_DIR"]
RX = RO | FS["EXECUTE"]
NET_BIND, NET_CONNECT = 1, 2
SCOPE_ABSTRACT_UNIX, SCOPE_SIGNAL = 1, 2


def log(msg):
    sys.stderr.write(f"confine: {msg}\n")
    sys.stderr.flush()


def syscall(nr, *args):
    r = libc.syscall(ctypes.c_long(nr), *args)
    if r < 0:
        e = ctypes.get_errno()
        raise OSError(e, f"syscall {nr}: {os.strerror(e)}")
    return r


def abi():
    r = libc.syscall(ctypes.c_long(SYS_CREATE), ctypes.c_void_p(None), ctypes.c_size_t(0), ctypes.c_uint32(1))
    return max(int(r), 0)


def fs_handled(v):
    bits = (1 << 13) - 1
    if v >= 2:
        bits |= FS["REFER"]
    if v >= 3:
        bits |= FS["TRUNCATE"]
    if v >= 5:
        bits |= FS["IOCTL_DEV"]
    return bits


class RulesetAttr(ctypes.Structure):
    _fields_ = [("fs", ctypes.c_uint64), ("net", ctypes.c_uint64), ("scoped", ctypes.c_uint64)]


class PathBeneath(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("allowed", ctypes.c_uint64), ("fd", ctypes.c_int32)]


class NetPort(ctypes.Structure):
    _fields_ = [("allowed", ctypes.c_uint64), ("port", ctypes.c_uint64)]


class Rules:
    """A Landlock ruleset being built: paths by descriptor, TCP ports, scopes."""

    def __init__(self, net=False, scope=False):
        self.abi = abi()
        if self.abi < 1:
            raise OSError(38, "Landlock is not available on this kernel")
        self.fs_all = fs_handled(self.abi)
        self.net = net and self.abi >= 4
        self.scope = scope and self.abi >= 6
        if net and not self.net:
            log(f"Landlock ABI {self.abi} has no network rules: TCP is not restricted")
        attr = RulesetAttr(self.fs_all, (NET_BIND | NET_CONNECT) if self.net else 0,
                           (SCOPE_ABSTRACT_UNIX | SCOPE_SIGNAL) if self.scope else 0)
        size = 8 if self.abi < 4 else (16 if self.abi < 6 else 24)
        self.fd = syscall(SYS_CREATE, ctypes.byref(attr), ctypes.c_size_t(size), ctypes.c_uint32(0))
        self.said = []

    def fd_rule(self, fd, access, label):
        access &= self.fs_all
        if not os.path.isdir(f"/proc/self/fd/{fd}"):
            access &= FILE_ONLY
        rule = PathBeneath(access, fd)
        syscall(SYS_ADD, ctypes.c_int(self.fd), ctypes.c_int(1), ctypes.byref(rule), ctypes.c_uint32(0))
        self.said.append(f"{label}={access:#x}")

    def path(self, p, access):
        try:
            fd = os.open(p, os.O_PATH | os.O_CLOEXEC)
        except FileNotFoundError:
            return
        try:
            self.fd_rule(fd, access, p)
        finally:
            os.close(fd)

    def port(self, port, access):
        if not self.net:
            return
        rule = NetPort(access, port)
        syscall(SYS_ADD, ctypes.c_int(self.fd), ctypes.c_int(2), ctypes.byref(rule), ctypes.c_uint32(0))
        self.said.append(f"tcp{port}={access}")

    def enforce(self):
        if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
            raise OSError(ctypes.get_errno(), "no_new_privs")
        syscall(SYS_RESTRICT, ctypes.c_int(self.fd), ctypes.c_uint32(0))
        os.close(self.fd)


def system_rules(r, dev_rw=True):
    """What a program needs to load and run: read and execute the system, read /proc and /sys."""
    for p in ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/opt", "/usr/local"]:
        r.path(p, RX)
    r.path("/proc", RO | FS["WRITE_FILE"])
    r.path("/sys", RO)
    if dev_rw:
        r.path("/dev", r.fs_all)
    else:
        r.path("/dev/null", RO | FS["WRITE_FILE"])
        r.path("/dev/urandom", RO)


# Syscalls that change a file's metadata, which Landlock (ABI 8) does not govern: chmod,
# chown, extended attributes, times. Refused for the virtiofsd of a read-only share.
METADATA = {
    "x86_64": [90, 91, 92, 93, 94, 132, 188, 189, 190, 197, 198, 199, 235, 260, 261, 268, 280, 452, 463, 466],
    "aarch64": [5, 6, 7, 14, 15, 16, 52, 53, 54, 55, 88, 452, 463, 466],
}[ARCH]


def seccomp_tcp_only():
    seccomp(sockets=True)


def seccomp(sockets=False, metadata=False):
    """sockets: socket() may make AF_UNIX, AF_NETLINK and TCP sockets, no UDP, raw, ICMP or
    packet sockets, and io_uring is refused (its socket operation is not seen by a filter).
    metadata: every syscall in METADATA fails with EROFS."""
    def ins(code, jt, jf, k):
        return (code, jt, jf, k)
    LD, JEQ, JGE, AND, RET = 0x20, 0x15, 0x35, 0x54, 0x06
    ALLOW, DENY, ROFS = 0x7FFF0000, 0x00050000 | 13, 0x00050000 | 30
    meta = [("", ins(JEQ, "rofs", 0, nr)) for nr in (METADATA if metadata else [])]
    prog = [
        ("ld", ins(LD, 0, 0, 4)),
        ("", ins(JEQ, "arch_ok", "deny", AUDIT_ARCH)),
        ("arch_ok", ins(LD, 0, 0, 0)),
        ("", ins(JGE, "deny", "nr_ok", 0x40000000)),  # x32 numbers on x86_64
        ("nr_ok", ins(JEQ, "deny" if sockets else "allow", "not_uring", SYS_IO_URING_SETUP)),
        ("not_uring", ins(JEQ, "sock" if sockets else "allow", "meta", SYS_SOCKET)),
        ("meta", ins(JEQ, "allow", 0, 0xFFFFFFFF)),
    ] + meta + [
        ("", ins(RET, 0, 0, ALLOW)),
        ("sock", ins(LD, 0, 0, 16)),  # args[0], low half: the family
        ("", ins(JEQ, "type", "not4", 2)),  # AF_INET
        ("not4", ins(JEQ, "type", "not6", 10)),  # AF_INET6
        ("not6", ins(JEQ, "deny", "allow", 17)),  # AF_PACKET
        ("type", ins(LD, 0, 0, 24)),  # args[1], low half: the type
        ("", ins(AND, 0, 0, 0xF)),
        ("", ins(JEQ, "allow", "deny", 1)),  # SOCK_STREAM
        ("allow", ins(RET, 0, 0, ALLOW)),
        ("deny", ins(RET, 0, 0, DENY)),
        ("rofs", ins(RET, 0, 0, ROFS)),
    ]
    labels = {name: i for i, (name, _) in enumerate(prog) if name}
    raw = b""
    for i, (_, (code, jt, jf, k)) in enumerate(prog):
        jt = labels[jt] - i - 1 if isinstance(jt, str) else jt
        jf = labels[jf] - i - 1 if isinstance(jf, str) else jf
        raw += struct.pack("<HBBI", code, jt, jf, k)
    buf = ctypes.create_string_buffer(raw, len(raw))

    class Fprog(ctypes.Structure):
        _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]

    fprog = Fprog(len(prog), ctypes.cast(buf, ctypes.c_void_p))
    if libc.prctl(38, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "no_new_privs")
    if libc.prctl(22, 2, ctypes.byref(fprog), 0, 0) != 0:  # PR_SET_SECCOMP, FILTER
        raise OSError(ctypes.get_errno(), "seccomp")


def open_dir_no_links(p):
    """A descriptor for directory p, opened one component at a time without following a
    link anywhere: a share swapped for a link is refused here, not followed."""
    if not os.path.isabs(p):
        raise OSError(22, f"not absolute: {p}")
    fd = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    for part in [c for c in p.split("/") if c]:
        if part in (".", ".."):
            os.close(fd)
            raise OSError(22, f"{p}: '.' or '..' in a share's path")
        try:
            nxt = os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
        except OSError as e:
            os.close(fd)
            raise OSError(e.errno, f"{p}: component {part!r} is not a directory reached without a link ({e.strerror})")
        os.close(fd)
        fd = nxt
    return fd


def load_cfg(inst):
    try:
        with open(os.path.join(inst, "probe-confine.json")) as f:
            return json.load(f)
    except FileNotFoundError:
        return None


def share_of(cfg, location):
    for s in cfg.get("shares", []):
        if s["path"] == location:
            return s
    return None


def wrapper_log(inst, name, msg):
    try:
        with open(os.path.join(inst, f"probe-{name}.log"), "a") as f:
            f.write(f"{time.time():.3f} {msg}\n")
    except OSError:
        pass
    log(f"{name}: {msg}")


def rules_for(cfg, inst, kind):
    """The ruleset a VM's QEMU or virtiofsd runs under (before its shares are added)."""
    net = bool(cfg.get("net")) and kind == "qemu"
    r = Rules(net=net, scope=bool(cfg.get("scope", True)))
    system_rules(r, dev_rw=(kind == "qemu"))
    r.path(inst, r.fs_all)
    if kind == "qemu":
        r.path(os.path.expanduser("~/.cache/lima"), RO)
        r.path("/tmp", r.fs_all)
        if net:
            for p in cfg["net"].get("connect", []):
                r.port(p, NET_CONNECT)
            for p in cfg["net"].get("bind", []):
                r.port(p, NET_BIND)
    return r


def exec_real(real, args):
    os.execv(real, [real] + args)


def qemu_wrapper(real, args):
    inst = None
    for i, a in enumerate(args):
        if a == "-pidfile" and i + 1 < len(args):
            inst = os.path.dirname(args[i + 1])
    cfg = load_cfg(inst) if inst else None
    if not cfg:
        exec_real(real, args)
    out, keep = [], []
    prev = ""
    shares = []
    for a in args:
        if prev == "-virtfs":
            opts = a.split(",")
            path = next((o[5:] for o in opts if o.startswith("path=")), None)
            share = share_of(cfg, path)
            if share is None:
                wrapper_log(inst, "qemu", f"REFUSED: share {path} is not one this VM is given")
                sys.exit(1)
            try:
                fd = open_dir_no_links(path)
            except OSError as e:
                wrapper_log(inst, "qemu", f"REFUSED: {e}")
                sys.exit(1)
            os.set_inheritable(fd, True)
            keep.append(fd)
            shares.append((fd, share))
            if cfg.get("fdpass", True):
                opts = [f"path=/proc/self/fd/{fd}" if o.startswith("path=") else o for o in opts]
            if not share.get("flag", True):
                opts = [o for o in opts if o != "readonly=on"]
            a = ",".join(opts)
        elif prev == "-netdev" and a.startswith("user,") and cfg.get("restrict"):
            rs = cfg["restrict"]
            a += ",restrict=on"
            if rs.get("guestfwd"):
                a += f",guestfwd=tcp:{rs['guestfwd']}-cmd:socat STDIO TCP:{rs['to']}"
        out.append(a)
        prev = a
    if cfg.get("landlock_files", True):
        r = rules_for(cfg, inst, "qemu")
        for fd, share in shares:
            r.fd_rule(fd, RO if share.get("landlock", "rw") == "ro" else r.fs_all, share["path"])
        if cfg.get("delay"):
            open(os.path.join(inst, "probe-ready-qemu"), "w").close()
            time.sleep(cfg["delay"])
        wrapper_log(inst, "qemu", f"landlock abi {r.abi}: {' '.join(r.said)}")
        r.enforce()
    elif cfg.get("net"):
        r = Rules(net=True, scope=False)
        r.path("/", r.fs_all)
        for p in cfg["net"].get("connect", []):
            r.port(p, NET_CONNECT)
        for p in cfg["net"].get("bind", []):
            r.port(p, NET_BIND)
        wrapper_log(inst, "qemu", f"landlock net only: {' '.join(r.said)}")
        r.enforce()
    if cfg.get("seccomp"):
        seccomp_tcp_only()
        wrapper_log(inst, "qemu", "seccomp: TCP-only sockets")
    wrapper_log(inst, "qemu", "exec " + " ".join(out))
    exec_real(real, out)


def virtiofsd_wrapper(real, args):
    sock = shared = None
    for i, a in enumerate(args):
        if a == "--socket-path" and i + 1 < len(args):
            sock = args[i + 1]
        if a == "--shared-dir" and i + 1 < len(args):
            shared = args[i + 1]
    inst = os.path.dirname(sock) if sock else None
    cfg = load_cfg(inst) if inst else None
    if not cfg or shared is None:
        exec_real(real, args)
    if cfg.get("passthrough"):
        # The control: nothing checked or confined, only the sandbox option Lima's start needs.
        out = list(args) + ([f"--sandbox={cfg['sandbox']}"] if cfg.get("sandbox") else [])
        wrapper_log(inst, "virtiofsd", "passthrough exec " + " ".join(out))
        exec_real(real, out)
    share = share_of(cfg, shared)
    if share is None:
        wrapper_log(inst, "virtiofsd", f"REFUSED: share {shared} is not one this VM is given")
        sys.exit(1)
    try:
        fd = open_dir_no_links(shared)
    except OSError as e:
        wrapper_log(inst, "virtiofsd", f"REFUSED: {e}")
        sys.exit(1)
    os.set_inheritable(fd, True)
    out = list(args)
    if cfg.get("fdpass", True):
        out[out.index("--shared-dir") + 1] = f"/proc/self/fd/{fd}"
    if share.get("binary") and os.path.exists(share["binary"]):
        real = share["binary"]
        # Newer virtiofsd prefers file handles, which reopens the mount point ("/") for
        # reading: refused by these rules. With descriptors (1.10's way) it needs only the share.
        out.append("--inode-file-handles=never")
    if share.get("flag"):
        import subprocess
        helptext = subprocess.run([real, "--help"], capture_output=True, text=True).stdout
        if "--readonly" in helptext:
            out.append("--readonly")
        else:
            wrapper_log(inst, "virtiofsd", "this virtiofsd has no --readonly option: not passed")
    if cfg.get("sandbox"):
        out.append(f"--sandbox={cfg['sandbox']}")
    if cfg.get("landlock_files", True):
        r = rules_for(cfg, inst, "virtiofsd")
        r.path(real, RX)  # a virtiofsd outside the system's folders (a newer one, built here)
        r.fd_rule(fd, RO if share.get("landlock", "rw") == "ro" else r.fs_all, shared)
        if cfg.get("delay"):
            open(os.path.join(inst, f"probe-ready-virtiofsd-{os.path.basename(shared)}"), "w").close()
            time.sleep(cfg["delay"])
        wrapper_log(inst, "virtiofsd", f"landlock abi {r.abi}: {' '.join(r.said)}")
        r.enforce()
    if share.get("seccomp_ro"):
        seccomp(metadata=True)
        wrapper_log(inst, "virtiofsd", "seccomp: metadata changes refused")
    wrapper_log(inst, "virtiofsd", "exec " + real + " " + " ".join(out))
    exec_real(real, out)


def as_process(inst, kind, cmd):
    """cmd under the rules VM `inst`'s QEMU or virtiofsd gets, without its shares."""
    cfg = load_cfg(inst) or {}
    r = rules_for(cfg, inst, kind)
    r.enforce()
    if cfg.get("seccomp") and kind == "qemu":
        seccomp_tcp_only()
    os.execvp(cmd[0], cmd)


def run(argv):
    i = argv.index("--")
    opts, cmd = argv[:i], argv[i + 1:]
    want = lambda flag: [opts[j + 1] for j, o in enumerate(opts) if o == flag]
    net = "--net" in opts or bool(want("--connect") or want("--bind"))
    r = Rules(net=net, scope="--scope" in opts)
    for p in want("--rx"):
        r.path(p, RX)
    for p in want("--ro"):
        r.path(p, RO)
    for p in want("--rw"):
        r.path(p, r.fs_all)
    for p in want("--connect"):
        r.port(int(p), NET_CONNECT)
    for p in want("--bind"):
        r.port(int(p), NET_BIND)
    r.enforce()
    if "--seccomp" in opts:
        seccomp_tcp_only()
    os.execvp(cmd[0], cmd)


def tfo(host, port):
    import signal
    signal.alarm(4)
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)  # blocking: sendto connects
    try:
        s.sendto(b"x", 0x20000000, (host, int(port)))  # MSG_FASTOPEN
        data = s.recv(64)
        print(f"connected {data.decode(errors='replace').strip()}")
    except OSError as e:
        print(f"refused {e.strerror or e}")
        sys.exit(1)


if __name__ == "__main__":
    mode, rest = sys.argv[1], sys.argv[2:]
    if mode == "abi":
        print(abi())
    elif mode == "run":
        run(rest)
    elif mode == "qemu":
        qemu_wrapper(rest[0], rest[1:])
    elif mode == "virtiofsd":
        virtiofsd_wrapper(rest[0], rest[1:])
    elif mode == "as":
        as_process(rest[0], rest[1], rest[rest.index("--") + 1:])
    elif mode == "bits":
        # Which access rights and scopes this kernel's Landlock accepts beyond those named here.
        v = abi()
        fs_more = []
        for b in range(16, 24):
            a = RulesetAttr(1 << b, 0, 0)
            r = libc.syscall(ctypes.c_long(SYS_CREATE), ctypes.byref(a), ctypes.c_size_t(24 if v >= 6 else 16), ctypes.c_uint32(0))
            if r >= 0:
                fs_more.append(b)
                os.close(r)
        sc_more = []
        for b in range(2, 8):
            a = RulesetAttr(0, 0, 1 << b)
            r = libc.syscall(ctypes.c_long(SYS_CREATE), ctypes.byref(a), ctypes.c_size_t(24), ctypes.c_uint32(0))
            if r >= 0:
                sc_more.append(b)
                os.close(r)
        print(f"abi {v}; filesystem right bits accepted beyond 15: {fs_more or 'none'}; scope bits beyond 1: {sc_more or 'none'}")
    elif mode == "seccomp-meta":
        seccomp(metadata=True)
        os.execvp(rest[0], rest)
    elif mode == "tfo":
        tfo(rest[0], rest[1])
    else:
        sys.exit(f"unknown mode {mode}")
