// T2 (fake backend). Phases 2 and 3, the git side: a domain, its clones borrowing from the
// mirror, workspaces and their checkouts, worktrees, checkout locks, two domains with one
// repository. No hypervisor boundary is proved here: the read-only and isolation checks are
// repeated on a real VM in tests/v3/t3.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { bootstrap, git, newStack, REPO_ROOT } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

let stack: Stack;
const vmOf = (target: string) => {
  const [domain] = target.split("/");
  const list = JSON.parse(stack.quiet("list", domain!, "--json").stdout) as {
    workspaces: { workspace: string; vm: string }[];
  }[];
  return list[0]!.workspaces.find((w) => `${domain}/${w.workspace}` === target)!.vm;
};
const inWs = (target: string, script: string, root = false) =>
  stack.inVm(vmOf(target), ["bash", "-c", script], { root });

describe("T2 phases 2-3: domains, workspaces and their checkouts", () => {
  before(() => {
    stack = newStack("domains");
    stack.seed("acme/widgets", (dir) => {
      git(dir, "lfs", "install", "--local");
      git(dir, "lfs", "track", "*.bin");
      fs.writeFileSync(path.join(dir, "big.bin"), Buffer.alloc(200_000, 7));
      fs.writeFileSync(path.join(dir, "README.md"), "# widgets\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    stack.seed("acme/consumer", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# consumer\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    stack.seed("acme/private", (dir) => {
      fs.writeFileSync(path.join(dir, "SECRET.md"), "another domain's repository\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    assert.equal(bootstrap(stack).code, 0);
    for (const repo of ["acme/widgets", "acme/consumer", "acme/private"])
      assert.equal(stack.quiet("clone", repo, "--no-domain").code, 0);
  });
  after(() => stack.destroy());

  it("a domain, two repositories, and its first workspace", () => {
    stack.step("create a domain and start a workspace");
    assert.equal(
      stack.desolate("domain", "create", "nests-dev", "--title", "suede.nests agentic development")
        .code,
      0,
    );
    assert.equal(stack.desolate("domain", "nests-dev", "add", "--repo", "acme/widgets").code, 0);
    assert.equal(stack.desolate("domain", "nests-dev", "add", "--repo", "acme/consumer").code, 0);
    const up = stack.desolate("up", "nests-dev");
    assert.equal(up.code, 0, up.stderr);
    assert.match(up.stdout, /workspace nests-dev\/w1 is up {2}\[NOT ISOLATED: fake backend\]/);
    assert.match(
      up.stdout,
      /acme\/widgets {2}main checkout \(main\) {2}\/workspaces\/acme\/widgets/,
    );
    assert.match(
      up.stdout,
      /the start took [\d.]+ s: asked the root [\d.]+ s, VM booted [\d.]+ s, services, checkouts, devcontainer and editor [\d.]+ s/,
    );
  });

  it("the domain clone borrows the mirror: nothing of its own until its first commit; LFS checks out", () => {
    const counts = inWs(
      "nests-dev/w1",
      "cd /workspaces/acme/widgets && git count-objects -v && cat .git/objects/info/alternates && stat -c %s big.bin && git lfs env | grep Endpoint=",
    );
    assert.equal(counts.code, 0, counts.stderr);
    assert.match(counts.stdout, /^count: 0$/m);
    assert.match(counts.stdout, /^in-pack: 0$/m);
    assert.match(counts.stdout, /^\/desolate\/mirrors\/acme\/widgets\.git\/objects$/m);
    assert.match(counts.stdout, /^200000$/m, "the LFS file was smudged from the read-only mirror");
    assert.match(counts.stdout, /Endpoint=file:\/\/\/desolate\/mirrors\/acme\/widgets\.git/);
  });

  it("git fetch works from the mirror, with no key and no network; a commit stays in the domain clone", () => {
    const before = fs.readdirSync(path.join(stack.home, "mirrors/acme/widgets.git/objects"), {
      recursive: true,
    }).length;
    const work = inWs(
      "nests-dev/w1",
      "cd /workspaces/acme/widgets && git fetch origin && echo change >> README.md && git commit -qam 'a change in the domain' && git count-objects -v | head -1 && ip -o link | grep -cvE ': (docker0|br-[0-9a-f]+|veth[0-9a-f]+)[@:]'",
    );
    assert.equal(work.code, 0, work.stderr);
    assert.match(work.stdout, /^count: [1-9]/m, "the commit's objects are the domain clone's own");
    assert.match(
      work.stdout,
      /^1$/m,
      "the workspace has one interface that leads anywhere, and it is loopback (the VM's own docker bridge leads only to its containers). Its fetch used no network",
    );
    const after = fs.readdirSync(path.join(stack.home, "mirrors/acme/widgets.git/objects"), {
      recursive: true,
    }).length;
    assert.equal(after, before, "the mirror did not change");
  });

  it("T2 the mirror and the inbox are read-only in the workspace, to root too", () => {
    // Controls: the same writes succeed where the workspace MAY write.
    assert.equal(
      inWs(
        "nests-dev/w1",
        "touch /workspaces/.probe && rm /workspaces/.probe && touch /desolate/outbox/.probe && rm /desolate/outbox/.probe",
        true,
      ).code,
      0,
      "control: /workspaces and the outbox are writable",
    );
    for (const attempt of [
      "touch /desolate/mirrors/acme/widgets.git/planted",
      "echo x >> /desolate/mirrors/acme/widgets.git/HEAD",
      "cd /workspaces/acme/widgets && git push origin HEAD:refs/heads/from-workspace",
      "touch /desolate/inbox/forged-delivery",
      "echo '{}' > /desolate/inbox/workspaces/w1.json",
      "touch /desolate/release/planted",
    ])
      assert.notEqual(
        inWs("nests-dev/w1", attempt, true).code,
        0,
        `root in the workspace must not be able to: ${attempt}`,
      );
    assert.equal(fs.existsSync(path.join(stack.home, "mirrors/acme/widgets.git/planted")), false);
  });

  it("a workspace sees the mirrors of its own domain's repositories, and no others", () => {
    const seen = inWs("nests-dev/w1", "ls /desolate/mirrors/acme/");
    assert.deepEqual(seen.stdout.trim().split("\n").sort(), ["consumer.git", "widgets.git"]);
    assert.ok(
      fs.existsSync(path.join(stack.home, "mirrors/acme/private.git")),
      "control: the other mirror exists on the host",
    );
  });

  it("the main checkout is refused to a second workspace, which can take a worktree", () => {
    stack.step("a second workspace in the domain");
    const refused = stack.desolate(
      "up",
      "nests-dev",
      "--name",
      "issue-12",
      "--checkout",
      "acme/widgets=main",
    );
    assert.equal(refused.code, 75, "busy");
    assert.match(refused.stderr, /held by the workspace 'nests-dev\/w1'/);
    assert.match(
      refused.stderr,
      /fix: take a worktree instead: --checkout acme\/widgets=worktree:<branch>/,
    );
    const up = stack.desolate(
      "up",
      "nests-dev",
      "--name",
      "issue-12",
      "--checkout",
      "acme/widgets=worktree:issue/12",
    );
    assert.equal(up.code, 0, up.stderr);
    assert.match(
      up.stdout,
      /acme\/widgets {2}worktree issue\/12 from main {2}\/workspaces\/acme\/widgets\/\.worktrees\/issue-12/,
    );
    // Not named, and its main checkout is held: none (it was a fresh worktree named for the
    // workspace: an empty branch in each repository the work was not about).
    assert.doesNotMatch(up.stdout, /acme\/consumer/);
    assert.doesNotMatch(
      stack.quiet("branches", "nests-dev").stdout,
      /acme\/consumer {2}issue-12 /,
      "no empty issue-12 branch in acme/consumer",
    );
  });

  it("two workspaces commit to one repository at once, in their own worktrees, without corruption", async () => {
    const worker = (target: string, dir: string, tag: string) =>
      new Promise<number>((resolve) => {
        const child = spawn(
          "docker",
          [
            "exec",
            "-u",
            "desolate",
            "-e",
            "HOME=/home/desolate",
            vmOf(target),
            "bash",
            "-c",
            `cd ${dir} && for i in $(seq 1 60); do echo "${tag} $i" > ${tag}.txt && git add ${tag}.txt && git commit -qm "${tag} $i" || exit 1; done`,
          ],
          { stdio: "ignore" },
        );
        child.on("close", (code) => resolve(code ?? 1));
      });
    const [a, b] = await Promise.all([
      worker("nests-dev/w1", "/workspaces/acme/widgets", "one"),
      worker("nests-dev/issue-12", "/workspaces/acme/widgets/.worktrees/issue-12", "two"),
    ]);
    assert.deepEqual([a, b], [0, 0], "every commit succeeded in both workspaces");
    const check = inWs(
      "nests-dev/issue-12",
      "cd /workspaces/acme/widgets && git fsck --full --strict 2>&1 | grep -v '^Checking' ; git rev-list --count main && git rev-list --count issue/12",
    );
    const [mainCount, branchCount] = check.stdout.trim().split("\n").slice(-2).map(Number);
    assert.equal(mainCount, 62, "seed + the earlier change + 60");
    assert.equal(
      branchCount,
      62,
      "it branched from the domain's local main (seed + the earlier change), + 60",
    );
    assert.doesNotMatch(check.stdout, /error|missing|dangling commit|corrupt/i);
  });

  it("--base origin/main --fetch: a worktree from what the remote has now", () => {
    stack.step("fetch, then start from the remote's main");
    const pushed = stack
      .forge("commit", "acme/widgets", "main", "UPSTREAM.md", "pushed by someone else\n")
      .trim();
    const up = stack.desolate(
      "up",
      "nests-dev",
      "--name",
      "fresh",
      "--fetch",
      "--base",
      "origin/main",
      "--checkout",
      "acme/widgets=worktree:issue/13",
    );
    assert.equal(up.code, 0, up.stderr);
    assert.match(up.stdout, /mirrors refreshed/);
    const head = inWs(
      "nests-dev/fresh",
      "cd /workspaces/acme/widgets/.worktrees/issue-13 && git rev-parse HEAD && cat UPSTREAM.md",
    );
    assert.equal(
      head.stdout.split("\n")[0],
      pushed,
      "the worktree starts at the commit the remote just published",
    );
  });

  it("without --base: a local main that is only behind the remote's is not where a branch starts", () => {
    // A pull request merged on the forge: the remote's main moves; the domain clone's own main
    // (nothing of its own) is now only behind. A new branch starts from what was merged.
    // (Test 7 is the other case: a local main with work of its own is where branches start.)
    const merged = stack
      .forge("commit", "acme/consumer", "main", "MERGED.md", "merged on the forge\n")
      .trim();
    // The mirror has it (the root's own fetch, every 15 minutes; here by hand); the domain's
    // clone has not fetched since. No --fetch: the clone catches up from the mirror itself.
    assert.equal(stack.quiet("fetch", "acme/consumer").code, 0);
    const up = stack.quiet(
      "up",
      "nests-dev",
      "--name",
      "after-merge",
      "--checkout",
      "acme/consumer=worktree:after-merge",
    );
    assert.equal(up.code, 0, up.stderr);
    const head = inWs(
      "nests-dev/after-merge",
      "cd /workspaces/acme/consumer/.worktrees/after-merge && git rev-parse HEAD && git rev-parse --abbrev-ref --symbolic-full-name @{u} 2>&1 | head -1",
    );
    const [at, upstream] = head.stdout.trim().split("\n");
    assert.equal(at, merged, "it has the merge");
    assert.doesNotMatch(upstream ?? "", /^origin\//, "and no upstream of another name");
    // A plain `git push`, as a person types it on a new branch: offered, not "no upstream".
    const pushed = inWs(
      "nests-dev/after-merge",
      "cd /workspaces/acme/consumer/.worktrees/after-merge && git commit -q --allow-empty -m 'a change' && git push 2>&1",
    );
    assert.doesNotMatch(pushed.stdout, /no upstream/, pushed.stdout);
    assert.match(pushed.stdout, /offered/, pushed.stdout);
    assert.equal(stack.quiet("rm", "nests-dev/after-merge").code, 0);
  });

  it("two domains, one repository: separate clones, one mirror, neither sees the other's work", () => {
    stack.step("a second domain with the same repository");
    assert.equal(
      stack.desolate("domain", "create", "other", "--title", "another boundary").code,
      0,
    );
    assert.equal(stack.desolate("domain", "other", "add", "--repo", "acme/widgets").code, 0);
    assert.equal(stack.desolate("domain", "other", "add", "--repo", "acme/private").code, 0);
    assert.equal(stack.desolate("up", "other").code, 0);
    const other = inWs(
      "other/w1",
      "cd /workspaces/acme/widgets && git branch -a --format='%(refname:short)' && cat .git/objects/info/alternates && ls /workspaces/acme && git log --oneline | wc -l",
    );
    const lines = other.stdout.trim().split("\n");
    assert.ok(
      !lines.includes("issue/12") && !lines.includes("issue/13"),
      "the other domain's branches are not here",
    );
    assert.ok(
      lines.includes("/desolate/mirrors/acme/widgets.git/objects"),
      "it borrows the same mirror",
    );
    assert.ok(
      lines.includes("private") && !lines.includes("consumer"),
      "it has its own repositories, not the first domain's",
    );
    // Control: the first domain does have those branches, so their absence above means something.
    assert.match(
      inWs("nests-dev/w1", "cd /workspaces/acme/widgets && git branch --format='%(refname:short)'")
        .stdout,
      /issue\/12/,
    );
    assert.notEqual(inWs("nests-dev/w1", "ls /workspaces/acme/private").code, 0);
  });

  it("exec carries stdin, stdout and the exit code; list shows every workspace", () => {
    stack.step("exec and list");
    const echo = stack.desolate(
      "exec",
      "nests-dev/issue-12",
      "--checkout",
      "acme/widgets",
      "--",
      "bash",
      "-c",
      "pwd; git branch --show-current; exit 7",
    );
    assert.equal(echo.code, 7);
    assert.match(echo.stdout, /\/workspaces\/acme\/widgets\/\.worktrees\/issue-12\nissue\/12/);
    const list = stack.desolate("list");
    assert.match(list.stdout, /nests-dev\/issue-12 {2}running {2}\[not isolated\]/);
    const json = JSON.parse(stack.quiet("list", "--json").stdout) as {
      domain: string;
      workspaces: { status: string; isolated: boolean }[];
    }[];
    assert.deepEqual(
      json.map((d) => [d.domain, d.workspaces.length]),
      [
        ["nests-dev", 3],
        ["other", 1],
      ],
    );
    assert.ok(
      json.every((d) => d.workspaces.every((w) => w.isolated === false)),
      "every workspace on the fake backend is labelled not isolated",
    );
  });

  it("stop keeps a workspace's checkouts held; rm frees them", () => {
    stack.step("stop, start, rm");
    assert.equal(stack.desolate("stop", "nests-dev/w1").code, 0);
    assert.equal(
      stack.desolate("up", "nests-dev", "--name", "taker", "--checkout", "acme/widgets=main").code,
      75,
      "a stopped workspace still holds its checkout",
    );
    assert.equal(stack.desolate("start", "nests-dev/w1").code, 0);
    assert.match(
      inWs("nests-dev/w1", "cd /workspaces/acme/widgets && git log -1 --format=%s").stdout,
      /one 60/,
      "its work is where it left it",
    );
    assert.equal(stack.desolate("rm", "nests-dev/w1").code, 0);
    const taken = stack.desolate(
      "up",
      "nests-dev",
      "--name",
      "taker",
      "--checkout",
      "acme/widgets=main",
    );
    assert.equal(taken.code, 0, taken.stderr);
    assert.match(
      inWs("nests-dev/taker", "cd /workspaces/acme/widgets && git log -1 --format=%s").stdout,
      /one 60/,
      "the main checkout carries on from the domain's clone",
    );
  });

  // The init lock (workspace/init.ts) is on the share: held by a beat, not by its age
  // (shared/lock.ts, scope "share"), and waited for with no timer. The host, for its part,
  // waits for as long as the step says it is still waiting, and no longer once it says
  // nothing (host/workspaces.ts, QUIET_BEATS: two minutes).
  it("an init lock is waited for while its holder lives, past the host's patience for silence; a silent step is stopped; a dead holder's lock is taken at once", async () => {
    const LOCK = "/workspaces/.desolate/locks/acme--widgets";
    // Another workspace of the domain holds the lock, as its own init would, for `seconds`.
    const hold = (seconds: number) =>
      inWs(
        "nests-dev/taker",
        `setsid nohup node --disable-warning=ExperimentalWarning --input-type=module -e "
          import { withLock } from '/desolate/release/shared/lock.ts';
          await withLock('${LOCK}', () => new Promise((r) => setTimeout(r, ${seconds * 1000})), { scope: 'share' });
        " holds-the-init-lock >/tmp/holder.log 2>&1 </dev/null &
        for _ in $(seq 1 100); do [ -d ${LOCK} ] && exit 0; sleep 0.1; done; cat /tmp/holder.log; exit 1`,
      );
    const up = (name: string) =>
      new Promise<{ code: number; stderr: string; ms: number }>((resolve) => {
        const began = Date.now();
        const child = spawn(
          path.join(REPO_ROOT, "release", "cli.sh"),
          ["up", "nests-dev", "--name", name, "--checkout", `acme/widgets=worktree:${name}`],
          {
            // The host's patience with a silent step, made short: what is claimed is the
            // difference between a holder that beats and a step that does not, not the time.
            env: { ...stack.env, DESOLATE_PROGRESS: "1", DESOLATE_WORKSPACE_SILENT_SECONDS: "20" },
            stdio: ["ignore", "ignore", "pipe"],
          },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => resolve({ code: code ?? 1, stderr, ms: Date.now() - began }));
      });
    const waitingFor =
      /^progress: {3}waiting for \S+ to finish making its checkouts of acme\/widgets/m;

    // A start that is not waiting for anyone: how long one takes here.
    const alone = await up("alone");
    assert.equal(alone.code, 0, alone.stderr);
    assert.doesNotMatch(alone.stderr, waitingFor);

    // A live holder for 30 s: longer than the host lets a step go silent (20 s here). The
    // start waits, saying for whom, and comes up once the lock is let go.
    assert.equal(hold(30).code, 0, "the holder took the lock");
    const waited = await up("waited");
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stderr, waitingFor, "it says whom it waits for");
    assert.match(waited.stderr, /^progress: {3}still waiting for \S+ .*\(\d+ (s|min) so far\)$/m);
    assert.ok(waited.ms >= 25_000, `it waited for the live holder (${waited.ms} ms)`);

    // A step that stops saying anything (its process stopped, as in a VM that froze) is not
    // waited on for ever: the setting's silence, and the start fails, saying so.
    assert.equal(hold(600).code, 0);
    const frozen = up("frozen");
    // Its init is stopped as soon as it runs (it is then waiting for the lock, or about to).
    // The pattern is init's own process and nothing else: start.sh names every file of the
    // workspace's code on one cat's command line, and that cat stopped instead left start.sh
    // silent to its own limit of 300 s (seen once in some ten whole runs).
    // (The pattern's brackets: so that pkill does not match the shell that runs it.)
    for (let i = 0; i < 600; i++) {
      let vm = "";
      try {
        vm = vmOf("nests-dev/frozen");
      } catch {
        /* not planned yet */
      }
      const stopped = vm
        ? stack.inVm(vm, ["bash", "-c", "pkill -STOP -f '^node .*/workspace/[i]nit[.]ts( |$)'"], {
            root: true,
          })
        : { code: 1 };
      if (stopped.code === 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const silent = await frozen;
    assert.notEqual(silent.code, 0, "a start whose step went silent fails");
    assert.match(silent.stderr, /nothing from the workspace's VM for 20 s: stopped/);

    // CONTROL for the live holder: the same holder, killed. Its beat stops, and the next
    // start takes the lock within a few beats, not after the old two-minute age.
    assert.equal(
      inWs(
        "nests-dev/taker",
        "pkill -9 -f '[h]olds-the-init-lock'; sleep 1; ! pgrep -f '[h]olds-the-init-lock'",
      ).code,
      0,
    );
    const taken = await up("taken");
    assert.equal(taken.code, 0, taken.stderr);
    assert.ok(
      taken.ms < alone.ms + 30_000,
      `a dead holder's lock is taken at once (${taken.ms} ms; alone ${alone.ms} ms)`,
    );
    for (const name of ["alone", "waited", "taken"])
      assert.equal(stack.quiet("rm", `nests-dev/${name}`).code, 0);
  });

  it("a domain is removed only when no workspace is left in it; the root keeps its own clone", () => {
    stack.step("remove a domain");
    const busy = stack.desolate("rm", "other");
    assert.equal(busy.code, 75);
    assert.match(busy.stderr, /fix: desolate rm other\/w1/);
    // Looked at as it goes, and clean: the domain goes with no word more.
    assert.equal(stack.desolate("rm", "other/w1", "--if-clean").code, 0);
    assert.equal(stack.desolate("rm", "other").code, 0);
    assert.equal(fs.existsSync(path.join(stack.home, "domains/other")), false);
    assert.ok(
      fs.existsSync(path.join(stack.home, "root/acme/widgets/.git")),
      "the root clone is untouched",
    );
    assert.ok(
      fs.existsSync(path.join(stack.home, "mirrors/acme/widgets.git/HEAD")),
      "the mirror is untouched",
    );
  });

  it("a domain whose workspace left a commit the remote does not have is not removed, and says why; --discard removes it", () => {
    stack.step("remove a domain that holds unpushed work");
    assert.equal(stack.desolate("domain", "create", "lost-dev", "--title", "unpushed").code, 0);
    assert.equal(stack.desolate("domain", "lost-dev", "add", "--repo", "acme/consumer").code, 0);
    assert.equal(stack.desolate("up", "lost-dev").code, 0);
    const made = inWs(
      "lost-dev/w1",
      "cd /workspaces/acme/consumer && echo more >> README.md && git commit --quiet -am more",
    );
    assert.equal(made.code, 0, made.stderr);
    // Clean as it goes (the commit is committed): only the root's count can stop the domain.
    assert.equal(stack.desolate("rm", "lost-dev/w1", "--if-clean").code, 0);
    const refused = stack.desolate("rm", "lost-dev");
    assert.equal(refused.code, 75, refused.stderr);
    assert.match(
      refused.stderr,
      /acme\/consumer: 1 commit\(s\) on main that the remote does not have/,
    );
    assert.match(refused.stderr, /desolate rm lost-dev --discard/);
    assert.ok(fs.existsSync(path.join(stack.home, "domains/lost-dev/repos/acme/consumer")));
    assert.equal(stack.desolate("rm", "lost-dev", "--if-clean").code, 64);
    assert.equal(stack.desolate("rm", "lost-dev", "--discard").code, 0);
    assert.equal(fs.existsSync(path.join(stack.home, "domains/lost-dev")), false);
  });

  it("a repository is taken out of a domain only while its workspaces are stopped: its clone and the domain's remote in the root clone go, the other repository stays", () => {
    stack.step("remove a repository from a domain");
    assert.equal(
      stack.quiet(
        "domain",
        "create",
        "two-dev",
        "--repo",
        "acme/widgets",
        "--repo",
        "acme/consumer",
      ).code,
      0,
    );
    assert.equal(stack.quiet("up", "two-dev").code, 0);
    const busy = stack.desolate("domain", "two-dev", "remove", "--repo", "acme/consumer");
    assert.equal(busy.code, 75, busy.stderr);
    assert.match(busy.stderr, /fix: desolate stop two-dev\/w1, then/);
    assert.equal(stack.quiet("stop", "two-dev/w1").code, 0);
    const removed = stack.desolate("domain", "two-dev", "remove", "--repo", "acme/consumer");
    assert.equal(removed.code, 0, removed.stderr);
    assert.match(
      removed.stdout,
      /kept: the repository itself, its mirror and its keys \(1 other domain/,
    );
    const listed = JSON.parse(
      fs.readFileSync(path.join(stack.home, "domains/two-dev/domain.json"), "utf8"),
    ) as { repos: string[] };
    assert.deepEqual(listed.repos, ["acme/widgets"]);
    assert.equal(
      fs.existsSync(path.join(stack.home, "domains/two-dev/repos/acme/consumer")),
      false,
    );
    assert.ok(fs.existsSync(path.join(stack.home, "domains/two-dev/repos/acme/widgets/.git")));
    const remotes = (r: string) =>
      stack
        .inRoot([
          "bash",
          "-c",
          `export GIT_CONFIG_GLOBAL=/var/lib/desolate-root/gitconfig; git -C /desolate/root/${r} remote`,
        ])
        .stdout.split("\n");
    assert.ok(!remotes("acme/consumer").includes("two-dev"), "its remote went");
    // The control, and the other repository still works: its remote stays, and it fetches.
    assert.ok(remotes("acme/widgets").includes("two-dev"));
    assert.ok(remotes("acme/consumer").includes("nests-dev"), "another domain's stays");
    assert.equal(stack.quiet("fetch", "acme/widgets").code, 0);
    // Run again, nothing is left to do, and it says so.
    const again = stack.desolate("domain", "two-dev", "remove", "--repo", "acme/consumer");
    assert.equal(again.code, 0, again.stderr);
    assert.equal(stack.quiet("rm", "two-dev/w1").code, 0);
  });

  it("a domain with several repositories names whose devcontainer.json its workspaces run", () => {
    stack.step("the domain's environment");
    assert.match(
      stack.desolate("domain", "nests-dev", "env").stdout,
      /its workspaces run the devcontainer\.json of the first checkout that has one\. To choose: desolate domain nests-dev env --from <owner>\/<repo>/,
    );
    const refused = stack.desolate("domain", "nests-dev", "env", "--from", "acme/elsewhere");
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /acme\/elsewhere is not in the domain nests-dev/);
    assert.match(
      stack.desolate("domain", "nests-dev", "env", "--from", "acme/widgets").stdout,
      /its workspaces run acme\/widgets's devcontainer\.json/,
    );
    assert.equal(stack.quiet("up", "nests-dev", "--name", "env-check").code, 0);
    const plan = JSON.parse(
      fs.readFileSync(
        path.join(stack.home, "domains/nests-dev/inbox/workspaces/env-check.json"),
        "utf8",
      ),
    ) as { env?: string };
    assert.equal(
      plan.env,
      "acme/widgets",
      "the workspace's plan, which the domain cannot write, carries it",
    );
    assert.match(
      stack.desolate("domain", "nests-dev", "env", "compose").stderr,
      /composing one environment from several specs is not built yet/,
    );
    assert.equal(stack.quiet("rm", "nests-dev/env-check").code, 0);
  });

  it("a main checkout only behind the remote's is brought up to it on start; one with work of its own is not", () => {
    // A domain's first workspace takes each repository's main checkout, which nothing else
    // moves: it came up days behind, before the app existed (dogfooding, 2026-11-20).
    assert.equal(stack.quiet("domain", "create", "catchup").code, 0);
    assert.equal(stack.quiet("domain", "catchup", "add", "--repo", "acme/consumer").code, 0);
    assert.equal(stack.quiet("up", "catchup").code, 0);
    const head = () =>
      inWs("catchup/w1", "cd /workspaces/acme/consumer && git rev-parse HEAD").stdout.trim();
    const merged = stack
      .forge("commit", "acme/consumer", "main", "CATCHUP.md", "merged on the forge\n")
      .trim();
    assert.equal(stack.quiet("fetch", "acme/consumer").code, 0);
    assert.notEqual(head(), merged, "before: the checkout is behind");
    assert.equal(stack.quiet("stop", "catchup/w1").code, 0);
    const started = stack.quiet("start", "catchup/w1");
    assert.equal(started.code, 0, started.stderr);
    assert.equal(head(), merged, "started again, it is at the remote's");
    // CONTROL: a commit of its own there, and the remote moves on: it stays where the person
    // left it, their commit and all.
    const mine = inWs(
      "catchup/w1",
      "cd /workspaces/acme/consumer && git -c user.name=p -c user.email=p@example.invalid commit -q --allow-empty -m mine && git rev-parse HEAD",
    ).stdout.trim();
    stack.forge("commit", "acme/consumer", "main", "LATER.md", "later\n");
    assert.equal(stack.quiet("fetch", "acme/consumer").code, 0);
    assert.equal(stack.quiet("stop", "catchup/w1").code, 0);
    assert.equal(stack.quiet("start", "catchup/w1").code, 0);
    assert.equal(head(), mine, "a branch with a commit of its own is not moved");
  });

  it("a clone refused at the deploy key is not cloned: no domain or workspace takes it until a clone fetches it, and a domain that listed it already gets its remote at the next push", () => {
    stack.step("a clone refused at the deploy key, then a clone that works");
    stack.seed("acme/refused", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# refused at first\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    // The forge refuses the key, as GitHub did a person who does not administer the repository.
    const admin = stack.env.DESOLATE_FORGE_ADMIN;
    stack.env.DESOLATE_FORGE_ADMIN = "false";
    const refused = stack.desolate("clone", "acme/refused", "--no-domain");
    stack.env.DESOLATE_FORGE_ADMIN = admin;
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /the stand-in forge refused the read key/);
    assert.match(
      stack.desolate("repos").stdout,
      /^acme\/refused {2}not cloned yet: its clone has not finished\. To finish it: desolate clone acme\/refused$/m,
    );
    // --anonymous decides anew: the stand-in forge has no anonymous fetches, and says so. (Kept
    // as the keyed clone it followed, it fetched with the read key, and was refused.)
    const anonymous = stack.desolate("clone", "acme/refused", "--anonymous", "--no-domain");
    assert.notEqual(anonymous.code, 0);
    assert.match(anonymous.stderr, /anonymous fetches are for public GitHub repositories/);
    assert.doesNotMatch(anonymous.stdout + anonymous.stderr, /with the read key/);
    const domains = () =>
      Object.fromEntries(
        (
          JSON.parse(stack.quiet("list", "--json").stdout) as { domain: string; repos: string[] }[]
        ).map((d) => [d.domain, d.repos]),
      );
    // (Its record is now the --anonymous attempt's, so the fix asks for that again.)
    const made = stack.desolate("domain", "create", "refused-dev", "--repo", "acme/refused");
    assert.equal(made.code, 1);
    assert.match(
      made.stderr,
      /acme\/refused is not cloned yet: its clone has not finished\n {2}fix: desolate clone acme\/refused --anonymous$/m,
    );
    assert.deepEqual(domains()["refused-dev"], [], "the domain does not list it");
    // A stack in the state the refusal now prevents: a domain that lists it, given it before.
    assert.equal(stack.quiet("domain", "create", "refused-old").code, 0);
    const old = path.join(stack.home, "domains", "refused-old", "domain.json");
    fs.writeFileSync(
      old,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(old, "utf8")), repos: ["acme/refused"] }),
    );
    const early = stack.desolate("up", "refused-old");
    assert.notEqual(early.code, 0);
    assert.match(early.stderr, /acme\/refused is not cloned yet/);
    assert.doesNotMatch(early.stderr, /does not exist/, "refused before a VM was made");
    const cloned = stack.desolate("clone", "acme/refused", "--domain", "refused-dev");
    assert.equal(cloned.code, 0, cloned.stderr);
    assert.match(cloned.stdout, /domain refused-dev: acme\/refused added\./);
    // A push from each domain is offered: refused-old's root-clone remote is made at its first.
    for (const domain of ["refused-dev", "refused-old"]) {
      const up = stack.desolate("up", domain);
      assert.equal(up.code, 0, up.stderr);
      const work = inWs(
        `${domain}/w1`,
        "cd /workspaces/acme/refused && git switch -q -c from-ws && echo more >> README.md && git commit -qam 'from the workspace'",
      );
      assert.equal(work.code, 0, work.stderr);
      const pushed = stack.desolate(
        "exec",
        `${domain}/w1`,
        "--checkout",
        "acme/refused",
        "--",
        "git",
        "push",
        "origin",
        "from-ws",
      );
      assert.match(pushed.stdout + pushed.stderr, /offered acme\/refused from-ws at [0-9a-f]{12}/);
      assert.doesNotMatch(pushed.stdout + pushed.stderr, /does not appear to be a git repository/);
    }
    assert.match(
      stack.inRoot([
        "bash",
        "-c",
        "export GIT_CONFIG_GLOBAL=/var/lib/desolate-root/gitconfig; git -C /desolate/root/acme/refused remote",
      ]).stdout,
      /^refused-old$/m,
    );
    for (const domain of ["refused-dev", "refused-old"])
      assert.equal(stack.quiet("rm", `${domain}/w1`).code, 0);
  });

  it("a repository added to a domain reaches a workspace made before at its next start", () => {
    stack.step("a domain gains a repository after its workspace was made");
    assert.equal(stack.desolate("domain", "create", "grows", "--title", "grows").code, 0);
    assert.equal(stack.desolate("domain", "grows", "add", "--repo", "acme/widgets").code, 0);
    assert.equal(stack.desolate("up", "grows").code, 0);
    const added = stack.desolate("domain", "grows", "add", "--repo", "acme/consumer");
    assert.match(
      added.stdout,
      /grows\/w1 was made before this and gets its checkout at its next start: desolate stop grows\/w1 && desolate start grows\/w1/,
    );
    // A workspace made now takes the new repository's main checkout, so its domain clone is
    // in the share w1 sees, whose mirror w1 does not have yet: w1's sync passes it by.
    assert.equal(stack.desolate("up", "grows", "--name", "w2").code, 0);
    const sync = inWs("grows/w1", "cd /workspaces/acme/widgets && desolate sync");
    assert.equal(sync.code, 0, sync.stderr);
    assert.doesNotMatch(sync.stdout, /consumer/);
    assert.notEqual(inWs("grows/w1", "ls /desolate/mirrors/acme/consumer.git").code, 0);

    assert.equal(stack.desolate("stop", "grows/w1").code, 0);
    const started = stack.desolate("start", "grows/w1");
    assert.equal(started.code, 0, started.stderr);
    assert.match(
      started.stdout,
      /the repositories of grows changed since grows\/w1 was made: added acme\/consumer \(\/workspaces\/acme\/consumer\/\.worktrees\/w1\)/,
    );
    const work = inWs(
      "grows/w1",
      "cd /workspaces/acme/consumer/.worktrees/w1 && git status --short && git fetch -q origin && git log -1 --format=%s origin/main && git -C /workspaces/acme/widgets status --short && git -C /workspaces/acme/widgets branch --show-current",
    );
    assert.equal(work.code, 0, work.stderr);
    // (Its remote has commits of earlier tests: origin/main has whichever is last.)
    const [subject, branch, ...rest] = work.stdout.trim().split("\n");
    assert.ok(
      subject && branch === "main" && rest.length === 0,
      `both checkouts, clean: ${work.stdout}`,
    );
    // An ordinary start after that changes nothing, and says nothing of it.
    assert.equal(stack.desolate("stop", "grows/w1").code, 0);
    const again = stack.desolate("start", "grows/w1");
    assert.equal(again.code, 0, again.stderr);
    assert.doesNotMatch(again.stdout, /repositories of grows changed/);
    for (const w of ["w1", "w2"]) assert.equal(stack.quiet("rm", `grows/${w}`).code, 0);
  });

  it("the transcript reads as reviewed", () => {
    stack.checkTranscript("t2-02-domains");
  });
});
