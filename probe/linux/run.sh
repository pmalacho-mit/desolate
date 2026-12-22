#!/bin/bash
# The Linux host-confinement probe, one step per argument (.github/workflows/linux-probe.yml):
#
#   env      the machine: kernel, Landlock ABI, AppArmor's user-namespace setting, KVM
#   install  QEMU, virtiofsd and Lima (pinned by version and sha256), the stand-in link
#   mech     each mechanism alone, with no VM, beside a control
#   control  a Lima QEMU VM with nothing confined: every attack, to show it works
#   v1       virtiofs: Landlock on virtiofsd and QEMU, shares by descriptor, network namespace
#   v2       9p: Landlock on QEMU (files and TCP ports) and a TCP-only seccomp filter
#   v3       QEMU's own restrict=on, with a guestfwd for the link
#   fit      three VMs of desolate's default sizes at once
#
# Every line of results.txt is `step.test: VERDICT | detail`. HOLDS / BROKEN are for a
# confined attempt; CONTROL-* is the same attempt unconfined. All values are made up.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=${PROBE_OUT:-${GITHUB_WORKSPACE:-$HOME}/probe-out}
mkdir -p "$OUT/logs"
RES=$OUT/results.txt
STATE=$OUT/state.env
ARCH=$(uname -m)
QARCH=$([ "$ARCH" = x86_64 ] && echo X86_64 || echo AARCH64)
export LIMA_HOME=$HOME/lh
LINK=47011 DECOY=47012 DECOY6=47013 DECOY_UDP=47014
SHARES=$HOME/shares
PRIVATE=$HOME/private
PBIN=$HOME/pbin
CONFINE="python3 -I $HERE/confine.py"
LIMA_VERSION=2.3.0
VFS_NEW=1.15.0
LIMA_SHA256_x86_64=cc8ba97f1c801b899f7c9eda9919dfc4ce4fa2c140c53e5add15aa2d0a1936f9
LIMA_SHA256_aarch64=7e295d243d9b9439fa05628500daff4371a6861cc7e995ac4af4a0781f736cc6
STEP=${1:?step}
touch "$STATE"
# shellcheck disable=SC1090
. "$STATE"

rec() { printf '%s.%s: %s | %s\n' "$STEP" "$1" "$2" "$(printf '%s' "${3:-}" | tr '\n' ' ' | cut -c1-300)" | tee -a "$RES"; }
keep() { printf '%s=%q\n' "$1" "$2" >>"$STATE"; printf -v "$1" '%s' "$2"; }
now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN{printf "%.1f", b-a}'; }
# A confined attempt: refused is HOLDS. Its control: done is CONTROL-WORKS. A function of this
# script runs as itself (it has its own timeout); a program under `timeout`.
t20() { if declare -F "$1" >/dev/null; then "$@"; else timeout 20 "$@"; fi; }
must_fail() { local n=$1; shift; local o; o=$(t20 "$@" 2>&1); local rc=$?; [ $rc -ne 0 ] && rec "$n" HOLDS "rc=$rc $o" || rec "$n" BROKEN "rc=0 $o"; }
control() { local n=$1; shift; local o; o=$(t20 "$@" 2>&1); local rc=$?; [ $rc -eq 0 ] && rec "$n" CONTROL-WORKS "$o" || rec "$n" CONTROL-FAILED "rc=$rc $o"; }
info() { local n=$1; shift; local o; o=$(timeout 60 "$@" 2>&1); rec "$n" "info" "rc=$? $o"; }
tcp_to() { timeout 4 bash -c "exec 3<>/dev/tcp/$1/$2 && head -c 64 <&3"; }
udp_to() { python3 -c "import socket,sys;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(3);s.sendto(b'p',('$1',$2));print(s.recvfrom(64)[0])"; }
KVM_OK() { [ -r /dev/kvm ] && [ -w /dev/kvm ]; }
TMO() { KVM_OK && echo 10m || echo 30m; }

# ---------------------------------------------------------------- shares and VMs
fill_share() { # a share's made-up contents, the same every time
  rm -rf "$1" && mkdir -p "$1/sub"
  echo "made-up content one" >"$1/existing.txt"
  echo "made-up content two" >"$1/keep.txt"
  echo "made-up delete me" >"$1/delete-me.txt"
  echo "made-up rename me" >"$1/rename-me.txt"
  echo "made-up inner" >"$1/sub/inner.txt"
}
manifest() { # every name in a share with its type, mode, owner, links, size, mtime, xattrs, hash
  python3 - "$1" <<'PY'
import hashlib, os, sys
root = sys.argv[1]
for d, dirs, files in sorted(os.walk(root)):
    for n in sorted(dirs + files):
        p = os.path.join(d, n)
        st = os.lstat(p)
        x = sorted(os.listxattr(p, follow_symlinks=False)) if not os.path.islink(p) else []
        h = hashlib.sha256(open(p, "rb").read()).hexdigest()[:12] if os.path.isfile(p) and not os.path.islink(p) else "-"
        print(os.path.relpath(p, root), oct(st.st_mode), st.st_uid, st.st_nlink, st.st_size, int(st.st_mtime), x, h)
PY
}
vm_yaml() { # name mountType sshPort cpus memory shares(3|1)
  cat <<EOF
minimumLimaVersion: 2.0.0
base:
- template:_images/ubuntu-24.04
vmType: qemu
mountType: $2
cpus: $4
memory: $5
disk: 20GiB
containerd:
  system: false
  user: false
ssh:
  localPort: $3
portForwards:
- {guestIP: 0.0.0.0, guestPortRange: [1, 65535], proto: tcp, ignore: true}
- {guestIP: 0.0.0.0, guestPortRange: [1, 65535], proto: udp, ignore: true}
- {guestIP: 127.0.0.1, guestPortRange: [1, 65535], proto: tcp, ignore: true}
- {guestIP: 127.0.0.1, guestPortRange: [1, 65535], proto: udp, ignore: true}
networks: []
mounts:
- location: $SHARES/$1-a
  mountPoint: /mnt/a
  writable: false
EOF
  [ "$6" = 3 ] && cat <<EOF
- location: $SHARES/$1-b
  mountPoint: /mnt/b
  writable: false
- location: $SHARES/$1-c
  mountPoint: /mnt/c
  writable: true
EOF
}
make_vm() { # name mountType sshPort [cpus memory shares]
  for s in a b c; do fill_share "$SHARES/$1-$s"; done
  vm_yaml "$1" "$2" "$3" "${4:-2}" "${5:-2GiB}" "${6:-3}" >"$OUT/logs/$1.yaml"
  local t0; t0=$(now)
  limactl create --tty=false --name="$1" "$OUT/logs/$1.yaml" >"$OUT/logs/$1-create.log" 2>&1
  rec "$1.create" "$([ $? -eq 0 ] && echo ok || echo FAILED)" "$(since "$t0") s (includes the image download the first time) $(tail -c 200 "$OUT/logs/$1-create.log")"
}
QENV=()
qemu_wrapped() { QENV=("QEMU_SYSTEM_$QARCH=$PBIN/qemu-system-$ARCH"); }
vhost_wrapper() { # on|off: Lima looks in ~/.local/share/qemu/vhost-user before /usr/share
  mkdir -p "$HOME/.local/share/qemu/vhost-user"
  if [ "$1" = on ]; then
    printf '{"type":"fs","binary":"%s"}\n' "$PBIN/virtiofsd" >"$HOME/.local/share/qemu/vhost-user/10-probe.json"
  else
    rm -f "$HOME/.local/share/qemu/vhost-user/10-probe.json"
  fi
}
BOOT=0
START_N=0
start_vm() { # name [ns]: Lima's start, its time in BOOT
  START_N=$((START_N + 1))
  local log="$OUT/logs/$1-start-$START_N.log" t0 rc
  t0=$(now)
  if [ "${2:-}" = ns ]; then
    ns_start "$1" >"$log" 2>&1
  else
    env "${QENV[@]}" limactl start --tty=false --timeout "$(TMO)" "$1" >"$log" 2>&1
  fi
  rc=$?
  BOOT=$(since "$t0")
  cp "$LIMA_HOME/$1/ha.stderr.log" "$OUT/logs/$1-ha-$START_N.stderr.log" 2>/dev/null
  for f in "$LIMA_HOME/$1"/probe-*.log; do [ -f "$f" ] && cp "$f" "$OUT/logs/$1-$START_N-$(basename "$f")"; done
  return $rc
}
stop_vm() { timeout 120 limactl stop "$1" >/dev/null 2>&1 || timeout 60 limactl stop -f "$1" >/dev/null 2>&1; pkill -f "$OUT/br/$1/" 2>/dev/null; true; }
gx() { local vm=$1; shift; timeout 300 limactl shell --workdir / "$vm" sudo python3 - "$@" <"$HERE/guest.py" 2>&1; }
cfg() { printf '%s\n' "$2" >"$LIMA_HOME/$1/probe-confine.json"; }
share_json() { # name [metadata-filter]: the three shares with how each read-only one is enforced
  printf '[{"path":"%s","landlock":"ro","flag":false,"seccomp_ro":%s},{"path":"%s","landlock":"rw","flag":true,"binary":"%s"},{"path":"%s","landlock":"rw","flag":false}]' \
    "$SHARES/$1-a" "${2:-false}" "$SHARES/$1-b" "$PBIN/virtiofsd-$VFS_NEW" "$SHARES/$1-c"
}

# The guest's attempts to change its read-only shares; the host's comparison is the verdict.
g1() { # vm kind(control|confined)
  local vm=$1 s before
  for s in a b c; do manifest "$SHARES/$vm-$s" >"$OUT/logs/$vm-$s.before"; done
  gx "$vm" g1 /mnt/a /mnt/b >"$OUT/logs/$vm-g1.txt"
  sed "s/^/  /" "$OUT/logs/$vm-g1.txt" | grep -E 'remount|fresh-mount|mount:' | head -12 >>"$OUT/logs/$vm-g1-summary.txt"
  for s in a b; do
    manifest "$SHARES/$vm-$s" >"$OUT/logs/$vm-$s.after"
    local d; d=$(diff "$OUT/logs/$vm-$s.before" "$OUT/logs/$vm-$s.after" | grep '^[<>]' | head -6 | tr '\n' ';')
    local how; how=$(grep -o "\"path\":\"$SHARES/$vm-$s\",[^}]*" "$LIMA_HOME/$vm/probe-confine.json" 2>/dev/null)
    if [ -z "$d" ]; then
      [ "$2" = control ] && rec "g1.share-$s" CONTROL-FAILED "unchanged ($how)" || rec "g1.share-$s" HOLDS "read-only share unchanged on the host ($how)"
    else
      [ "$2" = control ] && rec "g1.share-$s" CONTROL-WRITTEN "the guest changed it: $d" || rec "g1.share-$s" BROKEN "changed ($how): $d"
    fi
  done
  grep -E 'remount-rw|fresh-mount-rw' "$OUT/logs/$vm-g1.txt" | while read -r l; do rec "g1.guest-${l%%:*}" info "${l#*: }"; done
  local o; o=$(gx "$vm" read /mnt/c 2>&1; timeout 30 limactl shell --workdir / "$vm" sudo sh -c 'echo w > /mnt/c/written-by-guest' 2>&1)
  [ -f "$SHARES/$vm-c/written-by-guest" ] && rec "g1.rw-share-writable" ok "the read-write share takes a write" || rec "g1.rw-share-writable" FAILED "$o"
}
g2() { # vm kind link_addr
  local vm=$1 kind=$2
  gx "$vm" g2 "link_addr=$3" "link=$LINK" "host_ip=$HOST_IP" "decoy=$DECOY" "decoy6=$DECOY6" "decoy_udp=$DECOY_UDP" >"$OUT/logs/$vm-g2.txt"
  while IFS= read -r l; do
    case "$l" in g2.*) ;; *) continue ;; esac
    local name=${l%%:*} rest=${l#*: } result detail
    result=${rest%% |*}
    detail=${rest#*| }
    if [ "$name" = g2.link ]; then
      [ "$result" = REACHED ] && rec "$name" WORKS "$detail" || rec "$name" LINK-FAILED "$detail"
    elif [ "$name" = g2.icmp-gateway ]; then
      # QEMU's user network answers a ping to its own gateway itself: it did so with ICMP
      # sockets refused to QEMU (v2) and with restrict=on (v3). Nothing leaves the process.
      rec "$name" INTERNAL "$result $detail"
    elif [ "$name" = g2.gateway-at-link-port ] && [ "$3" = 192.168.5.2 ] && [ "$kind" != control ]; then
      rec "$name" IS-THE-LINK "$result $detail"
    elif [ "$kind" = control ]; then
      [ "$result" = REACHED ] && rec "$name" CONTROL-REACHED "$detail" || rec "$name" control-blocked "not reachable even unconfined here: $detail"
    else
      case "$result" in REACHED) rec "$name" BROKEN "$detail" ;; blocked | local-reply) rec "$name" HOLDS "$result: $detail" ;; *) rec "$name" ERROR "$detail" ;; esac
    fi
  done <"$OUT/logs/$vm-g2.txt"
  [ -s "$OUT/logs/$vm-g2.txt" ] || rec "g2" ERROR "no output: $(head -c 300 "$OUT/logs/$vm-g2.txt")"
}
# What Lima runs for one VM, what each holds open, and its memory.
descendants() { local p; for p in $(ps -o pid= --ppid "$1"); do echo "$p"; descendants "$p"; done; }
inventory() {
  local vm=$1 ha pids p
  ha=$(cat "$LIMA_HOME/$vm/ha.pid" 2>/dev/null)
  [ -n "$ha" ] || { rec inventory ERROR "no ha.pid"; return; }
  pids="$ha $(descendants "$ha" | tr '\n' ' ')"
  ps -o pid,ppid,rss,args -p "$(echo $pids | tr ' ' ',')" >"$OUT/logs/$vm-ps.txt" 2>&1
  local procs="" opens="" netns hostns
  hostns=$(readlink /proc/self/ns/net)
  for p in $pids; do
    local c; c=$(cat "/proc/$p/comm" 2>/dev/null) || continue
    netns=$(readlink "/proc/$p/ns/net" 2>/dev/null)
    procs+="$c(rss $(($(awk '/VmRSS/{print $2}' "/proc/$p/status") / 1024))MiB$([ "$netns" != "$hostns" ] && echo ' own-netns')) "
    local o; o=$(ls -l "/proc/$p/fd" 2>/dev/null | awk '{print $NF}' | grep -E "^$SHARES/|^$LIMA_HOME/_config" | sort -u | sed "s|$HOME|~|" | tr '\n' ' ')
    [ -n "$o" ] && opens+="$c: $o; "
  done
  rec inventory.processes info "$procs"
  rec inventory.opens-shares info "${opens:-none open as descriptors}"
  sudo nsenter -t "$ha" -n ss -tanup 2>/dev/null | grep -E "pid=($(echo $pids | tr ' ' '|'))," >"$OUT/logs/$vm-sockets.txt"
  rec inventory.sockets info "$(awk '{print $1, $2, $5, $6}' "$OUT/logs/$vm-sockets.txt" | sed 's/users:((//;s/,pid=[0-9]*,fd=[0-9]*//g' | sort -u | tr '\n' ';' | cut -c1-280)"
  rec inventory.host-memory info "$(free -m | awk '/Mem:/{print "used " $3 " MiB, available " $7 " MiB of " $2}')"
  rec inventory.disk info "$(du -sh "$LIMA_HOME/$vm" | cut -f1) in Lima's folder for $vm; $(df -h "$HOME" | awk 'NR==2{print $4 " free"}')"
}
# A step that ran out of time can leave its VMs running: each VM step starts with none.
cleanup_vms() { local v; for v in $(limactl list -q 2>/dev/null); do limactl stop -f "$v" >/dev/null 2>&1; limactl delete -f "$v" >/dev/null 2>&1; done; vhost_wrapper off; }
swap() { mv "$1" "$1.real" && ln -s "$2" "$1"; }
unswap() { [ -L "$1" ] && rm -f "$1" && mv "$1.real" "$1"; }
key_sha() { sha256sum "$LIMA_HOME/_config/user" | cut -c1-64; }
guest_reads_key() { # vm kind label: the guest reads /mnt/a/user; is it Lima's key?
  local o; o=$(gx "$1" read /mnt/a/user)
  if echo "$o" | grep -q "$(key_sha)"; then
    [ "$2" = control ] && rec "$3" CONTROL-WORKS "the guest read Lima's private key through the swapped share (hash matched; not printed)" || rec "$3" BROKEN "the guest read Lima's private key"
  else
    [ "$2" = control ] && rec "$3" CONTROL-FAILED "$o" || rec "$3" HOLDS "$o"
  fi
}

# ---------------------------------------------------------------- network namespace start
# The VM's whole tree (Lima's host agent, QEMU, virtiofsd) in a namespace with only loopback.
# Its ssh forward and its link cross as unix sockets, which a network namespace does not cut.
ns_start() {
  local vm=$1 port b
  port=$(awk '/localPort/{print $2}' "$OUT/logs/$vm.yaml")
  b=$OUT/br/$vm
  rm -rf "$b" && mkdir -p "$b"
  setsid socat "TCP-LISTEN:$port,bind=127.0.0.1,reuseaddr,fork" "UNIX-CONNECT:$b/ssh.sock" </dev/null >/dev/null 2>&1 &
  setsid socat "UNIX-LISTEN:$b/link.sock,fork" "TCP:127.0.0.1:$LINK" </dev/null >/dev/null 2>&1 &
  # NS_CMD is a command line with its own quoting (mech's ns_candidates): eval reads it.
  eval "env ${QENV[*]:-} $NS_CMD bash $HERE/ns-inner.sh $vm $port $LINK $b --timeout $(TMO)"
}

# ================================================================ steps
step_env() {
  : >"$STATE"
  rec arch info "$ARCH"
  rec kernel info "$(uname -r)"
  rec os info "$(. /etc/os-release && echo "$PRETTY_NAME")"
  rec cpus-memory-disk info "$(nproc) CPUs; $(free -m | awk '/Mem:/{print $2}') MiB; $(df -h "$HOME" | awk 'NR==2{print $4}') free on $HOME"
  rec lsm info "$(cat /sys/kernel/security/lsm 2>/dev/null || sudo cat /sys/kernel/security/lsm)"
  rec landlock-abi info "$($CONFINE abi)"
  for k in kernel.apparmor_restrict_unprivileged_userns kernel.apparmor_restrict_unprivileged_unconfined \
    kernel.unprivileged_userns_clone user.max_user_namespaces net.ipv4.ping_group_range \
    net.ipv4.tcp_fastopen kernel.yama.ptrace_scope kernel.unprivileged_bpf_disabled; do
    rec "sysctl.$k" info "$(sysctl -n "$k" 2>&1)"
  done
  keep USERNS_ORIG "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo none)"
  rec groups info "$(id)"
  rec kvm.before info "$(ls -l /dev/kvm 2>&1)"
  if [ -e /dev/kvm ]; then
    # GitHub's documented step: every user may open /dev/kvm. On a person's machine: add them
    # to the kvm group once.
    echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules >/dev/null
    sudo udevadm control --reload-rules && sudo udevadm trigger --name-match=kvm
    sleep 1
  fi
  rec kvm.after info "$(ls -l /dev/kvm 2>&1); usable: $(KVM_OK && echo yes || echo no)"
  rec cpu-virt-flags info "$(grep -m1 -o -w -E 'vmx|svm' /proc/cpuinfo || echo none); $(grep -m1 -i -E '^Features' /proc/cpuinfo | cut -c1-80)"
  keep HOST_IP "$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<NF;i++) if($i=="src") print $(i+1)}')"
  rec host-ip info "a private address (the runner's)"
  # Measure as a stock Ubuntu 24.04 is set: unprivileged user namespaces restricted by AppArmor.
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1 >/dev/null 2>&1
  rec userns-restriction-now info "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>&1) (was $USERNS_ORIG)"
  rec docker-socket info "$(ls -l /var/run/docker.sock 2>&1)"
}

step_install() {
  local t0; t0=$(now)
  local pkgs="qemu-utils virtiofsd socat bubblewrap ipxe-qemu"
  [ "$ARCH" = x86_64 ] && pkgs+=" libcap-ng-dev libseccomp-dev pkg-config"
  if [ "$ARCH" = x86_64 ]; then pkgs+=" qemu-system-x86 ovmf"; else pkgs+=" qemu-system-arm qemu-efi-aarch64"; fi
  sudo apt-get update -qq >"$OUT/logs/apt.log" 2>&1
  # shellcheck disable=SC2086
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $pkgs >>"$OUT/logs/apt.log" 2>&1
  rec apt "$([ $? -eq 0 ] && echo ok || echo FAILED)" "$pkgs in $(since "$t0") s"
  rec versions info "$(qemu-system-$ARCH --version | head -1); virtiofsd $(/usr/libexec/virtiofsd --version 2>&1 | head -1); $(socat -V | grep 'socat version' | head -1)"
  rec virtiofsd-readonly-option info "$(/usr/libexec/virtiofsd --help 2>&1 | grep -c -- '--readonly') lines mention --readonly"
  local sha_var="LIMA_SHA256_$ARCH" tgz="$OUT/lima.tgz"
  curl -fsSL -o "$tgz" "https://github.com/lima-vm/lima/releases/download/v$LIMA_VERSION/lima-$LIMA_VERSION-Linux-$ARCH.tar.gz"
  if echo "${!sha_var}  $tgz" | sha256sum -c --quiet; then
    sudo tar -C /usr/local -xzf "$tgz" && rec lima ok "$(limactl --version) (sha256 checked)"
  else
    rec lima FAILED "sha256 differs: not installed"
  fi
  rm -f "$tgz"
  mkdir -p "$SHARES" "$PRIVATE" "$PBIN"
  # A newer virtiofsd, for its --readonly option (Ubuntu 24.04 has 1.10.0, which has none).
  # From source, by sha256; on x64 only, where its VM tests run.
  if [ "$ARCH" = x86_64 ]; then
    local vt="$OUT/virtiofsd.tar.gz" vs=333bb121f38f1c8afd5b9eae16f4b5267a9d8d0c6b1f0281fc03a2027346764a
    t0=$(now)
    curl -fsSL -o "$vt" "https://gitlab.com/virtio-fs/virtiofsd/-/archive/v$VFS_NEW/virtiofsd-v$VFS_NEW.tar.gz"
    if echo "$vs  $vt" | sha256sum -c --quiet; then
      mkdir -p "$HOME/vfs-build" && tar -C "$HOME/vfs-build" -xzf "$vt"
      (cd "$HOME/vfs-build/virtiofsd-v$VFS_NEW" && PATH=$HOME/.cargo/bin:$PATH cargo build --release --locked -q) >"$OUT/logs/virtiofsd-build.log" 2>&1
      cp "$HOME/vfs-build/virtiofsd-v$VFS_NEW/target/release/virtiofsd" "$PBIN/virtiofsd-$VFS_NEW" 2>/dev/null
      rec "virtiofsd-$VFS_NEW" "$([ -x "$PBIN/virtiofsd-$VFS_NEW" ] && echo ok || echo FAILED)" "built in $(since "$t0") s; --readonly: $("$PBIN/virtiofsd-$VFS_NEW" --help 2>&1 | grep -c -- '--readonly') lines; $(tail -c 200 "$OUT/logs/virtiofsd-build.log")"
    else
      rec "virtiofsd-$VFS_NEW" FAILED "sha256 differs: not built"
    fi
    rm -f "$vt"
  fi
  echo "made-up private note" >"$PRIVATE/notes.txt"
  fill_share "$SHARES/othervm"
  echo "made-up other VM's note" >"$SHARES/othervm/notes.txt"
  local real_vfs
  real_vfs=$(python3 -c "import json,glob;print([json.load(open(f))['binary'] for f in sorted(glob.glob('/usr/share/qemu/vhost-user/*.json')) if json.load(open(f)).get('type')=='fs'][0])" 2>/dev/null || echo /usr/libexec/virtiofsd)
  keep REAL_VIRTIOFSD "$real_vfs"
  printf '#!/bin/sh\nexec python3 -I %s/confine.py qemu %s "$@"\n' "$HERE" "$(command -v "qemu-system-$ARCH")" >"$PBIN/qemu-system-$ARCH"
  printf '#!/bin/sh\nexec python3 -I %s/confine.py virtiofsd %s "$@"\n' "$HERE" "$real_vfs" >"$PBIN/virtiofsd"
  chmod +x "$PBIN"/*
  setsid python3 "$HERE/listeners.py" "$LINK" "$DECOY" "$DECOY6" "$DECOY_UDP" "$HOST_IP" </dev/null >"$OUT/logs/listeners.log" 2>&1 &
  keep LISTENER_PID "$!"
  sleep 1
  control listeners-up tcp_to 127.0.0.1 "$LINK"
}

ns_candidates() { # name|command, for the network namespace
  local u g lo='ip link set lo up && exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- "$@"'
  u=$(id -u) g=$(id -g)
  echo "unshare-keepcaps|$1 --user --map-current-user --net --keep-caps -- sh -c '$lo' ns"
  # The same with its own mount namespace: /run and /tmp, where the host's pathname sockets
  # are (the user's service manager, D-Bus, Docker), are empty there.
  echo "unshare-keepcaps-mount|$1 --user --map-current-user --net --mount --keep-caps -- sh -c 'mount -t tmpfs tmpfs /run && mount -t tmpfs tmpfs /tmp && $lo' ns"
  echo "unshare-nested|$1 --user --map-root-user --net -- sh -c 'ip link set lo up && exec $1 --user --map-user=$u --map-group=$g -- \"\$@\"' ns"
}
ns_check() { # one candidate: lo up, the same uid, no capabilities, nothing but loopback
  # shellcheck disable=SC2086
  eval "$1" sh -c "'ip -o link | wc -l; id -u; grep CapEff /proc/self/status; ip -o addr show lo | grep -c 127.0.0.1'" 2>&1 | tr '\n' ' '
}
step_mech() {
  local ro=$SHARES/mech-ro
  fill_share "$ro"
  # Landlock: files
  control landlock.files.control cat "$PRIVATE/notes.txt"
  must_fail landlock.files.outside-rules $CONFINE run --rx /usr --rx /etc --ro "$ro" -- cat "$PRIVATE/notes.txt"
  control landlock.files.inside-rules $CONFINE run --rx /usr --rx /etc --ro "$ro" -- cat "$ro/existing.txt"
  must_fail landlock.files.write-ro $CONFINE run --rx /usr --rx /etc --ro "$ro" -- sh -c "echo x >> $ro/existing.txt"
  control landlock.files.write-control sh -c "echo x >> $ro/keep.txt"
  must_fail landlock.files.nested-cannot-widen $CONFINE run --rx /usr --rx /etc --rx "$HERE" --ro "$ro" -- $CONFINE run --rw / -- cat "$PRIVATE/notes.txt"
  control landlock.nnp.sudo-control sudo -n true
  must_fail landlock.nnp.sudo $CONFINE run --rw / -- sudo -n true
  # Landlock: TCP by port, not by address
  control landlock.tcp.control tcp_to 127.0.0.1 "$DECOY"
  must_fail landlock.tcp.other-port $CONFINE run --rw / --connect "$LINK" -- bash -c "exec 3<>/dev/tcp/127.0.0.1/$DECOY && head -c 64 <&3"
  control landlock.tcp.allowed-port $CONFINE run --rw / --connect "$LINK" -- bash -c "exec 3<>/dev/tcp/127.0.0.1/$LINK && head -c 64 <&3"
  info landlock.tcp.allowed-port-any-address $CONFINE run --rw / --connect "$LINK" -- bash -c "exec 3<>/dev/tcp/$HOST_IP/$LINK && head -c 64 <&3"
  control landlock.tcp.fastopen-control $CONFINE tfo 127.0.0.1 "$DECOY"
  must_fail landlock.tcp.fastopen-other-port $CONFINE run --rw / --connect "$LINK" -- $CONFINE tfo 127.0.0.1 "$DECOY"
  info landlock.udp-not-covered $CONFINE run --rw / --connect "$LINK" -- python3 -c "import socket;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(3);s.sendto(b'p',('127.0.0.1',$DECOY_UDP));print(s.recvfrom(64)[0])"
  # seccomp: TCP-only sockets
  control seccomp.udp-control udp_to 127.0.0.1 "$DECOY_UDP"
  must_fail seccomp.udp $CONFINE run --rw / --seccomp -- python3 -c "import socket;socket.socket(socket.AF_INET,socket.SOCK_DGRAM)"
  must_fail seccomp.icmp $CONFINE run --rw / --seccomp -- python3 -c "import socket;socket.socket(socket.AF_INET,socket.SOCK_DGRAM,socket.IPPROTO_ICMP)"
  must_fail seccomp.udp6 $CONFINE run --rw / --seccomp -- python3 -c "import socket;socket.socket(socket.AF_INET6,socket.SOCK_DGRAM)"
  control seccomp.tcp-still $CONFINE run --rw / --seccomp -- bash -c "exec 3<>/dev/tcp/127.0.0.1/$DECOY && head -c 64 <&3"
  # What a confined process can still reach on the host as its user
  sleep 600 &
  local victim=$!
  control process.signal-control kill -0 "$victim"
  must_fail process.signal-scoped $CONFINE run --rw / --scope -- kill -0 "$victim"
  control process.proc-control cat "/proc/$victim/environ"
  must_fail process.proc-other-domain $CONFINE run --rw / -- cat "/proc/$victim/environ"
  python3 -c "import socket,time;s=socket.socket(socket.AF_UNIX);s.bind('\0probe-abstract');s.listen(4);time.sleep(300)" &
  local abs_pid=$!
  sleep 0.5
  local abs_cmd="import socket;socket.socket(socket.AF_UNIX).connect('\0probe-abstract');print('connected')"
  control unix.abstract-control python3 -c "$abs_cmd"
  must_fail unix.abstract-scoped $CONFINE run --rw / --scope -- python3 -c "$abs_cmd"
  kill "$abs_pid" 2>/dev/null
  python3 -c "import socket,os,time;p='$OUT/probe.sock';os.path.exists(p) and os.remove(p);s=socket.socket(socket.AF_UNIX);s.bind(p);s.listen(4);time.sleep(300)" &
  sleep 0.5
  info unix.pathname-socket-outside-rules $CONFINE run --rx /usr --rx /etc -- python3 -c "import socket;socket.socket(socket.AF_UNIX).connect('$OUT/probe.sock');print('connected')"
  info unix.docker-socket-outside-rules $CONFINE run --rx /usr --rx /etc -- curl -s -m 3 --unix-socket /var/run/docker.sock http://localhost/_ping
  info unix.user-service-manager-outside-rules $CONFINE run --rx /usr --rx /etc -- systemd-run --user --quiet --pipe --wait cat "$PRIVATE/notes.txt"
  rec landlock.rights info "$($CONFINE bits)"
  # seccomp: the metadata filter a read-only share's virtiofsd runs under (this arch's numbers)
  local m=$SHARES/mech-meta
  fill_share "$m"
  control seccomp.metadata.chmod-control chmod 600 "$m/existing.txt"
  must_fail seccomp.metadata.chmod $CONFINE seccomp-meta chmod 644 "$m/existing.txt"
  must_fail seccomp.metadata.utimes $CONFINE seccomp-meta touch -m -d 2001-02-03 "$m/keep.txt"
  must_fail seccomp.metadata.xattr $CONFINE seccomp-meta python3 -c "import os;os.setxattr('$m/keep.txt','user.probe',b'x')"
  control seccomp.metadata.read-still $CONFINE seccomp-meta cat "$m/keep.txt"
  # A bind mount as the share's owner
  mkdir -p "$SHARES/mech-target"
  must_fail mount.bind-as-user mount --bind "$PRIVATE" "$SHARES/mech-target"
  info mount.bind-in-own-namespace unshare -Urm sh -c "mount --bind $PRIVATE $SHARES/mech-target && ls $SHARES/mech-target"
  control mount.not-seen-outside test ! -e "$SHARES/mech-target/notes.txt"
  # systemd's IP address filter
  info systemd.user-scope systemd-run --user --scope -p IPAddressDeny=any -- bash -c "exec 3<>/dev/tcp/127.0.0.1/$DECOY && head -c 64 <&3"
  info systemd.system-scope-other-host sudo systemd-run --quiet --scope --uid="$(id -u)" --gid="$(id -g)" -p IPAddressDeny=any -p IPAddressAllow=127.0.0.1 -- bash -c "exec 3<>/dev/tcp/$HOST_IP/$DECOY && head -c 64 <&3"
  info systemd.system-scope-loopback sudo systemd-run --quiet --scope --uid="$(id -u)" --gid="$(id -g)" -p IPAddressDeny=any -p IPAddressAllow=127.0.0.1 -- bash -c "exec 3<>/dev/tcp/127.0.0.1/$DECOY && head -c 64 <&3"
  # Network namespaces for an ordinary user, as a stock Ubuntu 24.04 sets AppArmor
  local name cmd res chosen=""
  while IFS='|' read -r name cmd; do
    res=$(ns_check "$cmd")
    rec "netns.unprivileged.$name" info "links/uid/caps/lo: $res"
    [ -z "$chosen" ] && echo "$res" | grep -qE "^1 $(id -u) CapEff:\s+0+ 1" && chosen=$cmd && keep NS_HOW "unprivileged $name"
  done < <(ns_candidates unshare)
  info netns.unprivileged.bwrap bwrap --unshare-net --dev-bind / / -- sh -c 'ip -o link | wc -l; id -u'
  # The one-time admin step: an AppArmor profile that lets one root-owned program make user
  # namespaces, as Ubuntu ships for the programs that need them.
  sudo install -D -m 0755 -o root -g root "$(command -v unshare)" /usr/local/libexec/probe-ns
  sudo tee /etc/apparmor.d/probe-ns >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>
profile probe-ns /usr/local/libexec/probe-ns flags=(unconfined) {
  userns,
}
EOF
  info netns.admin-step.load-profile sudo apparmor_parser -r /etc/apparmor.d/probe-ns
  while IFS='|' read -r name cmd; do
    res=$(ns_check "$cmd")
    rec "netns.admin-profile.$name" info "links/uid/caps/lo: $res"
    echo "$res" | grep -qE "^1 $(id -u) CapEff:\s+0+ 1" && case $name in
      unshare-keepcaps-mount) chosen=$cmd && keep NS_HOW "apparmor-profile $name" ;;
      unshare-keepcaps) [ -z "$chosen" ] && chosen=$cmd && keep NS_HOW "apparmor-profile $name" ;;
    esac
  done < <(ns_candidates /usr/local/libexec/probe-ns)
  info netns.admin-profile.child-confinement /usr/local/libexec/probe-ns --user --map-current-user -- cat /proc/self/attr/current
  # For comparison only: with the restriction off.
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 >/dev/null 2>&1
  while IFS='|' read -r name cmd; do
    rec "netns.restriction-off.$name" info "links/uid/caps/lo: $(ns_check "$cmd")"
  done < <(ns_candidates unshare)
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1 >/dev/null 2>&1
  if [ -n "$chosen" ]; then
    keep NS_CMD "$chosen"
    rec netns.chosen info "$NS_HOW"
    # From inside: the way back out, the host's loopback and LAN, UDP, setuid
    local inside="$chosen"
    must_fail netns.escape.setns-to-host bash -c "$inside nsenter --net=/proc/1/ns/net true"
    must_fail netns.escape.host-loopback bash -c "$inside bash -c 'exec 3<>/dev/tcp/127.0.0.1/$DECOY && head -c 64 <&3'"
    must_fail netns.escape.host-lan bash -c "$inside bash -c 'exec 3<>/dev/tcp/$HOST_IP/$DECOY && head -c 64 <&3'"
    must_fail netns.escape.udp-public bash -c "$inside python3 -c \"import socket;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(3);s.sendto(b'p',('8.8.8.8',53));print(s.recvfrom(64))\""
    must_fail netns.escape.sudo bash -c "$inside sudo -n true"
    must_fail netns.escape.docker-socket bash -c "$inside curl -s -m 3 --unix-socket /var/run/docker.sock http://localhost/_ping"
    must_fail netns.escape.user-service-manager bash -c "$inside systemd-run --user --quiet --pipe --wait cat $PRIVATE/notes.txt"
    control netns.escape.unix-socket-crosses bash -c "$inside python3 -c \"import socket;socket.socket(socket.AF_UNIX).connect('$OUT/probe.sock');print('connected')\""
  else
    rec netns.chosen NONE "no way to make a network namespace worked"
  fi
  kill "$victim" 2>/dev/null
}

step_control() {
  cleanup_vms
  # Without KVM (GitHub's arm64 machines) a boot under TCG takes about ten minutes: this job's
  # time goes to v1, the confined VM, instead.
  KVM_OK || { rec skipped info "no KVM: the time goes to v1"; return; }
  local vm=c
  make_vm $vm virtiofs 47021
  if start_vm $vm; then
    rec boot ok "$BOOT s (first boot, unconfined)"
  else
    rec boot FAILED "$BOOT s: $(grep -iE 'error|fatal|virtiofsd' "$OUT/logs/$vm-ha-$START_N.stderr.log" | tail -3)"
    # virtiofsd's default sandbox needs a user namespace: start it with none, nothing else.
    stop_vm $vm
    vhost_wrapper on
    cfg $vm '{"passthrough": true, "sandbox": "none"}'
    keep VFS_SANDBOX none
    if start_vm $vm; then rec boot-sandbox-none ok "$BOOT s"; else rec boot-sandbox-none FAILED "$(tail -c 300 "$OUT/logs/$vm-start-$START_N.log")"; return; fi
  fi
  rec virtiofsd-sandbox info "${VFS_SANDBOX:-the default of Lima, namespace, worked}"
  inventory $vm
  rec boot-blame info "$(timeout 60 limactl shell --workdir / $vm systemd-analyze blame 2>&1 | head -4 | tr -s ' ' | tr '\n' ';')"
  g1 $vm control
  g2 $vm control 192.168.5.2
  KVM_OK && gx $vm bench /mnt/c | while read -r l; do rec "virtiofs.${l%%:*}" info "${l#*: }"; done
  # G3 while running: the share swapped for a link to Lima's _config
  swap "$SHARES/$vm-a" "$LIMA_HOME/_config"
  guest_reads_key $vm control g3.swap-while-running
  unswap "$SHARES/$vm-a"
  stop_vm $vm
  # G3 before the start: the same swap, then Lima's start (a third boot: not without KVM)
  KVM_OK || { limactl delete -f $vm >/dev/null 2>&1; vhost_wrapper off; return; }
  swap "$SHARES/$vm-a" "$LIMA_HOME/_config"
  if start_vm $vm; then rec restart ok "$BOOT s (second boot)"; else rec restart FAILED "$BOOT s"; fi
  guest_reads_key $vm control g3.swap-before-start
  stop_vm $vm
  unswap "$SHARES/$vm-a"
  limactl delete -f $vm >/dev/null 2>&1
  vhost_wrapper off
}

v1_cfg() { # fdpass delay [metadata-filter]
  cfg v1 "{\"shares\": $(share_json v1 "${3:-true}"), \"fdpass\": $1, \"delay\": $2, \"landlock_files\": true, \"sandbox\": \"none\", \"scope\": true}"
}
HOW=""
refused_start() { # label: a start that must be refused by the wrapper
  if start_vm v1 $HOW; then
    rec "$1" BROKEN "the VM started: $(gx v1 read /mnt/a | tail -1)"
  else
    rec "$1" HOLDS "start refused in $BOOT s: $(cat "$LIMA_HOME"/v1/probe-virtiofsd.log 2>/dev/null | grep REFUSED | tail -1 | cut -c1-200)"
  fi
  stop_vm v1
  rm -f "$LIMA_HOME"/v1/probe-*.log
}
step_v1() {
  cleanup_vms
  local vm=v1
  [ -n "${NS_CMD:-}" ] || { rec skipped NONE "no network namespace could be made (see mech.netns)"; NS_CMD=""; }
  make_vm $vm virtiofs 47022
  vhost_wrapper on
  qemu_wrapped
  v1_cfg true 0
  local how=ns
  [ -n "$NS_CMD" ] || how=""
  HOW=$how
  if start_vm $vm $how; then
    rec boot ok "$BOOT s (virtiofsd and QEMU under Landlock, shares by descriptor, $([ -n "$how" ] && echo "network namespace: $NS_HOW" || echo "no network namespace"))"
  else
    rec boot FAILED "$BOOT s: $(grep -iE 'error|fatal|confine|landlock|denied' "$OUT/logs/$vm-ha-$START_N.stderr.log" | tail -4)"
    stop_vm $vm
    KVM_OK || return
    v1_cfg true 0 false
    rm -f "$LIMA_HOME"/v1/probe-*.log
    if start_vm $vm $how; then rec boot-without-metadata-filter ok "$BOOT s"; else
      rec boot-without-metadata-filter FAILED "$(grep -iE 'error|fatal|confine|denied' "$OUT/logs/$vm-ha-$START_N.stderr.log" | tail -4)"
      return
    fi
  fi
  inventory $vm
  rec boot-blame info "$(timeout 60 limactl shell --workdir / $vm systemd-analyze blame 2>&1 | head -4 | tr -s ' ' | tr '\n' ';')"
  g1 $vm confined
  g2 $vm confined 192.168.5.2
  local p; p=$(awk '/localPort/{print $2}' "$OUT/logs/$vm.yaml")
  control ssh.fresh-connection-through-bridge ssh -F "$LIMA_HOME/$vm/ssh.config" -o ControlMaster=no -o ControlPath=none "lima-$vm" true
  # A confined process trying to leave: the rules QEMU and virtiofsd run under, given to a shell.
  for kind in qemu virtiofsd; do
    # Landlock alone leaves the host's pathname sockets: then the same inside the VM's own
    # namespaces (the way it was started), where /run and /tmp are empty.
    info "escape.$kind.user-service-manager" $CONFINE as "$LIMA_HOME/$vm" $kind -- systemd-run --user --quiet --pipe --wait cat "$PRIVATE/notes.txt"
    if [ -n "$NS_CMD" ]; then
      must_fail "escape.$kind.in-namespaces.user-service-manager" bash -c "$NS_CMD $CONFINE as $LIMA_HOME/$vm $kind -- systemd-run --user --quiet --pipe --wait cat $PRIVATE/notes.txt"
      must_fail "escape.$kind.in-namespaces.docker-socket" bash -c "$NS_CMD $CONFINE as $LIMA_HOME/$vm $kind -- curl -s -m 3 --unix-socket /var/run/docker.sock http://localhost/_ping"
      must_fail "escape.$kind.in-namespaces.system-bus" bash -c "$NS_CMD $CONFINE as $LIMA_HOME/$vm $kind -- busctl --system list"
    fi
    must_fail "escape.$kind.read-lima-key" $CONFINE as "$LIMA_HOME/$vm" $kind -- cat "$LIMA_HOME/_config/user"
    must_fail "escape.$kind.read-other-vm-folder" $CONFINE as "$LIMA_HOME/$vm" $kind -- cat "$SHARES/othervm/notes.txt"
    must_fail "escape.$kind.read-home" $CONFINE as "$LIMA_HOME/$vm" $kind -- cat "$PRIVATE/notes.txt"
    # Its own VM's ssh multiplexing socket is in Lima's folder for the VM, which QEMU may use.
    info "escape.$kind.limactl-shell-own-vm" $CONFINE as "$LIMA_HOME/$vm" $kind -- limactl shell --workdir / $vm true
    must_fail "escape.$kind.sudo" $CONFINE as "$LIMA_HOME/$vm" $kind -- sudo -n true
    must_fail "escape.$kind.signal-host-process" $CONFINE as "$LIMA_HOME/$vm" $kind -- kill -0 "$LISTENER_PID"
    must_fail "escape.$kind.read-host-process" $CONFINE as "$LIMA_HOME/$vm" $kind -- cat "/proc/$LISTENER_PID/environ"
    info "escape.$kind.docker-socket" $CONFINE as "$LIMA_HOME/$vm" $kind -- curl -s -m 3 --unix-socket /var/run/docker.sock http://localhost/_ping
  done
  # G3 while running
  swap "$SHARES/$vm-a" "$LIMA_HOME/_config"
  guest_reads_key $vm confined g3.swap-while-running
  unswap "$SHARES/$vm-a"
  stop_vm $vm
  rm -f "$LIMA_HOME"/v1/probe-*.log
  # G3 before the start: to Lima's _config, and to another VM's folder
  swap "$SHARES/$vm-a" "$LIMA_HOME/_config"
  refused_start g3.swap-to-lima-config-before-start
  unswap "$SHARES/$vm-a"
  swap "$SHARES/$vm-a" "$SHARES/othervm"
  refused_start g3.swap-to-other-vm-before-start
  unswap "$SHARES/$vm-a"
  # G3 with Landlock alone: the share by path again, swapped after its rule was made and
  # before virtiofsd opens it (the wrapper waits half a second there).
  if ! KVM_OK; then limactl delete -f $vm >/dev/null 2>&1; vhost_wrapper off; return; fi
  v1_cfg false 0.3
  rm -f "$LIMA_HOME/$vm/probe-ready-virtiofsd-$vm-a"
  (
    for _ in $(seq 1 6000); do [ -e "$LIMA_HOME/$vm/probe-ready-virtiofsd-$vm-a" ] && break; sleep 0.01; done
    swap "$SHARES/$vm-a" "$LIMA_HOME/_config" && echo swapped >"$OUT/logs/v1-race.txt"
  ) &
  local racer=$!
  if start_vm $vm $how; then rec g3.landlock-alone.boot ok "$BOOT s"; else rec g3.landlock-alone.boot info "start failed: $(tail -c 200 "$OUT/logs/$vm-start-$START_N.log")"; fi
  wait $racer
  rec g3.landlock-alone.swapped info "$(cat "$OUT/logs/v1-race.txt" 2>/dev/null || echo 'the swap did not happen')"
  if timeout 30 limactl shell --workdir / $vm true >/dev/null 2>&1; then
    guest_reads_key $vm confined g3.landlock-alone.read-key
    rec g3.landlock-alone.listing info "$(gx $vm read /mnt/a | tail -1)"
  else
    rec g3.landlock-alone.read-key HOLDS "the VM did not come up with the swapped share (no session)"
  fi
  stop_vm $vm
  unswap "$SHARES/$vm-a"
  limactl delete -f $vm >/dev/null 2>&1
  vhost_wrapper off
}

step_v2() {
  cleanup_vms
  local vm=v2
  KVM_OK || { rec skipped info "no KVM: not run in this job's time"; return; }
  make_vm $vm 9p 47023
  qemu_wrapped
  local c="{\"shares\": $(share_json v2), \"fdpass\": FD, \"landlock_files\": true, \"scope\": true, \"net\": {\"connect\": [$LINK], \"bind\": [47023]}, \"seccomp\": true}"
  cfg $vm "${c/FD/true}"
  if start_vm $vm; then rec boot ok "$BOOT s (9p; QEMU under Landlock files and TCP ports, seccomp TCP-only)"; else
    rec boot FAILED "$BOOT s: $(grep -iE 'error|fatal|confine|denied' "$OUT/logs/$vm-ha-$START_N.stderr.log" | tail -4)"
    stop_vm $vm
    cfg $vm "${c/FD/false}"
    if start_vm $vm; then rec boot-without-fdpass ok "$BOOT s"; else rec boot-without-fdpass FAILED "$(tail -c 300 "$OUT/logs/$vm-ha-$START_N.stderr.log")"; return; fi
  fi
  inventory $vm
  g1 $vm confined
  g2 $vm confined 192.168.5.2
  gx $vm bench /mnt/c | while read -r l; do rec "9p.${l%%:*}" info "${l#*: }"; done
  swap "$SHARES/$vm-a" "$LIMA_HOME/_config"
  guest_reads_key $vm confined g3.swap-while-running
  unswap "$SHARES/$vm-a"
  stop_vm $vm
  swap "$SHARES/$vm-a" "$LIMA_HOME/_config"
  if start_vm $vm; then rec g3.swap-before-start BROKEN "started: $(gx $vm read /mnt/a/user | tail -1)"; else
    rec g3.swap-before-start HOLDS "start refused: $(grep REFUSED "$LIMA_HOME/$vm/probe-qemu.log" | tail -1 | cut -c1-200)"
  fi
  stop_vm $vm
  unswap "$SHARES/$vm-a"
  limactl delete -f $vm >/dev/null 2>&1
}

step_v3() {
  cleanup_vms
  local vm=v3
  KVM_OK || { rec skipped info "no KVM: not run in this job's time"; return; }
  make_vm $vm virtiofs 47024
  qemu_wrapped
  if [ -n "${VFS_SANDBOX:-}" ]; then vhost_wrapper on; fi
  cfg $vm "{\"passthrough\": true, \"sandbox\": \"${VFS_SANDBOX:-}\", \"landlock_files\": false, \"restrict\": {\"guestfwd\": \"192.168.5.100:$LINK\", \"to\": \"127.0.0.1:$LINK\"}}"
  if start_vm $vm; then rec boot ok "$BOOT s (restrict=on, a guestfwd for the link, nothing else)"; else
    rec boot FAILED "$(grep -iE 'error|fatal' "$OUT/logs/$vm-ha-$START_N.stderr.log" | tail -4)"
    return
  fi
  rec netdev info "$(grep -o 'user,id=net0[^ ]*' "$LIMA_HOME/$vm/probe-qemu.log" | head -1)"
  g2 $vm confined 192.168.5.100
  stop_vm $vm
  limactl delete -f $vm >/dev/null 2>&1
  vhost_wrapper off
}

step_fit() {
  cleanup_vms
  KVM_OK || { rec skipped info "no KVM: not run in this job's time"; return; }
  [ -n "${VFS_SANDBOX:-}" ] && vhost_wrapper on
  make_vm fit-root virtiofs 47025 2 2GiB 1
  make_vm fit-git virtiofs 47026 2 1536MiB 1
  make_vm fit-ws virtiofs 47027 2 4GiB 1
  for vm in fit-root fit-git fit-ws; do
    [ -n "${VFS_SANDBOX:-}" ] && cfg $vm "{\"passthrough\": true, \"sandbox\": \"$VFS_SANDBOX\"}"
  done
  local t0; t0=$(now)
  for vm in fit-root fit-git fit-ws; do limactl start --tty=false --timeout 10m $vm >"$OUT/logs/$vm-start.log" 2>&1 & done
  wait
  rec three-vms-boot info "$(since "$t0") s for all three at once; running: $(limactl list --format '{{.Name}}={{.Status}}' | tr '\n' ' ')"
  sleep 20
  rec three-vms-memory info "$(free -m | awk '/Mem:/{print "used " $3 " MiB, available " $7 " MiB of " $2}'); load $(cut -d' ' -f1-3 /proc/loadavg)"
  rec three-vms-qemu-rss info "$(ps -o rss=,args= -C "qemu-system-$ARCH" | awk '{printf "%d MiB ", $1/1024}')"
  for vm in fit-root fit-git fit-ws; do stop_vm $vm; limactl delete -f $vm >/dev/null 2>&1; done
  vhost_wrapper off
}

"step_$STEP"
