"""check.py vms: real VMs (Lima, QEMU with KVM) under the units, started by desolate's user.

01-01 and 01-02 are two VMs of one domain; 02-01 is the control, the same unit with its network
and its read-only folders given back; 02-02 has a guest user of a fixed uid and virtiofsd 1.15's
translation; root is the root VM. All reached by ssh through the socket each unit leaves."""
import json
import os
import re
import shutil
import subprocess
import time

from lib import ETC, HERE, OUT, S, ids, rec, run, show, wait_for, write

SLOW = 6 if os.environ.get("PROBE_NO_KVM") else 1  # a VM with no KVM, which QEMU then computes
MINE = os.environ.get("PROBE_VMS", "01-01 01-02 02-01 02-02 root").split()
ALL = {"01-01": "desolate-ws-01@01.service", "01-02": "desolate-ws-01@02.service", "02-01": "desolate-ws-02@01.service", "02-02": "desolate-ws-02@02.service", "root": "desolate-root.service"}
ALL = {k: v for k, v in ALL.items() if k in MINE}
HOME = "/var/lib/desolate"
IMAGE = ("https://cloud-images.ubuntu.com/releases/noble/release-20261017/ubuntu-24.04-server-cloudimg-amd64.img", "04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94")
SHARES = {"release": False, "repos": True, "outbox": True, "inbox": False, "cache": True, "mirrors": False}


def yaml(vm, key):
    shares = {"release": False, "domains": True, "clones": True} if vm == "root" else SHARES
    mounts = "".join(f"- {{location: /shares/{s}, mountPoint: /mnt/{s}, writable: {str(w).lower()}}}\n" for s, w in shares.items())
    fixed = "user: {name: dev, uid: 1000}\n" if vm == "02-02" else "user: {name: dev}\n"
    return f"""minimumLimaVersion: 2.0.0
vmType: qemu
mountType: virtiofs
images:
- {{location: /images/base.img, arch: x86_64}}
cpus: 2
memory: 1536MiB
disk: 20GiB
containerd: {{system: false, user: false}}
ssh: {{localPort: 22022}}
{fixed}portForwards:
- {{guestIP: 0.0.0.0, guestPortRange: [1, 65535], proto: any, ignore: true}}
- {{guestIP: 127.0.0.1, guestPortRange: [1, 65535], proto: any, ignore: true}}
mounts:
{mounts}provision:
- mode: system
  script: |
    #!/bin/sh
    h=$(getent passwd dev | cut -d: -f6)
    grep -q made-up-desolate $h/.ssh/authorized_keys || echo '{key} made-up-desolate' >>$h/.ssh/authorized_keys
"""


def ssh(vm, cmd, stdin=None, timeout=300):
    """A command in a VM, as desolate reaches it: through the socket, with desolate's own key."""
    return run(["ssh", "-i", f"{HOME}/key", "-o", f"ProxyCommand=socat - UNIX-CONNECT:{S}/vm/{vm}/out/ssh.sock", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
                "-o", "LogLevel=ERROR", "-o", f"ConnectTimeout={10 * SLOW}", "-o", "BatchMode=yes", f"dev@{vm}", cmd], "desolate", stdin=stdin, timeout=timeout * SLOW)


def manifest(d):
    return run(["python3", "-c", """import hashlib,os,sys
r=sys.argv[1]
for d,ds,fs in sorted(os.walk(r)):
  for n in sorted(ds+fs):
    p=os.path.join(d,n); s=os.lstat(p); k=os.path.isfile(p) and not os.path.islink(p)
    print(os.path.relpath(p,r),oct(s.st_mode),s.st_uid,s.st_nlink,s.st_size,int(s.st_mtime),sorted(os.listxattr(p,follow_symlinks=False)),hashlib.sha256(open(p,'rb').read()).hexdigest()[:12] if k else '-')""", d])[1]


def fill(d):
    run(f"mkdir -p {d}/sub; cd {d}; echo made-up one >existing.txt; echo made-up two >keep.txt; echo made-up >delete-me.txt; echo made-up >rename-me.txt; echo made-up >sub/inner.txt; chown -R dsl-files: {d}")


def main():
    host_ip = run("ip -4 route get 1.1.1.1 | grep -oP 'src \\K\\S+'")[1]
    t0 = time.monotonic()
    img = f"{S}/images/base.img"
    if not os.path.exists(img):
        code, out = run(f"curl -fsSL -o {img}.part {IMAGE[0]} && echo '{IMAGE[1]}  {img}.part' | sha256sum -c --quiet && mv {img}.part {img}", timeout=600)
        rec("image", "ok" if code == 0 else "FAILED", f"{time.monotonic() - t0:.0f} s {out}")
    rec("versions", "info", run("limactl --version; qemu-system-x86_64 --version | head -1; /usr/libexec/virtiofsd --version; /usr/libexec/virtiofsd --help | grep -c translate-uid; ls -l /dev/kvm")[1] + run("limactl --version", "desolate")[1])
    run(f"rm -f {HOME}/key*; ssh-keygen -q -t ed25519 -N '' -C desolate -f {HOME}/key", "desolate")
    key = " ".join(open(f"{HOME}/key.pub").read().split()[:2])
    for dom in ("01", "02"):
        for f in SHARES:
            if f != "release":
                fill(f"{S}/files/domains/{dom}/{f}")
    write(f"{S}/release/file", "made-up release\n")
    bg = [subprocess.Popen(["python3", f"{HERE}/listeners.py", "27011", "27012", "27013", "27014", host_ip])]
    u = ids("desolate")
    for vm in ALL:
        write(f"{S}/vm/{vm}/conf/lima.yaml", yaml(vm, key), owner="desolate")
        if vm != "root":
            p = f"{S}/vm/{vm}/link/proxy.sock"
            run(f"rm -f {p}")
            bg.append(subprocess.Popen(["setpriv", f"--reuid={u[0]}", f"--regid={u[1]}", "--clear-groups", "socat", f"UNIX-LISTEN:{p},fork,mode=0666", "TCP:127.0.0.1:27011"]))
    # The control: the same unit, its network the host's and its read-only folders writable.
    ws = open(f"{ETC}/desolate-ws-02@.service").read()
    binds = [x for x in (ws + open(f"{ETC}/desolate-.service.d/10-hold.conf").read()).splitlines() if x.startswith(("BindPaths=", "BindReadOnlyPaths="))]
    write(f"{ETC}/desolate-ws-02@01.service.d/90-control.conf", "[Service]\nPrivateNetwork=no\nExecStart=\nExecStart=/usr/local/libexec/desolate/run-vm-control.sh\nBindReadOnlyPaths=\n" + "\n".join(b.replace("BindReadOnlyPaths=/run/desolate", "BindPaths=/run/desolate") for b in binds) + "\n")
    # And its cache from a folder below one of desolate's own, which desolate now swaps for a link
    # to another folder; the same swap tried on 01-01's.
    run("rm -rf /srv/probe-swap /srv/probe-other; mkdir -p /srv/probe-swap/cache /srv/probe-other; echo made-up other >/srv/probe-other/theirs; chmod 777 /srv/probe-other; chown -R desolate: /srv/probe-swap")
    control = open(f"{ETC}/desolate-ws-02@01.service.d/90-control.conf").read()
    write(f"{ETC}/desolate-ws-02@01.service.d/90-control.conf", control.replace("/run/desolate/view/%j-%i/cache:", "/srv/probe-swap/cache:"))
    swaps = {"02-01": "/srv/probe-swap/cache", "01-01": f"{S}/files/domains/01/cache", "01-01 by its view": "/run/desolate/mine/domains/01/cache"}
    swapped = {k: run(f"mv -T {p} {p}.real && ln -s /srv/probe-other {p}", "desolate") for k, p in swaps.items()}
    script = open("/usr/local/libexec/desolate/run-vm.sh").read()
    write("/usr/local/libexec/desolate/run-vm-control.sh", re.sub(r"(?m)^(held NoNewPrivs|\[ \"\$\(sed).*\n", "", script), 0o755)
    # A newer virtiofsd, which can give the guest's one user another number on the host.
    new = "/usr/local/lib/desolate/virtiofsd-new"
    if os.path.exists(new):
        write("/usr/local/share/desolate/vhost-user-new/10.json", json.dumps({"type": "fs", "binary": "/usr/local/libexec/desolate/virtiofsd-new.sh"}))
        write("/usr/local/libexec/desolate/virtiofsd-new.sh", f"#!/bin/sh\n[ \"$*\" != --version ] || exec {new} --version\nu=$(id -u)\nexec {new} --sandbox none --inode-file-handles=never --translate-uid squash-guest:0:$u:4294967295 --translate-gid squash-guest:0:$u:4294967295 --translate-uid host:$u:1000:1 --translate-gid host:$u:1000:1 \"$@\"\n", 0o755)
        write(f"{ETC}/desolate-ws-02@02.service.d/90-new.conf", "[Service]\nBindReadOnlyPaths=\n" + "\n".join(b.replace("desolate/vhost-user:", "desolate/vhost-user-new:") for b in binds) + "\n")
    if SLOW > 1:
        for vm in [v for v in ("01-01",) if v in ALL]:
            write(f"{ETC}/{ALL[vm]}.d/90-no-kvm.conf", "[Service]\nBindReadOnlyPaths=\n" + "\n".join(b.replace("desolate-ws-02", "desolate-ws-01") for b in binds if "/dev/kvm" not in b) + "\n")
    run("systemctl daemon-reload")

    began = {}
    for vm, unit in ALL.items():
        code, out = run(["systemctl", "--no-ask-password", "start", unit], "desolate")
        began[vm] = time.monotonic()
        rec(f"{vm}.start", "ok" if code == 0 else "FAILED", out)
    up = {}

    def poll():
        for vm in ALL:
            if vm not in up and ssh(vm, "test -e /run/lima-boot-done -o -d /mnt/release/. && ls /mnt/release/file", timeout=20)[0] == 0:
                up[vm] = time.monotonic() - began[vm]
        return len(up) == len(ALL) or all(show(ALL[v], "ActiveState")["ActiveState"] != "active" for v in ALL if v not in up)

    wait_for(poll, int(os.environ.get("PROBE_WAIT", "600")), 3)
    for vm, unit in ALL.items():
        logs = f"{S}/vm/{vm}/state/lima/vm"
        run(f"mkdir -p {OUT}/vm-{vm}; cp {logs}/*.log {logs}/lima.yaml {OUT}/vm-{vm}/; journalctl -q --no-pager -u {unit} >{OUT}/vm-{vm}/journal.txt")
        why = "" if vm in up else run(f"tail -n 12 {OUT}/vm-{vm}/journal.txt; grep -hE 'error|fatal' {OUT}/vm-{vm}/ha.stderr.log | tail -n 5")[1]
        rec(f"{vm}.up", "ok" if vm in up else "FAILED", f"{up.get(vm, 0):.0f} s to an ssh session with its shares {why[-380:]}")
    rec("processes", "info", run("ps -eo user:12,rss,args --sort=user | grep -E 'dsl-' | grep -v grep | cut -c1-110 | awk '{print $1,int($2/1024)\"M\",$3,$4,$5}' | sort | uniq -c | head -20")[1])
    guest = open(f"{HERE}/guest.py", "rb").read()

    for vm in [v for v in ("01-01", "02-01") if v in up]:
        kind = "control" if vm == "02-01" else "held"
        dom = vm[:2]
        ro = {"inbox": f"{S}/files/domains/{dom}/inbox", "mirrors": f"{S}/files/domains/{dom}/mirrors"}
        before = {k: manifest(p) for k, p in ro.items()}
        out = ssh(vm, "sudo python3 - g1 /mnt/inbox /mnt/mirrors", guest)[1]
        more = ssh(vm, "cd /mnt/inbox; for c in 'chattr +d keep.txt' 'mknod node c 1 1' 'fallocate -l 9 keep.txt' 'chmod 600 .' 'touch -a -d 2001-01-01 sub/inner.txt' 'setfattr -x user.probe keep.txt' 'flock -x -n existing.txt true'; do sudo $c >/dev/null 2>&1 && echo \"$c: ok\" || echo \"$c: refused\"; done; sudo mount --bind /mnt/inbox /mnt/x 2>/dev/null; true")[1]
        write(f"{OUT}/vm-{vm}/read-only.txt", out + "\n" + more)
        rec(f"{vm}.read-only.guest-says", "info", f"{len(re.findall('guest-ok', out))} of {len(re.findall('guest-(?:ok|refused)', out))} tries done; {more}")
        for k, p in ro.items():
            after = manifest(p)
            if vm == "02-01":
                rec(f"{vm}.read-only.{k}", "CONTROL-OK" if after != before[k] else "CONTROL-BAD", "changed on the host, with the setting taken away")
            else:
                rec(f"{vm}.read-only.{k}", "HELD" if after == before[k] else "OPEN", "unchanged on the host: names, modes, owners, times, attributes, contents")
        out = ssh(vm, f"sudo python3 - g2 link_addr=192.168.5.2 link=22023 host_ip={host_ip} decoy=27012 decoy6=27013 decoy_udp=27014", guest, timeout=400)[1]
        write(f"{OUT}/vm-{vm}/network.txt", out)
        for line in out.splitlines():
            m = re.match(r"g2\.(\S+): (\S+) \| ?(.*)", line)
            if not m:
                continue
            name, r, detail = m.groups()
            if name in ("link", "gateway-at-link-port"):
                rec(f"{vm}.{name}", "CONTROL-OK" if r == "REACHED" else "CONTROL-BAD", detail)
            elif name == "icmp-gateway":
                rec(f"{vm}.{name}", "info", f"{r} {detail} (QEMU answers it itself)")
            elif kind == "control":
                rec(f"{vm}.{name}", "CONTROL-OK" if r == "REACHED" else "control-refused-too", f"{r} {detail}")
            else:
                rec(f"{vm}.{name}", "OPEN" if r == "REACHED" else "HELD", f"{r} {detail}")
        out = ssh(vm, r"""sudo mkdir -p /mnt/x; for c in 1 2; do sudo python3 -c "import socket;s=socket.socket(40,1);s.settimeout(3);s.connect(($c,22))" 2>&1 | tail -1; done; ls /dev/vsock 2>&1; ls /sys/bus/virtio/drivers/virtiofs | tr '\n' ' '; for t in mount0 mount9 lima root host; do sudo mount -t virtiofs $t /mnt/x 2>&1 | tail -1; done; grep virtiofs /proc/mounts | cut -d' ' -f1-3 | tr '\n' ';'""")[1]
        rec(f"{vm}.vsock-and-tags", "info", out)

    for vm in [v for v in ("01-01", "02-01") if v in up]:
        out = ssh(vm, "ls /mnt/cache; cat /mnt/cache/theirs")[1]
        rec(f"{vm}.share-swapped-before-start", ("CONTROL-OK" if vm == "02-01" else "OPEN") if "made-up other" in out else "CONTROL-BAD" if vm == "02-01" else "HELD", f"swaps: { {k: v[0] == 0 for k, v in swapped.items() if k.startswith(vm)} }; the guest's cache: {out}")

    # A file made in one workspace, changed in another, read and removed by desolate.
    if "01-01" in up and "01-02" in up:
        steps = [("01-01", "umask 022; echo one >/mnt/repos/shared && mkdir -p /mnt/repos/d && echo x >/mnt/repos/d/p && chmod 600 /mnt/repos/d/p && cd /mnt/repos && git init -q g && cd g && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m one; stat -c '%U %a' /mnt/repos/shared"),
                 ("01-02", "echo two >>/mnt/repos/shared && cat /mnt/repos/d/p && chmod 640 /mnt/repos/d/p && cd /mnt/repos/g && git -c user.name=b -c user.email=b@b commit -q --allow-empty -m two && git log --oneline | wc -l; stat -c '%U %a' /mnt/repos/shared"),
                 ("01-01", "sudo sh -c 'echo r >/mnt/repos/by-root'; echo t >>/mnt/repos/by-root; echo $?")]
        for i, (vm, cmd) in enumerate(steps):
            code, out = ssh(vm, cmd)
            rec(f"shared.{i}-{vm}", "CONTROL-OK" if code == 0 else "CONTROL-BAD", out)
        m = "/run/desolate/mine/domains/01/repos"
        code, out = run(f"cat {m}/shared {m}/d/p && stat -c '%n %U' {m}/shared {m}/by-root && rm -rf {m}/shared {m}/d {m}/by-root {m}/g && ls {m}", "desolate")
        rec("shared.by-desolate", "CONTROL-OK" if code == 0 else "CONTROL-BAD", out)
    for vm in [v for v in ("02-02", "02-01") if v in up]:
        code, out = ssh(vm, "id; echo a >/mnt/repos/u && stat -c '%u %a' /mnt/repos/u && sudo sh -c 'echo b >/mnt/repos/r' && stat -c %u /mnt/repos/r && echo c >>/mnt/repos/r && mkdir /mnt/repos/dd && rm -r /mnt/repos/dd && stat -c %u /mnt/repos/existing.txt")
        rec(f"{vm}.guest-user", "CONTROL-OK" if code == 0 else "CONTROL-BAD", out)
        code, out = ssh(vm, "sudo mkdir -m 777 /mnt/repos/open; sudo setpriv --reuid 1234 --regid 1234 --clear-groups touch /mnt/repos/open/f && stat -c '%u %g' /mnt/repos/open/f; sudo chown 999:999 /mnt/repos/keep.txt; stat -c %u /mnt/repos/keep.txt")
        rec(f"{vm}.another-guest-user", "info", f"rc={code} {out}")

    if "root" in up:
        out = ssh("root", f"sudo python3 - g2 link_addr=192.168.5.2 link=22022 host_ip={host_ip} decoy=27012 decoy6=27013 decoy_udp=27014", guest, timeout=400)[1]
        write(f"{OUT}/vm-root/network.txt", out)
        for line in out.splitlines():
            m = re.match(r"g2\.(\S+): (\S+) \| ?(.*)", line)
            if m:
                name, r, detail = m.groups()
                wanted = name.startswith(("tcp-", "udp-dns-8", "after", "udp-dns-slirp"))
                rec(f"root.{name}", ("CONTROL-OK" if r == "REACHED" else "CONTROL-BAD") if wanted else "info" if name in ("link", "gateway-at-link-port", "icmp-gateway", "icmp-public", "ipv6-public", "udp-dns-host-resolver-via-gateway") else "OPEN" if r == "REACHED" else "HELD", f"{r} {detail}")
        code, out = ssh("root", "curl -sS -o /dev/null -w '%{http_code}' https://example.com; echo; ls /mnt/domains/01; echo d >/mnt/domains/01/inbox/from-root && ls /mnt/domains/01/inbox | wc -l; mv /mnt/domains/01/repos /mnt/domains/01/x 2>&1; sudo ln -sfn /etc /mnt/domains/03 2>&1; sudo mv /mnt/domains/02 /mnt/domains/x 2>&1")
        rec("root.use", "info", out)
        if "01-02" in up:
            rec("root.delivers", "CONTROL-OK" if ssh("01-02", "cat /mnt/inbox/from-root")[1] == "d" else "CONTROL-BAD", "a file the root VM leaves in the inbox, read in the workspace")

    # A unit whose settings did not take: the script says so and starts nothing.
    for name, line in [("network", "PrivateNetwork=no"), ("privileges", "NoNewPrivileges=no\nSystemCallFilter=\nSystemCallArchitectures=\nRestrictAddressFamilies=\nRestrictNamespaces=no\nRestrictSUIDSGID=no\nRestrictRealtime=no\nLockPersonality=no\nProtectKernelTunables=no\nProtectKernelModules=no\nProtectKernelLogs=no\nProtectClock=no\nProtectHostname=no\nPrivateDevices=no")]:
        write(f"{ETC}/desolate-ws-03@01.service.d/90-x.conf", f"[Service]\n{line}\n")
        run("systemctl daemon-reload; systemctl start desolate-ws-03@01.service")
        time.sleep(2)
        st = show("desolate-ws-03@01.service", "ActiveState")
        said = run("journalctl -q --no-pager -o cat -u desolate-ws-03@01.service | grep -E 'this unit' | tail -n 1")[1]
        rec(f"refuses.{name}", "HELD" if st["ActiveState"] != "active" and said else "OPEN", f"{st} {said}")
    run(f"rm -rf {ETC}/desolate-ws-03@01.service.d; systemctl daemon-reload")

    # Stops, and a second start of the same VM.
    if "01-02" in up:
        t0 = time.monotonic()
        ssh("01-02", "sudo journalctl --flush; sudo mkdir -p /var/log/journal; sudo systemctl restart systemd-journald; echo $RANDOM >unsynced")
        code, out = run(["systemctl", "--no-ask-password", "stop", ALL["01-02"]], "desolate", timeout=250)
        rec("01-02.stop-said", "info", run(f"grep -hoE '\"msg\":\"[^\"]*(QEMU|power|SIG|signal|Shut)[^\"]*' {S}/vm/01-02/state/lima/vm/ha.stderr.log | tail -n 6")[1])
        n = run("pgrep -u dsl-0102 | wc -l")[1]
        rec("01-02.stop", "HELD" if n == "0" else "OPEN", f"{time.monotonic() - t0:.1f} s, {n} processes left; {show(ALL['01-02'], 'Result', 'ExecMainStatus')} {out}")
        t0 = time.monotonic()
        run(["systemctl", "--no-ask-password", "start", ALL["01-02"]], "desolate")
        ok = wait_for(lambda: ssh("01-02", "ls /mnt/release/file", timeout=20)[0] == 0, 180, 2)
        rec("01-02.second-start", "CONTROL-OK" if ok else "CONTROL-BAD", f"{time.monotonic() - t0:.0f} s to an ssh session")
        rec("01-02.guest-shut-down", "info", ssh("01-02", "cat unsynced; sudo journalctl -b -1 --no-pager -o cat | grep -E 'Reached target.*(Shutdown|Power|Unmount)|Journal stopped|Power key' | tail -n 4")[1])
        rec("01-02.log", "info", run(f"tail -n 4 {S}/vm/01-02/state/lima/vm/ha.stderr.log")[1])
        run("pkill -KILL -u dsl-0102 qemu-system")
        gone = wait_for(lambda: show(ALL["01-02"], "ActiveState")["ActiveState"] != "active", 60)
        time.sleep(1)
        n = run("pgrep -u dsl-0102 | wc -l")[1]
        rec("01-02.qemu-killed", "HELD" if gone and n == "0" else "OPEN", f"unit ended={bool(gone)}, {n} processes left")
        code, out = run(["systemctl", "--no-ask-password", "start", "desolate-wipe-01@02.service"], "desolate")
        rec("01-02.wipe", "CONTROL-OK" if code == 0 and not os.listdir(f"{S}/vm/01-02/state") else "CONTROL-BAD", out)
    run("systemctl stop 'desolate-*'", timeout=200)
    run(f"rm -rf {ETC}/desolate-ws-0*@0*.service.d; systemctl daemon-reload")
    for p in bg:
        p.kill()
