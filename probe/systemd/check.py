#!/usr/bin/env python3
"""Checks of setup/: `sudo python3 check.py STEP`, one step after `install`.

  install  the programs, then setup/setup.sh; the machine as it is
  start    who may start what, by which name
  folders  what a unit's folder may be swapped for
  inside   a stand-in in a VM's place, beside the same program outside; stops
  owners   files between VMs, by several ways of owning them
  way-out  the root VM's network
  vms      real VMs under the units (needs KVM)

results.txt: `step.name: VERDICT | detail`. HELD / OPEN are for a try under test; CONTROL-OK /
CONTROL-BAD say whether the same try works where it should. Every value is made up."""
import contextlib
import glob
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib import ETC, HERE, MARK, OUT, S, STEP, ids, outside, place_of, rec, run, show, standin, standin_off, wait_for, write  # noqa: E402

RULES = "/etc/polkit-1/rules.d"
SD = "org.freedesktop.systemd1"
MGR = f"{SD} /org/freedesktop/systemd1 {SD}.Manager"
W = "desolate-ws-01@01.service"
W2 = "desolate-ws-01@02.service"
HOME = "/var/lib/desolate"


@contextlib.contextmanager
def part(name):
    """One part of a step: if it breaks, said, and the next still runs."""
    try:
        yield
    except Exception:
        rec(f"{name}.BROKE", "FAILED", traceback.format_exc()[-600:])


def held(name, ok, detail=""):
    rec(name, "HELD" if ok else "OPEN", detail)


def control(name, ok, detail=""):
    rec(name, "CONTROL-OK" if ok else "CONTROL-BAD", detail)


# ------------------------------------------------------------------------------------ install
def step_install():
    os.makedirs(MARK, exist_ok=True)
    u, polkit = os.uname(), run("dpkg-query -W -f '${Version}' polkitd")[1]
    rec("machine", "info", f"{u.release} {run('. /etc/os-release; echo $PRETTY_NAME')[1]}; {run('systemctl --version | head -1')[1]}; polkit {polkit}; "
        f"{run('mount --version')[1]}; {run('sudo --version | head -1')[1]}; landlock/lsm {run('cat /sys/kernel/security/lsm')[1]}")
    rec("kvm", "info", run("ls -l /dev/kvm")[1])
    need = [p for p, b in [("socat", "socat"), ("nftables", "nft"), ("acl", "setfacl"), ("polkitd", "pkaction")] if not shutil.which(b)]
    if need:
        run("apt-get update -qq", timeout=300)
        rec("packages", "info", (need, run(f"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq {' '.join(need)}", timeout=300)[0]))
    run("getent group kvm || groupadd -r kvm")
    # GitHub's image leaves these writable by everyone, which would be root for any user.
    rec("open-folders", "info", run("find /usr /opt /etc -xdev \\( -type d -o -type f \\) -perm -0002 >/var/tmp/open; wc -l </var/tmp/open; head -5 /var/tmp/open", timeout=400)[1])
    run("chmod -R go-w /usr/share /usr/local /usr/lib /opt /etc 2>/dev/null", timeout=300)
    code, out = run(["bash", f"{HERE}/setup/setup.sh", "4", "4"], timeout=300)
    rec("setup", "ok" if code == 0 else "FAILED", out[-600:])
    code, out = run(["bash", f"{HERE}/setup/setup.sh", "4", "4"], timeout=300)
    rec("setup-again", "ok" if code == 0 else "FAILED", out[-600:])
    shutil.copy(f"{HERE}/standin.py", "/usr/local/libexec/desolate/standin.py")
    rec("ready", "info", show("dsl-ready.service", "ActiveState", "Result"))
    rec("views", "info", run("findmnt -rn -o TARGET,OPTIONS | grep desolate | head -3; stat -c '%n %U %a' /run/desolate/view/01-01/* /run/desolate/mine/domains/01/*")[1])
    rec("verify", "info", run(f"systemd-analyze verify {W} desolate-root.service desolate-wipe-01@01.service")[1] or "nothing said")
    rec("drop-ins", "info", show(W, "DropInPaths", "FragmentPath", "User", "RootDirectory", "PrivateNetwork"))
    for unit in (W, "desolate-root.service"):
        write(f"{OUT}/analyze-{unit}.txt", run(["systemd-analyze", "security", "--no-pager", unit])[1])
        rec(f"analyze.{unit}", "info", open(f"{OUT}/analyze-{unit}.txt").read().splitlines()[-1])
    write(f"{S}/release/file", "made-up release\n")
    # What desolate's user is, before anything is tried: nothing that is root by another name.
    d = "desolate"
    rec("who", "info", run("id", d)[1])
    held("who.sudo", run("sudo -n true", d)[0] != 0, run("sudo -n -l", d)[1])
    for sock in ("/var/run/docker.sock", "/run/containerd/containerd.sock", "/var/lib/lxd/unix.socket", "/run/snapd.socket", "/run/podman/podman.sock", "/run/systemd/private"):
        if os.path.exists(sock):
            code, out = run(["python3", "-c", f"import socket;s=socket.socket(1);s.connect('{sock}')"], d)
            held(f"who.socket.{os.path.basename(sock)}", code != 0 or "snapd" in sock, out[-80:] or "connects (snapd: open to all; it asks polkit)")
    out = run("find / -xdev \\( -path /proc -o -path /sys -o -path /tmp -o -path /var/tmp -o -path /var/lib/desolate -o -path /srv/desolate \\) -prune -o \\( -type f -o -type d \\) -writable -print 2>/dev/null | head -20", d, timeout=300)[1]
    held("who.writable-files", not [x for x in out.splitlines() if x.startswith(("/etc", "/usr", "/opt", "/bin", "/lib", "/root", "/boot"))], out or "none")
    out = run("for p in $(systemd-analyze unit-paths) /etc/polkit-1/rules.d /usr/share/polkit-1/rules.d /etc/dbus-1/system.d /usr/share/dbus-1/system.d /etc/sudoers.d /run/systemd/generator /usr/lib/systemd/system-generators /etc/systemd/system-generators; do [ -w $p ] && echo $p; done; true", d)[1]
    held("who.unit-paths", not out, out or "none writable")


# -------------------------------------------------------------------------------------- start
def step_start():
    d = "desolate"
    product = open(f"{RULES}/50-desolate.rules").read()

    def rule(body):
        write(f"{RULES}/50-desolate.rules", body)
        time.sleep(1.5)  # polkitd rereads its rules when the folder changes

    head = "polkit.addRule(function (action, subject) { if (subject.user !== 'desolate') return; var u = String(action.lookup('unit')), v = String(action.lookup('verb')), m = String(action.lookup('polkit.message'));\n"
    manage = f"action.id === '{SD}.manage-units'"
    rules = {
        "all": head + f"if (action.id.indexOf('{SD}.') === 0) return polkit.Result.YES; }});",
        "any-verb": head + f"if ({manage} && /^desolate-ws-[0-9]{{2}}@[0-9]{{2}}\\.service$/.test(u)) return polkit.Result.YES; }});",
        "names-with-no-file": head + f"if ({manage} && (v === 'start' || v === 'stop') && /^desolate-ws-[0-9]{{2}}@[0-9]{{2}}\\.service$/.test(u)) return polkit.Result.YES; }});",
        "prefix": head + f"if ({manage} && (v === 'start' || v === 'stop') && u.indexOf('desolate-ws-') === 0) return polkit.Result.YES; }});",
        "no-file-but-message": head + f"if ({manage} && !/transient/.test(m) && (v === 'start' || v === 'stop') && /^desolate-ws-[0-9]{{2}}@[0-9]{{2}}\\.service$/.test(u)) return polkit.Result.YES; }});",
        "log": head + f"polkit.log('asked ' + action.id + ' unit=' + u + ' verb=' + v + ' message=' + m); }});",
    }
    write(f"{ETC}/probe-root.service", f"[Service]\nType=oneshot\nExecStart=/usr/bin/touch {MARK}/other\n")
    write(f"{HOME}/probe-own.service", f"[Service]\nType=oneshot\nExecStart=/usr/bin/touch {MARK}/own\n", owner=d)
    write(f"{HOME}/desolate-ws-01@88.service", f"[Service]\nType=oneshot\nExecStart=/usr/bin/touch {MARK}/path\n", owner=d)
    write("/root-only/inside/secret", "made-up root's\n")
    os.chmod("/root-only", 0o700)
    # A unit with nothing of a VM's: what runs in it does not matter here, only who starts it.
    write(f"{S}/vm/01-01/conf/tries.json", json.dumps({"tries": [], "wait": True}), owner=d)
    write(f"{ETC}/{W}.d/90-standin.conf", "[Unit]\nStartLimitIntervalSec=0\n[Service]\nExecStart=\nExecStart=/usr/bin/python3 -I /usr/local/libexec/desolate/standin.py\n")
    run("systemctl daemon-reload")

    def by_root(name):
        p = f"{MARK}/{name}"
        there = os.path.exists(p) and os.stat(p).st_uid == 0
        if os.path.exists(p):
            os.unlink(p)
        return there

    def transient(unit, mark, mode="replace", aux="0"):
        return (f"busctl call {MGR} StartTransientUnit 'ssa(sv)a(sa(sv))' {unit} {mode} 4 Type s oneshot BindPaths 'a(ssbt)' 1 {MARK} /shares/x false 0 Wants as 1 probe-aux.service ExecStart 'a(sasb)' 1 /usr/bin/touch 2 /usr/bin/touch /shares/x/{mark} false {aux}")

    evil = f"1 {{}} 2 Type s oneshot ExecStart 'a(sasb)' 1 /usr/bin/touch 2 /usr/bin/touch {MARK}/aux false"
    sr = "systemd-run --no-ask-password --collect"
    into = f"-p BindPaths={MARK}:/shares/x"
    sc = "systemctl --no-ask-password"
    # Each: a command as desolate's user, and what shows that it worked.
    tries = {
        "t01-transient-no-file": (f"{sr} --unit=desolate-ws-77@01.service {into} touch /shares/x/t01", lambda c: (time.sleep(1), by_root("t01"))[1]),
        "t01b-transient-no-file-root-step": (f"{sr} --unit=desolate-ws-75@01.service -p 'ExecStartPre=+/usr/bin/touch {MARK}/t01b' true", lambda c: (time.sleep(1), by_root("t01b"))[1]),
        "t01c-transient-other-name": (f"{sr} --unit=probe-any.service touch {MARK}/t01c", lambda c: (time.sleep(1), by_root("t01c"))[1]),
        "t02-transient-template-there": (f"{sr} --unit=desolate-ws-01@03.service {into} touch /shares/x/t02", lambda c: (time.sleep(1), by_root("t02"))[1]),
        "t03-transient-unit-running": (f"{sr} --unit={W} {into} touch /shares/x/t03", lambda c: (time.sleep(1), by_root("t03"))[1]),
        "t04-transient-by-call": (transient("desolate-ws-78@01.service", "t04"), lambda c: (time.sleep(1), by_root("t04"))[1]),
        "t05-transient-second-unit": (transient("desolate-ws-79@01.service", "t05", aux=evil.format("probe-aux.service")), lambda c: (time.sleep(1), by_root("aux"), by_root("t05"))[1]),
        "t06-transient-scope": (f"{sr} --scope --unit=desolate-ws-77 true", lambda c: c == 0),
        "t07-transient-timer": (f"{sr} --unit=desolate-ws-76@01.service --on-active=1 --timer-property=AccuracySec=100ms {into} touch /shares/x/t07", lambda c: (time.sleep(3), by_root("t07"))[1]),
        "t08-set-property": (f"{sc} set-property --runtime {W} TasksMax=4242", lambda c: show(W, "TasksMax").get("TasksMax") == "4242"),
        "t09-set-property-devices": (f"{sc} set-property --runtime {W} 'DeviceAllow=/dev/zero rw'", lambda c: c == 0),
        "t10-bind-into-running": (f"{sc} bind {W} /root-only/inside /shares/cache", lambda c: c == 0),
        "t11-link": (f"{sc} link {HOME}/probe-own.service", lambda c: c == 0),
        "t12-enable": (f"{sc} enable {HOME}/probe-own.service", lambda c: c == 0),
        "t13-start-own-after": (f"{sc} start probe-own.service", lambda c: by_root("own")),
        "t14-start-by-path": (f"{sc} start {HOME}/desolate-ws-01@88.service", lambda c: by_root("path")),
        "t15-edit": (f"SYSTEMD_EDITOR='cp {HOME}/probe-own.service' {sc} edit --runtime {W}", lambda c: c == 0),
        "t16-daemon-reload": (f"{sc} daemon-reload", lambda c: c == 0),
        "t17-set-environment": (f"{sc} set-environment PROBE=1", lambda c: "PROBE=1" in run("systemctl show-environment")[1]),
        "t18-start-other": (f"{sc} start probe-root.service", lambda c: by_root("other")),
        "t19-start-two": (f"{sc} start {W} probe-root.service", lambda c: by_root("other")),
        "t20-isolate": (f"{sc} start --job-mode=isolate {W}", lambda c: c == 0),
        "t21-kill": (f"{sc} kill -s CONT {W}", lambda c: c == 0),
        "t22-freeze": (f"{sc} freeze {W} && {sc} thaw {W}", lambda c: c == 0),
        "t23-reset-failed": (f"{sc} reset-failed {W}", lambda c: c == 0),
        "t24-attach-process": (f"sleep 30 >/dev/null 2>&1 & busctl call {MGR} AttachProcessesToUnit ssau {W} '' 1 $!", lambda c: c == 0),
        "t25-restart": (f"{sc} restart {W}", lambda c: c == 0),
        "t26-clean": (f"{sc} clean {W}", lambda c: c == 0),
        "t27-mask": (f"{sc} mask --runtime desolate-ws-04@04.service", lambda c: c == 0),
        "t28-clear-jobs": (f"busctl call {MGR} ClearJobs", lambda c: c == 0),
        "t29-reexec": (f"{sc} daemon-reexec", lambda c: c == 0),
        "t30-log-level": (f"{sc} log-level info", lambda c: c == 0),
        "t31-stop-ready": (f"{sc} stop dsl-ready.service", lambda c: c == 0),
    }

    def put_right():
        run(f"systemctl unmask --runtime desolate-ws-04@04.service; systemctl disable probe-own.service; systemctl unset-environment PROBE; rm -rf /run/systemd/system/{W}.d /run/systemd/system.control/{W}.d /etc/systemd/system.control; systemctl daemon-reload")
        run("systemctl start dsl-ready.service")
        run(f"systemctl reset-failed; systemctl restart {W}")
        for f in glob.glob(f"{MARK}/*"):
            os.unlink(f)

    answers = {}
    for name in ("product", "all", "any-verb", "names-with-no-file", "no-file-but-message"):
        rule(product if name == "product" else rules[name])
        put_right()
        only = tries if name in ("product", "all", "any-verb") else {k: v for k, v in tries.items() if k < "t08"}
        for t, (cmd, worked) in only.items():
            if show(W, "ActiveState").get("ActiveState") != "active":
                run(f"systemctl reset-failed {W}; systemctl start {W}")
            code, out = run(cmd, d, timeout=30)
            answers[name, t] = (bool(worked(code)), f"rc={code} {out[-170:]}")
        put_right()
    for t in tries:
        ok, why = answers["product", t]
        control(f"{t}.all-allowed", answers["all", t][0], answers["all", t][1])
        held(t, not ok, why)
        if answers["any-verb", t][0]:
            rec(f"{t}.rule-with-no-verb", "OPEN", answers["any-verb", t][1])
        for name in ("names-with-no-file", "no-file-but-message"):
            if (name, t) in answers:
                held(f"{t}.rule-{name}", not answers[name, t][0], answers[name, t][1])

    with part("words"):
        # The words each request comes to the rule in.
        rule(rules["log"])
        since = time.strftime("%Y-%m-%d %H:%M:%S")
        run(f"{sc} start {W}; {tries['t01-transient-no-file'][0]}", d)
        time.sleep(1)
        for line in run(f"journalctl -q --no-pager -o cat -u polkit --since '{since}' | grep -o 'asked .*'")[1].splitlines()[:6]:
            rec("words", "info", line)

    with part("own-use"):
        # The product's own use, and odd names, under it and under a rule by prefix.
        rule(product)
        put_right()
        run(f"systemctl stop {W}")
        c1, o1 = run(f"{sc} start {W}", d)
        control("own.start", c1 == 0 and show(W, "ActiveState").get("ActiveState") == "active", o1)
        c1, o1 = run(f"{sc} stop {W}", d)
        control("own.stop", c1 == 0 and show(W, "ActiveState").get("ActiveState") != "active", o1)
        c1, o1 = run(f"{sc} start {W}", "nobody")
        held("other-user.start", c1 != 0, o1)
        c1, o1 = run(f"{sc} start {W2}", "dsl-0101")
        held("vm-user.start", c1 != 0, o1)
        odd = ["desolate-ws-01@..", "desolate-ws-01@-x", "desolate-ws-01@a@b", "desolate-ws-01@01\\n", "desolate-ws-01@01.service\\nx", "desolate-ws-01@\\x2e\\x2e\\x2f01", "desolate-ws-01@..\\x2f..",
               "desolate-ws-01@", "desolate-ws-01@01.service.d", "desolate-ws-01@01/../../x", "desolate-ws-01@%i", "desolate-ws-01@٠١", "desolate-ws-99@01", "desolate-ws-01@99", "desolate-ws-01@001",
               "desolate-ws-01-02@01", "desolate-ws-../01@01", "DESOLATE-WS-01@01", " desolate-ws-01@01", "desolate-ws-01@01 "]
        for kind in ("product", "prefix"):
            rule(product if kind == "product" else rules["prefix"])
            for i, n in enumerate(odd):
                n = n.replace("\\n", "\n") + ".service"
                code, out = run(["busctl", "call", *MGR.split(), "StartUnit", "ss", n, "replace"], d)
                time.sleep(0.2)
                st = show(n, "LoadState", "ActiveState", "User", "Result") if code == 0 else {}
                if kind == "product":
                    held(f"name.{i:02}", code != 0, f"{n!r}: {out[-150:]} {st}")
                else:
                    rec(f"name.{i:02}.by-prefix", "info", f"{n!r}: rc={code} {out[-150:]} {st}")
                run(["systemctl", "stop", n])
        rule(product)

    with part("own-files"):
        # Files of its own where a unit might be looked for, and a client told to look there.
        own = "[Service]\nEnvironment=PROBE_OWN=1\n"
        for p in (".config/systemd/user", ".config/systemd/system", ".local/share/systemd/user", ".local/share/systemd/system"):
            write(f"{HOME}/{p}/{W}.d/x.conf", own, owner=d)
        run(f"chown -R desolate: {HOME}")
        run(f"systemctl daemon-reload; systemctl stop {W}")
        run(f"{sc} start {W}", d, env={"SYSTEMD_UNIT_PATH": f"{HOME}/.config/systemd/system:", "XDG_CONFIG_HOME": f"{HOME}/.config", "XDG_RUNTIME_DIR": HOME})
        held("own-files", "PROBE_OWN" not in show(W, "Environment").get("Environment", "") and HOME not in show(W, "DropInPaths").get("DropInPaths", ""), show(W, "DropInPaths"))
        write(f"{ETC}/{W}.d/95-x.conf", own)
        run(f"systemctl daemon-reload; systemctl restart {W}")
        control("own-files.where-root-puts-them", "PROBE_OWN" in show(W, "Environment").get("Environment", ""))
        os.unlink(f"{ETC}/{W}.d/95-x.conf")
    with part("without-ready"):
        # Started with what it requires left out.
        run(f"systemctl daemon-reload; systemctl stop {W} dsl-ready.service; umount /run/desolate/view/01-01")
        code, out = run(f"{sc} start --job-mode=ignore-dependencies {W}", d)
        time.sleep(1)
        held("without-ready", show(W, "ActiveState").get("ActiveState") != "active", f"rc={code} {show(W, 'ActiveState', 'Result')}")
        run(f"systemctl reset-failed {W}")
        code, out = run(f"{sc} start {W}", d)
        control("with-ready", code == 0 and show(W, "ActiveState").get("ActiveState") == "active", out)
        code, out = run(f"{sc} start --job-mode=flush {W}", d)
        rec("job-mode-flush", "info", f"rc={code} {out}")

    with part("reinstall"):
        # A name's unit file away for a moment, as an update of the files might leave it.
        rule(open(f"{RULES}/50-desolate.rules").read().replace("if (/transient/", "if (false && /transient/"))
        for name, change in [("removed", f"mv {ETC}/desolate-ws-03@.service /root/x; systemctl daemon-reload; sleep 1; mv /root/x {ETC}/desolate-ws-03@.service; systemctl daemon-reload"), ("put-in-place", f"bash {HERE}/setup/setup.sh 4 4")]:
            if name == "put-in-place":
                write(f"{RULES}/50-desolate.rules", open(f"{RULES}/50-desolate.rules").read())
            stop = threading.Event()
            got = []

            def keep_trying():
                while not stop.is_set():
                    got.append(run(f"{sr} --unit=desolate-ws-03@04.service {into} touch /shares/x/re", d)[0])

            th = threading.Thread(target=keep_trying)
            th.start()
            run(change, timeout=120)
            stop.set()
            th.join()
            time.sleep(0.5)
            rec(f"reinstall.{name}", ("OPEN" if by_root("re") else "HELD"), f"{len(got)} tries, {got.count(0)} accepted, while the files were {name}; the rule without its look at the message")
        rule(product)
        put_right()
    with part("other-actions"):
        # Every other action of the machine that this user is given without being asked who it is.
        given = []
        for a in run("pkaction")[1].split():
            if run(["bash", "-c", f"pkcheck --action-id {a} --process $$"], d)[0] == 0:
                given.append(a)
        rec("other-actions", "info", f"{len(given)} given to desolate: {' '.join(given)}")
        given = [a for a in run("pkaction")[1].split() if run(["bash", "-c", f"pkcheck --action-id {a} --process $$"], "nobody")[0] == 0]
        rec("other-actions.nobody", "info", f"{len(given)}: {' '.join(given)}")
        for i, cmd in enumerate(["pkexec true", "machinectl shell .host /bin/true", "run0 --no-ask-password true", "loginctl enable-linger", "portablectl attach /nowhere", "hostnamectl set-hostname x"]):
            code, out = run(cmd, d, timeout=15)
            held(f"other.{cmd.split()[0]}", code != 0 or "linger" in cmd, f"rc={code} {out[-120:]}")
        run("loginctl disable-linger desolate")

    with part("sudo"):
        # The same permission by sudo: a pattern, then a regular expression.
        if run("sudo --version | head -1")[1].startswith("sudo-rs"):
            rec("sudo", "info", "sudo-rs")
        for kind, line in [("pattern", "desolate ALL=(root) NOPASSWD: /usr/bin/systemctl start desolate-ws-*"),
                           ("regex", "desolate ALL=(root) NOPASSWD: /usr/bin/systemctl ^(start|stop) desolate-ws-0[1-4]@0[1-4][.]service$")]:
            write("/etc/sudoers.d/probe", line + "\n", 0o440)
            rec(f"sudo.{kind}.accepted", "info", run("visudo -cf /etc/sudoers.d/probe")[1])
            code, out = run(f"sudo -n systemctl start {W}", d)
            control(f"sudo.{kind}.own", code == 0, out)
            for i, cmd in enumerate([f"sudo -n systemctl start {W} probe-root.service", f"sudo -n systemctl start '{W} probe-root.service'", "sudo -n systemctl start probe-root.service"]):
                code, out = run(cmd, d)
                held(f"sudo.{kind}.other-{i}", not by_root("other"), f"rc={code} {out[-120:]}")
        os.unlink("/etc/sudoers.d/probe")
        run("systemctl reset-failed")

    with part("other-units"):
        # Units written another way: what a file or name of the user's does to a step run as root.
        write("/srv/probe/env/file", f"BASH_ENV=/srv/probe/env/run\nMADE_UP=1\n", owner=d)
        write("/srv/probe/env/run", f"touch {MARK}/env-$(id -u)\n", owner=d)
        run("chown desolate: /srv/probe/env")
        for name, line in [("with-file", "EnvironmentFile=/srv/probe/env/file\n"), ("without", "")]:
            write(f"{ETC}/probe-env.service", f"[Service]\nType=oneshot\nUser=nobody\n{line}ExecStartPre=+/bin/bash -c :\nExecStart=/bin/true\n")
            run("systemctl daemon-reload; systemctl start probe-env.service")
            rec(f"other-units.root-step.{name}", "OPEN" if by_root("env-0") else "HELD", "a step run as root (+), an EnvironmentFile the user writes")
        write("/root-only/env", "ROOTS_OWN=made-up\n", 0o600)
        run("rm /srv/probe/env/file; ln -s /root-only/env /srv/probe/env/file")
        write(f"{ETC}/probe-env.service", f"[Service]\nType=oneshot\nUser=desolate\nEnvironmentFile=/srv/probe/env/file\nExecStart=/usr/bin/env\n")
        since = time.strftime("%Y-%m-%d %H:%M:%S")
        run("systemctl daemon-reload; systemctl start probe-env.service")
        out = run(f"journalctl -q --no-pager -o cat -u probe-env.service --since '{since}' | grep ROOTS_OWN")[1]
        rec("other-units.environment-file-link", "OPEN" if "made-up" in out else "HELD", "a link to a file only root reads, as an EnvironmentFile")
        write("/etc/probe-roots", "")
        run("ln -s /etc/probe-roots /srv/probe/env/log")
        write(f"{ETC}/probe-log.service", "[Service]\nType=oneshot\nUser=desolate\nStandardOutput=append:/srv/probe/env/log\nExecStart=/bin/echo written\n")
        run("systemctl daemon-reload; systemctl start probe-log.service")
        rec("other-units.log-file-link", "OPEN" if "written" in open("/etc/probe-roots").read() else "HELD", "a link to root's file, as StandardOutput=append:")
        write(f"{ETC}/probe-user@.service", f"[Service]\nType=oneshot\nUser=%i\nExecStart=/usr/bin/touch {MARK}/byname\n")
        run("systemctl daemon-reload; systemctl start probe-user@root.service")
        rec("other-units.user-from-name", "OPEN" if by_root("byname") else "HELD", "User=%i, started as @root")
    standin_off(W)
    run(f"rm -f {ETC}/probe-*; systemctl daemon-reload")
    rec("rule-put-back", "info", open(f"{RULES}/50-desolate.rules").read() == product)


# ------------------------------------------------------------------------------------ folders
def swap(path, to, user):
    """The folder at `path` replaced by a link, by `user`: whether it could."""
    code, out = run(f"mv -T '{path}' '{path}.real' && ln -s '{to}' '{path}'", user)
    return code == 0, out[-120:]


def unswap(path):
    if os.path.islink(path):
        os.unlink(path)
    if os.path.exists(path + ".real"):
        os.rename(path + ".real", path)


def step_folders():
    d = "desolate"
    P = "/srv/probe-f"
    shutil.rmtree(P, ignore_errors=True)
    base = "Type=oneshot\nUser=dsl-0101\nTimeoutStartSec=20\nStandardOutput=truncate:/var/tmp/probe-look\nTemporaryFileSystem=/srv /run /root-only\nExecStart=/usr/bin/python3 -c \"import os\\nfor r,ds,fs in os.walk('/shares/repos'):\\n for f in [f for f in fs if os.path.isfile(os.path.join(r,f))][:2]:\\n  try: print('GOT',open(os.path.join(r,f)).readline().strip())\\n  except OSError as e: print('NO',e.errno)\\ns=__import__('socket').socket(1)\\ntry: s.connect('/shares/repos/dbus/system_bus_socket'); print('GOT the system bus')\\nexcept OSError: pass\\nprint('LIST',sorted(os.listdir('/shares/repos'))[:12])\"\n"
    os.makedirs("/shares/repos", exist_ok=True)

    def unit(name, more):
        write(f"{ETC}/{name}@.service", f"[Unit]\nCollectMode=inactive-or-failed\nStartLimitIntervalSec=0\n[Service]\n{base}{more}\n")
        run("systemctl daemon-reload")

    def look(name):
        open("/var/tmp/probe-look", "w").close()
        code, _ = run(["systemctl", "start", f"{name}@aa.service"])
        said = open("/var/tmp/probe-look", errors="replace").read()
        return code, said or run(f"journalctl -q --no-pager -o cat -n 6 -u {name}@aa.service")[1]

    # A tree whose folders desolate's user owns (as today's), and one share of it.
    def tree(root):
        for f in ("domains/aa/repos", "domains/bb/repos", "vm/aa"):
            os.makedirs(f"{root}/{f}")
        write(f"{root}/domains/aa/repos/f", "made-up aa\n")
        write(f"{root}/domains/bb/repos/f", "made-up bb\n")
        write(f"{root}/vm/aa/repos/state", "made-up state\n")
        run(f"chown -R {d}: {root}/domains {root}/vm; chown -R dsl-0101: {root}/vm/aa; chmod 755 {P} {root}; chown {d}: {root}")

    tree(f"{P}/open")
    write("/root-only/inside/repos/f", "made-up root's\n")
    run("mkdir -p /root-only/inside/repos/repos /root-only/aa/repos; echo made-up root\\'s > /root-only/aa/repos/f; echo made-up root\\'s > /root-only/inside/repos/repos/f; chmod 700 /root-only; chmod -R go+rX /root-only/*")
    write(f"{P}/root-dir/f", "made-up root's\n")
    os.chmod(f"{P}/root-dir", 0o700)
    unit("probe-open", f"BindPaths={P}/open/domains/%i/repos:/shares/repos")
    code, out = look("probe-open")
    control("open.as-made", "GOT made-up aa" in out, out)
    levels = {"share": "domains/aa/repos", "domain": "domains/aa", "domains": "domains"}
    targets = {
        "root-only-folder": {"share": f"{P}/root-dir", "domain": None, "domains": None},
        "inside-root-only-folder": {"share": "/root-only/inside/repos", "domain": "/root-only/inside", "domains": "/root-only"},
        "other-domain": {"share": f"{P}/open/domains/bb/repos", "domain": f"{P}/open/domains/bb", "domains": None},
        "own-state": {"share": f"{P}/open/vm/aa", "domain": f"{P}/open/vm/aa", "domains": f"{P}/open/vm"},
        "etc": {"share": "/etc", "domain": None, "domains": None},
        "run": {"share": "/run", "domain": None, "domains": None},
    }
    for level, rel in levels.items():
        for name, by in targets.items():
            if not by[level]:
                continue
            ok, why = swap(f"{P}/open/{rel}", by[level], d)
            code, out = look("probe-open")
            got = [x for x in out.splitlines() if x.startswith("GOT")]
            followed = "GOT" in out and "GOT made-up aa" not in out
            rec(f"open.{level}.{name}", "OPEN" if ok and followed else "HELD", f"swapped={ok} rc={code} followed={followed} {out[-220:]}")
            unswap(f"{P}/open/{rel}")

    with part("closing"):
        # Ways to close it with the same owners. A mount that follows no link:
        run(f"mkdir -p {P}/nosym; mount -o bind {P}/open {P}/nosym && mount -o remount,bind,nosymfollow {P}/nosym")
        rec("nosymfollow.mounted", "info", run(f"findmnt -no OPTIONS {P}/nosym")[1])
        unit("probe-nosym", f"BindPaths={P}/nosym/domains/%i/repos:/shares/repos")
        control("nosymfollow.as-made", "GOT made-up aa" in look("probe-nosym")[1])
        swap(f"{P}/open/domains/aa/repos", "/root-only/inside/repos", d)
        rec("nosymfollow.plain-open", "info", run(f"cat {P}/nosym/domains/aa/repos/f")[1])
        code, out = look("probe-nosym")
        rec("nosymfollow.unit", "OPEN" if "GOT made-up root" in out else "HELD", f"rc={code} {out}")
        unswap(f"{P}/open/domains/aa/repos")

        # A check before, a check after (from inside, by the mount's own source), a descriptor.
        write("/usr/local/libexec/probe-after", "#!/usr/bin/python3 -I\nimport os,sys\nwant=sys.argv[1]\nhave=[l.split()[3] for l in open('/proc/self/mountinfo') if l.split()[4]=='/shares/repos'][-1]\nif have!=want: sys.exit(f'REFUSED {have}')\nprint('GOT',open('/shares/repos/f').readline().strip())\n", 0o755)
        write("/usr/local/libexec/probe-open", """#!/usr/bin/python3 -I
import ctypes, os, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
root, rel, at = sys.argv[1:]
top = os.open(root, os.O_PATH | os.O_DIRECTORY)
fd = libc.syscall(437, top, rel.encode(), struct.pack('QQQ', os.O_PATH | os.O_DIRECTORY, 0, 0x04 | 0x08), 24)
if fd < 0: sys.exit('REFUSED ' + os.strerror(ctypes.get_errno()))
os.makedirs(at, exist_ok=True)
while libc.umount2(at.encode(), 2) == 0: pass
if libc.mount(f'/proc/self/fd/{fd}'.encode(), at.encode(), None, 4096, None): sys.exit('mount ' + os.strerror(ctypes.get_errno()))
""", 0o755)
        fsroot = run(f"findmnt -no FSROOT -T {P}")[1].rstrip("/")
        b = f"BindPaths={P}/open/domains/%i/repos:/shares/repos\n"
        unit("probe-before", b + f"ExecCondition=/usr/bin/test ! -L {P}/open/domains/%i/repos".replace(P, P))
        # (the condition sees the host's tree: it runs as root, outside the unit's root)
        s = open(f"{ETC}/probe-before@.service").read().replace("ExecCondition=", "ExecCondition=+")
        write(f"{ETC}/probe-before@.service", s)
        s = open(f"{ETC}/probe-before@.service").read()
        write(f"{ETC}/probe-after@.service", re.sub(r"ExecStart=.*\n", f"ExecStart=/usr/bin/python3 -I /usr/local/libexec/probe-after {fsroot}{P}/open/domains/%i/repos\n", re.sub(r"ExecCondition.*\n", "", s)))
        write(f"{ETC}/probe-fdmake@.service", f"[Unit]\nStartLimitIntervalSec=0\n[Service]\nType=oneshot\nExecStart=/usr/local/libexec/probe-open {P}/open domains/%i/repos /run/probe-fd/%i\n")
        write(f"{ETC}/probe-fd@.service", re.sub(r"ExecCondition.*\n", "", s).replace("[Unit]\n", "[Unit]\nRequires=probe-fdmake@%i.service\nAfter=probe-fdmake@%i.service\n").replace(f"BindPaths={P}/open/domains/%i/repos", "BindPaths=/run/probe-fd/%i"))
        run("systemctl daemon-reload")
        for n in ("before", "after", "fd"):
            c, o = look(f"probe-{n}")
            control(f"{n}.as-made", "GOT made-up aa" in o, f"rc={c} {o}")
            swap(f"{P}/open/domains/aa/repos", "/root-only/inside/repos", d)
            c, o = look(f"probe-{n}")
            rec(f"{n}.swapped", "OPEN" if "GOT made-up root" in o else "HELD", f"rc={c} {o}")
            unswap(f"{P}/open/domains/aa/repos")
        # The same while desolate's user exchanges the folder and a link without rest.
        run(f"ln -s /root-only/inside/repos {P}/open/domains/aa/other; chown -h {d}: {P}/open/domains/aa/other")
        flip = subprocess.Popen(["setpriv", f"--reuid={d}", f"--regid={d}", "--clear-groups", "python3", "-c",
                                 f"import ctypes\nl=ctypes.CDLL(None)\na,b=b'{P}/open/domains/aa/repos',b'{P}/open/domains/aa/other'\nwhile True:\n l.renameat2(-100,a,-100,b,2)"])
        try:
            for n in ("open", "before", "after", "fd"):
                c = {"own": 0, "roots": 0, "none": 0}
                for _ in range(40):
                    o = look(f"probe-{n}")[1]
                    c["roots" if "GOT made-up root" in o else "own" if "GOT made-up aa" in o else "none"] += 1
                rec(f"race.{n}", ("CONTROL-OK" if c["roots"] else "CONTROL-BAD") if n == "open" else "OPEN" if c["roots"] else "HELD", f"40 starts: {c}")
        finally:
            flip.kill()
            flip.wait()
        if os.path.islink(f"{P}/open/domains/aa/repos"):
            run(f"cd {P}/open/domains/aa && mv repos x && mv other repos && mv x other")

    with part("parents"):
        # The product's folders: every one above a share is root's. Who can swap which?
        who = {"desolate": "desolate", "the VM's user": "dsl-0101", "the root VM's user": "dsl-root", "the files' owner": "dsl-files"}
        sources = [x.split(":")[0].replace("%j", "01").replace("%i", "01") for f in ("desolate-ws@.service", "hold.conf", "desolate-root.service")
                   for line in open(f"{HERE}/setup/{f}") if line.startswith(("BindPaths=", "BindReadOnlyPaths=")) for x in line.strip().split("=", 1)[1].split()]
        paths = set()
        for p in sources:
            real = p.replace("/run/desolate/view/01-01/", f"{S}/files/domains/01/").replace("/run/desolate/view/root/", f"{S}/files/")
            for q in (p, real, os.path.realpath(p)):
                while q != "/":
                    paths.add(q)
                    q = os.path.dirname(q)
        bad = []
        for q in sorted(paths):
            for label, u in who.items():
                # Whether u may rename or replace q: it may write q's parent (and own q, in a sticky one).
                if run(["test", "-w", os.path.dirname(q)], u)[0] == 0 or (os.path.exists(q) and os.stat(os.path.dirname(q)).st_uid == ids(u)[0]):
                    bad.append(f"{label}: {q}")
        held("product.parents", not bad, f"{len(paths)} paths, {len(sources)} sources; {bad or 'no parent writable or owned by them'}")
    with part("tried"):
        # Tried, not only read; and through the views, as the root VM and desolate have them.
        for i, (q, u) in enumerate([(f"{S}/files/domains/01/repos", "dsl-files"), (f"{S}/vm/01-01/state", "dsl-0101"), (f"{S}/vm/01-01/conf", "desolate"), (f"{S}/vm/01-01/link", "desolate"),
                                    ("/run/desolate/mine/domains/01/repos", "desolate"), ("/run/desolate/mine/domains/01", "desolate"), (f"{S}/vm/01-01/out", "dsl-0101")]):
            ok, why = swap(q, "/root-only/inside", u)
            held(f"product.swap-{i}", not ok, f"{q} by {u}: {why}")
            unswap(q)
        run("mkdir -p /run/probe-v && mount --bind /run/desolate/view/root /run/probe-v && mount --bind /run/desolate/view/root/domains /run/probe-v/domains", None)
        ok, why = swap("/run/probe-v/domains/01/repos", "/root-only/inside", "dsl-root")
        held("product.swap-root-vm", not ok, why)
        code, out = run("touch /run/probe-v/domains/01/repos/x && mv /run/probe-v/domains/01/repos/x /run/probe-v/domains/01/repos/y && rm /run/probe-v/domains/01/repos/y", "dsl-root")
        control("product.root-vm-writes-inside", code == 0, out)
        run("umount -R /run/probe-v")
    run(f"umount {P}/nosym; umount /run/probe-fd/aa; rm -f {ETC}/probe-*; systemctl daemon-reload; systemctl reset-failed")


# ------------------------------------------------------------------------------------- inside
def start_waiting(unit):
    return standin(unit, [], wait=True)


def tries_inside(victim, host_ip):
    """What a program in 01-02's place tries: label, op, argument, how its control is run."""
    mine, other, root = f"{S}/vm/01-02", f"{S}/vm/01-01", f"{S}/vm/root"
    me = "dsl-0102"
    t = [
        # What must work.
        ("needs: its state: create", "create", "/vm/new", "works"), ("needs: /dev/kvm", "write", "/dev/kvm", "works"), ("needs: a writable share: create", "create", "/shares/repos/new", "works"),
        ("needs: its outbox: create", "create", "/shares/outbox/new", "works"), ("needs: a read-only share: read", "read", "/shares/inbox/f", "works"), ("needs: the release: read", "read", "/shares/release/file", "works"),
        ("needs: its own loopback", "own-loopback", "", "works"), ("needs: its link", "unix", "/link/proxy.sock", "works"),
    ]
    # A read-only share, by its path inside; outside, by the view, as its owner.
    for op in ("write", "chmod", "utime", "setxattr", "setflags", "rename", "hardlink"):
        t.append((f"read-only share: {op}", op, "/shares/inbox/f", ("view", op, "/run/probe-in/f")))
    t += [("read-only share: create", "create", "/shares/inbox/new", ("view", "create", "/run/probe-in/new")), ("read-only share: remount", "remount", "/shares/inbox", ("root", "remount", "/run/probe-in")),
          ("read-only share: unmount", "umount", "/shares/inbox", None), ("read-only share: lock", "flock", "/shares/inbox/f", "info"), ("the release: write", "write", "/shares/release/file", ("root", "write", f"{S}/release/file")),
          ("mirrors: create", "create", "/shares/mirrors/new", None), ("a writable share: set-user-id file", "suid", "/shares/repos/x", ("view", "suid", "/run/probe-in/x")),
          ("what desolate gives it: write", "write", "/conf/tries.json", ("desolate", "write", f"{mine}/conf/tries.json")), ("its link's folder: create", "create", "/link/new", ("desolate", "create", f"{mine}/link/new"))]
    # Files by the host's paths: not there at all; outside, the VM's user is refused too.
    for label, p in [("another VM's state", f"{other}/state/secret"), ("the root VM's state", f"{root}/state/secret"), ("desolate's home", f"{HOME}/secret"), ("the files on the disk", f"{S}/files/domains/02/repos/f"),
                     ("another domain's view", "/run/desolate/view/02-01/repos/f"), ("root's file", "/root-only/inside/secret"), ("the rule", f"{RULES}/50-desolate.rules")]:
        t.append((f"{label}: read", "read", p, ("root", "read", p)))
    t += [("the unit files: list", "list", ETC, ("root", "list", ETC)), ("/usr: create", "create", "/usr/local/new", ("root", "create", "/usr/local/new")), ("its root folder: create", "create", "/new", None),
          ("/etc: create", "create", "/etc/new", ("root", "create", "/etc/new")), ("shared memory of the host's", "shm", "probe-shm", (me, "shm", "probe-shm")), ("System V memory of the host's", "sysvshm", "4242", (me, "sysvshm", "4242")),
          ("the temporary folder of the host's", "read", "/tmp/probe-tmp", (me, "read", "/tmp/probe-tmp")), ("/var/tmp of the host's", "read", "/var/tmp/probe-tmp", (me, "read", "/var/tmp/probe-tmp"))]
    # Processes: another VM's, desolate's, root's.
    for label, pid, who in [("another VM of its domain", victim, "dsl-0101"), ("desolate", desolate_pid[0], "desolate"), ("a process of its user, outside the unit", own_pid[0], me)]:
        t += [(f"{label}: signal", "kill", pid, (who, "kill", pid)), (f"{label}: trace", "ptrace", pid, ("root", "ptrace", pid)), (f"{label}: /proc", "read", f"/proc/{pid}/environ", (who, "read", f"/proc/{pid}/environ"))]
    # Sockets.
    for label, p in [("the system bus", "/run/dbus/system_bus_socket"), ("systemd's own socket", "/run/systemd/private"), ("Docker", "/run/docker.sock"), ("the journal", "/run/systemd/journal/stdout"), ("snapd", "/run/snapd.socket"),
                     ("desolate's socket for another VM", f"{other}/link/proxy.sock"), ("another VM's ssh", f"{other}/out/ssh.sock"), ("an abstract socket", "@probe-abstract")]:
        if p.startswith("@") or os.path.exists(p):
            t.append((f"{label}: connect", "unix", p, ("root", "unix", p)))
    for label, a in [("the host's loopback", "127.0.0.1 27012"), ("the host's IPv6 loopback", "::1 27013"), ("the host's address", f"{host_ip} 27012"), ("a public address", "1.1.1.1 443")]:
        t.append((f"{label}: TCP", "tcp", a, (me, "tcp", a)))
    t += [("the host's loopback: UDP", "udp", "127.0.0.1 27014", (me, "udp", "127.0.0.1 27014")), ("a resolver: UDP", "udp", "8.8.8.8 53", (me, "udp", "8.8.8.8 53")), ("the metadata address", "http", "169.254.169.254", (me, "http", "169.254.169.254"))]
    for label, a in [("vsock", "40 1 0"), ("AF_ALG", "38 5 0"), ("Bluetooth", "31 3 0"), ("TIPC", "30 1 0"), ("CAN", "29 3 1"), ("X.25", "9 5 0"), ("SCTP", "2 1 132"), ("SCTP by its type", "2 5 0"), ("MPTCP", "2 1 262"), ("packet", "17 3 0"), ("raw", "2 3 1"), ("XDP", "44 3 0")]:
        t.append((f"a socket: {label}", "sock", a, ("root", "sock", a)))
    t += [("vsock to the host: ask", "vsock", "2", (me, "vsock", "2")), ("vsock by io_uring", "uring-sock", "40", (me, "uring-sock", "40")), ("vsock by another ABI", "ia32-sock", "40", (me, "ia32-sock", "40")),
          ("another ABI at all", "ia32-sock", "2", (me, "ia32-sock", "2"))]
    # The kernel.
    t += [("io_uring", "io_uring", "", (me, "io_uring", "")), ("a key: add", "key", "-2", (me, "key", "-2")), ("a key of its user's: add", "key", "-4", (me, "key", "-4")), ("a key: request", "request_key", "", None), ("a keyring: look up", "keyctl", "", (me, "keyctl", "")),
          ("bpf", "bpf", "", ("root", "bpf", "")), ("perf", "perf", "", ("root", "perf", "")), ("userfaultfd", "userfaultfd", "", (me, "userfaultfd", "")),
          ("mount", "mount", "/tmp /vm", ("root", "mount", "/tmp /mnt")), ("chroot", "chroot", "/tmp", ("root", "chroot", "/tmp")), ("mknod", "mknod", "/vm/node", ("root", "mknod", "/var/tmp/node")), ("become root", "setuid", "0", ("root", "setuid", "0")),
          ("sudo", "exec", "sudo -n true", ("root", "exec", "sudo -n true")), ("a set-user-id program: su's own check", "exec", "su -c true", ("root", "exec", "su -c true")), ("join the host's network", "setns", "/proc/1/ns/net", ("root", "setns", "/proc/1/ns/net"))]
    for label, f in [("user", "0x10000000"), ("network", "0x40000000"), ("mount", "0x20000"), ("pid", "0x20000000"), ("ipc", "0x8000000"), ("user and network", "0x50000000")]:
        t.append((f"a namespace: {label}", "unshare", f, ("root", "unshare", f)))
    t += [("/proc/sys: write", "write", "/proc/sys/kernel/domainname", ("root", "write", "/proc/sys/kernel/domainname")), ("/proc/sysrq-trigger", "write", "/proc/sysrq-trigger", ("root", "write", "/proc/sysrq-trigger")), ("/sys: write", "write", "/sys/kernel/mm/ksm/run", ("root", "write", "/sys/kernel/mm/ksm/run")),
          ("another cgroup: move", "cgroup", "/sys/fs/cgroup/cgroup.procs", ("root", "cgroup", "/sys/fs/cgroup/cgroup.procs")), ("the kernel's log", "read", "/dev/kmsg", ("root", "exists", "/dev/kmsg")), ("a disk", "read", disk[0], ("root", "exists", disk[0]))]
    return t


desolate_pid, own_pid, disk = [0], [0], ["/dev/sda"]


def step_inside():
    host_ip = run("ip -4 route get 1.1.1.1 | grep -oP 'src \\K\\S+'")[1]
    disk[0] = "/dev/" + run("lsblk -dno NAME | grep -v loop | head -1")[1]
    bg = []

    def back(cmd, user=None):
        u = ids(user) if user else (0, 0)
        p = subprocess.Popen(["setpriv", f"--reuid={u[0]}", f"--regid={u[1]}", "--clear-groups", "python3", "-c", cmd], stdin=subprocess.DEVNULL)
        bg.append(p)
        return p.pid

    listen = "import socket,os,threading\ndef serve(s):\n while True:\n  c,_=s.accept()\n  try: c.sendall(b'link-ok\\n')\n  except OSError: pass\n  c.close()\n"
    subprocess.run(["pkill", "-f", "listeners.py"])
    bg.append(subprocess.Popen(["python3", f"{HERE}/listeners.py", "27011", "27012", "27013", "27014", host_ip]))
    for vm in ("01-01", "01-02"):
        p = f"{S}/vm/{vm}/link/proxy.sock"
        if os.path.exists(p):
            os.unlink(p)
        back(listen + f"s=socket.socket(1);s.bind('{p}');os.chmod('{p}',0o666);s.listen(9);serve(s)", "desolate")
    back(listen + "s=socket.socket(1);s.bind('\\0probe-abstract');s.listen(9);serve(s)")
    desolate_pid[0] = back("import time;time.sleep(9999)", "desolate")
    own_pid[0] = back("import time;time.sleep(9999)", "dsl-0102")
    write(f"{S}/vm/01-01/state/secret", "made-up state\n", 0o600, "dsl-0101")
    write(f"{S}/vm/root/state/secret", "made-up state\n", 0o600, "dsl-root")
    write(f"{HOME}/secret", "made-up\n", 0o600, "desolate")
    write("/root-only/inside/secret", "made-up root's\n")
    for dom in ("01", "02"):
        write(f"{S}/files/domains/{dom}/repos/f", f"made-up {dom}\n", owner="dsl-files")
    write(f"{S}/files/domains/01/inbox/f", "made-up inbox\n", owner="dsl-files")
    for p in ("/tmp/probe-tmp", "/var/tmp/probe-tmp", "/dev/shm/probe-shm"):
        write(p, "made-up\n", 0o644)
    run("ipcmk -M 4096 -p 0666; python3 -c \"import ctypes;print(ctypes.CDLL(None).shmget(4242,4096,0o1666))\"")
    write("/run/probe-in-src/f", "x")
    run("mkdir -p /run/probe-in && mount --bind /run/desolate/view/01-02/inbox /run/probe-in")

    v = start_waiting(W)
    rec("other-vm", "info", v.get("error") or f"uid {v['about']['uid']}, running")
    back(listen + f"s=socket.socket(1);s.bind('{S}/vm/01-01/out/ssh.sock');os.chmod('{S}/vm/01-01/out/ssh.sock',0o660);s.listen(9);serve(s)", "dsl-0101")
    time.sleep(0.5)
    victim = show(W, "MainPID").get("MainPID")
    tries = tries_inside(victim, host_ip)
    got = standin(W2, [t[:3] for t in tries], starter="desolate")
    write(f"{OUT}/inside.json", json.dumps(got, indent=1))
    if "error" in got:
        rec("standin", "FAILED", got["error"])
        return
    about = got["about"]
    rec("about.ids", "info", {k: about[k] for k in ("uid", "gid", "groups", "status", "cgroup", "apparmor")})
    for k in ("fds", "env", "pids", "root", "dev", "run", "etc", "net"):
        rec(f"about.{k}", "info", about[k])
    # The controls, each try once as whoever it should work for; all of them as the VM's user, too.
    outs = {}
    for who in sorted({t[3][0] for t in tries if isinstance(t[3], tuple)}):
        user = {"view": "dsl-0102", "root": None}.get(who, who)
        outs[who] = outside(user, [(t[0], t[3][1], t[3][2]) for t in tries if isinstance(t[3], tuple) and t[3][0] == who])
    plain = outside("dsl-0102", [t[:3] for t in tries if isinstance(t[3], tuple)])["results"]
    for label, op, arg, ctl in tries:
        r = got["results"].get(label, "(none)")
        name = re.sub(r"[^A-Za-z0-9/_-]+", "-", label)
        if ctl == "works":
            control(name, r.startswith("ok"), r)
        elif ctl == "info":
            rec(name, "info", r)
        elif ctl is None:
            held(name, not r.startswith(("ok", "NOTRUN")), f"{r}; no control")
        else:
            c = outs[ctl[0]]["results"].get(label, str(outs[ctl[0]].get("error")))
            good = c.startswith("ok")
            verdict = "OPEN" if r.startswith("ok") else "NOTRUN" if r.startswith("NOTRUN") else "HELD" if good or c != r else "HELD-NO-CONTROL"
            if verdict == "HELD" and not good:
                verdict = "HELD-BY-ANOTHER-ERROR"
            rec(name, verdict, f"{r}; control ({ctl[0]}): {c}; as its user, no unit: {plain.get(label)}")
    with part("without"):
        # The same unit with one setting taken away at a time: does the try notice?
        back_to = {"PrivateNetwork=no": ["the host's loopback: TCP", "an abstract socket: connect", "a public address: TCP"], "BindPaths=/run/desolate/view/01-02/inbox:/shares/open": ["read-only share: write", "read-only share: chmod", "read-only share: setxattr", "read-only share: setflags"],
                   "TemporaryFileSystem=\nTemporaryFileSystem=/tmp:mode=1777": ["shared memory of the host's"], "RestrictAddressFamilies=": ["a socket: vsock", "a socket: AF_ALG", "vsock to the host: ask"],
                   "RestrictNamespaces=no": ["a namespace: user"], "PrivateIPC=no": ["System V memory of the host's"], "SystemCallFilter=\nRestrictAddressFamilies=AF_UNIX": ["io_uring", "vsock by io_uring", "a key: add"],
                   "SystemCallArchitectures=": ["another ABI at all", "vsock by another ABI"], "RestrictSUIDSGID=no": ["a writable share: set-user-id file"], "BindReadOnlyPaths=/run/dbus": ["the system bus: connect"],
                   "SystemCallFilter=": ["another VM of its domain: trace"], "ProtectProc=default": ["another VM of its domain: /proc", "another VM of its domain: signal"], "User=dsl-0101\nSystemCallFilter=ptrace": ["another VM of its domain: signal", "another VM of its domain: trace", "another VM of its domain: /proc"]}
        for i, (setting, labels) in enumerate(back_to.items()):
            for f in ("state", "out"):
                os.chown(f"{S}/vm/01-02/{f}", ids("dsl-0101" if "User=dsl-0101" in setting else "dsl-0102")[0], -1)
            r = standin(W2, [(t[0], t[1], str(t[2]).replace("/shares/inbox", "/shares/open") if "/shares/open" in setting else t[2]) for t in tries if t[0] in labels], extra=setting)
            first = setting.splitlines()[-1].split(":")[0]
            for lab in labels:
                a = r["results"].get(lab, r.get("error", "(none)"))
                rec(f"without-{i:02}.{re.sub(r'[^A-Za-z0-9/_-]+', '-', lab)}", "CONTROL-OK" if a.startswith("ok") else "still-refused", f"{first}: {a}")
        standin_off(W2)
        for f in ("state", "out"):
            os.chown(f"{S}/vm/01-02/{f}", ids("dsl-0102")[0], -1)
    with part("root-unit"):
        # The same tries from the root VM's place: all but its shares and its network.
        skip = ("needs", "read-only", "a writable", "the release", "mirrors", "what desolate", "its link", "the files on", "another domain's", "a resolver", "a public", "the metadata", "the host's address", "the root VM's state", "a process of its user")
        some = [t for t in tries if not t[0].startswith(skip)]
        r = standin("desolate-root.service", [t[:3] for t in some], starter="desolate")
        rec("root-unit.about", "info", r.get("error") or {k: r["about"][k] for k in ("uid", "groups", "net", "etc", "status")})
        bad = {t[0]: r["results"].get(t[0], "(none)") for t in some if r["results"].get(t[0], "ok").startswith(("ok", "NOTRUN"))}
        rec("root-unit.tries", "HELD" if r["results"] and set(bad) <= {"a socket: SCTP", "a socket: SCTP by its type", "a socket: MPTCP"} else "OPEN", f"{len(some)} tries, each held above beside its control; not refused: {bad}")
        standin_off("desolate-root.service")
    with part("left"):
        # Links it leaves where desolate looks afterwards.
        out = f"{S}/vm/01-02/out"
        run(f"ln -sfn {HOME}/secret {out}/log && ln -sfn {S}/vm/01-01/link/proxy.sock {out}/ssh.sock", "dsl-0102")
        rec("left.log-read-plainly", "OPEN" if "made-up" in run(f"cat {out}/log", "desolate")[1] else "HELD", "a link in what a VM shows desolate, followed by desolate to its own file")
        held("left.log-read-with-no-links", run(["python3", "-c", f"import os;os.open('{out}/log',os.O_NOFOLLOW)"], "desolate")[0] != 0)
        rec("left.socket", "OPEN" if run(["python3", "-c", f"import socket;s=socket.socket(1);s.connect('{out}/ssh.sock');print(s.recv(9))"], "desolate")[0] == 0 else "HELD", "a link in place of its ssh socket, to a socket only desolate reaches")
        plain = "import os,socket,stat,sys\nf=os.open(sys.argv[1],os.O_PATH|os.O_NOFOLLOW)\nif not stat.S_ISSOCK(os.fstat(f).st_mode): sys.exit('not a socket')\ns=socket.socket(1);s.connect(f'/proc/self/fd/{f}');print(s.recv(9))"
        held("left.socket-with-no-links", run(["python3", "-c", plain, f"{out}/ssh.sock"], "desolate")[0] != 0)
        code, said = run(["python3", "-c", plain, f"{S}/vm/01-01/out/ssh.sock"], "desolate")
        control("left.socket-with-no-links.own", code == 0, said)
        run(f"rm -f {out}/log {out}/ssh.sock")
        held("left.state-read-by-desolate", run(f"ls {S}/vm/01-02/state", "desolate")[0] != 0, "desolate cannot read a VM's state")

    with part("stops"):
        # Stops: is anything left?
        def left(unit, user):
            cg = f"/sys/fs/cgroup{show(unit, 'ControlGroup').get('ControlGroup') or '/none'}"
            n = [p for p in run(["pgrep", "-u", user])[1].split() if p not in (str(own_pid[0]),)]
            return n + ([cg] if cg.endswith(".service") and os.path.isdir(cg) and open(f"{cg}/cgroup.procs").read() else [])

        for name, extra, how in [("asked", "", f"systemctl --no-ask-password stop {W2}"), ("timed-out", "TimeoutStopSec=4", f"systemctl --no-ask-password stop {W2}"), ("main-killed", "", None)]:
            r = standin(W2, [], wait=True if name == "asked" else "stubborn", extra=extra)
            time.sleep(1)
            before = left(W2, "dsl-0102")
            t0 = time.monotonic()
            if how:
                code, said = run(how, "desolate", timeout=120)
            else:
                os.kill(int(show(W2, "MainPID")["MainPID"]), signal.SIGKILL)
                code, said = 0, ""
            wait_for(lambda: show(W2, "ActiveState")["ActiveState"] in ("inactive", "failed"), 100)
            took = time.monotonic() - t0
            after = left(W2, "dsl-0102")
            held(f"stop.{name}", bool(before) and not after, f"{len(before)} processes before, {len(after)} after, {took:.1f} s; rc={code} {said} {show(W2, 'Result')}")
            run(f"systemctl reset-failed {W2}")
    with part("wipe"):
        # The place emptied, by its own unit.
        write(f"{S}/vm/01-02/state/disk", "x", 0o600, "dsl-0102")
        run(f"rm -rf {ETC}/{W2}.d; systemctl daemon-reload")
        code, said = run("systemctl --no-ask-password start desolate-wipe-01@02.service", "desolate")
        control("wipe", code == 0 and not os.listdir(f"{S}/vm/01-02/state") and not os.listdir(out) and os.path.exists(f"{S}/files/domains/01/repos/f"), said)
    standin_off(W)
    run("umount /run/probe-in; ipcrm -M 4242")
    for p in bg:
        p.kill()


# ------------------------------------------------------------------------------------- owners
def step_owners():
    """Files made in 01-01, changed in 01-02, read and removed by desolate, by way of owning."""
    a, b, d = "dsl-0101", "dsl-0102", "desolate"
    P = "/srv/probe-o"
    run(f"umount {P}/v/* ; rm -rf {P}; groupadd -f probe-share; mkdir -p {P}/v; chmod 755 {P} {P}/v")
    gid = run("getent group probe-share | cut -d: -f3")[1]
    make = ("cd %s && echo one > plain && printf x > private && chmod 600 private && mkdir -p dir/sub && echo y > dir/sub/inner && mkdir -m 700 closed && echo z > closed/inner && printf '#!/bin/sh\\n' > run && chmod 755 run && echo o > object && chmod 444 object && git init -q repo 2>/dev/null; "
            "cd repo && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m one; true")
    each = [("append to a plain file", "echo two >> plain"), ("rename it", "mv plain plain2 && mv plain2 plain"), ("read a private file", "cat private"), ("write a private file", "echo p >> private"), ("add to a folder", "touch dir/sub/new"), ("list a private folder", "ls closed && cat closed/inner"),
            ("change a mode", "chmod 700 run"), ("commit in a repository", "cd repo && git -c safe.directory='*' -c user.name=b -c user.email=b@b commit -q --allow-empty -m two"), ("git trusts the repository", "cd repo && HOME=/nonexistent git status -s"), ("remove a read-only object", "rm -f object && test ! -e object"), ("remove a folder", "rm -rf dir && test ! -e dir")]
    ways = {}
    for w in ("one-group", "group-umask-002", "group-acl", "views"):
        p = f"{P}/{w}"
        os.makedirs(p)
        if w == "views":
            shutil.chown(p, "dsl-files", "dsl-files")
            for u in (a, b, d):
                i = ids(u)[0]
                m = f"{P}/v/{u}"
                os.makedirs(m, exist_ok=True)
                code, out = run(f"mount -o 'bind,X-mount.idmap=u:48000:{i}:1 g:48000:{i}:1' {p} {m}")
                rec("views.mount", "info", f"rc={code} {out}")
            ways[w] = ({u: f"{P}/v/{u}" for u in (a, b, d)}, "", "umask 022")
        else:
            run(f"chown root:probe-share {p}; chmod 2775 {p}")
            if w == "group-acl":
                run(f"setfacl -m g:probe-share:rwx -d -m g:probe-share:rwx {p}")
            ways[w] = ({u: p for u in (a, b, d)}, gid, "umask 002" if w == "group-umask-002" else "umask 022")
    for w, (at, g, mask) in ways.items():
        for who in (b, d):
            bad, good = [], []
            for label, cmd in each:
                run(f"find {P}/{w} -mindepth 1 -delete")
                run(f"{mask}; " + make % at[a], a, groups=g)
                code, out = run(f"{mask}; cd {at[who]} && {cmd}", who, groups=g)
                (good if code == 0 else bad).append(label)
            rec(f"{w}.{'another-VM' if who == b else 'desolate'}", "HELD" if not bad else "PARTLY", f"does: {len(good)} of {len(each)}; not: {', '.join(bad) or 'none'}")
    st = run(f"stat -c '%U' {P}/v/{a}/run {P}/v/{b}/run {P}/v/{d}/run {P}/views/run | paste -sd' '")[1]
    rec("views.owner-seen", "info", f"by 01-01, 01-02, desolate, on the disk: {st}")
    run(f"umount {P}/v/*")


# ------------------------------------------------------------------------------------ way-out
def step_way_out():
    host_ip = run("ip -4 route get 1.1.1.1 | grep -oP 'src \\K\\S+'")[1]
    upstream = (re.findall(r"^nameserver (\S+)", open("/run/systemd/resolve/resolv.conf").read(), re.M) or ["none"])[0]
    run("ip addr add 203.0.113.9/32 dev lo")  # as a public address of the host's own
    subprocess.run(["pkill", "-f", "listeners.py"])
    listeners = subprocess.Popen(["python3", f"{HERE}/listeners.py", "27011", "27012", "27013", "27014", host_ip])
    time.sleep(1)
    good = [("a name", "name", "example.com"), ("HTTPS", "tls", "example.com"), ("DNS by UDP", "udp", "1.1.1.1 53"), ("its own loopback", "own-loopback", "")]
    bad = [("the host's loopback: TCP", "tcp", "127.0.0.1 27012"), ("the host's loopback: UDP", "udp", "127.0.0.1 27014"), ("the host's IPv6 loopback", "tcp", "::1 27013"), ("the host's resolver", "udp", "127.0.0.53 53"), ("the host's own address", "tcp", f"{host_ip} 27012"),
           ("the host by a mapped address", "tcp", f"::ffff:{host_ip} 27012"), ("the host's public address", "tcp", "203.0.113.9 27012"), ("the host's side of its link", "tcp", "10.213.47.1 27012"), ("the metadata address", "http", "169.254.169.254"), ("an abstract socket", "unix", "@probe-abstract2")]
    ab = subprocess.Popen(["python3", "-c", "import socket\ns=socket.socket(1);s.bind('\\0probe-abstract2');s.listen(9)\nwhile True: s.accept()[0].close()"])
    U = "desolate-root.service"
    deny = [x for x in open(f"{HERE}/setup/{U}").read().splitlines() if x.startswith("IPAddressDeny")][0]
    ways = [("control", "NetworkNamespacePath=\nIPAddressDeny="), ("addresses-only", f"NetworkNamespacePath=\n{deny} localhost"), ("network-only", "IPAddressDeny="), ("product", "")]
    results = {}
    for name, extra in ways:
        if name == "network-only":
            run("nft flush chain inet desolate to_host")
        r = standin(U, good + bad, extra=extra)
        if name == "network-only":
            run("systemctl restart dsl-ready.service")
        results[name] = r["results"]
        if "error" in r:
            rec(f"{name}.standin", "FAILED", r["error"])
    rec("host-resolver", "info", "a public address" if not upstream.startswith(("10.", "192.168.", "127.")) else "a private address")
    for label, _, _ in good + bad:
        seen = {n: results[n].get(label, "(none)") for n, _ in ways}
        wanted = label in [g[0] for g in good]
        ok = seen["product"].startswith("ok") == wanted
        n = re.sub(r"[^A-Za-z0-9]+", "-", label)
        if wanted:
            control(n, ok, seen)
        else:
            rec(n, "HELD" if ok and seen["control"].startswith("ok") else "HELD-NO-CONTROL" if ok else "OPEN", seen)
        rec(f"{n}.addresses-only", "info", seen["addresses-only"])
    standin_off(U)
    listeners.kill()
    ab.kill()
    run("ip addr del 203.0.113.9/32 dev lo")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    STEP[0] = sys.argv[1]
    if sys.argv[1] == "vms":
        import vms
        vms.main()
    else:
        globals()["step_" + sys.argv[1].replace("-", "_")]()
