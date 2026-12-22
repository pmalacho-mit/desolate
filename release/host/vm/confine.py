#!/usr/bin/env python3
"""How a Linux host holds a desolate VM's host processes, from outside the VM (host/vm/linux.ts;
docs/v3/decisions.md, "Linux: the VM's host processes under Landlock, seccomp and namespaces").
Python, because Landlock and seccomp are system calls node does not make; the standard
library only.

  confine.py check                    what doctor asks: the Landlock ABI (0: none), the QEMU and
                                      the virtiofsd it would wrap
  confine.py launch <vm> -- cmd...    start cmd (limactl start) for the VM whose Lima folder is
                                      <vm>, under the rules desolate wrote there (confine.json)
  confine.py qemu REAL args...        what Lima runs as QEMU
  confine.py virtiofsd REAL args...   what Lima runs as a share's virtiofsd
  confine.py wait <vm>                until each of a destroyed VM's jails has ended

`launch` goes through the namespace launcher (a root-owned copy of util-linux's unshare that
Ubuntu's AppArmor lets make user namespaces: the one admin step) into a user and a mount
namespace, and for a VM with no egress a network namespace too. In them `enter` empties /run,
/tmp, the person's home and desolate's, puts back only what Lima needs for this VM, and leaves
Lima a QEMU and a virtiofsd that are these wrappers; `run` is the same, without capabilities.

Lima's own processes (limactl, its host agent) are trusted; QEMU and each virtiofsd are not:
a guest that escapes lands in one of them. Each runs in a jail of its own (`hold`): its own
user, mount and pid namespaces, a root made of only what it needs, Landlock, seccomp, and no
capabilities. A wrapper runs nothing it does not recognise as Lima's, and nothing unconfined
but Lima asking its version.
"""
import ctypes
import glob
import json
import os
import platform
import re
import select
import shlex
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
ARCH = platform.machine()
HERE = os.path.abspath(__file__)
RUN = "/run/desolate"
JAIL = f"{RUN}/jail"
# Landlock's and these numbers are the same on x86_64 and aarch64 (the shared table); the
# others differ.
SYS_CREATE, SYS_ADD, SYS_RESTRICT = 444, 445, 446
CLONE3, IO_URING, FILE_SETATTR = 435, (425, 426, 427), 469
NR = {
    "x86_64": {"ioctl": 16, "clone": 56, "unshare": 272, "pivot_root": 155},
    "aarch64": {"ioctl": 29, "clone": 220, "unshare": 97, "pivot_root": 41},
}[ARCH]
AUDIT_ARCH = {"x86_64": 0xC000003E, "aarch64": 0xC00000B7}[ARCH]
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR, TRUNCATE, IOCTL_DEV = 1, 2, 4, 8, 1 << 14, 1 << 15
FILE_ONLY = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV
RO = READ_FILE | READ_DIR
RX = RO | EXECUTE
RW = RO | WRITE_FILE | TRUNCATE
EPERM, ENOTTY, EROFS, ENOSYS = 1, 25, 30, 38
MS_NOSUID, MS_NODEV, MS_NOEXEC, MS_BIND, MS_REC, MS_PRIVATE = 2, 4, 8, 0x1000, 0x4000, 0x40000
# Syscalls that change a file's metadata, which Landlock (ABI 8) does not govern: chmod, chown,
# extended attributes, times, and file_setattr (Linux 6.17: the inode flags). Measured: with
# Landlock alone a guest's chmod, utimes and xattr on a read-only share reached the host; with
# these refused (EROFS) the share was unchanged.
METADATA = {
    "x86_64": [90, 91, 92, 93, 94, 132, 188, 189, 190, 197, 198, 199, 235, 260, 261, 268, 280, 452, 463, 466],
    "aarch64": [5, 6, 7, 14, 15, 16, 52, 53, 54, 55, 88, 452, 463, 466],
}[ARCH] + [FILE_SETATTR]
# The ioctl requests a read-only share's virtiofsd may make, neither of which changes a file:
# measured (strace, on GitHub's machines), Ubuntu's virtiofsd 1.10 made TCGETS and FIOCLEX
# starting in its jail, and its own seccomp list (1.15's src/seccomp.rs) allows no ioctl at
# all once it serves. Every other request (chattr's FS_IOC_SETFLAGS, FS_IOC_FSSETXATTR,
# fs-verity...) is refused.
IOCTLS = [0x5401, 0x5451]  # TCGETS FIOCLEX
# What Lima 2.3.0 asks of QEMU besides a VM (pkg/driver/qemu/qemu.go, inspectFeatures).
QEMU_ASKS = [["-M", "none", "-accel", "help"], ["-M", "none", "-netdev", "help"], ["-machine", "help"]]


def fail(msg):
    sys.stderr.write(f"desolate confine: {msg}\n")
    sys.exit(1)


def syscall(nr, *args):
    r = libc.syscall(ctypes.c_long(nr), *args)
    if r < 0:
        e = ctypes.get_errno()
        raise OSError(e, f"syscall {nr}: {os.strerror(e)}")
    return r


def abi():
    r = libc.syscall(ctypes.c_long(SYS_CREATE), None, ctypes.c_size_t(0), ctypes.c_uint32(1))
    return max(int(r), 0)


class Rules:
    """A Landlock ruleset: each path by descriptor; signals and abstract unix sockets scoped to
    the process's own domain, which needs ABI 6 (Linux 6.12)."""

    def __init__(self):
        self.abi = abi()
        if self.abi < 6:
            fail(f"Landlock ABI {self.abi}: 6 or newer is needed (desolate doctor)")
        self.all = (1 << 16) - 1
        attr = struct.pack("QQQ", self.all, 0, 3)
        self.fd = syscall(SYS_CREATE, ctypes.c_char_p(attr), ctypes.c_size_t(24), ctypes.c_uint32(0))

    def fd_rule(self, fd, access):
        access &= self.all
        if not os.path.isdir(f"/proc/self/fd/{fd}"):
            access &= FILE_ONLY
        rule = struct.pack("=Qi", access, fd)
        syscall(SYS_ADD, ctypes.c_int(self.fd), ctypes.c_int(1), ctypes.c_char_p(rule), ctypes.c_uint32(0))

    def path(self, p, access):
        try:
            fd = os.open(p, os.O_PATH | os.O_CLOEXEC)
        except FileNotFoundError:
            return
        self.fd_rule(fd, access)
        os.close(fd)

    def enforce(self):
        if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
            fail("no_new_privs was refused")
        syscall(SYS_RESTRICT, ctypes.c_int(self.fd), ctypes.c_uint32(0))


def seccomp(errors, ioctls=None):
    """Each call in `errors` fails with its errno. unshare and clone fail (EPERM) when asked for
    a user namespace, which would give back every capability; clone3, whose flags BPF cannot
    read, fails as if absent (ENOSYS), so libc falls back to clone. With `ioctls`, every ioctl
    request but those fails (EPERM). x32's numbers and any other architecture's calls are
    refused outright (they would name the same calls by other numbers)."""
    LD, JEQ, JGE, JSET, RET = 0x20, 0x15, 0x35, 0x45, 0x06
    ALLOW, ERRNO = 0x7FFF0000, 0x00050000
    p = [(LD, 0, 0, 4), (JEQ, 1, 0, AUDIT_ARCH), (RET, 0, 0, ERRNO | EPERM)]
    p += [(LD, 0, 0, 0), (JGE, 0, 1, 0x40000000), (RET, 0, 0, ERRNO | EPERM)]
    for nr, e in {**errors, CLONE3: ENOSYS}.items():
        p += [(JEQ, 0, 1, nr), (RET, 0, 0, ERRNO | e)]
    for nr in (NR["unshare"], NR["clone"]):  # flags: the first argument's low half
        p += [(JEQ, 0, 4, nr), (LD, 0, 0, 16), (JSET, 0, 1, 0x10000000), (RET, 0, 0, ERRNO | EPERM), (RET, 0, 0, ALLOW)]
    if ioctls is not None:  # the request: the second argument's low half
        n = len(ioctls)
        p += [(JEQ, 0, n + 2, NR["ioctl"]), (LD, 0, 0, 24)]
        p += [(JEQ, n - i, 0, req) for i, req in enumerate(ioctls)]
        p += [(RET, 0, 0, ERRNO | EPERM), (RET, 0, 0, ALLOW)]
    p += [(RET, 0, 0, ALLOW)]
    raw = b"".join(struct.pack("<HBBI", *ins) for ins in p)
    buf = ctypes.create_string_buffer(raw, len(raw))
    fprog = struct.pack("HxxxxxxP", len(p), ctypes.addressof(buf))
    if libc.prctl(38, 1, 0, 0, 0) != 0 or libc.prctl(22, 2, ctypes.c_char_p(fprog), 0, 0) != 0:
        fail("the seccomp filter was refused")


def open_dir_no_links(p):
    """A descriptor for directory p, opened one component at a time without following a link
    anywhere: a share swapped for a link is refused here, not followed."""
    fd = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    for part in [c for c in p.split("/") if c]:
        try:
            if part in (".", ".."):
                raise OSError(22, "'.' or '..' in its path")
            nxt = os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
        except OSError as e:
            fail(f"refused the share {p}: {part!r} is not a directory reached without a link ({e.strerror})")
        os.close(fd)
        fd = nxt
    return fd


def reals():
    """The system's QEMU for this machine, and the virtiofsd its vhost-user files name."""
    for f in sorted(glob.glob("/usr/share/qemu/vhost-user/*.json")):
        with open(f) as fh:
            said = json.load(fh)
        if said.get("type") == "fs":
            return shutil.which(f"qemu-system-{ARCH}"), said.get("binary")
    return shutil.which(f"qemu-system-{ARCH}"), None


def load(folder):
    with open(os.path.join(folder, "confine.json")) as f:
        return json.load(f)


def launch(vm, cmd):
    cfg = load(vm)
    ns = [cfg["launcher"], "--user", "--map-current-user", "--mount", "--keep-caps"]
    if cfg["net"]:
        # The VM's ssh port on the host's loopback, made here, before the network namespace:
        # the bridge inside holds it, and carries each connection to QEMU's forward there.
        s = socket.socket()
        # The bridge closes its side first when the VM goes, so the port's connections then
        # wait in TIME_WAIT; without this the next start found the port taken for a minute.
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", cfg["net"]["ssh"]))
        except OSError as e:
            fail(f"its ssh port 127.0.0.1:{cfg['net']['ssh']} is taken ({e.strerror})")
        s.listen(64)
        s.set_inheritable(True)
        os.environ["DESOLATE_SSH_FD"] = str(s.fileno())
        ns.append("--net")
    os.execv(ns[0], ns + ["--", sys.executable, "-I", HERE, "enter", vm, "--"] + cmd)


def mount(source, target, fstype, flags, data=None):
    if libc.mount(source and source.encode(), target.encode(), fstype and fstype.encode(), ctypes.c_ulong(flags),
                  data and data.encode()) != 0:
        fail(f"mount {target}: {os.strerror(ctypes.get_errno())}")


def enter(vm, cmd):
    """In the new namespaces, with their capabilities: hide, put back, write the wrappers."""
    cfg = load(vm)
    held = {s["path"]: open_dir_no_links(s["path"]) for s in cfg["shares"]}
    for p in [vm] + cfg["keep"]:
        if os.path.isdir(p):
            held.setdefault(p, os.open(p, os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC))
    roots = sorted({"/run", "/tmp", *cfg["hide"]}, key=len)
    roots = [r for r in roots if not any(r.startswith(o + "/") for o in roots)]
    for r in roots:
        mount("tmpfs", r, "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755")
    for p in sorted(held, key=len):
        if any(p.startswith(r + "/") for r in roots):
            os.makedirs(p, exist_ok=True)
            mount(f"/proc/self/fd/{held[p]}", p, None, MS_BIND | MS_REC)
    # Lima finds virtiofsd by the vhost-user files beside QEMU's folder (after the home's,
    # now empty), and QEMU by $QEMU_SYSTEM_<ARCH>: both are these wrappers.
    os.makedirs(f"{RUN}/bin")
    os.makedirs(f"{RUN}/share/qemu/vhost-user")
    os.makedirs(JAIL)
    with open(f"{RUN}/confine.json", "w") as f:
        json.dump(cfg, f)
    qemu_real, virtiofsd_real = reals()
    for kind, name, real in [("qemu", f"qemu-system-{ARCH}", qemu_real), ("virtiofsd", "virtiofsd", virtiofsd_real)]:
        if not real:
            fail(f"no {kind} was found (desolate doctor)")
        with open(f"{RUN}/bin/{name}", "w") as f:
            f.write(f'#!/bin/sh\nexec {shlex.join([sys.executable, "-I", HERE, kind, real])} "$@"\n')
        os.chmod(f"{RUN}/bin/{name}", 0o755)
    with open(f"{RUN}/share/qemu/vhost-user/50-desolate.json", "w") as f:
        json.dump({"type": "fs", "binary": f"{RUN}/bin/virtiofsd"}, f)
    if cfg["net"]:
        # Loopback up (SIOCSIFFLAGS: IFF_UP | IFF_LOOPBACK | IFF_RUNNING): the namespace's only link.
        import fcntl
        fcntl.ioctl(socket.socket(socket.AF_INET, socket.SOCK_DGRAM), 0x8914, struct.pack("16sH22x", b"lo", 0x49))
    env = {k: v for k, v in os.environ.items() if k not in ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS")}
    env[f"QEMU_SYSTEM_{ARCH.upper()}"] = f"{RUN}/bin/qemu-system-{ARCH}"
    drop = ["setpriv", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--"]
    os.execvpe(drop[0], drop + [sys.executable, "-I", HERE, "run", "--"] + cmd, env)


def carry(a, b):
    """Bytes from a to b until a ends, then b's writing end closed."""
    try:
        while data := a.recv(65536):
            b.sendall(data)
        b.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def serve(listener, connect):
    def accepted(client):
        try:
            upstream = connect()
        except OSError:
            return client.close()
        back = threading.Thread(target=carry, args=(upstream, client), daemon=True)
        back.start()
        carry(client, upstream)
        back.join()
        client.close()
        upstream.close()

    def loop():
        while True:
            client, _ = listener.accept()
            threading.Thread(target=accepted, args=(client,), daemon=True).start()

    threading.Thread(target=loop, daemon=True).start()


def run(cmd):
    """Without capabilities: Lima's start, and for a VM with no egress the bridge across its
    network namespace (the ssh port from the host; the link to desolate's socket), which ends
    when the VM's host agent does."""
    cfg = load(RUN)
    net = cfg["net"]
    if not net:
        os.execvp(cmd[0], cmd)
    sshd = socket.socket(fileno=int(os.environ.pop("DESOLATE_SSH_FD")))
    told, tell = os.pipe()
    if os.fork() == 0:
        os.close(tell)
        os.setsid()
        null = os.open("/dev/null", os.O_RDWR)
        for fd in (0, 1, 2):
            os.dup2(null, fd)
        serve(sshd, lambda: socket.create_connection(("127.0.0.1", net["ssh"])))
        if net["socket"]:
            link = socket.create_server(("127.0.0.1", net["link"]))

            def to_socket():
                s = socket.socket(socket.AF_UNIX)
                s.connect(net["socket"])
                return s

            serve(link, to_socket)
        with open(os.path.join(cfg["vm"], "bridge.pid"), "w") as f:
            f.write(f"{os.getpid()}\n")
        agent = os.read(told, 32)
        if agent.strip():
            select.select([os.pidfd_open(int(agent))], [], [])
        os._exit(0)
    os.close(told)
    sshd.close()
    code = subprocess.call(cmd)
    if code == 0:
        with open(os.path.join(cfg["vm"], "ha.pid")) as f:
            os.write(tell, f.read().strip().encode())
    sys.exit(code)


def jail(kind, vm, plan, cmd):
    """cmd in a jail of its own (`hold`): a user, mount and pid namespace made by the launcher,
    whose child ends when the launcher does (--kill-child), and with it everything in the jail."""
    launcher = load(RUN)["launcher"]
    ns = [launcher, "--user", "--map-current-user", "--mount", "--pid", "--fork", "--kill-child", "--keep-caps"]
    os.execv(launcher, ns + ["--", sys.executable, "-I", HERE, "hold", kind, vm, json.dumps(plan), "--"] + cmd)


def hold(kind, vm, plan, cmd):
    """In the jail, as its pid 1, with the capabilities of its own user namespace: a new root
    holding only what `kind` needs, then no capabilities, Landlock, seccomp, and cmd.

    Both: /usr and /etc to read and run, /sys to read, a /proc of the jail's own processes,
    /dev with null, zero, random and urandom, a private /dev/pts, and the files `plan` names
    (bound from where they are). QEMU also: /dev/kvm, a private /dev/shm (its memory, shared
    with virtiofsd by descriptor), and the host's resolver file for a VM with egress.
    A share's virtiofsd also: its share, bound from the descriptor its wrapper opened. No host
    unix socket is in the jail, and there is nothing else to reach one by."""
    cfg = load(RUN)
    mount(None, "/", None, MS_REC | MS_PRIVATE)
    mount("tmpfs", JAIL, "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755")

    def put(src, dst):
        at = JAIL + dst
        os.makedirs(os.path.dirname(at), exist_ok=True)
        if os.path.isdir(src):
            os.makedirs(at, exist_ok=True)
        else:
            open(at, "a").close()
        mount(src, at, None, MS_BIND | MS_REC)

    def fresh(fstype, dst, flags, data):
        os.makedirs(JAIL + dst, exist_ok=True)
        mount(fstype, JAIL + dst, fstype, flags, data)

    for p in ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/usr", "/etc", "/sys"]:
        if os.path.islink(p):  # Ubuntu's merged /usr: /bin is usr/bin
            os.symlink(os.readlink(p), JAIL + p)
        elif os.path.isdir(p):
            put(p, p)
    fresh("tmpfs", "/dev", MS_NOSUID | MS_NOEXEC, "mode=0755")
    nodes = ["null", "zero", "random", "urandom"] + (["kvm"] if kind == "qemu" else [])
    for node in nodes:
        if os.path.exists(f"/dev/{node}"):
            put(f"/dev/{node}", f"/dev/{node}")
    fresh("devpts", "/dev/pts", MS_NOSUID | MS_NOEXEC, "newinstance,ptmxmode=0666,mode=0620")
    os.symlink("pts/ptmx", f"{JAIL}/dev/ptmx")
    fresh("proc", "/proc", MS_NOSUID | MS_NODEV | MS_NOEXEC, None)
    if kind == "qemu":
        fresh("tmpfs", "/dev/shm", MS_NOSUID | MS_NODEV, "mode=1777")
        resolv = os.path.realpath("/etc/resolv.conf")
        if not cfg["net"] and not resolv.startswith("/etc/") and os.path.isfile(resolv):
            put(resolv, resolv)
    for path, _ in plan["files"]:
        put(path, path)
    share = plan.get("share")
    if share:  # a mount of another namespace's cannot be bound: opened again here, and checked
        put(f"/proc/self/fd/{same(share)}", share[1])
    os.makedirs(JAIL + plan["cwd"], exist_ok=True)
    os.chdir(JAIL)
    syscall(NR["pivot_root"], ctypes.c_char_p(b"."), ctypes.c_char_p(b"."))
    if libc.umount2(b".", 2) != 0:  # MNT_DETACH: the host's root is gone from the jail
        fail(f"umount of the old root: {os.strerror(ctypes.get_errno())}")
    os.chdir(plan["cwd"])
    if share:  # and once more in the jail's root, at the number virtiofsd is told
        os.dup2(same(share), share[0])

    if libc.prctl(47, 4, 0, 0, 0) != 0:  # PR_CAP_AMBIENT_CLEAR_ALL: none survives the exec
        fail("the ambient capabilities could not be cleared")
    for cap in range(64):
        libc.prctl(24, cap, 0, 0, 0)  # PR_CAPBSET_DROP (EINVAL past the last one)
    r = Rules()
    r.path("/usr", RX)
    r.path("/etc", RO)
    r.path("/sys", RO)
    r.path("/proc", RO | WRITE_FILE)
    for node in ["null", "zero"]:
        r.path(f"/dev/{node}", RW)
    for node in ["random", "urandom"]:
        r.path(f"/dev/{node}", READ_FILE)
    r.path("/dev/pts", RW | IOCTL_DEV)
    if kind == "qemu":
        r.path("/dev/kvm", READ_FILE | WRITE_FILE | IOCTL_DEV)
        r.path("/dev/shm", r.all)
        r.path("/run/systemd/resolve", RO)
    if plan["cwd"] != "/":
        r.path(plan["cwd"], RO)
    for path, how in plan["files"]:
        if how != "socket":  # connected to, which Landlock does not govern
            r.path(path, RW if how == "rw" else READ_FILE)
    if share:
        r.fd_rule(share[0], r.all if share[2] else RO)
    r.enforce()
    if share and not share[2]:
        seccomp({**{nr: EROFS for nr in METADATA}, **{nr: ENOSYS for nr in IO_URING}}, IOCTLS)
    else:
        seccomp({})
    os.execv(cmd[0], cmd)


def same(share):
    """The share opened again without links where this process is, refused unless it is the
    very folder its wrapper opened (share[0]): nothing swapped in between."""
    fd = open_dir_no_links(share[1])
    if (os.fstat(fd).st_dev, os.fstat(fd).st_ino) != (os.fstat(share[0]).st_dev, os.fstat(share[0]).st_ino):
        fail(f"refused the share {share[1]}: it changed after it was opened")
    return fd


def qemu(real, args):
    """Lima's QEMU, for a VM or asked what it supports: run in its jail, given of the VM's
    folder only its disk (to write), its cloud-init image (to read), its serial logs (to
    write), and the virtiofsd sockets it connects to. The sockets QEMU serves (QMP, the
    serial consoles) are made here, where Lima looks for them, and passed to it by
    descriptor; the pid file Lima reads is written here, naming this process, which is the
    one Lima holds and kills, and whose end ends the jail. Anything else is refused."""
    if args == ["--version"]:
        os.execv(real, [real] + args)
    vm = load(RUN)["vm"]
    if args in QEMU_ASKS or (args[:3] == ["-cpu", "help", "-machine"] and len(args) == 4 and re.fullmatch(r"[a-z0-9._-]+", args[3])):
        jail("qemu", vm, {"files": [], "cwd": "/"}, [real] + args)
    pid_file = f"{vm}/qemu.pid"
    if "," in vm or args.count("-pidfile") != 1 or args[args.index("-pidfile") + 1] != pid_file:
        fail(f"refused to run QEMU as {shlex.join(args)}: not how Lima starts a VM's")
    at = args.index("-pidfile")
    args = args[:at] + args[at + 2:]
    files, served = [], []

    def refused(arg):
        fail(f"refused to run QEMU with {arg}: not a file Lima gives a VM's QEMU")

    def mine(opt):
        return opt.split("=", 1)[1] if re.fullmatch(re.escape(vm) + r"/[^/]+", opt.split("=", 1)[-1]) else None

    for i, arg in enumerate(args):
        if f"{vm}/" not in arg:
            continue
        opts, kind = arg.split(","), args[i - 1] if i else ""
        for j, opt in enumerate(opts):
            if f"{vm}/" not in opt:
                continue
            p, name = mine(opt), os.path.basename(opt)
            if kind == "-drive" and opt.startswith("file=") and p and name == "disk":
                files.append((p, "rw"))
            elif kind == "-drive" and opt.startswith("file=") and p and name == "cidata.iso" and "readonly=on" in opts:
                files.append((p, "ro"))
            elif kind == "-chardev" and opt.startswith("logfile=") and p and re.fullmatch(r"serial[pv]?\.log", name):
                os.close(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644))
                files.append((p, "rw"))
            elif kind == "-chardev" and opts[0] == "socket" and opt.startswith("path=") and p and "server=on" in opts and re.fullmatch(r"(serial[pv]?|qmp|ga)\.sock", name):
                s = socket.socket(socket.AF_UNIX)
                s.bind(p)
                s.listen(16)
                s.set_inheritable(True)
                served.append(s)
                opts[j] = f"fd={s.fileno()}"
            elif kind == "-chardev" and opts[0] == "socket" and opt.startswith("path=") and p and "server=on" not in opts and re.fullmatch(r"virtiofsd-[0-9]+\.sock", name):
                files.append((p, "socket"))
            else:
                refused(arg)
        args[i] = ",".join(opts)
    fd = os.open(pid_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644)
    os.write(fd, f"{os.getpid()}\n".encode())
    os.close(fd)
    me = os.getpid()
    child = os.fork()
    if child == 0:
        libc.prctl(1, signal.SIGKILL, 0, 0, 0)  # PR_SET_PDEATHSIG: this one's end ends the jail
        if os.getppid() != me:
            os._exit(1)
        jail("qemu", vm, {"files": files, "cwd": vm}, [real] + args)
    for s in served:
        s.close()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda n, _: os.kill(child, n))
    _, status = os.waitpid(child, 0)
    try:
        with open(pid_file) as f:
            if f.read().strip() == str(me):
                os.unlink(pid_file)
    except OSError:
        pass
    code = os.waitstatus_to_exitcode(status)
    if code < 0:
        signal.signal(-code, signal.SIG_DFL)
        os.kill(me, -code)
    sys.exit(code)


def virtiofsd(real, args):
    """Lima's virtiofsd for one share, exactly as Lima 2.3.0 starts it (VirtiofsdCmdline): run in
    its jail with that share alone, opened here without links and passed by descriptor, and
    its socket made here, where Lima looks for it, and passed by descriptor too. Anything
    else is refused."""
    if args == ["--version"]:  # Lima asking its version
        os.execv(real, [real] + args)
    cfg = load(RUN)
    vm = cfg["vm"]
    if len(args) != 4 or args[0] != "--socket-path" or args[2] != "--shared-dir" or not re.fullmatch(re.escape(vm) + r"/virtiofsd-[0-9]+\.sock", args[1]):
        fail(f"refused to run virtiofsd as {shlex.join(args)}: not how Lima starts a share's")
    share = next((s for s in cfg["shares"] if s["path"] == args[3]), None)
    if share is None:
        fail(f"refused the share {args[3]}: not one this VM is given")
    fd = open_dir_no_links(share["path"])
    os.set_inheritable(fd, True)
    s = socket.socket(socket.AF_UNIX)
    s.bind(args[1])
    s.listen(1)
    s.set_inheritable(True)
    # Its own sandbox would need a user namespace inside this one; the jail stands in for it.
    out = [real, f"--fd={s.fileno()}", f"--shared-dir=/proc/self/fd/{fd}", "--sandbox=none"]
    jail("virtiofsd", vm, {"files": [], "share": [fd, share["path"], share["writable"]], "cwd": "/"}, out)


def wait(vm):
    """Until each of the VM's jails has ended (Lima's delete kills its QEMU's; a share's
    virtiofsd ends a moment after QEMU), each one still there after 20 s killed. A jail is the
    VM's when its launcher runs this helper's `hold` for this VM's folder; each process is held
    by its pidfd before it is looked at, so a pid used again in between is not signalled."""
    mark = [HERE.encode(), b"hold"]
    left = []
    for pid in [p for p in os.listdir("/proc") if p.isdigit()]:
        try:
            fd = os.pidfd_open(int(pid))
        except OSError:
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                argv = f.read().split(b"\0")
        except OSError:
            argv = []
        at = next((i for i in range(len(argv) - 3) if argv[i:i + 2] == mark), None)
        if at is not None and argv[at + 3] == os.path.realpath(vm).encode():
            left.append(fd)
        else:
            os.close(fd)
    until = time.monotonic() + 20
    while left and until > time.monotonic():
        ended, _, _ = select.select(left, [], [], until - time.monotonic())
        left = [fd for fd in left if fd not in ended]
    for fd in left:
        signal.pidfd_send_signal(fd, signal.SIGKILL)


if __name__ == "__main__":
    mode, rest = sys.argv[1], sys.argv[2:]
    if mode == "check":
        qemu_real, virtiofsd_real = reals()
        print(json.dumps({"abi": abi(), "qemu": qemu_real, "virtiofsd": virtiofsd_real}))
    elif mode == "launch":
        launch(rest[0], rest[rest.index("--") + 1:])
    elif mode == "enter":
        enter(rest[0], rest[rest.index("--") + 1:])
    elif mode == "run":
        run(rest[rest.index("--") + 1:])
    elif mode == "hold":
        hold(rest[0], rest[1], json.loads(rest[2]), rest[rest.index("--") + 1:])
    elif mode == "qemu":
        qemu(rest[0], rest[1:])
    elif mode == "virtiofsd":
        virtiofsd(rest[0], rest[1:])
    elif mode == "wait":
        wait(rest[0])
    else:
        fail(f"unknown mode {mode}")
