"""What the steps of check.py share: results, commands as a user, a stand-in in a unit."""
import json
import os
import pwd
import subprocess
import time

OUT = os.environ.get("PROBE_OUT", "/var/tmp/probe-out")
HERE = os.path.dirname(os.path.abspath(__file__))
S = "/srv/desolate"
ETC = "/etc/systemd/system"
MARK = "/var/lib/probe-mark"
STEP = ["?"]


def rec(name, verdict, detail=""):
    line = f"{STEP[0]}.{name}: {verdict} | {' '.join(str(detail).split())[:400]}"
    print(line, flush=True)
    with open(f"{OUT}/results.txt", "a") as f:
        f.write(line + "\n")


def run(cmd, user=None, groups=None, timeout=60, env=None, stdin=None, cwd="/"):
    """(code, output) of a command, as root or as `user` with that user's groups and no more."""
    if isinstance(cmd, str):
        cmd = ["bash", "-c", cmd]
    if user:
        u = pwd.getpwnam(user)
        g = ["--init-groups"] if groups is None else [f"--groups={groups}"] if groups else ["--clear-groups"]
        cmd = ["setpriv", f"--reuid={u.pw_uid}", f"--regid={u.pw_gid}", *g, "env", "-i", f"HOME={u.pw_dir}", f"USER={user}",
               f"LOGNAME={user}", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
               *[f"{k}={v}" for k, v in (env or {}).items()], *cmd]
    elif env:
        cmd = ["env", *[f"{k}={v}" for k, v in env.items()], *cmd]
    try:
        p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout, cwd=cwd,
                           **({"input": stdin} if stdin is not None else {"stdin": subprocess.DEVNULL}))
        return p.returncode, p.stdout.decode(errors="replace").strip()
    except subprocess.TimeoutExpired as e:
        return 124, "timeout " + (e.stdout or b"").decode(errors="replace")


def write(path, text, mode=0o644, owner=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, mode)
    if owner:
        u = pwd.getpwnam(owner)
        os.chown(path, u.pw_uid, u.pw_gid)


def ids(user):
    u = pwd.getpwnam(user)
    return u.pw_uid, u.pw_gid


def show(unit, *props):
    out = run(["systemctl", "show", unit, *[f"-p{p}" for p in props]])[1]
    return dict(line.split("=", 1) for line in out.splitlines() if "=" in line)


def wait_for(cond, seconds, every=0.5):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        v = cond()
        if v:
            return v
        time.sleep(every)
    return cond()


def place_of(unit):
    """A unit's VM folder: desolate-ws-01@02.service -> /srv/desolate/vm/01-02."""
    if unit.startswith("desolate-root"):
        return f"{S}/vm/root"
    d, v = unit.replace(".service", "").rsplit("-", 1)[1].split("@")
    return f"{S}/vm/{d}-{v}"


def standin(unit, tries, wait=False, extra="", starter=None):
    """`unit`, exactly as installed but for its program: the stand-in, with `tries`. `extra`: more
    of a [Service] section, for a control. Its answer, or why there is none."""
    vm = place_of(unit)
    write(f"{vm}/conf/tries.json", json.dumps({"tries": tries, "wait": wait}), owner="desolate")
    d = f"{ETC}/{unit}.d"
    write(f"{d}/90-standin.conf", f"[Unit]\nStartLimitIntervalSec=0\n[Service]\nExecStart=\nExecStart=/usr/bin/python3 -I /usr/local/libexec/desolate/standin.py\n{extra}\n")
    run("systemctl daemon-reload")
    answer = f"{vm}/out/answer.json"
    if os.path.lexists(answer):
        os.unlink(answer)
    since = time.strftime("%Y-%m-%d %H:%M:%S")
    code, said = run(["systemctl", "start", unit], user=starter)
    got = wait_for(lambda: os.path.exists(answer) and os.path.getsize(answer) > 0 and open(answer).read().endswith("\n"), 90 if code == 0 else 1)
    if not wait:
        wait_for(lambda: show(unit, "ActiveState").get("ActiveState") in ("inactive", "failed"), 20)
    if not got:
        log = run(["journalctl", "-q", "--no-pager", "-o", "cat", "-u", unit, "--since", since])[1]
        return {"error": f"rc={code} {said} {log[-700:]}", "results": {}}
    return json.loads(open(answer).read())


def standin_off(unit):
    run(["systemctl", "stop", unit])
    run(f"rm -rf {ETC}/{unit}.d; systemctl daemon-reload; systemctl reset-failed '{unit}'")


def outside(user, tries, groups=None):
    """The same tries by the same program, as `user` with no unit around it: the control."""
    code, out = run(["python3", "-I", "/usr/local/libexec/desolate/standin.py", "-"], user=user, groups=groups, stdin=json.dumps({"tries": tries}).encode(), timeout=500)
    try:
        return json.loads(out.splitlines()[-1])
    except (ValueError, IndexError):
        return {"error": f"rc={code} {out[-300:]}", "results": {}}
