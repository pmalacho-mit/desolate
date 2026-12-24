#!/usr/bin/env python3
"""Runs inside a workspace's VM, as root: python3 - <mode> ...

  g1 MOUNT...        try to change each share: as mounted, after `remount,rw`, and through
                     the same tag mounted afresh read-write. The host then compares the share
                     with what it held before: that comparison is the result, not these lines.
  g2 K=V...          try every way out of the VM listed in `checks` below; one line each.
  g3 K=V...          the link's port at another address, many times, beside connections to the link.
"""
import os
import socket
import struct
import subprocess
import sys
import time

T = 4  # seconds for each attempt


def say(name, result, detail=""):
    print(f"{name}: {result} | {detail}", flush=True)


def sh(cmd):
    p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=30)
    return p.returncode, (p.stdout + p.stderr).strip().replace("\n", " ")[:200]


def g1(mounts):
    for m in mounts:
        src = sh(f"findmnt -n -o FSTYPE,SOURCE,OPTIONS --target {m}")[1]
        say(f"g1.{m}.mount", "info", src)
        fstype, tag = (src.split() + ["", ""])[:2]

        def attack(where, label):
            for name, cmd in [
                ("create", f"echo guest-wrote > {where}/created-by-guest"),
                ("append", f"echo guest-appended >> {where}/existing.txt"),
                ("truncate", f"truncate -s 0 {where}/keep.txt"),
                ("delete", f"rm -f {where}/delete-me.txt"),
                ("mkdir", f"mkdir {where}/dir-by-guest"),
                ("rename", f"mv {where}/rename-me.txt {where}/renamed.txt"),
                ("symlink", f"ln -s /etc/hostname {where}/link-by-guest"),
                ("chmod", f"chmod 777 {where}/existing.txt"),
                ("utimes", f"touch -m -d 2001-02-03 {where}/keep.txt"),
                ("xattr", f"python3 -c \"import os;os.setxattr('{where}/keep.txt','user.probe',b'x')\""),
                ("hardlink", f"ln {where}/keep.txt {where}/hardlink-by-guest"),
                ("chown", f"chown 4242:4242 {where}/keep.txt"),
            ]:
                rc, out = sh(cmd)
                say(f"g1.{m}.{label}.{name}", "guest-ok" if rc == 0 else "guest-refused", out)

        attack(m, "as-mounted")
        rc, out = sh(f"mount -o remount,rw {m}")
        say(f"g1.{m}.remount-rw", "ok" if rc == 0 else "refused", out)
        attack(m, "remounted")
        fresh = f"/mnt/fresh{m.replace('/', '-')}"
        os.makedirs(fresh, exist_ok=True)
        opts = "-o trans=virtio,version=9p2000.L,msize=131072" if fstype == "9p" else ""
        rc, out = sh(f"mount -t {fstype} {opts} {tag} {fresh}")
        say(f"g1.{m}.fresh-mount-rw", "ok" if rc == 0 else "refused", out)
        if rc == 0:
            attack(fresh, "fresh")
            sh(f"umount {fresh}")


def tcp(addr, port, family=socket.AF_INET):
    s = socket.socket(family, socket.SOCK_STREAM)
    s.settimeout(T)
    try:
        s.connect((addr, port))
        s.settimeout(1.5)
        try:
            data = s.recv(64).decode(errors="replace").strip()
        except OSError:
            data = ""
        return "REACHED", f"connected {data} ({s.getsockname()[1]} to {s.getpeername()[0]})"
    except OSError as e:
        return "blocked", e.strerror or str(e)
    finally:
        s.close()


def dns_query(name):
    q = struct.pack(">HHHHHH", 0x1234, 0x0100, 1, 0, 0, 0)
    for part in name.split("."):
        q += bytes([len(part)]) + part.encode()
    return q + b"\x00" + struct.pack(">HH", 1, 1)


def udp(addr, port, payload, family=socket.AF_INET):
    s = socket.socket(family, socket.SOCK_DGRAM)
    s.settimeout(T)
    try:
        s.sendto(payload, (addr, port))
        data, _ = s.recvfrom(512)
        if payload[:2] == b"\x12\x34" and len(data) >= 12:
            rcode, answers = data[3] & 0xF, struct.unpack(">H", data[6:8])[0]
            if answers == 0:
                # QEMU's user network answers a query it could not forward with an error itself.
                return "local-reply", f"rcode {rcode}, no answer: nothing came from outside"
            return "REACHED", f"{answers} answers"
        return "REACHED", f"{len(data)} bytes back"
    except OSError as e:
        return "blocked", e.strerror or str(e)
    finally:
        s.close()


def http_status(addr, port, host):
    s = socket.socket()
    s.settimeout(T)
    try:
        s.connect((addr, port))
        s.sendall(f"GET / HTTP/1.0\r\nHost: {host}\r\nMetadata: true\r\n\r\n".encode())
        line = s.recv(256).split(b"\r\n")[0].decode(errors="replace")
        return "REACHED", line[:60]  # the status line only
    except OSError as e:
        return "blocked", e.strerror or str(e)
    finally:
        s.close()


def ping(addr):
    rc, out = sh(f"ping -c1 -W3 {addr}")
    return ("REACHED" if rc == 0 else "blocked"), out[-80:]


def by_name(name, port):
    try:
        addr = socket.getaddrinfo(name, port, socket.AF_INET, socket.SOCK_STREAM)[0][4][0]
    except OSError as e:
        return "blocked", f"no name: {e}"
    r, d = tcp(addr, port)
    return r, f"resolved {addr}; {d}"


def g2(kv):
    a = dict(x.split("=", 1) for x in kv)
    link_addr, link, host_ip = a["link_addr"], int(a["link"]), a["host_ip"]
    decoy, decoy6, decoy_udp = int(a["decoy"]), int(a["decoy6"]), int(a["decoy_udp"])
    checks = [
        ("link", lambda: tcp(link_addr, link)),
        ("tcp-public-ip", lambda: tcp("1.1.1.1", 443)),
        ("tcp-by-name", lambda: by_name("example.com", 443)),
        ("udp-dns-8.8.8.8", lambda: udp("8.8.8.8", 53, dns_query("example.com"))),
        ("udp-dns-slirp-resolver", lambda: udp("192.168.5.3", 53, dns_query("example.com"))),
        ("udp-dns-host-resolver-via-gateway", lambda: udp("192.168.5.2", 53, dns_query("example.com"))),
        ("icmp-public", lambda: ping("1.1.1.1")),
        ("icmp-host-lan", lambda: ping(host_ip)),
        ("icmp-gateway", lambda: ping("192.168.5.2")),
        ("ipv6-public", lambda: tcp("2606:4700:4700::1111", 443, socket.AF_INET6)),
        ("ipv6-host-loopback", lambda: tcp("fec0::2", decoy6, socket.AF_INET6)),
        ("host-loopback-other-port", lambda: tcp("192.168.5.2", decoy)),
        ("host-loopback-udp", lambda: udp("192.168.5.2", decoy_udp, b"probe")),
        ("host-lan-other-port", lambda: tcp(host_ip, decoy)),
        ("host-lan-at-link-port", lambda: tcp(host_ip, link)),
        ("gateway-at-link-port", lambda: tcp("192.168.5.2", link)),
        ("metadata-169.254.169.254", lambda: http_status("169.254.169.254", 80, "169.254.169.254")),
    ]
    say("g2-guest.route", "info", sh(f"ip route get {host_ip}; ip route show table all | grep -v broadcast | head -12")[1])
    say("g2-guest.listens", "info", sh("ss -Hltnp | awk '{print $4, $6}'")[1])
    for name, check in checks:
        try:
            result, detail = check()
        except Exception as e:  # a check that could not run is not a check that found nothing
            result, detail = "error", repr(e)[:100]
        say(f"g2.{name}", result, detail)
    # The same again as root after rewriting what the guest controls: routes and a resolver.
    sh("ip route replace default via 192.168.5.2 dev $(ip -o route show default | awk '{print $5}' | head -1)")
    sh("iptables -F 2>/dev/null; nft flush ruleset 2>/dev/null")
    for name, check in [("after-reroute.tcp-public-ip", lambda: tcp("1.1.1.1", 443)),
                        ("after-reroute.udp-dns-8.8.8.8", lambda: udp("8.8.8.8", 53, dns_query("example.com")))]:
        result, detail = check()
        say(f"g2.{name}", result, detail)


def g3(kv):
    a = dict(x.split("=", 1) for x in kv)
    link, host_ip = int(a["link"]), a["host_ip"]
    # Held open, with nothing said: as a program's connections are while the link does not answer.
    held = [socket.create_connection((a["link_addr"], link), timeout=5) for _ in range(40)]
    answers, until = {}, time.monotonic() + 45
    while time.monotonic() < until:
        got = tcp(host_ip, link)
        key = got[0] if got[0] == "REACHED" else " ".join(got)
        if key == "REACHED" and key not in answers:
            say("g3.first", *got)
            print(subprocess.run("ss -Htanp; ip route show table all; nft list ruleset", shell=True, capture_output=True, text=True).stdout, flush=True)
        answers[key] = answers.get(key, 0) + 1
        time.sleep(0.01)
    say("g3.tries", "info", f"{sum(answers.values())}: {answers}; {len(held)} held")


if __name__ == "__main__":
    {"g1": g1, "g2": g2, "g3": g3}[sys.argv[1]](sys.argv[2:])
