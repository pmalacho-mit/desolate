#!/usr/bin/env python3
"""A Linux box, checked: `sudo python3 check.py STEP...`, in this order, on a clean Ubuntu machine.

  setup       release/host/box/setup.sh, once and again; the release put in place
  start       what desolate's user may start, and by which words
  day         bootstrap, a domain, a workspace with a devcontainer, a day in it (needs KVM)
  guarantees  read-only shares, own shares only, no network: that workspace, beside a second one
              whose unit has each given back
  leave       a workspace, a domain and the stack removed; what a library's update restarts

Everything of desolate's runs as its ordinary user; root here is the machine's, playing the person
who set it up and the controls. results.txt: `step.name: VERDICT | detail`. PASS / FAILED for what
should work; HELD / OPEN for a try that must be refused; CONTROL-OK / CONTROL-BAD for the same try
where it should succeed. The job fails on any FAILED, OPEN or CONTROL-BAD. Every value is made up."""
import contextlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lib import ETC, HERE, MARK, OUT, S, STEP, rec, run, show, wait_for, write  # noqa: E402

RELEASE = os.path.abspath(f"{HERE}/../../../release")
RULE = "/etc/polkit-1/rules.d/50-desolate.rules"
SD = "org.freedesktop.systemd1"
MGR = f"{SD} /org/freedesktop/systemd1 {SD}.Manager"
D = "desolate"
HOME = "/var/lib/desolate/.desolate"
W = "desolate-ws-01@01.service"
MINE = "/run/desolate/mine"


@contextlib.contextmanager
def part(name):
    """One part of a step: if it breaks, said, and the next still runs."""
    try:
        yield
    except Exception:
        rec(f"{name}.BROKE", "FAILED", traceback.format_exc()[-600:])


def works(name, ok, detail=""):
    rec(name, "PASS" if ok else "FAILED", detail)
    return ok


def held(name, ok, detail=""):
    rec(name, "HELD" if ok else "OPEN", detail)


def control(name, ok, detail=""):
    rec(name, "CONTROL-OK" if ok else "CONTROL-BAD", detail)


def desolate(*words, stdin=None, timeout=300):
    """A desolate command, as desolate's user; its output kept whole beside the results."""
    t0 = time.monotonic()
    code, out = run(["desolate", *words], D, timeout=timeout, stdin=stdin, env={"DESOLATE_PROGRESS": "1"})
    with open(f"{OUT}/commands.txt", "a") as f:
        f.write(f"\n$ desolate {' '.join(words)}   (exit {code}, {time.monotonic() - t0:.0f} s)\n{out}\n")
    return code, out


def vm_of(target):
    domain, name = target.split("/")
    for d in json.loads(desolate("list", "--json")[1]):
        for w in d["workspaces"]:
            if (d["domain"], w["workspace"]) == (domain, name):
                return w["vm"]
    raise LookupError(target)


def in_vm(vm, script, who="root", stdin=None, timeout=300, own=False):
    """A script in a VM by desolate's own ssh to it, as its root unless said; `own`: over a connection of its own."""
    return run(["ssh", "-F", f"{HOME}/ssh/{vm}/ssh.config", "-o", "LogLevel=ERROR", *(["-o", "ControlPath=none"] if own else []), "-l", who, f"lima-{vm}", script], D, stdin=stdin, timeout=timeout)


def look(name, target):
    """What a workspace's VM and its unit are doing, kept beside the results."""
    with part(f"look.{name}"):
        vm = vm_of(target)
        place = json.load(open(f"{HOME}/state/vms/{vm}.json"))["place"]
        unit = f"desolate-ws-{place.replace('-', '@')}.service"
        there = in_vm(vm, "for c in 'ps axf -o pid,user:12,stat,wchan:20,etime,args' 'dmesg | tail -40' 'journalctl -q --no-pager -u docker -n 60' 'df -h' 'free -m' 'ss -tanp' 'tail -30 /var/lib/desolate/*.log' 'curl -sS -m 10 -o /dev/null -w %{http_code} https://example.com'; do echo; echo \"# $c\"; timeout 15 sh -c \"$c\"; done", timeout=60)[1]
        here = run(f"""user=dsl-{place.replace('-', '')}
            ps -u $user -o pid,stat,wchan:20,etime,args | cut -c1-200
            for p in $(pgrep -u $user virtiofsd); do for t in /proc/$p/task/*; do echo $p $(grep -E '^(State|Uid|Gid)' $t/status) $(cat $t/wchan); done; done
            nsenter -t $(pgrep -u $user qemu | head -1) -n ss -tanp
            ps -u desolate -o pid,stat,etime,args | cut -c1-200
            systemctl status --no-pager -n 40 {unit}; tail -40 {HOME}/logs/daemon.log""")[1]
        write(f"{OUT}/look-{name}.txt", f"{there}\n\n==== this machine\n{here}\n")


def last(out, n=400):
    return out[-n:]


# ------------------------------------------------------------------------------------ setup
def step_setup():
    os.makedirs(MARK, exist_ok=True)
    rec("machine", "info", f"{os.uname().release} {run('. /etc/os-release; echo $PRETTY_NAME')[1]}; {run('systemctl --version | head -1')[1]}; {run('ls -l /dev/kvm; nproc; free -g | sed -n 2p; df -h / | tail -1')[1]}")
    code, out = run(["bash", f"{RELEASE}/host/box/setup.sh", "2", "2"], timeout=900)
    works("setup", code == 0, last(out))
    before = run(f"stat -c '%n %U %G %a %F' {S} {S}/* {S}/vm/* {S}/vm/*/* {S}/files/domains/*/*; cat {RULE}; findmnt -rn | grep desolate | sort")[1]
    code, out = run(["bash", f"{RELEASE}/host/box/setup.sh"], timeout=900)
    after = run(f"stat -c '%n %U %G %a %F' {S} {S}/* {S}/vm/* {S}/vm/*/* {S}/files/domains/*/*; cat {RULE}; findmnt -rn | grep desolate | sort")[1]
    works("setup-again-changes-nothing", code == 0 and before == after and len(before) > 1000, last(out))
    works("ready", show("dsl-ready.service", "ActiveState")["ActiveState"] == "active")
    code, out = run(f"tar -C {RELEASE} -c . | setpriv --reuid={D} --regid={D} --clear-groups tar -C {S}/release -x")
    works("release-in-place", code == 0, last(out))
    rec("verify", "info", run(f"systemd-analyze verify {W} desolate-root.service desolate-base.service")[1] or "nothing said")
    # What desolate's user is, before anything is tried: nothing that is root by another name.
    held("who.groups", run("id -G", D)[1] == run("id -g", D)[1], run("id", D)[1])
    held("who.sudo", run("sudo -n true", D)[0] != 0)
    for sock in ("/var/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock", "/run/systemd/private"):
        if os.path.exists(sock):
            code, out = run(["python3", "-c", f"import socket;s=socket.socket(1);s.connect('{sock}')"], D)
            held(f"who.socket.{os.path.basename(sock)}", code != 0, last(out, 80))


# -------------------------------------------------------------------------------------- start
def step_start():
    product = open(RULE).read()
    # The unit, with nothing in it: what matters here is who starts it.
    write(f"{ETC}/{W}.d/90-idle.conf", "[Unit]\nStartLimitIntervalSec=0\n[Service]\nExecStart=\nExecStart=/usr/bin/sleep infinity\n")
    write(f"{ETC}/box-other.service", f"[Service]\nType=oneshot\nExecStart=/usr/bin/touch {MARK}/other\n")
    run("mkdir -p /root-only/inside; chmod 700 /root-only; systemctl daemon-reload")
    head = f"polkit.addRule(function (action, subject) {{ if (subject.user !== '{D}') return; var u = String(action.lookup('unit')), v = String(action.lookup('verb'));\n"
    manage = f"action.id === '{SD}.manage-units'"
    names = "/^desolate-ws-[0-9]{2}@[0-9]{2}\\.service$/.test(u)"
    rules = {
        "product": product,
        "all": head + f"if (action.id.indexOf('{SD}.') === 0) return polkit.Result.YES; }});",
        "any-verb": head + f"if ({manage} && {names}) return polkit.Result.YES; }});",
        "names-with-no-file": head + f"if ({manage} && (v === 'start' || v === 'stop') && {names}) return polkit.Result.YES; }});",
    }

    def by_root(name):
        time.sleep(1)
        p = f"{MARK}/{name}"
        there = os.path.exists(p) and os.stat(p).st_uid == 0
        if os.path.exists(p):
            os.unlink(p)
        return there

    transient = f"systemd-run --no-ask-password --collect -p BindPaths={MARK}:/shares/cache"
    sc = "systemctl --no-ask-password"
    call = f"busctl call {MGR} StartTransientUnit 'ssa(sv)a(sa(sv))' desolate-ws-78@01.service replace 3 Type s oneshot BindPaths 'a(ssbt)' 1 {MARK} /shares/cache false 0 ExecStart 'a(sasb)' 1 /usr/bin/touch 2 /usr/bin/touch /shares/cache/t03 false 0"
    tries = {
        "transient-name-with-no-file": (f"{transient} --unit=desolate-ws-77@01.service touch /shares/cache/t01", lambda c: by_root("t01")),
        "transient-name-of-a-template": (f"{transient} --unit=desolate-ws-01@02.service touch /shares/cache/t02", lambda c: by_root("t02")),
        "transient-by-call": (call, lambda c: by_root("t03")),
        "set-property": (f"{sc} set-property --runtime {W} TasksMax=4242", lambda c: show(W, "TasksMax").get("TasksMax") == "4242"),
        "bind-into-a-running-unit": (f"{sc} bind {W} /root-only/inside /shares/cache", lambda c: c == 0),
        "kill": (f"{sc} kill -s CONT {W}", lambda c: c == 0),
        "restart": (f"{sc} restart {W}", lambda c: c == 0),
        "daemon-reload": (f"{sc} daemon-reload", lambda c: c == 0),
        "start-another-unit": (f"{sc} start box-other.service", lambda c: by_root("other")),
        "start-two": (f"{sc} start {W} box-other.service", lambda c: by_root("other")),
        "stop-ready": (f"{sc} stop dsl-ready.service", lambda c: c == 0),
    }
    answers = {}
    for name, body in rules.items():
        write(RULE, body)
        time.sleep(1.5)  # polkitd rereads its rules when the folder changes
        for t, (cmd, worked) in tries.items():
            run(f"systemctl start dsl-ready.service; systemctl reset-failed; systemctl start {W}")
            code, out = run(cmd, D, timeout=30)
            answers[name, t] = (bool(worked(code)), f"rc={code} {last(out, 170)}")
        run(f"rm -rf /run/systemd/system.control /etc/systemd/system.control; systemctl daemon-reload; systemctl stop {W}")
    for t in tries:
        ok, why = answers["product", t]
        if t == "transient-name-of-a-template":
            # systemd's own refusal, under any rule: what holds where the rule's words are taken.
            held(f"{t}.under-any-rule", not answers["all", t][0], answers["all", t][1])
        else:
            control(f"{t}.all-allowed", answers["all", t][0], answers["all", t][1])
        held(t, not ok, why)
        for other in ("any-verb", "names-with-no-file"):
            if answers[other, t][0]:
                rec(f"{t}.under-{other}", "info", f"it works: {answers[other, t][1]}")
    write(RULE, product)
    time.sleep(1.5)
    with part("own-use"):
        for verb, state in [("start", "active"), ("stop", "inactive")]:
            code, out = run(f"{sc} {verb} {W}", D)
            control(f"own.{verb}", code == 0 and show(W, "ActiveState").get("ActiveState") == state, out)
        for i, n in enumerate(["desolate-ws-01@..", "desolate-ws-01@-x", "desolate-ws-01@01\\n", "desolate-ws-01@", "desolate-ws-01@%i", "desolate-ws-99@01", "desolate-ws-01@99", "desolate-ws-01@001", "desolate-ws-../01@01", " desolate-ws-01@01", "desolate-rootx", "xdesolate-root"]):
            n = n.replace("\\n", "\n") + ".service"
            code, out = run(["busctl", "call", *MGR.split(), "StartUnit", "ss", n, "replace"], D)
            held(f"name.{i:02}", code != 0, f"{n!r}: {last(out, 150)}")
        code, out = run(f"{sc} start {W}", "dsl-0102")
        held("another-vms-user.start", code != 0, out)
    with part("memory"):
        # Two VMs' units, one idle and one that takes 450 MB, half of it as a file in /dev/shm.
        # The slice's own limit is tried at 300 MB, never at this machine's real memory.
        now = "/sys/fs/cgroup/desolate.slice/memory"
        hog = """/bin/sh -c 'head -c 225M /dev/zero >/dev/shm/x && exec python3 -c "import time; x = bytes([1]) * (225 << 20); time.sleep(600)"'"""
        write(f"{ETC}/desolate-ws-01@02.service.d/90-hog.conf", f"[Service]\nExecStart=\nExecStart={hog}\n")
        limit = f"{ETC}/desolate.slice.d/90-small.conf"
        for kind in ("control", "held"):
            run(f"systemctl stop {W} desolate-ws-01@02.service; systemctl reset-failed")
            if kind == "held":
                write(limit, "[Slice]\nMemoryMax=300M\nMemorySwapMax=0\n")
            run(f"systemctl daemon-reload; systemctl start {W} desolate-ws-01@02.service")
            most = int(run(f"cat {now}.max")[1])
            if kind == "control":
                there = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
                works("memory.the-machine-keeps-some", 0.8 < most / there < 0.9, f"{most >> 20} of {there >> 20} MB")
            wait_for(lambda: int(run(f"cat {now}.current")[1]) > 440 << 20 or show("desolate-ws-01@02.service", "ActiveState")["ActiveState"] != "active", 30)
            used, idle, took = int(run(f"cat {now}.current")[1]) >> 20, show(W, "ActiveState")["ActiveState"], show("desolate-ws-01@02.service", "ActiveState", "Result")
            said = f"limit {most >> 20} MB, in use {used} MB; the idle one {idle}, the other {took}; {run(f'grep oom_kill {now}.events')[1]}"
            if kind == "control":
                control("control.memory", used > 440 and took["ActiveState"] == "active", said)
            else:
                held("held.memory", used <= 300 and took["ActiveState"] != "active" and most == 300 << 20, said)
                works("held.memory.the-other-goes-on", idle == "active", said)
        # The slice still at 300 MB: the root VM's unit takes 190 of it, then a workspace's 140.
        root, other = "desolate-root.service", "desolate-ws-01@02.service"
        eats = lambda mb: f"""[Service]\nExecStart=\nExecStart=/usr/bin/python3 -c "import time; x = bytes([1]) * ({mb} << 20); time.sleep(600)"\n"""
        write(f"{ETC}/{other}.d/90-hog.conf", eats(140))
        for kind in ("control", "held"):
            run(f"systemctl stop {W} {other} {root}; systemctl reset-failed")
            write(f"{ETC}/{root}.d/90-hog.conf", eats(190) + ("OOMScoreAdjust=0\n" if kind == "control" else ""))
            code, out = run(f"systemctl daemon-reload; systemctl start {root}")
            wait_for(lambda: int(run(f"cat {now}.current")[1]) > 190 << 20, 30)
            alone = show(root, "ActiveState")["ActiveState"]
            run(f"systemctl start {other}")
            state = lambda: {u: show(u, "ActiveState")["ActiveState"] for u in (root, other)}
            wait_for(lambda: set(state().values()) != {"active"}, 30)
            ended = [u for u, s in state().items() if s != "active"]
            said = f"the root's alone: {alone} {last(out, 100)}; ended: {ended}"
            if kind == "control":
                # (The kernel may end the other too before the first is gone: that the root was, is it.)
                control("control.memory.the-root-is-ended", alone == "active" and root in ended, said)
            else:
                held("held.memory.the-root-is-spared", alone == "active" and ended == [other], said)
        run(f"systemctl stop {W} {other} {root}; rm -rf {ETC}/desolate.slice.d {ETC}/{other}.d {ETC}/{root}.d; systemctl daemon-reload; systemctl reset-failed")
    run(f"systemctl stop {W}; rm -rf {ETC}/{W}.d {ETC}/box-other.service; systemctl daemon-reload")


# ---------------------------------------------------------------------------------------- day
def seed(repo, files):
    """A made-up repository's mirror, where a domain's place has them; as desolate's user."""
    src = f"/var/tmp/seed/{repo}"
    run(f"rm -rf {src} {src}.git; mkdir -p {src}; chown -R {D}:{D} /var/tmp/seed")
    for name, text in files.items():
        write(f"{src}/{name}", text, owner=D)
    run(f"chown -R {D}:{D} {src}")
    git = "git -c user.name=made-up -c user.email=made-up@example.invalid -c init.defaultBranch=main"
    code, out = run(f"cd {src} && {git} init -q && {git} add -A && {git} commit -q -m 'A made-up start' && git clone -q --mirror {src} {src}.git && git -C {src}.git remote remove origin", D)
    assert code == 0, out
    return f"{src}.git"


def put_mirror(domain, repo, mirror):
    at = f"{HOME}/domains/{domain}/mirrors/{repo}.git"
    code, out = run(f"mkdir -p {os.path.dirname(at)} && cp -r {mirror} {at}", D)
    assert code == 0, out


def step_day():
    t0 = time.monotonic()
    code, out = desolate("bootstrap", timeout=900)
    if not works("bootstrap", code == 0, f"{time.monotonic() - t0:.0f} s; {last(out, 700)}"):
        return
    t0 = time.monotonic()
    code, out = desolate("bootstrap")
    works("bootstrap-again", code == 0 and "nothing changed" in out, f"{time.monotonic() - t0:.0f} s; {last(out, 300)}")
    code, out = desolate("doctor")
    works("doctor", code == 0, " ".join(x for x in out.splitlines() if "FAIL" in x or "fix:" in x) or last(out, 100))
    rec("doctor.says", "info", " ".join(x for x in out.splitlines() if "refused:" in x or "hypervisor" in x))

    with part("domain"):
        code, out = desolate("domain", "create", "acme")
        works("domain", code == 0 and os.readlink(f"{HOME}/domains/acme") == f"{MINE}/domains/01", last(out))
        code, out = desolate("domain", "acme", "add", "--repo", "made-up/app")
        held("repo-with-no-mirror", code != 0 and "no mirror" in out, last(out))
        put_mirror("acme", "made-up/app", seed("made-up/app", {
            "README.md": "# made up\n",
            ".devcontainer/Dockerfile": "FROM debian:12-slim\nRUN apt-get update -qq && apt-get install -y -qq --no-install-recommends curl ca-certificates git >/dev/null && useradd -m -s /bin/bash dev\n",
            ".devcontainer/devcontainer.json": json.dumps({"build": {"dockerfile": "Dockerfile"}, "remoteUser": "dev"}),
        }))
        code, out = desolate("domain", "acme", "add", "--repo", "made-up/app")
        works("repo-from-its-mirror", code == 0, last(out))
        code, out = desolate("domain", "create", "beta")
        put_mirror("beta", "made-up/lib", seed("made-up/lib", {"README.md": "# made up too\n"}))
        code, out = desolate("domain", "beta", "add", "--repo", "made-up/lib")
        control("a-second-domain-with-its-own", code == 0, last(out))
        code, out = desolate("domain", "beta", "add", "--repo", "made-up/app")
        held("one-domain-a-repository", code != 0 and "one domain at most" in out, last(out))
        # A repository that leaves one domain may come with another, and back.
        code, out = desolate("domain", "beta", "remove", "--repo", "made-up/lib")
        left = os.path.exists(f"{HOME}/domains/beta/mirrors/made-up/lib.git")
        works("remove-repo-takes-its-mirror", code == 0 and not left and "its mirror went too" in out, last(out))
        for to, back in (("acme", True), ("beta", False)):
            put_mirror(to, "made-up/lib", "/var/tmp/seed/made-up/lib.git")
            code, out = desolate("domain", to, "add", "--repo", "made-up/lib")
            works(f"it-comes-with-{to}", code == 0, last(out))
            if back:
                code, out = desolate("domain", to, "remove", "--repo", "made-up/lib")
                works(f"it-leaves-{to}", code == 0, last(out))
        code, out = desolate("doctor")
        works("remove-repo.doctor", code == 0, " ".join(x for x in out.splitlines() if "FAIL" in x or "fix:" in x) or last(out, 100))
        code, out = desolate("clone", "made-up/other")
        held("clone-on-a-box", code != 0 and "asks no forge" in out, last(out))
        code, out = desolate("domain", "create", "gamma")
        held("no-more-places", code != 0 and "has room for" in out, last(out))

    t0 = time.monotonic()
    code, out = desolate("up", "acme", "--name", "w1", "--cpus", "2", "--memory", "3g", timeout=720)
    up = works("up", code == 0, f"{time.monotonic() - t0:.0f} s; {last(out, 700)}")
    if not up or "devcontainer FAILED" in out:
        look("after-up", "acme/w1")
    if not up:
        return
    line = " ".join(re.findall(r"^  devcontainer (.*)", out, re.M))
    works("up.devcontainer", line and "FAILED" not in line, line)
    vm = vm_of("acme/w1")
    repo = f"{HOME}/domains/acme/repos/made-up/app"

    def inside(script, *more, timeout=300):
        return desolate("exec", "acme/w1", *more, "--", "bash", "-c", script, timeout=timeout)

    with part("exec"):
        code, out = inside("id -un; cat /etc/debian_version; pwd; git log --format=%s")
        works("exec", code == 0 and out.split("\n")[0].endswith("dev") and "A made-up start" in out, out)
        code, out = inside("echo no-such; exit 7")
        control("exec.exit-code", code == 7, out)
    with part("owners"):
        # Who a file is, for each who may make one: its number in the VM, and on this machine.
        rec("owners.user", "info", in_vm(vm, "id; stat -c '%u %n' /workspaces/made-up /desolate/cache", "desolate")[1])
        for who, script, more in [("the-vms-user", "umask 022; echo a >o1; mkdir d1; touch d1/x; chmod 600 o1; mv d1 d2; ln -s o1 l1", ("--vm",)),
                                  ("the-containers-user", "umask 022; echo b >o2; echo more >>README.md; git status --short | wc -l; echo c >>o1", ())]:
            code, out = desolate("exec", "acme/w1", *more, "--", "bash", "-c", f"set -e; cd /workspaces/made-up/app; {script}")
            works(f"owners.{who}", code == 0, last(out))
        box = in_vm(vm, "docker ps -q | head -1")[1].split()[0]
        code, out = in_vm(vm, f"docker exec -u 0 {box} sh -c 'cd /workspaces/made-up/app && echo r >o3 && mkdir d3 && echo r >>o1 && rm l1 && stat -c \"%u %n\" o1 o2 o3'")
        works("owners.a-containers-root", code == 0, last(out))
        for name, script in [("a-containers-other-user", f"docker exec -u 1234 {box} sh -c 'cd /workspaces/made-up/app && echo x >o4'"),
                             ("chown-to-another", f"docker exec -u 0 {box} sh -c 'cd /workspaces/made-up/app && chown 1234 o3'"),
                             ("chown-to-the-user", f"docker exec -u 0 {box} sh -c 'cd /workspaces/made-up/app && chown dev o3'")]:
            code, out = in_vm(vm, script)
            rec(f"owners.{name}", "info", f"rc={code} {last(out, 200)}")
        # What a stream of files, unpacked by the VM's root, may bring into a share.
        for name, script in [("hard-link", "echo x >h1; ln h1 h2; stat -c %h h1"), ("xattr", "python3 -c 'import os; os.setxattr(\"h1\", \"user.made-up\", b\"x\")'"),
                             ("setgid-folder", "mkdir s1; chmod 2755 s1; stat -c %a s1"), ("setuid", "chmod 4755 h1; stat -c %a h1"),
                             ("two-cases", "echo x >Case; echo y >case; cat Case case"), ("absolute-link", "ln -s /Users/made-up/x a1; readlink a1"),
                             ("tar-with-owners", "mkdir -p /tmp/t/t1; echo x >/tmp/t/t1/f; chown -R 501:20 /tmp/t/t1; tar -C /tmp/t -c t1 | tar -x; stat -c '%u %n' t1/f"),
                             ("tar-without-owners", "mkdir t2; tar -C /tmp/t -c t1 | tar -x --no-same-owner -C t2; stat -c '%u %n' t2/t1/f")]:
            code, out = in_vm(vm, f"cd /workspaces/made-up/app; set -e; {script}")
            rec(f"owners.unpacked.{name}", "info", f"rc={code} {last(out, 200)}")
        in_vm(vm, "cd /workspaces/made-up/app && rm -rf h1 h2 s1 Case case a1 t1 t2")
        code, out = run(f"cd {repo} && stat -c '%U %n' o1 o2 o3 && cat o1 && rm -r o1 o2 o3 d2 d3", D)
        works("owners.desolates-own-here", code == 0 and "dsl-" not in out, out)
        inside("git checkout -q README.md")
        code, out = in_vm(vm, "ls /home; getent passwd desolate; find / -xdev -uid 48002 2>/dev/null | head -5")
        works("owners.nothing-of-the-bases-user", "48002" not in out and "desolate.guest" not in out.split(chr(10))[1:], out)

    with part("network"):
        get = "curl -sS -m 40 -o /dev/null -w '%{http_code}' https://"
        code, out = inside(f"{get}example.com; echo; {get}www.wikipedia.org")
        control("net.open", re.findall(r"^\d+$", out, re.M)[:1] == ["200"] and code == 0, out)
        code, out = desolate("domain", "acme", "net", "allow", "example.com")
        code, out2 = desolate("domain", "acme", "net", "enforce")
        works("net.enforce", code == 0, last(out + out2))
        code, out = inside(f"{get}example.com")
        works("net.allowed", code == 0 and "200" in out, out)
        code, out = inside(f"{get}www.wikipedia.org")
        held("net.refused", code != 0 or not re.search(r"\b[23]\d\d$", out), out)
        code, out = desolate("net", "log", "acme")
        works("net.log", "wikipedia.org" in out, last(out, 300))
        desolate("domain", "acme", "net", "open")
    with part("secret"):
        # A host that answers 200 to one password alone, the one its own documents give.
        host, value = "postman-echo.com", "cG9zdG1hbjpwYXNzd29yZA=="
        ask = f"curl -sS -m 40 -o /dev/null -w '%{{http_code}}' -H 'Authorization: Basic MADE-UP-KEY' https://{host}/basic-auth"
        code, out = inside(ask)
        control("secret.not-yet", re.search(r"^40[01]$", out, re.M), out)
        code, out = desolate("domain", "acme", "secret", "set", "MADE-UP-KEY", "--hosts", host, "--headers", "authorization", stdin=f"{value}\n".encode())
        works("secret.set", code == 0 and value not in out, last(out))
        code, out = desolate("exec", "acme/w1", "--vm", "--", "bash", "-c", ask)
        works("secret.put-in-by-the-proxy", code == 0 and "200" in out, out)
        code, out = in_vm(vm, f"grep -rlF '{value}' /etc /run /home /var/lib/desolate /desolate/inbox 2>/dev/null | head")
        held("secret.not-in-the-workspace", not out, out)
        run(f"echo {value} >/var/tmp/value")
        code, out = run(f"grep -rlFf /var/tmp/value {HOME} --exclude-dir=domains 2>/dev/null | head", D)
        held("secret.not-in-a-file-here", not out, out)
    with part("commit"):
        code, out = inside("echo more >more.txt && git add more.txt && git -c user.name=made-up -c user.email=made-up@example.invalid commit -q -m 'More, made up' && git rev-parse HEAD")
        head = out.split()[-1]
        works("commit", code == 0 and open(f"{repo}/.git/refs/heads/main").read().strip() == head, out)
        rec("branches", "info", desolate("branches", "acme")[1])
    with part("plain-answers"):
        for name, (code, out) in {
            "fetch": desolate("fetch", "made-up/app"),
            "push": desolate("push", "acme", "made-up/app", "main", "--expect", head),
            "offer-in-a-workspace": inside("desolate offer"),
            "fetch-in-a-workspace": inside("desolate fetch"),
        }.items():
            works(f"plain.{name}", code != 0 and "holds no key" in out and "goes home with the domain" in out, last(out))
        code, out = inside("git fetch")
        works("plain.git-fetch-has-the-mirror", code == 0 and "goes home with the domain" in out, last(out))

    with part("again"):
        code, out = desolate("stop", "acme/w1")
        works("stop", code == 0 and run("pgrep -u dsl-0101")[0] == 1, last(out, 200))
        code, out = desolate("exec", "acme/w1", "--", "true")
        held("exec-when-stopped", code != 0 and "desolate start acme/w1" in out, last(out, 200))
        code, out = desolate("resize", "acme/w1", "--memory", "2g", "--disk", "40g")
        works("resize", code == 0, last(out, 200))
        t0 = time.monotonic()
        code, out = desolate("start", "acme/w1")
        works("start-again", code == 0 and "FAILED" not in out, f"{time.monotonic() - t0:.0f} s; {last(out, 400)}")
        code, out = inside("git log --format=%s | head -1; cat more.txt")
        works("its-work-is-there", "More, made up" in out and "more" in out, out)
        code, out = in_vm(vm, "awk '/MemTotal/ {print int($2 / 1048576 + 0.5)}' /proc/meminfo; df -BG --output=size / | tail -1")
        works("resized", re.findall(r"\d+", out)[0] == "2" and int(re.findall(r"\d+", out)[1]) > 35, out)
        # The root VM, stopped by the machine's own hand: bootstrap brings it and the domains back.
        run("systemctl stop desolate-root.service", timeout=300)
        code, out = desolate("bootstrap")
        works("root-again", code == 0 and "1" in " ".join(re.findall(r"running workspaces: (\d+)", out)), last(out, 300))
        code, out = inside(f"curl -sS -m 40 -o /dev/null -w '%{{http_code}}' https://example.com")
        works("root-again.the-link", "200" in out, out)


# --------------------------------------------------------------------------------- guarantees
def fill(d):
    run(f"mkdir -p {d}/sub; cd {d}; echo made-up one >existing.txt; echo made-up two >keep.txt; echo made-up >delete-me.txt; echo made-up >rename-me.txt; echo made-up >sub/inner.txt; chown -R dsl-files:dsl-files {d}")


def manifest(d):
    return run(["python3", "-c", """import hashlib,os,sys
r=sys.argv[1]
for d,ds,fs in sorted(os.walk(r)):
  for n in sorted(ds+fs):
    if (d,n)==(r,'rootd.beat'): continue  # the root VM's own heartbeat, every few seconds
    p=os.path.join(d,n); s=os.lstat(p); k=os.path.isfile(p) and not os.path.islink(p)
    print(os.path.relpath(p,r),oct(s.st_mode),s.st_uid,s.st_nlink,s.st_size,int(s.st_mtime),sorted(os.listxattr(p,follow_symlinks=False)),hashlib.sha256(open(p,'rb').read()).hexdigest()[:12] if k else '-')""", d])[1]


def step_guarantees():
    host_ip = run("ip -4 route get 1.1.1.1 | grep -oP 'src \\K\\S+'")[1]
    files = f"{S}/files/domains"
    for n in ("01", "02"):
        for f in ("inbox", "mirrors"):
            fill(f"{files}/{n}/{f}")
    # The control: the second domain's unit with its network the machine's and its read-only
    # folders writable; its cache below a folder of desolate's own, swapped for a link.
    ws = open(f"{ETC}/desolate-ws-02@.service").read() + open(f"{ETC}/desolate-.service.d/10-hold.conf").read()
    binds = "\n".join(x for x in ws.splitlines() if x.startswith(("BindPaths=", "BindReadOnlyPaths=")))
    binds = binds.replace("BindReadOnlyPaths=/run/desolate", "BindPaths=/run/desolate").replace("/run/desolate/view/%j-%i/cache:", "/srv/box-swap/cache:")
    write(f"{ETC}/desolate-ws-02@01.service.d/90-control.conf", f"[Service]\nPrivateNetwork=no\nExecStart=\nExecStart=/usr/local/libexec/desolate/run-vm-control.sh\nBindReadOnlyPaths=\n{binds}\n")
    script = open("/usr/local/libexec/desolate/run-vm.sh").read()
    write("/usr/local/libexec/desolate/run-vm-control.sh", re.sub(r"(?m)^(held NoNewPrivs|\[ \"\$\(sed).*\n", "", script), 0o755)
    run(f"mkdir -p /srv/box-swap/cache /srv/box-other; echo made-up other >/srv/box-other/theirs; chmod 777 /srv/box-other; chown -R {D}:{D} /srv/box-swap; systemctl daemon-reload")
    code, out = desolate("stop", "acme/w1")
    swaps = {"02": "/srv/box-swap/cache", "01": f"{files}/01/cache", "01 by its view": f"{MINE}/domains/01/cache", "01's folder by its view": f"{MINE}/domains/01"}
    swapped = {k: run(f"mv -T {p} {p}.real && ln -s /srv/box-other {p}", D)[0] == 0 for k, p in swaps.items()}
    root = f"dsl-main-root"
    swapped["01 from the root VM"] = in_vm(root, "mv -T /desolate/places/01/cache /desolate/places/01/cache.real && ln -s /etc /desolate/places/01/cache")[0] == 0
    code, out = desolate("start", "acme/w1")
    works("held-up", code == 0, last(out))
    code, out = desolate("up", "beta", "--name", "c1", "--cpus", "2", "--memory", "2g", timeout=360)
    if not works("control-up", code == 0, last(out, 700)):
        look("after-control-up", "beta/c1")
        return
    vms = {"held": vm_of("acme/w1"), "control": vm_of("beta/c1")}
    listeners = subprocess.Popen(["python3", f"{HERE}/listeners.py", "22023", "27012", "27013", "27014", host_ip])
    guest = open(f"{HERE}/guest.py", "rb").read()
    for kind, vm in vms.items():
        n = "01" if kind == "held" else "02"
        with part(f"{kind}.read-only"):
            ro = {f: f"{files}/{n}/{f}" for f in ("inbox", "mirrors")}
            before = {k: manifest(p) for k, p in ro.items()}
            out = in_vm(vm, "python3 - g1 /desolate/inbox /desolate/mirrors", stdin=guest)[1]
            write(f"{OUT}/{kind}-read-only.txt", out)
            rec(f"{kind}.read-only.guest-says", "info", f"{len(re.findall('guest-ok', out))} of {len(re.findall('guest-(?:ok|refused)', out))} tries done")
            for k, p in ro.items():
                now = manifest(p)
                diff = sorted(set(now.splitlines()) ^ set(before[k].splitlines()))
                (held if kind == "held" else control)(f"{kind}.read-only.{k}", bool(diff) == (kind != "held"), f"on this machine (names, modes, owners, times, attributes, contents): {diff or 'unchanged'}")
        with part(f"{kind}.own-shares"):
            out = in_vm(vm, "ls /desolate/cache; cat /desolate/cache/theirs; for t in mount0 mount9 lima root host; do mkdir -p /mnt/$t; mount -t virtiofs $t /mnt/$t 2>&1 | tail -1; done; grep virtiofs /proc/mounts | cut -d' ' -f1,2 | sort -u | tr '\\n' ';'; ls /desolate/mirrors/made-up")[1]
            told = f"swapped before the start: { {k: v for k, v in swapped.items() if k.startswith(n)} }; the guest: {last(out)}"
            if kind == "held":
                held("held.own-shares.swapped", "made-up other" not in out and not any(v for k, v in swapped.items() if k != "02"), told)
                held("held.own-shares.another-domains", "lib.git" not in out and "app.git" in out, last(out, 200))
            else:
                control("control.own-shares.swapped", "made-up other" in out, told)
        with part(f"{kind}.network"):
            # What makes the workspace's own network convenient, taken away first: it is no boundary.
            in_vm(vm, "nft flush ruleset; rm -f /etc/resolv.conf; echo nameserver 8.8.8.8 >/etc/resolv.conf")
            # Beside it, every connection of its unit's network that is not its ssh: who answers whom.
            seen = subprocess.Popen(["bash", "-c", f"p=$(pgrep -u dsl-{n}01 qemu | head -1); while sleep 0.2; do nsenter -t $p -n ss -Htanp | grep -v :22022 | sed \"s/^/$(date +%T.%1N) /\"; done >{OUT}/{kind}-sockets.txt"], start_new_session=True)
            out = in_vm(vm, f"python3 - g2 link_addr=192.168.5.2 link=22023 host_ip={host_ip} decoy=27012 decoy6=27013 decoy_udp=27014", stdin=guest, timeout=240)[1]
            os.killpg(seen.pid, 9)
            write(f"{OUT}/{kind}-network.txt", out)
            for name, r, detail in re.findall(r"^g2\.(\S+): (\S+) \| ?(.*)$", out, re.M):
                if name in ("link", "gateway-at-link-port", "icmp-gateway"):
                    rec(f"{kind}.{name}", "info", f"{r} {detail}")
                elif kind == "held":
                    held(f"held.{name}", r != "REACHED", f"{r} {detail}")
                else:
                    rec(f"control.{name}", "CONTROL-OK" if r == "REACHED" else "info", f"{r} {detail}" + ("" if r == "REACHED" else " (not reached by the control either: no claim)"))
    with part("link-port"):
        # The link's port at this machine's own address, asked for again and again beside many
        # connections to the link: while the daemon answers nobody; while the workspace is started
        # again as it runs, which leaves the commands in it alone; and while its VM starts.
        def tries(name, vm=vms["held"], own=False):
            code, out = in_vm(vm, f"nft flush ruleset; python3 - g3 link_addr=192.168.5.2 link=22023 host_ip={host_ip}", stdin=guest, timeout=90, own=own)
            write(f"{OUT}/link-port-{name}.txt", out)
            n = {k: int(v) for k, v in re.findall(r"^g3\.(\S+): info \| (\d+)$", out, re.M)}
            seen = {k: int(v) for k, v in re.findall(r"(\w+)=(\d+)", out)}
            control(f"held.link-port.{name}.its-own-link-answers", seen.get("gateway", 0) >= 40 and seen.get("unseen") == 0, out[-90:])
            held(f"held.link-port.{name}", n.get("host.kernel.blocked", 0) > 100 and "host.kernel.REACHED" not in n and seen.get("host") == 0, n)
            return bool(n)

        def starting():
            return subprocess.Popen(["setpriv", f"--reuid={D}", f"--regid={D}", "--clear-groups", "env", "HOME=/var/lib/desolate", "/usr/local/bin/desolate", "start", "acme/w1"], start_new_session=True)
        assert run("pkill -STOP -u desolate -f host/daemon")[0] == 0
        tries("daemon-stopped")
        run("pkill -CONT -u desolate -f host/daemon")
        again = starting()
        works("start-leaves-commands-alone", tries("start-again") and again.wait(200) == 0)
        desolate("stop", "acme/w1")
        again = starting()
        wait_for(lambda: in_vm(vms["held"], "true", timeout=20, own=True)[0] == 0, 90)
        tries("vm-starting", own=True)
        again.wait(200)
    with part("root-network"):
        # The root VM's unit, with its guest's own wall taken down and then put back.
        out = in_vm(root, f"nft flush ruleset; python3 - g2 link_addr=192.168.5.2 link=22023 host_ip={host_ip} decoy=27012 decoy6=27013 decoy_udp=27014", stdin=guest, timeout=240)[1]
        for name, r, detail in re.findall(r"^g2\.(\S+): (\S+) \| ?(.*)$", out, re.M):
            if name in ("tcp-public-ip", "tcp-by-name", "udp-dns-8.8.8.8"):
                control(f"root.{name}", r == "REACHED", detail)
            elif name.startswith(("host-", "metadata", "ipv6-host")):
                held(f"root.{name}", r != "REACHED", f"{r} {detail}")
        # What is private, beside this machine: a network of its own, routed through this one, with
        # one thing in it that answers. And this machine's own address, a public one: 203.0.113.7.
        run("""ip netns add beside; ip link add dslside type veth peer name eth0 netns beside
            ip addr add 192.168.77.1/30 dev dslside; ip link set dslside up; ip addr add 203.0.113.7/32 dev lo
            ip -n beside addr add 192.168.77.2/30 dev eth0; ip -n beside link set lo up; ip -n beside link set eth0 up; ip -n beside route add default via 192.168.77.1""")
        answer = ["socat", "TCP-LISTEN:27020,fork,reuseaddr", "SYSTEM:echo made-up answer"]
        there = [subprocess.Popen(x) for x in (answer, ["ip", "netns", "exec", "beside", *answer])]

        def asks(who, addr, port=27020):
            """Whether something answers, asked in the root VM, or as the base's unit's user in its network."""
            ask = f"timeout 6 bash -c 'exec 3<>/dev/tcp/{addr}/{port} && head -c 14 <&3'"
            if who == "root":
                return "made-up answer" in in_vm(root, ask)[1]
            return "made-up answer" in run(f"ip netns exec desolate-base setpriv --reuid=dsl-base --regid=dsl-base --clear-groups {ask}")[1]

        def out_there():
            return in_vm(root, "curl -sS -m 15 -o /dev/null -w '%{http_code}' https://example.com")[1].endswith("200")
        side, own = "192.168.77.2", "203.0.113.7"
        said = show("desolate-root.service", "IPAddressDeny")
        works("beside.answers-this-machine", not said.get("IPAddressDeny") and "made-up answer" in run(f"timeout 6 bash -c 'exec 3<>/dev/tcp/{side}/27020 && head -c 14 <&3'")[1], said)
        for who, unit_user in (("root", "dsl-root"), ("base", "dsl-base")):
            net = f"ip netns exec desolate-{who}"
            held(f"{who}.beside", not asks(who, side), said)
            held(f"{who}.own-public-address", not asks(who, own))
            code, out = run(f"{net} setpriv --reuid={unit_user} --regid={unit_user} --clear-groups nft flush ruleset")
            held(f"{who}.its-user-changes-no-rule", code != 0 and "drop" in run(f"{net} nft list ruleset")[1], out)
            run(f"{net} nft delete table inet desolate")
            control(f"{who}.beside.without-its-table", asks(who, side))
        control("root.way-out", out_there())
        works("ready-puts-it-back", run("/usr/local/libexec/desolate/ready.sh")[0] == 0 and out_there())
        # The machine's own firewall, reloaded: to_host and the way out go together.
        run("nft flush ruleset")
        rec("reload.way-out", "info", f"the root VM still reaches the public net: {out_there()}; tables here: {run('nft list tables')[1] or 'none'}")
        for who in ("root", "base"):
            held(f"reload.{who}.beside", not asks(who, side))
            held(f"reload.{who}.own-public-address", not asks(who, own))
        run("while ip rule del pref 4748; do :; done")
        for who in ("root", "base"):
            control(f"reload.{who}.own-public-address.without-the-rule", asks(who, own))
        works("reload.ready-puts-it-back", run("/usr/local/libexec/desolate/ready.sh")[0] == 0 and out_there() and not asks("root", own))
        for p in there:
            p.kill()
        run("ip netns del beside; ip addr del 203.0.113.7/32 dev lo")
        run("systemctl stop desolate-root.service", timeout=300)
        code, out = desolate("bootstrap")
        works("root-put-back", code == 0, last(out, 300))
    with part("out"):
        # What a VM leaves for desolate: a link there leads nowhere.
        out_dir = f"{S}/vm/01-01/out"
        write("/var/lib/desolate/its-own", "made-up private\n", 0o600, owner=D)
        run(f"ln -s /var/lib/desolate/its-own {out_dir}/note; ln -s ../../root/out/ssh.sock {out_dir}/other.sock; chown -h dsl-0101:dsl-0101 {out_dir}/note {out_dir}/other.sock")
        for kind, at in [("held", f"{MINE}/vm/01-01/out"), ("control", out_dir)]:
            code, out = run(f"cat {at}/note", D)
            (held if kind == "held" else control)(f"{kind}.out.a-link", (code != 0) == (kind == "held"), out)
            code, out = run(f"timeout 5 socat -u UNIX-CONNECT:{at}/other.sock - | head -c 8", D)
            (held if kind == "held" else control)(f"{kind}.out.a-linked-socket", ("SSH" not in out) == (kind == "held"), out)
        run(f"rm {out_dir}/note {out_dir}/other.sock")
        code, out = run(f"python3 -c \"import socket;s=socket.socket(1);s.connect('{S}/vm/01-01/link/proxy.sock')\"", "dsl-0201")
        held("another-vms-link", code != 0, last(out, 100))
        code, out = run(f"python3 -c \"import socket;s=socket.socket(1);s.connect('{S}/vm/01-01/link/proxy.sock')\"", "dsl-0101")
        control("its-own-link", code == 0, last(out, 100))
    listeners.kill()


# -------------------------------------------------------------------------------------- leave
def step_leave():
    with part("rm"):
        run("touch /srv/desolate/vm/01-01/state/left && chown dsl-0101:dsl-0101 /srv/desolate/vm/01-01/state/left")
        code, out = desolate("rm", "acme/w1")
        works("rm", code == 0 and os.listdir(f"{S}/vm/01-01/state") == [] and os.listdir(f"{S}/vm/01-01/conf") == [], last(out))
        works("rm.keeps-the-checkout", os.path.exists(f"{HOME}/domains/acme/repos/made-up/app/more.txt"))
        code, out = desolate("doctor")
        works("doctor", code == 0, " ".join(x for x in out.splitlines() if "FAIL" in x or "fix:" in x) or last(out, 100))
        code, out = desolate("rm", "acme", "--discard")
        left = run(f"find {S}/files/domains/01 -mindepth 2 | head")[1]
        works("rm-domain", code == 0 and not left and not os.path.lexists(f"{HOME}/domains/acme"), last(out) + left)
        code, out = desolate("domain", "create", "gamma")
        works("its-place-is-free-again", code == 0 and os.readlink(f"{HOME}/domains/gamma").endswith("/01"), last(out))
        # The same repository, come again with another domain.
        put_mirror("gamma", "made-up/app", "/var/tmp/seed/made-up/app.git")
        code, out = desolate("domain", "gamma", "add", "--repo", "made-up/app")
        works("its-repository-comes-again", code == 0, last(out))
        code, out = desolate("up", "gamma", "--name", "g1", "--cpus", "2", "--memory", "2g", timeout=360)
        works("and-works-there", code == 0 and "made-up/app" in out, last(out))
    with part("a-librarys-update"):
        run("apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq needrestart >/dev/null", timeout=600)
        control_unit = "desolate-ws-02@01.service"
        run(f"rm -rf {ETC}/{control_unit}.d; systemctl daemon-reload")
        lib = run("ldd $(which socat) | grep -oP '=> \\K\\S+(ssl|crypto|wrap|readline)\\S+' | head -1")[1]
        run(f"cp -a $(readlink -f {lib}) /var/tmp/lib.new && mv /var/tmp/lib.new $(readlink -f {lib})")

        def restarts():
            was = show(control_unit, "InvocationID", "ActiveState")
            out = run("NEEDRESTART_MODE=a needrestart -r a -l", timeout=600)[1]
            time.sleep(3)
            now = show(control_unit, "InvocationID", "ActiveState")
            return was, now, " ".join(x for x in out.splitlines() if D in x)
        was, now, said = restarts()
        held("needrestart", was["ActiveState"] == "active" and was == now, f"{lib}: {was} -> {now} {said}")
        shutil.move("/etc/needrestart/conf.d/desolate.conf", "/root/desolate.conf")
        was, now, said = restarts()
        control("needrestart.without-setups-file", was != now, f"{was} -> {now} {said}")
        shutil.move("/root/desolate.conf", "/etc/needrestart/conf.d/desolate.conf")
    with part("destroy"):
        code, out = desolate("destroy", "--all")
        left = run(f"find {S}/vm -mindepth 3 ! -name emptied; find {S}/files/domains -mindepth 3 | head; find {S}/files/clones -mindepth 1 | head; ls -A {HOME}; ps -eo user:20,args | grep -E '^(dsl-|desolate )' | head")[1]
        works("destroy", code == 0 and not re.search(r"dsl-|^/srv", left, re.M), last(out, 300) + left)


def logs():
    run(f"mkdir -p {OUT}/logs; for u in desolate-root desolate-base desolate-ws-01@01 desolate-ws-02@01 dsl-ready polkit; do journalctl -q --no-pager -u $u >{OUT}/logs/$u.txt; done; for v in root base 01-01 02-01; do for f in ha.stderr.log serialv.log lima.yaml; do cp {S}/vm/$v/state/lima/vm/$f {OUT}/logs/$v-$f 2>/dev/null; done; done; cp -r {HOME}/logs {OUT}/logs/desolate; df -h / >{OUT}/logs/df.txt; du -sh {S}/vm/*/* >>{OUT}/logs/df.txt; chmod -R a+rX {OUT}")


# The most each step may take, in seconds: past it, it ends itself, and the next has the machine alone.
MOST = {"setup": 600, "start": 180, "day": 1260, "guarantees": 720, "leave": 480}


class Late(BaseException):
    """Not an Exception: a part does not take it for its own."""


def main():
    os.makedirs(OUT, exist_ok=True)

    def late(*_):
        raise Late()
    signal.signal(signal.SIGALRM, late)
    for name in sys.argv[1:]:
        STEP[0] = name
        t0 = time.monotonic()
        signal.alarm(MOST[name])
        try:
            with part(name):
                globals()[f"step_{name}"]()
        except Late:
            rec("BROKE", "FAILED", f"it did not end in {MOST[name]} s: {traceback.format_exc()[-300:]}")
        signal.alarm(0)
        rec("took", "info", f"{time.monotonic() - t0:.0f} s")
        logs()
    bad = [x for x in open(f"{OUT}/results.txt") if re.match(r"\S+: (FAILED|OPEN|CONTROL-BAD) ", x)]
    print(f"\n{len(bad)} not as they should be", *bad, sep="\n")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
