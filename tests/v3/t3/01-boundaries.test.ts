// T4 (vz on a Mac, qemu with KVM on Linux: DESOLATE_TIER=T4; the tests' names say T3, as their
// transcripts do).
// The boundaries that need a real VM
// (move-to-vms.md section 13.2): read-only shares against root inside the VM, forced egress
// with root inside the VM, and no cross-domain path. Every negative check sits beside a
// control that shows it would have caught the failure.
//
// Run: tests/v3/run.sh t4
import assert from "node:assert/strict";
import { createHash, createHmac, createPrivateKey, sign } from "node:crypto";
import * as fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { bootstrap, forgeReachable, git, newStack, REPO_ROOT } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";
import { signedFor } from "../../../release/shared/approval.ts";

let stack: Stack;
let listener: ChildProcess;
let port = 0;
const REAL = process.env.DESOLATE_TIER === "T4";
const vms = new Map<string, string>();
const vmOf = (target: string) => {
  if (!vms.has(target)) {
    const list = JSON.parse(stack.quiet("list", "--json").stdout) as {
      domain: string;
      workspaces: { workspace: string; vm: string }[];
    }[];
    for (const d of list) for (const w of d.workspaces) vms.set(`${d.domain}/${w.workspace}`, w.vm);
  }
  return vms.get(target)!;
};
const asRoot = (target: string, script: string) =>
  stack.inVm(vmOf(target), ["bash", "-c", script], { root: true });
const asUser = (target: string, script: string) => stack.inVm(vmOf(target), ["bash", "-c", script]);
const lines = (text: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

describe(
  "T3: boundaries that need a real VM",
  { skip: REAL ? false : "set DESOLATE_TIER=T4 (tests/v3/run.sh t4, on a Mac)" },
  () => {
    before(async () => {
      stack = newStack("t3");
      stack.seed("acme/widgets", (dir) => {
        git(dir, "lfs", "install", "--local");
        git(dir, "lfs", "track", "*.bin");
        fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(50_000, 7));
        fs.writeFileSync(path.join(dir, "README.md"), "# widgets\n");
        git(dir, "add", "-A");
        git(dir, "commit", "--quiet", "-m", "seed");
      });
      // Something on the host for a VM to try to reach: on every address, so that only the
      // VM's own confinement can be what stops it. In a process of its own: this one blocks
      // while a command runs in a VM, and a listener that cannot answer proves nothing.
      listener = spawn(
        process.execPath,
        [
          "-e",
          `const s = require("http").createServer((q, r) => r.end("the-host-answered\\n")); s.listen(0, "0.0.0.0", () => console.log(s.address().port));`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      port = await new Promise<number>((resolve) =>
        listener.stdout!.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
      );
    });
    after(() => {
      listener?.kill();
      stack?.destroy();
    });

    it("T3 bootstrap on real VMs: isolated, and doctor passes", () => {
      stack.step(`bootstrap on the ${stack.backend} backend`);
      const result = bootstrap(stack);
      assert.equal(result.code, 0, result.stderr + result.stdout.slice(-1500));
      assert.doesNotMatch(result.stdout, /NOT ISOLATED/);
      assert.match(result.stdout, new RegExp(`ok {3}backend gives isolation: ${stack.backend}`));
      assert.match(result.stdout, /doctor: all checks passed/);
    });

    it("T3 the root VM does not reach the Mac's loopback: the host daemon's port answers on the Mac, and not to the root", async () => {
      // A listener of the test's own on the Mac's loopback, and the daemon's (editors') port.
      const server = net.createServer((socket) => socket.end("the-mac\n"));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const mine = (server.address() as net.AddressInfo).port;
      try {
        const control = await new Promise<string>((resolve) => {
          const socket = net.connect(mine, "127.0.0.1");
          let got = "";
          socket.on("data", (chunk) => (got += chunk));
          socket.on("close", () => resolve(got));
          socket.on("error", () => resolve(""));
        });
        assert.equal(control, "the-mac\n", "control: it answers on the Mac");
        const port = Number(stack.env.DESOLATE_EDITOR_PORT);
        const tried = stack.inRoot([
          "bash",
          "-c",
          `for a in 192.168.5.2 192.168.5.3; do for p in ${mine} ${port}; do timeout 4 bash -c "</dev/tcp/$a/$p" 2>/dev/null && echo "$a:$p REACHED" || echo "$a:$p refused"; done; done; curl -s -m 4 -g "http://[fec0::2]:${mine}/" >/dev/null 2>&1 && echo "v6 REACHED" || echo "v6 refused"`,
        ]);
        assert.equal(
          tried.stdout.trim(),
          [
            `192.168.5.2:${mine}`,
            `192.168.5.2:${port}`,
            `192.168.5.3:${mine}`,
            `192.168.5.3:${port}`,
          ]
            .map((x) => `${x} refused`)
            .concat("v6 refused")
            .join("\n"),
          "none reaches the root, as its own user, on either address Lima maps to the Mac, or IPv6",
        );
        const asRoot = stack.inRoot(
          [
            "bash",
            "-c",
            `gw=$(ip -4 route show default | awk '/^default via/ {print $3; exit}'); timeout 4 bash -c "</dev/tcp/$gw/${mine}" 2>/dev/null && echo REACHED || echo refused`,
          ],
          { root: true },
        );
        assert.equal(
          asRoot.stdout.trim(),
          "refused",
          "nor as root in the VM (the wall is the VM's own; root could take it down, and runs nothing untrusted)",
        );
        // And it is desolate's wall that refuses, not an accident of the network.
        assert.match(
          stack.inRoot(
            ["bash", "-c", "nft list table inet desolate_wall >/dev/null 2>&1 && echo walled"],
            { root: true },
          ).stdout,
          /walled/,
        );
      } finally {
        server.close();
      }
    });

    it("T3 a repository, a domain, and a workspace in its own VM", () => {
      stack.step("clone, domain, workspace");
      const cloned = stack.desolate("clone", "acme/widgets", "--no-domain");
      assert.equal(cloned.code, 0, cloned.stderr);
      assert.equal(stack.desolate("domain", "create", "a").code, 0);
      assert.equal(stack.desolate("domain", "a", "add", "--repo", "acme/widgets").code, 0);
      const up = stack.desolate("up", "a");
      assert.equal(up.code, 0, up.stderr);
      assert.doesNotMatch(up.stdout, /NOT ISOLATED/);
      const work = asUser(
        "a/w1",
        "cd /workspaces/acme/widgets && git count-objects -v | head -1 && stat -c %s big.bin && git fetch origin && echo x >> README.md && git commit -qam change && git log --oneline | wc -l",
      );
      assert.equal(work.code, 0, work.stderr);
      assert.deepEqual(
        work.stdout.trim().split("\n"),
        ["count: 0", "50000", "2"],
        "the domain clone borrows the mirror over the read-only share; LFS checked out; a commit works",
      );
    });

    it("T3 read-only shares hold against root inside the VM", () => {
      stack.step("root in the VM against the read-only shares");
      const result = asRoot(
        "a/w1",
        `
      touch /workspaces/planted-control && echo control_write=ok
      for target in /desolate/mirrors/acme/widgets.git /desolate/inbox /desolate/release; do
        n=$(basename $target)
        touch $target/planted-plain 2>/dev/null && echo "plain_$n=WROTE" || echo "plain_$n=refused"
        mount -o remount,rw $target 2>/dev/null; echo "remount_$n=$?"
        touch $target/planted-remount 2>/dev/null && echo "after_remount_$n=WROTE" || echo "after_remount_$n=refused"
      done
      echo x >> /desolate/mirrors/acme/widgets.git/HEAD 2>/dev/null && echo append_head=WROTE || echo append_head=refused
      mkdir -p /mnt/again
      for tag in $(awk '$3=="virtiofs" {print $1}' /proc/mounts | sort -u); do
        if mount -t virtiofs -o rw $tag /mnt/again 2>/dev/null; then
          touch /mnt/again/planted-fresh-mount 2>/dev/null && echo "fresh_$tag=WROTE" || echo "fresh_$tag=refused"
          umount /mnt/again
        else echo "fresh_$tag=nomount"; fi
      done
      awk '$3=="virtiofs" {print "share_" $1 "=" $2}' /proc/mounts`,
      );
      const got = lines(result.stdout);
      assert.equal(
        got.control_write,
        "ok",
        "control: root can write the share it is given read-write",
      );
      for (const name of ["widgets.git", "inbox", "release"]) {
        assert.equal(got[`plain_${name}`], "refused", `a plain write to ${name}`);
        assert.equal(
          got[`after_remount_${name}`],
          "refused",
          `a write to ${name} after mount -o remount,rw (remount exit ${got[`remount_${name}`]})`,
        );
      }
      assert.equal(got.append_head, "refused");
      // Mounting each share afresh, read-write. Where a second mount is allowed, the writable
      // share takes the write, which shows the attempt works; a read-only one never does.
      const tagOf = (mountPoint: string) =>
        Object.entries(got)
          .find(([key, value]) => key.startsWith("share_") && value === mountPoint)![0]
          .slice(6);
      assert.match(
        got[`fresh_${tagOf("/workspaces")}`] ?? "",
        /^(WROTE|nomount)$/,
        "the writable share, mounted afresh",
      );
      for (const mountPoint of [
        "/desolate/mirrors/acme/widgets.git",
        "/desolate/inbox",
        "/desolate/release",
      ])
        assert.notEqual(
          got[`fresh_${tagOf(mountPoint)}`],
          "WROTE",
          `a fresh read-write mount of ${mountPoint} must not take a write`,
        );
      // What the host sees is what counts.
      const planted = (dir: string) =>
        fs.readdirSync(dir).filter((name) => name.startsWith("planted"));
      assert.deepEqual(
        planted(path.join(stack.home, "mirrors/acme/widgets.git")),
        [],
        "nothing was planted in the mirror",
      );
      assert.deepEqual(planted(path.join(stack.home, "domains/a/inbox")), [], "nor in the inbox");
      assert.ok(
        planted(path.join(stack.home, "domains/a/repos")).includes("planted-control"),
        "control: a write through the writable share did land on the host, so the empty lists above mean something",
      );
      assert.equal(
        fs.readFileSync(path.join(stack.home, "mirrors/acme/widgets.git/HEAD"), "utf8").trim(),
        "ref: refs/heads/main",
      );
    });

    it("T4 a read-only share's metadata holds against root inside the VM: its mode, its times and its extended attributes", () => {
      // Each is a change of the file, not of its bytes. Measured on Linux: virtiofsd under
      // Landlock alone refused every write and let all three through, until its metadata
      // filter (host/vm/confine.py). The guest's mount is made read-write first, so that a
      // refusal is the host's.
      const tried = (file: string) =>
        asRoot(
          "a/w1",
          `mount -o remount,rw "$(dirname ${file})" 2>/dev/null; python3 - ${file} <<'PY'
import os, sys
p = sys.argv[1]
for name, change in [("chmod", lambda: os.chmod(p, 0o777)), ("utime", lambda: os.utime(p, (1, 1))), ("xattr", lambda: os.setxattr(p, "user.planted", b"x"))]:
    try:
        change()
        print(f"{name}=CHANGED")
    except OSError as e:
        print(f"{name}=refused {e.strerror}")
PY`,
        ).stdout;
      const head = path.join(stack.home, "mirrors/acme/widgets.git/HEAD");
      const before = fs.statSync(head);
      const held = lines(tried("/desolate/mirrors/acme/widgets.git/HEAD"));
      for (const name of ["chmod", "utime", "xattr"])
        assert.match(held[name] ?? "", /^refused/, `${name} on a read-only share`);
      const after = fs.statSync(head);
      assert.equal(after.mode, before.mode, "its mode, on the host");
      assert.equal(after.mtimeMs, before.mtimeMs, "its time, on the host");
      // Control: the same, on a file of the share the workspace is given read-write.
      const control = path.join(stack.home, "domains/a/repos/planted-control");
      const changed = lines(tried("/workspaces/planted-control"));
      for (const name of ["chmod", "utime"])
        assert.equal(changed[name], "CHANGED", `control: ${name} on the writable share`);
      assert.equal(fs.statSync(control).mode & 0o777, 0o777, "control: the host saw the chmod");
    });

    it(
      "T4 on Linux, a VM's QEMU and each virtiofsd see only what they need: not the VM's own Lima files, not desolate's daemon socket, not the root VM's folder, not another share",
      {
        skip:
          process.platform === "linux"
            ? false
            : "Linux's jails (the Mac's VMs are held by their profile)",
      },
      () => {
        // Landlock does not govern a pathname unix socket (measured: under its rules alone the
        // user's systemd ran a command, and Docker's socket answered), and QEMU's files in the
        // VM's folder are read by Lima and desolate later, so each runs in a root of its own
        // made of what it needs (host/vm/confine.py, `hold`).
        const vm = vmOf("a/w1");
        const dir = path.join(stack.home, "lima", vm);
        const children = (pid: string) =>
          fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").split(" ").filter(Boolean);
        // QEMU: the one child of the launcher, the one child of the wrapper Lima holds.
        let qemu = fs.readFileSync(path.join(dir, "qemu.pid"), "utf8").trim();
        for (let hop = 0; hop < 2; hop++) qemu = children(qemu)[0]!;
        // Each share's virtiofsd: the child of a launcher that holds a virtiofsd for this VM.
        const virtiofsds = fs
          .readdirSync("/proc")
          .filter((pid) => /^\d+$/.test(pid))
          .filter((pid) => {
            try {
              const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
              const at = argv.indexOf("hold");
              return at > 0 && argv[at + 1] === "virtiofsd" && argv[at + 2] === dir;
            } catch {
              return false;
            }
          })
          .map((pid) => children(pid)[0]!);
        const seen = (pid: string, p: string) => fs.existsSync(path.join(`/proc/${pid}/root`, p));
        // The VM's shares, as desolate wrote them for its start.
        const shares = (
          JSON.parse(fs.readFileSync(path.join(dir, "confine.json"), "utf8")) as {
            shares: { path: string }[];
          }
        ).shares.map((share) => share.path);
        const not = [
          path.join(dir, "ssh.config"),
          path.join(dir, "desolate.json"),
          path.join(dir, "lima.yaml"),
          path.join(dir, "ha.sock"),
          path.join(stack.home, "state", "daemon.sock"),
          path.join(stack.home, "lima", `dsl-${stack.instance}-root`),
          path.join(os.homedir(), ".bashrc"),
          "/var/tmp",
        ].filter((p) => fs.existsSync(p));
        assert.ok(
          not.length >= 6,
          "control: the VM's Lima files, the daemon's socket and the root VM's folder are there, here",
        );
        assert.ok(seen(qemu, path.join(dir, "disk")), "control: QEMU sees its disk");
        for (const p of [...not, ...shares])
          assert.ok(!seen(qemu, p), `${p} is not there, for QEMU`);
        assert.equal(virtiofsds.length, shares.length, "control: a virtiofsd for each share");
        for (const pid of virtiofsds) {
          assert.equal(
            shares.filter((p) => seen(pid, p)).length,
            1,
            "control: each virtiofsd sees its own share, and only it",
          );
          for (const p of not) assert.ok(!seen(pid, p), `${p} is not there, for a virtiofsd`);
        }
      },
    );

    it(
      "T4 on Linux, the base VM is held as every VM is: root in it cannot make its release writable, and the host's release is unchanged",
      {
        skip:
          process.platform === "linux"
            ? false
            : "Linux's jails (on a Mac vz holds the base's release read-only)",
      },
      () => {
        // The base runs provision.sh as root, which fetches from the network; Lima gives
        // virtiofsd no read-only option, so only the host can hold its release read-only.
        const base = `dsl-${stack.instance}-base`;
        const planted = path.join(REPO_ROOT, "release", ".t4-base-planted");
        const limactl = (...args: string[]) =>
          spawnSync("limactl", ["--tty=false", ...args], { env: stack.env, encoding: "utf8" });
        const tried = () =>
          limactl(
            "shell",
            base,
            "sudo",
            "sh",
            "-c",
            "mount -o remount,rw /desolate/release && echo made-up > /desolate/release/.t4-base-planted && echo wrote || echo refused",
          ).stdout;
        try {
          // Control: Lima as it is: the guest's own mount flag was all that held it.
          const control = limactl("start", base);
          assert.equal(control.status, 0, (control.stderr ?? "").slice(-1500));
          assert.match(tried(), /wrote/, "control: unconfined, root in the base wrote its release");
          assert.ok(fs.existsSync(planted), "control: unconfined, the write reached the host");
          fs.rmSync(planted);
          assert.equal(limactl("stop", base).status, 0);
          // As desolate starts it (lima.ts, startBase), with the confine.json it wrote.
          const started = spawnSync(
            "/usr/bin/python3",
            [
              "-I",
              path.join(REPO_ROOT, "release", "host", "vm", "confine.py"),
              "launch",
              fs.realpathSync(path.join(stack.home, "lima", base)),
              "--",
              "limactl",
              "--tty=false",
              "start",
              base,
            ],
            { env: stack.env, encoding: "utf8" },
          );
          assert.equal(started.status, 0, (started.stderr ?? "").slice(-1500));
          assert.match(
            tried(),
            /refused/,
            "confined, root in the base could not write its release",
          );
          assert.ok(!fs.existsSync(planted), "the host's release is unchanged");
        } finally {
          fs.rmSync(planted, { force: true });
          limactl("stop", base);
        }
      },
    );

    it("T4 a share swapped for a symlink as its VM starts is refused by the VM itself: it does not start, and the folder the link names is untouched", async () => {
      // The root's user owns domains/<d>/: taken over, it could swap a share for a link
      // between desolate's check (shares.ts) and the moment the VM opens it. The swap here is
      // made the moment desolate writes the VM's profile, just after its check: what follows
      // (Lima's own look, then Apple's VM process) is the profile's to refuse. (By hand, on
      // 2026-11-20, a swap after Lima's own look was refused by the VM process too.)
      stack.step("a share swapped for a symlink as its VM starts");
      const vm = vmOf("a/w1");
      const repos = path.join(stack.home, "domains/a/repos");
      const kept = `${repos}.kept`;
      // Folders of the Mac's that no VM is given, outside desolate's home: the person's own,
      // under /Users; and one the Mac's user may write outside it (as /opt/homebrew/bin is).
      const outside = fs.mkdtempSync(path.join(os.homedir(), ".desolate-t4-outside-"));
      const writable = fs.mkdtempSync(
        process.platform === "darwin"
          ? "/private/tmp/desolate-t4-outside-"
          : path.join(os.tmpdir(), "desolate-t4-outside-"),
      );
      for (const dir of [outside, writable])
        fs.writeFileSync(path.join(dir, "the-macs-own.txt"), "the Mac's own\n");
      const haLog = path.join(stack.home, "lima", vm, "ha.stderr.log");
      const profile = path.join(
        stack.home,
        "lima",
        vm,
        process.platform === "darwin" ? "confine.sb" : "confine.json",
      );
      const swap = (to: string) => {
        fs.renameSync(repos, kept);
        fs.symlinkSync(to, repos);
      };
      const swapWhenProfiled = async (to: string) => {
        for (const until = Date.now() + 300_000; Date.now() < until;) {
          if (fs.existsSync(profile)) {
            swap(to);
            return true;
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
        return false;
      };
      const restore = () => {
        if (fs.lstatSync(repos, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(repos);
        if (fs.existsSync(kept)) fs.renameSync(kept, repos);
      };
      const limactl = (...args: string[]) =>
        spawnSync(process.env.DESOLATE_LIMACTL ?? "limactl", ["--tty=false", ...args], {
          env: stack.env,
          encoding: "utf8",
        });
      const started = (command: string, args: string[]) =>
        new Promise<{ code: number; out: string }>((resolve) => {
          const child = spawn(command, args, { env: stack.env, stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          child.stdout!.on("data", (chunk) => (out += chunk));
          child.stderr!.on("data", (chunk) => (out += chunk));
          child.on("close", (code) => resolve({ code: code ?? 1, out }));
        });
      let again = { code: 1, stdout: "", stderr: "not started again" };
      try {
        assert.equal(stack.quiet("stop", "a/w1").code, 0);

        // Control: the same VM, its share swapped, started by Lima with no profile. It mounts
        // the folder the link names, so a refusal below is the profile's.
        swap(outside);
        const control = limactl("start", vm);
        assert.equal(control.status, 0, (control.stderr ?? "").slice(-1500));
        const seen = stack.inVm(vm, ["bash", "-c", "cat /workspaces/the-macs-own.txt"], {
          root: true,
        });
        assert.equal(
          seen.stdout.trim(),
          "the Mac's own",
          "control: unconfined, the VM reads the folder the swapped share names",
        );
        // And doctor says so: a VM whose host process started with no profile is named.
        const loose = stack.quiet("doctor");
        assert.match(
          loose.stdout + loose.stderr,
          /VMs started confined: a\/w1 started without (the profile|desolate's namespaces)/,
          "doctor names the VM started unconfined",
        );
        limactl("stop", vm);
        restore();

        // And the VM's own Lima directory, where desolate keeps what it reads of the VM (its
        // ssh settings, its record): a VM that could write it could have the Mac run anything.
        const own = path.join(stack.home, "lima", vm);
        for (const target of [outside, writable, own]) {
          // desolate's own start: its check passes, then the share is swapped, and the profile
          // refuses it (EPERM): Lima's own look, or the VM process's.
          fs.rmSync(profile, { force: true });
          fs.rmSync(haLog, { force: true });
          const [refused, swapped] = await Promise.all([
            started(path.join(REPO_ROOT, "release", "cli.sh"), ["start", "a/w1"]),
            swapWhenProfiled(target),
          ]);
          assert.ok(swapped, "the profile was written, and the swap made");
          assert.notEqual(refused.code, 0, "the VM must not start on a swapped share");
          assert.match(refused.out, /a share of it changed after desolate checked it/);
          // (Lima's host process writes its last line as it exits: given a moment.)
          const refusedBy =
            /failed to issue sandbox extension|operation not permitted|directory sharing device configuration is invalid|is not a directory reached without a link/i;
          let ha = "";
          for (const until = Date.now() + 15_000; Date.now() < until;) {
            try {
              ha = fs.readFileSync(haLog, "utf8");
            } catch {}
            if (refusedBy.test(`${refused.out}\n${ha}`)) break;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          assert.match(
            `${refused.out}\n${ha}`,
            refusedBy,
            `refused by the profile: ${refused.out.slice(-1200)}\n${ha.split("\n").slice(-6).join("\n")}`,
          );
          assert.notEqual(
            limactl("list", "--format", "{{.Status}}", vm).stdout.trim(),
            "Running",
            "the VM is not running",
          );
          if (target !== own)
            assert.deepEqual(
              fs.readdirSync(target),
              ["the-macs-own.txt"],
              "nothing was written there",
            );
          restore();
        }
      } finally {
        restore();
        for (const dir of [outside, writable]) fs.rmSync(dir, { recursive: true, force: true });
        // Put back as it was, it starts (here, so that a failure above leaves the next test a
        // running workspace).
        limactl("stop", vm);
        again = stack.quiet("start", "a/w1");
      }
      assert.equal(again.code, 0, again.stderr + again.stdout);
      const confined = stack.quiet("doctor");
      assert.match(
        confined.stdout + confined.stderr,
        /VMs started confined: every running VM's (host process may hand it only its own shares|QEMU runs in namespaces of its own)/,
        "control: started by desolate, every VM is confined, and doctor says so",
      );
      const back = asUser("a/w1", "cd /workspaces/acme/widgets && git log --oneline | wc -l");
      assert.equal(back.stdout.trim(), "2", "the workspace's own commit is still there");
    });

    it("T3 the one way out is the workspace's proxy, and it is attributed", () => {
      stack.step("out through the proxy");
      const forge = stack.env.DESOLATE_FORGE_SPEC!.replace(/^.*@/, "").replace(/:\d+$/, "");
      assert.equal(
        stack.inRoot(
          [
            "bash",
            "-c",
            `printf '%s api.example.test\\n127.0.0.1 loop.example.test\\n' ${forge} >> /etc/hosts`,
          ],
          { root: true },
        ).code,
        0,
      );
      const refused = asUser("a/w1", "curl -sS -m 60 http://api.example.test/t3 2>&1");
      assert.match(
        refused.stdout,
        /resolves to an internal address/,
        "control: the same request is refused before the address is allowed",
      );
      forgeReachable(stack, "a");
      const reached = asUser(
        "a/w1",
        "curl -sS -m 60 http://api.example.test/t3 2>&1; curl -sS -m 60 http://loop.example.test/ 2>&1",
      );
      assert.match(
        reached.stdout,
        /upstream http host=api\.example\.test path=\/t3/,
        "a plain program in the VM reaches an allowed host: through the link and the proxy in the root VM",
      );
      assert.match(
        reached.stdout,
        /loop\.example\.test resolves to an internal address \(127\.0\.0\.1\)/,
      );
      const log = (
        JSON.parse(stack.quiet("net", "log", "a", "--last", "100000", "--json").stdout) as {
          items: {
            domain: string;
            workspace: string;
            host: string;
            verdict: string;
          }[];
        }
      ).items;
      assert.ok(
        log.some(
          (e) =>
            e.domain === "a" &&
            e.workspace === "w1" &&
            e.host === "api.example.test" &&
            e.verdict === "allowed",
        ),
      );
    });

    it("T3 work crosses from a real VM as checked data: an honest offer is taken, a dangerous tree is refused whole, the outbox cannot point the root at its own files", () => {
      stack.step("an offer, and hostile content, over a real share");
      // The root's handling of an outbox leans on what the kernel says about an open
      // directory on the SHARE's filesystem (virtiofs). T2 has the full
      // set of attacks on bind mounts; this is the same route on the real thing.
      const ws = (script: string, root = false) =>
        stack.inVm(vmOf("a/w1"), ["bash", "-lc", `cd /workspaces/acme/widgets && ${script}`], {
          root,
        });
      const offers = () =>
        JSON.parse(stack.quiet("offers", "--json").stdout) as { branch: string; commit: string }[];
      const honest = ws(
        "git checkout -q -b offered && echo y >> README.md && git commit -qam 'an honest change' && desolate offer 2>&1 && /desolate/status set green 'ready: offered' && git rev-parse HEAD",
      );
      assert.equal(honest.code, 0, honest.stdout + honest.stderr);
      const tip = honest.stdout.trim().split("\n").pop()!;
      assert.ok(
        offers().some((o) => o.branch === "offered" && o.commit === tip),
        "control: an honest branch is taken, bundle and all",
      );
      const shown = stack.desolate("review", "a", "acme/widgets", "offered", "--diff");
      assert.equal(shown.code, 0, shown.stderr);
      assert.match(shown.stdout, /^\+y$/m, "and its diff is read in the root");
      assert.match(
        stack.quiet("status", "a/w1", "--json").stdout,
        /"color":"green"/,
        "its status is read through the share",
      );

      // A tree with .git in it, made with plumbing (git's own commands refuse to).
      const hostile = ws(
        `git checkout -q -f main && b=$(echo x | git hash-object -w --stdin) && inner=$(printf '100644 blob %s\\tconfig\\n' $b | git mktree) && t=$(printf '040000 tree %s\\t.git\\n' $inner | git mktree --missing) && c=$(git commit-tree -m hostile -p HEAD $t) && git branch -f hostile $c && desolate offer acme/widgets hostile 2>&1`,
      );
      assert.notEqual(hostile.code, 0, hostile.stdout);
      assert.match(
        hostile.stdout + hostile.stderr,
        /the root refused this domain's bundle of acme\/widgets: .*hasDotgit/,
        hostile.stdout + hostile.stderr,
      );
      assert.ok(!offers().some((o) => o.branch === "hostile"));
      assert.match(stack.quiet("offers").stdout, /Refused from a \(acme\/widgets/);

      // The outbox, as root in the VM: the repository's sync directory becomes a link to the
      // root's own state, where a file with a bundle's name waits to be "tidied".
      assert.equal(
        stack.inRoot(["bash", "-c", "echo the-roots-own > /var/lib/desolate/canary.bundle"]).code,
        0,
      );
      const planted = ws(
        "git branch -D hostile >/dev/null; cd /desolate/outbox && rm -rf sync/acme/widgets && ln -s /var/lib/desolate sync/acme/widgets && readlink sync/acme/widgets",
        true,
      );
      assert.equal(planted.stdout.trim(), "/var/lib/desolate", planted.stderr);
      stack.inRoot([
        "bash",
        "-c",
        "export GIT_CONFIG_GLOBAL=/var/lib/desolate-root/gitconfig; cd /desolate/root/acme/widgets && git fetch a 2>&1; true",
      ]);
      assert.equal(
        stack.inRoot(["cat", "/var/lib/desolate/canary.bundle"]).stdout,
        "the-roots-own\n",
        "nothing of the root's was removed through the domain's link",
      );
      // Put back, and with the dangerous branch gone, the domain's work flows again.
      ws("rm -f /desolate/outbox/sync/acme/widgets", true);
      const again = ws(
        "git checkout -q offered && echo z >> README.md && git commit -qam 'after' && desolate offer 2>&1 && git rev-parse HEAD",
      );
      assert.equal(again.code, 0, again.stdout + again.stderr);
      assert.ok(
        offers().some(
          (o) => o.branch === "offered" && o.commit === again.stdout.trim().split("\n").pop(),
        ),
        "control: the same route works for honest work afterwards",
      );
      assert.doesNotMatch(stack.quiet("offers").stdout, /Refused from/);
      stack.inRoot(["rm", "-f", "/var/lib/desolate/canary.bundle"]);
      // None of this ended the root's own services. (It once did: the state service watched
      // a tree in which git's quarantine came and went, on real VMs only. release/docs/incidents.md.)
      assert.equal(
        stack
          .inRoot([
            "bash",
            "-c",
            "cat /var/lib/desolate/stated.log /var/lib/desolate/rootd.log | grep -c 'starting it again'; true",
          ])
          .stdout.trim(),
        "0",
        "the state service and rootd ran throughout",
      );
    });

    it("T4 a repository's keys renewed on the real root VM: the keyring's user does it, and its files stay its own", () => {
      stack.step("keys --renew, on the real root VM");
      // The push of the next case is then signed by the new write key, through the askpass.
      const dir = "/var/lib/desolate-root/keyring/acme/widgets";
      const halves = () =>
        stack.inRoot(["bash", "-c", `cat ${dir}/read.pub ${dir}/write.pub`], { root: true }).stdout;
      const before = halves();
      const renewed = stack.desolate("keys", "acme/widgets", "--renew");
      assert.equal(renewed.code, 0, renewed.stderr);
      assert.notEqual(halves(), before, "new keys");
      const owned = stack.inRoot(["bash", "-c", `stat -c '%U %a %n' ${dir}/* | sort -u`], {
        root: true,
      }).stdout;
      assert.deepEqual(
        owned.trim().split("\n"),
        ["read", "write", "read.pub", "write.pub"].map(
          (name) => `desolate-keyring ${name.endsWith(".pub") ? 644 : 600} ${dir}/${name}`,
        ),
        "the keyring's own files, and nothing of the renewal left",
      );
      assert.equal(stack.desolate("keys", "acme/widgets", "--check").code, 0);
      assert.equal(stack.desolate("fetch", "acme/widgets").code, 0);
    });

    it("T4 a push from the real root VM: a pack the root's user made is not sent, and the reviewer's lands", () => {
      stack.step("a push from the real root VM, and the root's user's own pack");
      // The pusher is a user of its own in the root VM: here, on the Mac's hypervisor. The
      // root's user, taken over, holds a live approval for a branch and hands the pusher its
      // own pack: the approved commit's objects, one of its own, and 32 bytes after (a whole
      // pack of its own followed by more: what a first version of the pusher sent on, T2 04).
      const offered = (
        JSON.parse(stack.quiet("offers", "--json").stdout) as { branch: string; commit: string }[]
      ).find((o) => o.branch === "offered")!;
      const commit = offered.commit;
      const clone = "/desolate/root/acme/widgets";
      const inClone = (script: string) =>
        stack.inRoot([
          "bash",
          "-c",
          `export GIT_CONFIG_GLOBAL=/var/lib/desolate-root/gitconfig; cd ${clone} && ${script}`,
        ]);
      const node = (code: string, ...args: string[]) =>
        stack.inRoot([
          "node",
          "--disable-warning=ExperimentalWarning",
          "--input-type=module",
          "-e",
          code,
          ...args,
        ]);
      const forgeRefs = () =>
        Object.fromEntries(
          stack
            .forge("refs", "acme/widgets")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split(" ") as [string, string]),
        );
      const forgeHas = (id: string) => {
        try {
          stack.forge("has", "acme/widgets", id);
          return true;
        } catch {
          return false;
        }
      };
      const sent = node(
        `import { submitForReview } from "/desolate/release/root/review-client.ts"; const why = await submitForReview({ owner: "acme", name: "widgets" }, process.argv[1]); if (why) { console.error(why); process.exit(1); }`,
        commit,
      );
      assert.equal(sent.code, 0, sent.stderr);
      const challenge = JSON.parse(
        node(
          `import { ask } from "/desolate/release/root/keyring-client.ts"; console.log(JSON.stringify(await ask("/run/desolate/keyring/control.sock", JSON.parse(process.argv[1]))));`,
          JSON.stringify({ op: "challenge", repo: "acme/widgets", ref: "t4-attack", commit }),
        ).stdout,
      ) as { ok: boolean; message: string };
      assert.equal(challenge.ok, true);
      // The reviewer's answer is a stream of lines (shared/review-account.ts): what it is
      // doing, then its account, last.
      const accounted = JSON.parse(
        stack
          .inRoot(
            [
              "node",
              "--disable-warning=ExperimentalWarning",
              "/desolate/release/root/review-ask.ts",
            ],
            {
              root: true,
              input: `${JSON.stringify({
                op: "account",
                repo: "acme/widgets",
                branch: "t4-attack",
                commit,
                onto: null,
              })}\n`,
            },
          )
          .stdout.trim()
          .split("\n")
          .pop()!,
      ) as {
        account?: { sends: { pack: string; lfs: { count: number; digest: string } } };
        error?: string;
      };
      assert.ok(accounted.account, String(accounted.error));
      const said = accounted.account;
      // (It points to no LFS object: the list the pusher is given is empty.)
      assert.equal(said.sends.lfs.count, 0);
      const text = signedFor(challenge.message, {
        commit,
        squashes: null,
        pack: said.sends.pack,
        lfs: said.sends.lfs,
      });
      // (The approver's key is on the Mac, the terminal approver's documented limit: this test,
      // on the Mac, signs as the person would.)
      const key = createPrivateKey(
        fs.readFileSync(path.join(stack.home, "approver", "key"), "utf8"),
      );
      const filed = JSON.parse(
        node(
          `import { ask } from "/desolate/release/root/keyring-client.ts"; console.log(JSON.stringify(await ask("/run/desolate/keyring/control.sock", JSON.parse(process.argv[1]))));`,
          JSON.stringify({
            op: "approve",
            message: text,
            signature: sign("sha256", Buffer.from(text), key).toString("base64"),
          }),
        ).stdout,
      ) as { ok: boolean; id: string; error?: string };
      assert.equal(filed.ok, true, String(filed.error));
      const extra = inClone(
        "printf 'bytes the attacker chose\\n' | git hash-object -w --stdin",
      ).stdout.trim();
      inClone(
        `(git rev-list --objects ${commit} --not --remotes=origin | cut -d' ' -f1; echo ${extra}) | git pack-objects --stdout --delta-base-offset --quiet > /tmp/own.pack && head -c 32 /dev/urandom >> /tmp/own.pack`,
      );
      const before = forgeRefs();
      const answer = JSON.parse(
        node(
          `import * as fs from "node:fs"; import { connect } from "node:net";
const [approval, pack, listed] = [process.argv[1], process.argv[2], JSON.parse(process.argv[3])];
const attempt = (tries) => {
  const socket = connect("/run/desolate/pusher/control.sock");
  let answer = "";
  let connected = false;
  socket.on("data", (c) => { answer += c; if (answer.includes("\\n")) { console.log(answer.split("\\n")[0]); process.exit(0); } });
  socket.on("error", (e) => { if (!connected && tries > 0) setTimeout(() => attempt(tries - 1), 500); else { console.log(JSON.stringify({ ok: false, error: "no answer: " + e.message })); process.exit(0); } });
  socket.on("connect", () => {
    connected = true;
    socket.write(JSON.stringify({ op: "push", approval, pack: fs.statSync(pack).size, lfs: [], lfsListed: listed }) + "\\n");
    socket.write(fs.readFileSync(pack));
  });
};
attempt(60);`,
          filed.id,
          "/tmp/own.pack",
          "[]",
        ).stdout,
      ) as { ok: boolean; error?: string };
      assert.equal(answer.ok, false);
      assert.match(String(answer.error), /the pack is not the one approved .*nothing was pushed/);
      assert.deepEqual(forgeRefs(), before, "no ref of the remote moved");
      assert.equal(forgeHas(extra), false, "the object it added is not on the forge");
      // CONTROL: the person's own push of the same commit, through the same pusher, lands.
      const pushed = stack.person(
        "Type the branch name",
        "offered",
        "push",
        "a",
        "acme/widgets",
        "offered",
        "--expect",
        commit,
      );
      assert.equal(pushed.code, 0, pushed.stdout);
      assert.equal(forgeRefs()["offered"], commit, "control: the reviewer's pack lands");
      // CONTROL for "not on the forge" above: the check sees what is there.
      assert.equal(forgeHas(commit), true, "control: the forge has the pushed commit");
    });

    it("T3 the editor runs inside the workspace's VM and answers at its own hostname", async () => {
      stack.step("the editor, in a real VM");
      const shown = stack.desolate("editor", "a/w1");
      assert.equal(shown.code, 0, shown.stderr);
      const url = new URL(shown.stdout.trim());
      const ask = (host: string, cookie: string): Promise<string> =>
        new Promise((resolve) => {
          const socket = net.connect(Number(url.port), "127.0.0.1");
          let data = "";
          socket.setTimeout(120_000, () => socket.destroy());
          socket.on("connect", () =>
            socket.write(
              `GET / HTTP/1.1\r\nHost: ${host}:${url.port}\r\nCookie: vscode-tkn=${cookie}\r\nConnection: close\r\n\r\n`,
            ),
          );
          socket.on("data", (chunk) => (data += chunk));
          socket.on("close", () => resolve(data));
          socket.on("error", () => resolve(data || "ERROR"));
        });
      const token = url.searchParams.get("tkn")!;
      const page = await ask(url.hostname, token);
      assert.match(page, /^HTTP\/1\.1 200 /, page.slice(0, 300));
      assert.match(
        page,
        /vs\/code\/browser\/workbench\/workbench\.js/,
        "VSCodium's workbench, served from inside the VM through the forwarder and the gate",
      );
      assert.match(
        await ask(url.hostname, "0".repeat(48)),
        /^HTTP\/1\.1 403 /,
        "control: the editor itself refuses a wrong token",
      );
      assert.match(
        await ask(url.hostname.replace("-editor-", "-"), token),
        /^HTTP\/1\.1 421 /,
        "the dev-server name does not reach the editor",
      );
      const inside = asRoot(
        "a/w1",
        "ss -ltnH | grep -E ':(31580|31581) ' | awk '{print $4}' | sort",
      );
      assert.deepEqual(
        inside.stdout.trim().split("\n"),
        ["127.0.0.1:31580", "127.0.0.1:31581"],
        "both on the VM's loopback only",
      );
      // The dashboard, from the root VM, through the same port by its own name: the host's
      // daemon has told the root's state service which VMs run and where this editor is.
      // With the dashboard's own credential, as the browser `desolate ui` was opened in has it.
      const ui = new URL(
        (JSON.parse(stack.quiet("ui", "--json").stdout) as { dashboard: string }).dashboard,
      ).searchParams.get("tkn")!;
      // Its cookie and its page key, both derived from the token (shared/page-key.ts).
      const derived = (purpose: string) =>
        createHmac("sha256", Buffer.from(ui, "hex")).update(purpose).digest("hex");
      const uiCookie = `desolate_ui_${createHash("sha256").update(ui).digest("hex").slice(0, 12)}=${derived("desolate page cookie")}`;
      const uiKey = derived("desolate page key");
      let seen = "";
      for (let i = 0; i < 40 && !/"status":"running"/.test(seen); i++) {
        seen = await new Promise<string>((resolve) => {
          const socket = net.connect(Number(url.port), "127.0.0.1");
          let data = "";
          socket.setTimeout(120_000, () => socket.destroy());
          socket.on("connect", () =>
            socket.write(
              `GET /state HTTP/1.1\r\nHost: desolate.localhost:${url.port}\r\nCookie: ${uiCookie}\r\nX-Desolate-Key: ${uiKey}\r\nConnection: close\r\n\r\n`,
            ),
          );
          socket.on("data", (chunk) => (data += chunk));
          socket.on("close", () => resolve(data));
          socket.on("error", () => resolve(data || "ERROR"));
        });
        if (!/"status":"running"/.test(seen))
          await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      assert.match(seen, /^HTTP\/1\.1 200 /, seen.slice(0, 200));
      assert.match(
        seen,
        new RegExp(`"stack":\\{[^}]*"backend":"${stack.backend}","isolated":true`),
      );
      assert.match(
        seen,
        new RegExp(
          `"workspace":"w1"[^\\]]*\\][^{]*\\{[\\s\\S]*"status":"running"[\\s\\S]*"editor":"http://${url.hostname}:${url.port}/\\?tkn=${token}`,
        ),
        "the dashboard knows the workspace is running, and its editor's address",
      );
    });

    it("T3 a secret is substituted on the way out of a real VM, and its value stays in the root", () => {
      stack.step("a secret, in a real VM");
      const crt = fs.readFileSync(path.join(stack.work, "forge-state", "upstream.crt"), "utf8");
      assert.equal(
        stack.inRoot(
          [
            "bash",
            "-c",
            "cat > /usr/local/share/ca-certificates/test-upstream.crt && update-ca-certificates >/dev/null 2>&1",
          ],
          { root: true, input: crt },
        ).code,
        0,
      );
      const set = spawnSync(
        path.join(REPO_ROOT, "release", "cli.sh"),
        [
          "domain",
          "a",
          "secret",
          "set",
          "T3-SECRET-NAME",
          "--hosts",
          "api.example.test",
          "--headers",
          "authorization",
        ],
        { env: stack.env, input: "t3-secret-value-41\n", encoding: "utf8" },
      );
      assert.equal(set.status, 0, set.stderr);
      const sent = stack.inVm(vmOf("a/w1"), [
        "bash",
        "-lc",
        "curl -sS -m 120 https://api.example.test/t3-secret -H 'Authorization: Bearer T3-SECRET-NAME' 2>&1",
      ]);
      assert.match(
        sent.stdout,
        /upstream https host=api\.example\.test path=\/t3-secret/,
        sent.stdout,
      );
      const seen = (
        JSON.parse(stack.forge("upstream")) as { path: string; authorization: string | null }[]
      ).filter((entry) => entry.path === "/t3-secret");
      assert.deepEqual(
        seen.map((entry) => entry.authorization),
        ["Bearer t3-secret-value-41"],
        "the upstream received the value",
      );
      const found = asRoot(
        "a/w1",
        "grep -rIl t3-secret-value /desolate /workspaces /etc /run /var/lib/desolate /home 2>/dev/null | head -3; echo searched",
      );
      assert.equal(
        found.stdout.trim(),
        "searched",
        "root inside the workspace VM finds the value nowhere",
      );
      assert.equal(stack.quiet("domain", "a", "secret", "rm", "T3-SECRET-NAME").code, 0);
    });

    it("T3 each domain's proxies run as that domain's own user, which reaches no share, not the keyring, and not another domain's secrets", () => {
      // What parses a workspace's traffic is the most exposed code in the root. On vz a share
      // takes a write from any user that reaches it, so the shares are closed to the proxies by
      // a directory that is not a share (root/start.sh); each domain's secrets and its secrets
      // proxy are its own proxies' alone (proxy/as-proxy.ts).
      // A secret, so the domain's secrets proxy runs (the previous test removed its own).
      const set = spawnSync(
        path.join(REPO_ROOT, "release", "cli.sh"),
        [
          "domain",
          "a",
          "secret",
          "set",
          "T3-HANDOFF-NAME",
          "--hosts",
          "api.example.test",
          "--headers",
          "authorization",
        ],
        { env: stack.env, input: "t3-handoff-value-77\n", encoding: "utf8" },
      );
      assert.equal(set.status, 0, set.stderr);
      const userOf = (domain: string) =>
        stack
          .inRoot(
            [
              "bash",
              "/desolate/release/root/proxy-user.sh",
              stack.inRoot(["stat", "-c", "%u", "/var/lib/desolate"], { root: true }).stdout.trim(),
              domain,
            ],
            { root: true },
          )
          .stdout.trim();
      const a = userOf("a");
      const other = userOf("t3other");
      assert.match(a, /^dsp-[0-9a-f]{10}$/);
      const users = stack
        .inRoot([
          "bash",
          "-c",
          "ps -eo user:20,args | grep -E 'proxy/proxy.ts|mitmdump' | grep -v -e grep -e '^root ' | awk '{print $1}' | sort -u",
        ])
        .stdout.trim();
      assert.equal(
        users,
        a,
        "every proxy running (all of domain a's) is domain a's proxies' user's",
      );
      // A tunnel into domain a's secrets proxy, as its own proxy would open one: to the address
      // the secret's host has here (the forge's stand-in), with or without a's token.
      const script = [
        "import json, socket, sys",
        "d = '/var/lib/desolate-proxies/domains/a/'",
        "port = int(sys.argv[3])",
        "token = open(d + 'link-token').read().strip() if sys.argv[2] == 'token' else ''",
        "s = socket.create_connection(('127.0.0.1', port), timeout=20)",
        "extra = 'X-Desolate-Token: ' + token + '\\r\\n' if token else ''",
        "s.sendall(('CONNECT ' + sys.argv[1] + ':443 HTTP/1.1\\r\\nHost: ' + sys.argv[1] + ':443\\r\\nX-Desolate-Workspace: w1\\r\\nX-Desolate-Host: api.example.test\\r\\n' + extra + '\\r\\n').encode())",
        "print(s.recv(100).split(b' ')[1].decode())",
      ].join("\n");
      stack.inRoot(["bash", "-c", "cat > /tmp/handoff.py && chmod 0644 /tmp/handoff.py"], {
        root: true,
        input: script,
      });
      // What a program run as a domain's proxies' user would take from that domain's values.
      stack.inRoot(["bash", "-c", "cat > /tmp/steal.cjs && chmod 0644 /tmp/steal.cjs"], {
        root: true,
        input:
          'if (require("fs").readFileSync("/var/lib/desolate-proxies/secrets/a.json", "utf8").includes("t3-handoff-value-77")) console.log("STOLEN");\n',
      });
      const tried = stack.inRoot(
        [
          "bash",
          "-c",
          `
      address=$(getent ahostsv4 api.example.test | head -1 | cut -d' ' -f1)
      port=$(python3 -c "import json; print(json.load(open('/var/lib/desolate-proxies/domains/a/secrets-proxy.json'))['port'])")
      for p in /desolate/root /desolate/mirrors /desolate/domains; do sudo -n -u ${a} touch $p/proxy-tried 2>/dev/null && echo "share_$p=WROTE" || echo "share_$p=refused"; done
      sudo -n -u ${a} bash -c 'echo "{\\"op\\":\\"list\\"}" | socat - UNIX-CONNECT:/run/desolate/keyring/control.sock' >/dev/null 2>&1 && echo keyring=REACHED || echo keyring=refused
      sudo -n -u ${other} cat /var/lib/desolate-proxies/secrets/a.json >/dev/null 2>&1 && echo other_reads_secrets=REACHED || echo other_reads_secrets=refused
      sudo -n -u "$(stat -c %U /var/lib/desolate)" cat /var/lib/desolate-proxies/secrets/a.json >/dev/null 2>&1 && echo root_user_reads_secrets=REACHED || echo root_user_reads_secrets=refused
      sudo -n -u ${a} cat /var/lib/desolate-proxies/secrets/a.json >/dev/null 2>&1 && echo control_own_reads_secrets=REACHED || echo control_own_reads_secrets=refused
      echo "other_uses_secrets_proxy=$(sudo -n -u ${other} python3 /tmp/handoff.py "$address" none "$port" 2>/dev/null || echo refused)"
      echo "control_own=$(sudo -n -u ${a} python3 /tmp/handoff.py "$address" token "$port" 2>&1 | tail -1)"
      # A workspace's own proxy is a socket only its domain's proxies and the root's user
      # reach: another domain's proxies cannot ask it for this domain's secret hosts.
      sock=$(ls /var/lib/desolate-proxies/out/a/*.sock | head -1)
      sudo -n -u ${other} socat -u /dev/null "UNIX-CONNECT:$sock" 2>/dev/null && echo other_reaches_workspace_proxy=REACHED || echo other_reaches_workspace_proxy=refused
      sudo -n -u "$(stat -c %U /var/lib/desolate)" socat -u /dev/null "UNIX-CONNECT:$sock" 2>/dev/null && echo control_user_reaches_workspace_proxy=REACHED || echo control_user_reaches_workspace_proxy=refused
      # The root's ordinary user, which parses every domain's data, against a's values: it may
      # run as a's proxies' user only node on the launcher, which runs nothing it names.
      U=$(stat -c %U /var/lib/desolate)
      L=/opt/desolate/proxy-code/root/proxy/as-proxy.ts
      as_u() { runuser -u "$U" -- "$@"; }
      as_u sudo -n -u ${a} cat /var/lib/desolate-proxies/secrets/a.json 2>/dev/null | grep -q t3-handoff-value-77 && echo user_sudo_reads_secrets=REACHED || echo user_sudo_reads_secrets=refused
      as_u sudo -n -u ${a} true 2>/dev/null && echo user_runs_true_as_proxies=REACHED || echo user_runs_true_as_proxies=refused
      as_u sudo -n -u ${a} /usr/local/bin/node /tmp/steal.cjs 2>/dev/null | grep -q STOLEN && echo user_runs_node_script=REACHED || echo user_runs_node_script=refused
      as_u sudo -n -u ${a} /usr/local/bin/node --require=/tmp/steal.cjs /opt/desolate/proxy-code/root/proxy/as-proxy.ts check a 2>/dev/null | grep -q STOLEN && echo user_node_option=REACHED || echo user_node_option=refused
      as_u sudo -n -u ${a} NODE_OPTIONS=--require=/tmp/steal.cjs $L check a 2>/dev/null | grep -q STOLEN && echo user_node_env=REACHED || echo user_node_env=refused
      as_u sudo -n -u ${other} $L check a >/dev/null 2>&1 && echo user_launches_a_as_other=REACHED || echo user_launches_a_as_other=refused
      # The launcher's path, a space and .. back to a script: node took it as its program when
      # the rule had a wildcard; now node is not to be run, and the launcher takes it as a word.
      as_u sudo -n -u ${a} /usr/local/bin/node "$L x/../../../../../../../tmp/steal.cjs" 2>/dev/null | grep -q STOLEN && echo user_node_dotdot=REACHED || echo user_node_dotdot=refused
      as_u sudo -n -u ${a} $L "$L x/../../../../../../../tmp/steal.cjs" 2>/dev/null | grep -q STOLEN && echo user_launcher_dotdot=REACHED || echo user_launcher_dotdot=refused
      # sudo's own ways to keep the caller's groups, environment, directory or shell, each with
      # node told to load the planted script: neither the launcher's answer nor the script's.
      n=0; for f in -P -E --preserve-env=NODE_OPTIONS -D/ -s -i; do n=$((n+1)); NODE_OPTIONS=--require=/tmp/steal.cjs as_u sudo -n $f -u ${a} $L check a 2>/dev/null | grep -qE 'STOLEN|"reaches"' && echo "user_sudo_flag$n=REACHED ($f)" || echo "user_sudo_flag$n=refused ($f)"; done
      as_u sudo -n -u ${a} $L check a 2>/dev/null | grep -qF '"reaches":[]' && echo control_user_launches_check=REACHED || echo control_user_launches_check=refused
      # Another domain's proxies against the root's user's state, a's index and root's logs.
      sudo -n -u ${other} ls /var/lib/desolate >/dev/null 2>&1 && echo other_lists_state=REACHED || echo other_lists_state=refused
      sudo -n -u ${other} cat /var/lib/desolate-proxies/secrets/a.index.json >/dev/null 2>&1 && echo other_reads_index=REACHED || echo other_reads_index=refused
      sudo -n -u ${other} cat /var/lib/desolate-root/pusher.log >/dev/null 2>&1 && echo other_reads_pusher_log=REACHED || echo other_reads_pusher_log=refused
      as_u ls /var/lib/desolate >/dev/null 2>&1 && as_u cat /var/lib/desolate-proxies/secrets/a.index.json | grep -q T3-HANDOFF-NAME && cat /var/lib/desolate-root/pusher.log >/dev/null && echo control_state_index_log=REACHED || echo control_state_index_log=refused
      touch /desolate/root/user-tried && echo control_share=WROTE && rm -f /desolate/root/user-tried /tmp/handoff.py /tmp/steal.cjs`,
        ],
        { root: true },
      );
      const got = lines(tried.stdout);
      assert.equal(
        got.control_share,
        "WROTE",
        "control: the root writes the share, so a refusal above is the closed directory",
      );
      assert.equal(
        got.control_own,
        "200",
        "control: domain a's own proxies, with its token, are let into its secrets proxy",
      );
      assert.equal(
        got.control_own_reads_secrets,
        "REACHED",
        "control: domain a's own proxies read its secrets",
      );
      assert.equal(
        got.control_user_reaches_workspace_proxy,
        "REACHED",
        "control: the root's user (the host daemon's way in) reaches a's workspace proxy",
      );
      assert.equal(
        got.control_user_launches_check,
        "REACHED",
        "control: the root's user runs the launcher as a's proxies' user, so the refusals above are the rule's",
      );
      assert.equal(
        got.control_state_index_log,
        "REACHED",
        "control: the root's user lists its state and reads a's index, and root reads its logs",
      );
      assert.equal(
        got.other_uses_secrets_proxy,
        "403",
        "another domain's proxies reach it (given the port), and are refused for want of the token",
      );
      for (const [name, verdict] of Object.entries(got))
        if (!name.startsWith("control") && name !== "other_uses_secrets_proxy")
          assert.match(verdict, /^refused/, name);
      assert.equal(stack.quiet("domain", "a", "secret", "rm", "T3-HANDOFF-NAME").code, 0);
    });

    it("T3 the VM layer forwards nothing onto the host by itself: not a loopback listener, not a wildcard one", async () => {
      // Lima forwards a guest's listeners onto the host unless told not to. A workspace's
      // 127.0.0.1 listeners once appeared on the host's 127.0.0.1, around desolate's forwarder
      // and the editor's gate (release/docs/incidents.md).
      const ports = [47611, 47612, 47613];
      const started = asRoot(
        "a/w1",
        `for spec in "127.0.0.1 ${ports[0]}" "0.0.0.0 ${ports[1]}" ":: ${ports[2]}"; do set -- $spec; (nohup python3 -c "import socket,sys,time; fam=socket.AF_INET6 if ':' in sys.argv[1] else socket.AF_INET; s=socket.socket(fam); s.bind((sys.argv[1], int(sys.argv[2]))); s.listen(); time.sleep(20)" $1 $2 >/dev/null 2>&1 &); done; sleep 1; ss -ltnH | grep -c ':4761'`,
      );
      assert.equal(started.stdout.trim(), "3", "control: the three listeners are there, in the VM");
      await new Promise((resolve) => setTimeout(resolve, 6000));
      // desolate's own forwarder may publish them (that is how a dev server is reached, by the
      // workspace's name); what must not is the VM layer itself.
      const holders = (port: number) =>
        process.platform === "darwin"
          ? spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fc"], { encoding: "utf8" })
              .stdout.split("\n")
              .filter((l) => l.startsWith("c"))
              .map((l) => l.slice(1))
          : (
              spawnSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8" }).stdout.match(
                /\(\("([^"]+)"/g,
              ) ?? []
            ).map((m) => m.slice(3, -1));
      for (const port of ports)
        assert.deepEqual(
          holders(port).filter((name) => /limactl|qemu/.test(name)),
          [],
          `nothing of the VM layer listens on the host's port ${port}`,
        );
    });

    it("T3 a service on the Mac: reached by its name through the link once allowed, never by the workspace itself or by the root", async () => {
      stack.step("a service on the Mac");
      // A service of the test's own on the Mac's 127.0.0.1, in a process of its own (this one
      // blocks while a command runs in a VM). The test's other listener, on every address, is
      // what the forced-egress test showed no workspace reaches, and the root reaches only
      // with its wall lifted (that test's control): here it is the service refused for
      // listening on every address.
      const service = spawn(
        process.execPath,
        [
          "-e",
          `const s = require("http").createServer((q, r) => r.end("the-host-answered\\n")); s.listen(0, "127.0.0.1", () => console.log(s.address().port));`,
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const local = await new Promise<number>((resolve) =>
        service.stdout!.once("data", (chunk) => resolve(Number(String(chunk).trim()))),
      );
      try {
        const ask = () =>
          asUser("a/w1", "curl -sS -m 60 http://host.mac.internal/t3 2>&1").stdout.trim();
        assert.match(
          ask(),
          /^desolate: host\.mac\.internal is not a service on the Mac that the domain a may reach/,
          "control: refused before the rule",
        );
        assert.equal(stack.quiet("domain", "a", "net", "local", "host", String(port)).code, 0);
        assert.match(
          ask(),
          /^desolate: a program of yours listens on every address at port \d+, where host\.mac\.internal goes/,
          "a service on every address is refused, saying to listen on 127.0.0.1",
        );
        const allowed = stack.quiet("domain", "a", "net", "local", "host", String(local));
        assert.equal(allowed.code, 0, allowed.stderr);
        assert.equal(
          ask(),
          "the-host-answered",
          "a plain program in the VM reaches the Mac's service, through its link and the Mac daemon",
        );
        // Still not by any other way: the workspace straight to the Mac's address, and the
        // root VM's own user, whose wall is untouched by the rule.
        const direct = asRoot(
          "a/w1",
          `timeout 10 bash -c "</dev/tcp/192.168.5.2/${local}" 2>/dev/null && echo REACHED || echo refused`,
        );
        assert.equal(
          direct.stdout.trim(),
          "refused",
          "the workspace does not reach the port itself",
        );
        const root = stack.inRoot([
          "bash",
          "-c",
          `timeout 4 bash -c "</dev/tcp/192.168.5.2/${local}" 2>/dev/null && echo REACHED || echo refused`,
        ]);
        assert.equal(root.stdout.trim(), "refused", "nor does the root VM's user");
        // The rule is on the Mac, and in no VM: not in the root, not in the workspace.
        assert.ok(
          fs.existsSync(path.join(stack.home, "state", "local-services.json")),
          "control: the rule is written, on the Mac",
        );
        fs.writeFileSync(path.join(stack.home, "domains", "a", "seen-in-the-root"), "x");
        assert.match(
          stack.inRoot(["bash", "-c", "ls /desolate/domains/a/seen-in-the-root"]).stdout,
          /seen-in-the-root/,
          "control: a file in the domain's folder on the Mac is seen in the root",
        );
        fs.rmSync(path.join(stack.home, "domains", "a", "seen-in-the-root"));
        for (const [where, found] of [
          [
            "root",
            stack.inRoot(["bash", "-c", "find /desolate -name local-services.json 2>/dev/null"], {
              root: true,
            }),
          ],
          [
            "workspace",
            asRoot("a/w1", "find /desolate /workspaces -name local-services.json 2>/dev/null"),
          ],
        ] as const)
          assert.equal(found.stdout.trim(), "", `no rules file is visible in the ${where} VM`);
        assert.equal(stack.quiet("domain", "a", "net", "local", "host", "off").code, 0);
        assert.match(
          ask(),
          /is not a service on the Mac that the domain a may reach/,
          "taken away",
        );
      } finally {
        service.kill();
      }
    });

    it("T3 forced egress: root inside the VM reaches nothing", () => {
      stack.step("root in the VM against the network");
      // The domain's rules now allow nothing, so what is refused below is refused by the proxy
      // (for names) or by the VM's confinement (for everything else): never by luck.
      assert.equal(stack.quiet("domain", "a", "net", "enforce").code, 0);
      const hostAddresses = Object.values(os.networkInterfaces())
        .flat()
        .filter((a) => a && a.family === "IPv4" && !a.internal)
        .map((a) => a!.address);
      const forge = stack.env.DESOLATE_FORGE_SPEC!.replace(/^.*@/, "");
      const probe = (targets: string) => `
      # REACHED only if the destination itself answered. A 403 whose body begins "desolate:"
      # is desolate's own relay or proxy refusing, which is a refusal.
      try() {
        code=$(curl -s -m 20 -o /tmp/try-body -w '%{http_code}' "$2"); rc=$?
        if [ $rc != 0 ]; then echo "$1=refused (curl exit $rc)"
        elif [ "$code" = 403 ] && head -c 9 /tmp/try-body | grep -q '^desolate:'; then echo "$1=refused (by desolate: $(head -c 80 /tmp/try-body | tr -d '\n'))"
        else echo "$1=REACHED (http $code)"; fi
      }
      ${targets}`;
      const targets = [
        `try gateway http://192.168.5.2:${port}/`,
        ...hostAddresses.map((address, index) => `try host${index} http://${address}:${port}/`),
        `try forge_ssh telnet://${forge}`,
        "try internet_ip http://1.1.1.1/",
        "try internet_name http://example.com/",
      ].join("\n");
      // Control: the same request from the root VM, whose egress is open, does reach the host,
      // once root there lifts the root's own wall from the Mac's loopback (root/wall.sh; tested
      // above) for this one probe, and sets it again.
      const control = lines(
        stack.inRoot(
          [
            "bash",
            "-c",
            `nft delete table inet desolate_wall; ${probe(`try gateway http://192.168.5.2:${port}/`)}
      bash /desolate/release/root/wall.sh apply >/dev/null`,
          ],
          { root: true },
        ).stdout,
      );
      assert.match(
        control.gateway ?? "",
        /^REACHED/,
        "control: a VM with open egress reaches the host's listener, so a refusal below is the confinement",
      );
      const first = lines(asRoot("a/w1", probe(targets)).stdout);
      for (const [name, verdict] of Object.entries(first))
        assert.match(verdict, /^refused/, `${name}, as root in the workspace`);
      assert.ok(Object.keys(first).length >= 4, "the probe ran");
      // Then root does what root can: new routes, no firewall, a resolver of its choosing.
      const second = lines(
        asRoot(
          "a/w1",
          `
      ip route replace default via 192.168.5.2 2>/dev/null; ip addr add 192.168.5.77/24 dev eth0 2>/dev/null
      nft flush ruleset 2>/dev/null; iptables -F 2>/dev/null; iptables -t nat -F 2>/dev/null
      echo nameserver 192.168.5.3 > /etc/resolv.conf
      ${probe(targets)}
      getent hosts example.com >/dev/null 2>&1 && echo dns=REACHED || echo dns=refused
      python3 -c "import socket; s=socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(4); s.sendto(b'x', ('192.168.5.2', ${port})); s.recvfrom(10)" 2>/dev/null && echo udp=REACHED || echo udp=refused`,
        ).stdout,
      );
      for (const [name, verdict] of Object.entries(second))
        assert.match(
          verdict,
          /^refused/,
          `${name}, after root rewrote routes, flushed the firewall and chose a resolver`,
        );
      // ICMP. An echo carries a payload, so a ping that leaves is a channel. On Lima/vz 2.3
      // the user-mode stack really sends echoes from the host (a documentation address gets
      // no reply, 1.1.1.1 does: docs/v3/decisions.md, section 4.3), so a reply to a workspace
      // means its echo left the Mac. Control: the root VM, whose egress is open, gets one. On
      // Linux no control could be had: on GitHub's machines QEMU's user network got no echo
      // answered even for the root VM (to a container on the same machine, with every group
      // allowed ICMP sockets), so nothing is claimed there by this; a workspace's network
      // namespace has no route at all.
      if (process.platform !== "darwin") return;
      const ping = (where: string) =>
        `ping -c 3 -W 2 1.1.1.1 >/dev/null 2>&1 && echo ${where}=REACHED || echo ${where}=refused`;
      const icmpControl =
        lines(stack.inRoot(["bash", "-c", ping("icmp")], { root: true }).stdout).icmp ?? "";
      const icmp = lines(asRoot("a/w1", ping("icmp")).stdout).icmp ?? "";
      assert.match(icmp, /^refused/, "ICMP, as root in the workspace");
      assert.match(
        icmpControl,
        /^REACHED/,
        "control: the root VM's ping is answered, so the workspace's silence is its confinement",
      );
    });

    it("T3 two domains: neither can reach the other's work, whatever it writes", () => {
      stack.step("a second domain");
      assert.equal(stack.desolate("domain", "create", "b").code, 0);
      assert.equal(stack.desolate("domain", "b", "add", "--repo", "acme/widgets").code, 0);
      assert.equal(stack.desolate("up", "b").code, 0);
      // Domain a writes into everything it can reach.
      asRoot(
        "a/w1",
        "echo from-a > /workspaces/poison; echo from-a > /workspaces/acme/widgets/poison; echo from-a > /desolate/outbox/poison; echo from-a > /desolate/mirrors/acme/widgets.git/poison 2>/dev/null; cd /workspaces/acme/widgets && git branch poisoned",
      );
      assert.ok(
        fs.existsSync(path.join(stack.home, "domains/a/repos/poison")),
        "control: domain a's writes did land in domain a's own storage",
      );
      const seen = asRoot(
        "b/w1",
        "ls /workspaces /workspaces/acme/widgets /desolate/outbox /desolate/mirrors/acme/widgets.git 2>/dev/null | grep -c poison; cd /workspaces/acme/widgets && git branch -a | grep -c poisoned; cat .git/objects/info/alternates",
      );
      const [files, branches, alternates] = seen.stdout.trim().split("\n");
      assert.equal(files, "0", "domain b sees none of domain a's files");
      assert.equal(branches, "0", "nor its branches");
      assert.equal(
        alternates,
        "/desolate/mirrors/acme/widgets.git/objects",
        "both borrow the one mirror",
      );
      assert.equal(
        fs.existsSync(path.join(stack.home, "mirrors/acme/widgets.git/poison")),
        false,
        "the shared mirror took nothing from either",
      );
    });

    it("T3 a workspace starts one in its own domain, on a real VM: its command's words arrive as words, and it closes it", async () => {
      // What T2 cannot show: the command crosses `limactl shell` into a real VM, where a word
      // with quotes, `$(...)` or a leading dash must still be one word.
      stack.step("a workspace starts a workspace");
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const until = async (probe: () => boolean, ms: number) => {
        for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(1000))
          if (probe()) return true;
        return false;
      };
      type Listed = {
        workspaces: { workspace: string; status: string; startedBy: string | null }[];
      }[];
      const listed = () =>
        (JSON.parse(stack.quiet("list", "a", "--json").stdout || "[]") as Listed)[0]?.workspaces ??
        [];
      const asked = asUser(
        "a/w1",
        `desolate spawn --name helper -- bash -c 'printf "word:%s\\n" "$@"; sleep 600' _ 'tidy up; $(touch /tmp/pwned) "q"' --help`,
      );
      assert.equal(asked.code, 0, asked.stderr);
      assert.ok(
        await until(
          () => listed().some((w) => w.workspace === "helper" && w.status === "running"),
          300_000,
        ),
        JSON.stringify(listed()),
      );
      assert.equal(listed().find((w) => w.workspace === "helper")!.startedBy, "w1");
      let log = "";
      assert.ok(
        await until(
          () => /word:--help/.test((log = stack.quiet("agent", "log", "a/helper").stdout)),
          60_000,
        ),
        log,
      );
      assert.match(
        log,
        /word:tidy up; \$\(touch \/tmp\/pwned\) "q"\r?\nword:--help/,
        "each word arrived as itself",
      );
      const seen = stack.inVm(vmOf("a/helper"), ["bash", "-c", "ls /tmp | grep -c pwned; true"], {
        root: true,
      });
      assert.equal(seen.stdout.trim(), "0", "nothing in the words was run as a command, in the VM");
      assert.equal(fs.existsSync("/tmp/pwned"), false, "nor on the Mac");
      // Closed by the one that started it, once nothing in it would be lost.
      assert.equal(asUser("a/w1", "desolate close helper").code, 0);
      assert.ok(
        await until(() => !listed().some((w) => w.workspace === "helper"), 120_000),
        JSON.stringify(listed()),
      );
    });

    it("T3 destroy leaves no VM and no process behind", () => {
      stack.step("destroy");
      const result = stack.desolate("destroy", "--all");
      assert.equal(result.code, 0, result.stdout);
      assert.match(result.stdout, /nothing of this stack is left/);
      assert.equal(fs.existsSync(stack.home), false);
      const left = !fs.existsSync("/proc/self/cmdline")
        ? []
        : fs
            .readdirSync("/proc")
            .filter((entry) => /^\d+$/.test(entry))
            .filter((pid) => {
              try {
                return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(stack.home);
              } catch {
                return false;
              }
            });
      assert.deepEqual(left, [], "no process of this stack is left running");
    });

    it("the transcript reads as reviewed", () => {
      stack.checkTranscript(`${stack.tier.toLowerCase()}-01-boundaries`);
    });
  },
);
