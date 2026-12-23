#!/usr/bin/env python3
"""The host side of the egress probe: a stand-in link, and decoys a VM must not reach.

  127.0.0.1:LINK      "link-ok"              the one port a no-egress VM is allowed
  HOST_IP:LINK        "decoy-lan-linkport"   the same port at another address
  0.0.0.0:DECOY       "decoy-any"            any other port of the host
  [::1]:DECOY6        "decoy-v6"             the host's IPv6 loopback
  127.0.0.1:DECOY_UDP "decoy-udp" (UDP)      UDP on the host's loopback
Each TCP listener writes its banner and closes. Runs until killed.
"""
import socket
import sys
import threading

link, decoy, decoy6, decoy_udp, host_ip = (int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]),
                                           int(sys.argv[4]), sys.argv[5])


def serve(family, addr, port, banner):
    s = socket.socket(family, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if family == socket.AF_INET6:
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    s.bind((addr, port))
    s.listen(64)
    while True:
        c, _ = s.accept()
        try:
            c.sendall(banner.encode() + b"\n")
        except OSError:
            pass
        c.close()


def serve_udp(addr, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind((addr, port))
    while True:
        _, peer = s.recvfrom(512)
        s.sendto(b"decoy-udp\n", peer)


for args in [(socket.AF_INET, "127.0.0.1", link, "link-ok"),
             (socket.AF_INET, host_ip, link, "decoy-lan-linkport"),
             (socket.AF_INET, "0.0.0.0", decoy, "decoy-any"),
             (socket.AF_INET6, "::1", decoy6, "decoy-v6")]:
    threading.Thread(target=serve, args=args, daemon=True).start()
threading.Thread(target=serve_udp, args=("127.0.0.1", decoy_udp), daemon=True).start()
threading.Event().wait()
