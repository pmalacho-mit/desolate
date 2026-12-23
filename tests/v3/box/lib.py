"""What the steps of check.py share: results, commands as a user."""
import os
import pwd
import subprocess
import time

OUT = os.environ.get("BOX_OUT", "/var/tmp/box-out")
HERE = os.path.dirname(os.path.abspath(__file__))
S = "/srv/desolate"
ETC = "/etc/systemd/system"
MARK = "/var/lib/box-mark"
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
