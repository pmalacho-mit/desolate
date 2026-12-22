#!/usr/bin/env python3
"""How a Linux host holds a desolate VM's host processes, from outside the VM (host/vm/linux.ts;
docs/v3/decisions.md, "Linux: the VM's host processes under Landlock, seccomp and namespaces").
Python, because Landlock and seccomp are system calls node does not make; the standard
library only.

  confine.py check                    what doctor asks: the Landlock ABI (0: none), the QEMU and
                                      the virtiofsd it would wrap
  confine.py launch <vm> -- cmd...    start cmd (limactl start) for the VM whose Lima folder is
                                      <vm>, under the rules desolate wrote there (confine.json)
  confine.py qemu REAL args...        what Lima runs as QEMU, in the VM's namespaces
  confine.py virtiofsd REAL args...   what Lima runs as a share's virtiofsd, likewise
  confine.py wait PID...              until each of a destroyed VM's processes has ended

`launch` goes through the namespace launcher (a root-owned copy of util-linux's unshare that
Ubuntu's AppArmor lets make user namespaces: the one admin step) into a user and a mount
namespace, and for a VM with no egress a network namespace too. In them `enter` empties /run,
/tmp, the person's home and desolate's, puts back only what Lima needs for this VM, and leaves
Lima a QEMU and a virtiofsd that confine themselves; `run` is the same, without capabilities.
"""
import ctypes
import glob
import json
import os
import platform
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
# Landlock's numbers are the same on x86_64 and aarch64 (the shared table).
SYS_CREATE, SYS_ADD, SYS_RESTRICT = 444, 445, 446
AUDIT_ARCH = {"x86_64": 0xC000003E, "aarch64": 0xC00000B7}[ARCH]
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR, TRUNCATE, IOCTL_DEV = 1, 2, 4, 8, 1 << 14, 1 << 15
FILE_ONLY = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV
RO = READ_FILE | READ_DIR
RX = RO | EXECUTE
# Syscalls that change a file's metadata, which Landlock (ABI 8) does not govern: chmod, chown,
# extended attributes, times. Measured: with Landlock alone a guest's chmod, utimes and xattr
# on a read-only share reached the host; with these refused (EROFS) the share was unchanged.
METADATA = {
    "x86_64": [90, 91, 92, 93, 94, 132, 188, 189, 190, 197, 198, 199, 235, 260, 261, 268, 280, 452, 463, 466],
    "aarch64": [5, 6, 7, 14, 15, 16, 52, 53, 54, 55, 88, 452, 463, 466],
}[ARCH]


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
    """A Landlock ruleset: each path by descriptor, and from ABI 6 signals and abstract unix
    sockets scoped to the process's own domain."""

    def __init__(self):
        self.abi = abi()
        if self.abi < 3:
            fail(f"Landlock ABI {self.abi}: 3 or newer is needed (desolate doctor)")
        self.all = (1 << 15) - 1 | (IOCTL_DEV if self.abi >= 5 else 0)
        attr = struct.pack("QQQ", self.all, 0, 3 if self.abi >= 6 else 0)
        size = 24 if self.abi >= 6 else 8
        self.fd = syscall(SYS_CREATE, ctypes.c_char_p(attr), ctypes.c_size_t(size), ctypes.c_uint32(0))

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


def rules_for(cfg, kind):
    """What a VM's QEMU or virtiofsd may reach before its own share: the system to read and run,
    and the VM's own Lima folder. Not Lima's _config, not another VM's folder, not the home."""
    r = Rules()
    for p in ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc"]:
        r.path(p, RX)
    r.path("/proc", RO | WRITE_FILE)
    r.path("/sys", RO)
    if kind == "qemu":
        r.path("/dev", r.all)
        r.path("/tmp", r.all)
    else:
        r.path("/dev/null", RO | WRITE_FILE)
        r.path("/dev/urandom", RO)
    r.path(cfg["vm"], r.all)
    return r


def seccomp_metadata():
    """Every syscall in METADATA fails with EROFS; x32's numbers and any other architecture's
    calls are refused outright (they would name the same calls by other numbers)."""
    LD, JEQ, JGE, RET = 0x20, 0x15, 0x35, 0x06
    ALLOW, ROFS, DENY = 0x7FFF0000, 0x00050000 | 30, 0x00050000 | 1
    n = len(METADATA)
    prog = [(LD, 0, 0, 4), (JEQ, 0, n + 4, AUDIT_ARCH), (LD, 0, 0, 0), (JGE, n + 2, 0, 0x40000000)]
    prog += [(JEQ, n - i, 0, nr) for i, nr in enumerate(METADATA)]
    prog += [(RET, 0, 0, ALLOW), (RET, 0, 0, ROFS), (RET, 0, 0, DENY)]
    raw = b"".join(struct.pack("<HBBI", *ins) for ins in prog)
    buf = ctypes.create_string_buffer(raw, len(raw))
    fprog = struct.pack("HxxxxxxP", len(prog), ctypes.addressof(buf))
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
    if libc.mount(source.encode(), target.encode(), fstype and fstype.encode(), ctypes.c_ulong(flags),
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
        mount("tmpfs", r, "tmpfs", 6, "mode=0755")  # MS_NOSUID | MS_NODEV
    for p in sorted(held, key=len):
        if any(p.startswith(r + "/") for r in roots):
            os.makedirs(p, exist_ok=True)
            mount(f"/proc/self/fd/{held[p]}", p, None, 0x1000 | 0x4000)  # MS_BIND | MS_REC
    # Lima finds virtiofsd by the vhost-user files beside QEMU's folder (after the home's,
    # now empty), and QEMU by $QEMU_SYSTEM_<ARCH>: both are these wrappers.
    os.makedirs(f"{RUN}/bin")
    os.makedirs(f"{RUN}/share/qemu/vhost-user")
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


def qemu(real, args):
    if "-pidfile" in args:  # a VM, not Lima asking QEMU what it supports
        cfg = load(RUN)
        r = rules_for(cfg, "qemu")
        r.path(os.path.expanduser("~/.cache/lima"), RO)
        # slirp's resolver reads the host's, which Ubuntu keeps here (a VM with egress only:
        # the mount namespace of one with none has no such folder).
        r.path("/run/systemd/resolve", RO)
        r.enforce()
    os.execv(real, [real] + args)


def virtiofsd(real, args):
    if "--shared-dir" not in args:  # Lima asking its version
        os.execv(real, [real] + args)
    cfg = load(RUN)
    at = args.index("--shared-dir") + 1
    share = next((s for s in cfg["shares"] if s["path"] == args[at]), None)
    if share is None:
        fail(f"refused the share {args[at]}: not one this VM is given")
    fd = open_dir_no_links(share["path"])
    os.set_inheritable(fd, True)
    # Its own sandbox would need a user namespace inside this one; Landlock stands in for it.
    out = args[:at] + [f"/proc/self/fd/{fd}"] + args[at + 1:] + ["--sandbox=none"]
    r = rules_for(cfg, "virtiofsd")
    r.fd_rule(fd, r.all if share["writable"] else RO)
    r.enforce()
    if not share["writable"]:
        seccomp_metadata()
    os.execv(real, [real] + out)


def wait(pids):
    """Each pid's end, by its pidfd: a VM's virtiofsd and bridge end a moment after Lima's
    delete kills its QEMU and host agent. One still there after 20 s is killed."""
    left = []
    for pid in pids:
        try:
            left.append(os.pidfd_open(int(pid)))
        except ProcessLookupError:
            pass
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
    elif mode == "qemu":
        qemu(rest[0], rest[1:])
    elif mode == "virtiofsd":
        virtiofsd(rest[0], rest[1:])
    elif mode == "wait":
        wait(rest)
    else:
        fail(f"unknown mode {mode}")
