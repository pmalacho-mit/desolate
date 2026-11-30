// T2 (fake backend). The git VM: a shell in a browser tab, git in the person's own clones,
// and a push from there that waits for the approval page like any other.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { request as httpRequest } from "node:http";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { findChrome, openBrowser } from "../lib/browser.ts";
import { bootstrap, git, newStack, REPO_ROOT } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

let stack: Stack;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const forgeRefs = (repo: string) =>
  Object.fromEntries(
    stack
      .forge("refs", repo)
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ") as [string, string]),
  );
/** WCAG 2's contrast ratio of two opaque colours as getComputedStyle gives them, from their
 *  relative luminance (as tests/v3/t1/contrast.test.ts works it out for the dashboard). */
const contrast = (a: string, b: string) => {
  const luminance = (css: string) => {
    const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(css);
    assert.ok(rgb, `an opaque colour: ${css}`);
    const [r, g, b] = rgb.slice(1).map((v) => {
      const c = Number(v) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

/** HTTP to one of the host daemon's pages, by its name, as the browser would send it. */
const client = (name: string, port: number) => {
  let cookie = "";
  /** The page key its sign-in page carries (shared/page-key.ts), sent beside the cookie. */
  let key = "";
  const call = (
    method: string,
    url: string,
    headers: Record<string, string> = {},
    body?: string,
    untilMs?: number,
  ): Promise<{ status: number; headers: Record<string, unknown>; body: string }> =>
    new Promise((resolve, reject) => {
      // (A fresh connection each time: the daemon routes a connection by its first request's
      // name, and each page refuses a request for another, which is what a test of one
      // page's answers must not stumble on.)
      const req = httpRequest(
        {
          agent: false,
          host: "127.0.0.1",
          port,
          method,
          path: url,
          headers: {
            host: `${name}:${port}`,
            ...(cookie ? { cookie, "x-desolate-key": key } : {}),
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }),
          );
          if (untilMs)
            setTimeout(
              () => (
                req.destroy(),
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text })
              ),
              untilMs,
            );
        },
      );
      req.on("error", (error) => (untilMs ? undefined : reject(error)));
      req.end(body);
    });
  return {
    login: async (address: string) => {
      const at = new URL(address);
      const answer = await call("GET", at.pathname + at.search);
      assert.equal(answer.status, 200);
      cookie = String(answer.headers["set-cookie"]).split(";")[0]!;
      key = /<meta name="desolate-key" content="([0-9a-f]{64})">/.exec(answer.body)![1]!;
    },
    get: (url: string, untilMs?: number) =>
      call("GET", url, { "sec-fetch-site": "same-origin" }, undefined, untilMs),
    post: (url: string, body: unknown) =>
      call(
        "POST",
        url,
        {
          "sec-fetch-site": "same-origin",
          origin: `http://${name}:${port}`,
          "content-type": "application/json",
        },
        JSON.stringify(body),
      ),
  };
};

describe("T2 the git VM: git in a browser tab, pushes through the approval page", () => {
  before(() => {
    stack = newStack("gitvm");
    stack.seed("acme/widgets", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# widgets\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    assert.equal(bootstrap(stack).code, 0);
    assert.equal(stack.quiet("clone", "acme/widgets", "--no-domain").code, 0);
  });
  after(() => stack.destroy());

  const gitVm = () => `dsl-${stack.instance}-git`;

  it("desolate git makes the VM and the person's clone, with no network and the root's clones read-only", () => {
    const made = stack.desolate("git", "acme/widgets");
    assert.equal(made.code, 0, made.stderr);
    assert.match(
      made.stdout,
      /^git {10}http:\/\/desolate-git\.localhost:\d+\/\?tkn=[0-9a-f]{48}&repo=acme%2Fwidgets\n$/,
    );
    // Fetching works, from the mirror and from the root's clone (it did not, once: an empty
    // setting made upload-pack try to run nothing).
    const fetched = stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git/acme/widgets && git fetch origin 2>&1 && git fetch root 2>&1 && echo FETCHED",
    ]);
    assert.match(fetched.stdout, /FETCHED/, fetched.stdout + fetched.stderr);
    const inside = stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git/acme/widgets && git log --oneline -1 && git config remote.origin.pushurl && git config --get-all remote.root.fetch",
    ]);
    assert.equal(inside.code, 0, inside.stderr);
    assert.match(
      inside.stdout,
      /seed\ndesolate-out::acme\/widgets\n\+refs\/remotes\/\*:refs\/remotes\/root\/\*\n/,
    );
    // No way out, and nothing of the root's to change.
    const closed = stack.inVm(gitVm(), [
      "bash",
      "-c",
      "curl -sS -m 5 https://example.com >/dev/null 2>&1 && echo NET; touch /desolate/root/x 2>/dev/null && echo ROOT-WRITABLE; touch /desolate/mirrors/x 2>/dev/null && echo MIRRORS-WRITABLE; echo done",
    ]);
    assert.equal(
      closed.stdout.trim(),
      "done",
      "no network; the root's clones and the mirrors are read-only",
    );
    // git runs no hook in a clone's own hooks directory: only the git VM's (empty) one.
    const trap = stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git/acme/widgets && mkdir -p .git/hooks && printf '#!/bin/sh\\ntouch /tmp/PWNED-hook\\n' > .git/hooks/post-checkout && chmod +x .git/hooks/post-checkout && git checkout -q -b probe && git checkout -q main && git branch -q -D probe; rm .git/hooks/post-checkout; ls /tmp/PWNED-hook 2>/dev/null; true",
    ]);
    assert.equal(trap.stdout.trim(), "", "a clone's own hook does not run");
  });

  it("a shell in the browser tab, and a push from it that lands only after the approval page", async () => {
    const port = Number(stack.env.DESOLATE_EDITOR_PORT);
    // A script on the Mac, listening: `desolate events`.
    const heard: Record<string, unknown>[] = [];
    const listener = spawn(path.join(REPO_ROOT, "release", "cli.sh"), ["events"], {
      env: { ...process.env, ...stack.env },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let partial = "";
    listener.stdout.on("data", (chunk: Buffer) => {
      partial += chunk.toString();
      for (let end = partial.indexOf("\n"); end >= 0; end = partial.indexOf("\n")) {
        heard.push(JSON.parse(partial.slice(0, end)) as Record<string, unknown>);
        partial = partial.slice(end + 1);
      }
    });
    after(() => listener.kill());
    await sleep(1500);
    // A line of 2 MiB in the pusher's log, past the daemon's look of 1 MiB: it once stopped
    // every event after it, for good. Written as root, who writes that log, once the daemon
    // reads the log: its first look starts where the log is, and comes when it comes (a look
    // every 2 s, slower under load), so the line is written again until the daemon's log
    // says it skipped one (the control: the line was read). The push's event below is the test.
    const daemonLog = path.join(stack.home, "logs", "daemon.log");
    const skipped = /the pusher's log has a line longer than 1\.0 MiB: skipped to its end/;
    let read = false;
    for (let i = 0; i < 5 && !read; i++) {
      const from = fs.existsSync(daemonLog) ? fs.statSync(daemonLog).size : 0;
      const long = stack.inRoot(
        [
          "bash",
          "-c",
          'f=/var/lib/desolate-root/pusher.log; [ -f "$f" ] && { head -c 2097152 /dev/zero | tr \'\\0\' x; echo; } >>"$f" && echo written',
        ],
        { root: true },
      );
      assert.equal(long.stdout.trim(), "written", long.stderr);
      for (let waited = 0; waited < 8000 && !read; waited += 250) {
        await sleep(250);
        read = skipped.test(fs.readFileSync(daemonLog, "utf8").slice(from));
      }
    }
    assert.ok(read, "control: the long line was read, and skipped");
    const terminal = client("desolate-git.localhost", port);
    await terminal.login(/(http:\S+)/.exec(stack.desolate("git", "acme/widgets").stdout)![1]!);
    const opened = await terminal.post("/session", { repo: "acme/widgets" });
    assert.equal(opened.status, 200, opened.body);
    const { id, token } = JSON.parse(opened.body) as { id: string; token: string };
    const type = (text: string) =>
      terminal.post(`/session/${id}/input`, { token, data: Buffer.from(text).toString("base64") });
    const screen = async (pattern: RegExp, ms = 20_000) => {
      let said = "";
      for (const until = Date.now() + ms; Date.now() < until;) {
        const stream = await terminal.get(`/session/${id}/stream?token=${token}`, 700);
        said = stream.body
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => Buffer.from(line.slice(6), "base64").toString())
          .join("")
          // eslint-disable-next-line no-control-regex
          .replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "");
        if (pattern.test(said)) return said;
      }
      assert.fail(`the terminal never showed ${pattern}: ${said.slice(-800)}`);
    };
    assert.equal((await type("pwd; git status --short --branch\n")).status, 200);
    await screen(/\/git\/acme\/widgets[\s\S]*## main\.\.\.origin\/main/);
    // A commit, and a push of it, typed as anyone would.
    await type(
      "echo from-the-git-vm > note.txt && git add note.txt && git -c user.name=person -c user.email=p@example.invalid commit -qm 'from the git VM' && git push origin HEAD:refs/heads/from-git\n",
    );
    await screen(
      /handed to the root; nothing has gone to the remote\. Approve it on the approval page/,
    );
    const commit = stack
      .inVm(gitVm(), ["git", "-C", "/git/acme/widgets", "rev-parse", "HEAD"])
      .stdout.trim();
    assert.equal(
      forgeRefs("acme/widgets")["from-git"],
      undefined,
      "nothing reached the remote before the approval",
    );

    const approvals = client("desolate-approve.localhost", port);
    await approvals.login(
      /approvals {4}(http:\S+)/.exec(stack.desolate("approve", "--web").stdout)![1]!,
    );
    type Waiting = {
      nonce: string;
      token: string;
      branch: string;
      commit: string;
      shown?: string;
      review: {
        working?: unknown;
        error?: string;
        account?: { commits: { items: { subject: string }[] } };
      };
    };
    let push: Waiting | undefined;
    for (let i = 0; i < 120 && !push; i++) {
      push = (
        JSON.parse((await approvals.get("/pending")).body) as { pending: Waiting[] }
      ).pending.find((p) => p.branch === "from-git" && !p.review.working);
      if (!push) await sleep(250);
    }
    assert.ok(push, "the push waits on the approval page");
    assert.equal(push!.commit, commit);
    assert.ok(push!.review.account, JSON.stringify(push!.review));
    assert.deepEqual(
      push!.review.account!.commits.items.map((c) => c.subject),
      ["from the git VM"],
      "the reviewer says what it is",
    );
    assert.equal(
      (
        await approvals.post("/approve", {
          nonce: push!.nonce,
          token: push!.token,
          shown: push!.shown,
          commit,
        })
      ).status,
      200,
    );
    await screen(/\* \[new branch\]\s+HEAD -> from-git/, 60_000);
    assert.equal(
      forgeRefs("acme/widgets")["from-git"],
      commit,
      "the remote has exactly that commit",
    );
    // What the script heard, and from whom.
    const said = async (type: string, source: string) => {
      for (let i = 0; i < 40; i++) {
        const found = heard.find(
          (e) =>
            e.type === type &&
            e.source === source &&
            (e.commit === undefined || e.commit === commit),
        );
        if (found) return found;
        await sleep(250);
      }
      assert.fail(`no ${type} from the ${source}: heard ${JSON.stringify(heard).slice(0, 800)}`);
    };
    assert.equal((await said("git-push-handed", "host")).branch, "from-git");
    assert.equal((await said("approval-waiting", "root")).branch, "from-git");
    assert.equal((await said("approved", "host")).branch, "from-git");
    const pushed = await said("pushed", "pusher");
    assert.deepEqual(
      [pushed.repo, pushed.branch, pushed.commit, pushed.onto],
      ["acme/widgets", "from-git", commit, null],
      "the pusher says what the remote now has",
    );
  });

  it("a push waiting for its approval is in `desolate events` at once, even just after another look (control: the look it came after)", async () => {
    const heard: { at: number; event: Record<string, unknown> }[] = [];
    const listener = spawn(path.join(REPO_ROOT, "release", "cli.sh"), ["events"], {
      env: { ...process.env, ...stack.env },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let partial = "";
    listener.stdout.on("data", (chunk: Buffer) => {
      partial += chunk.toString();
      for (let end = partial.indexOf("\n"); end >= 0; end = partial.indexOf("\n")) {
        heard.push({ at: Date.now(), event: JSON.parse(partial.slice(0, end)) });
        partial = partial.slice(end + 1);
      }
    });
    after(() => listener.kill());
    await sleep(2000);
    // In the root: a file of the root's that the state is paced for (one in the host queue
    // that is no request), so that the state service has just begun a look; 300 ms later a raw push's
    // request, as root/raw-push.ts writes it, from a process that waits. Paced, it waited
    // for the second after the first look, and was seen some 700 ms or more after it was
    // written. (Not the push of the test above: its review takes as long as it takes.)
    const nonce = "ab".repeat(16);
    const made = stack.inRoot([
      "node",
      "-e",
      `const fs = require("fs"), cp = require("child_process");
const child = cp.spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
child.unref();
const stat = fs.readFileSync("/proc/" + child.pid + "/stat", "latin1");
const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
fs.writeFileSync("/var/lib/desolate/host-queue/pace-test", "[]");
setTimeout(() => {
  const message = "desolate push approval v2\\nrepo: acme/widgets\\nbranch: at-once\\ncommit: ${"1".repeat(40)}\\nonto: none\\nnonce: ${nonce}\\n";
  const file = "/var/lib/desolate/approvals/${nonce}.json";
  fs.writeFileSync(file + ".tmp", JSON.stringify({ message, summary: "a test", at: new Date().toISOString(), pid: child.pid, start }));
  fs.renameSync(file + ".tmp", file);
  console.log(Date.now() + " " + child.pid);
}, 300);`,
    ]);
    assert.equal(made.code, 0, made.stderr);
    const [written, pid] = made.stdout.trim().split(" ").map(Number) as [number, number];
    try {
      for (let i = 0; i < 40 && !heard.some((h) => h.event.branch === "at-once"); i++)
        await sleep(250);
      const seen = heard.find(
        (h) => h.event.type === "approval-waiting" && h.event.branch === "at-once",
      );
      assert.ok(seen, `approval-waiting heard: ${JSON.stringify(heard.map((h) => h.event.type))}`);
      console.log(
        `# a push waiting for approval in the events ${seen!.at - written} ms after it was written`,
      );
      assert.ok(seen!.at - written <= 600, `at once: ${seen!.at - written} ms`);
    } finally {
      stack.inRoot([
        "bash",
        "-c",
        `kill ${pid}; rm -f /var/lib/desolate/approvals/${nonce}.json /var/lib/desolate/host-queue/pace-test`,
      ]);
    }
  });

  it("the terminal answers nothing to another origin, or without its cookie", async () => {
    const port = Number(stack.env.DESOLATE_EDITOR_PORT);
    const stranger = client("desolate-git.localhost", port);
    const none = await stranger.post("/session", {});
    assert.equal(none.status, 401, `no cookie: ${none.body}`);
    const other = client("dev-w1-abc123.localhost", port);
    assert.notEqual((await other.post("/session", {})).status, 200, "another name");
  });

  it("the dashboard's Open in git, a link from another site, opens the terminal in a real browser", async () => {
    // What the dashboard's button does: a page on another site sends the browser to the git
    // page, with no token (the root, which serves the dashboard, does not hold it). It was
    // refused as "a request another site started"; once let in, a browser without the page's
    // cookie showed a cursor and nothing else (dogfooding, 2026-11-17). A data: URL is
    // another site to every other.
    const chrome = findChrome();
    assert.ok(chrome, "this check needs Chrome or Chromium");
    const port = Number(stack.env.DESOLATE_EDITOR_PORT);
    const link = `http://desolate-git.localhost:${port}/?repo=acme/widgets`;
    const fromElsewhere = `data:text/html,<script>location.href=${encodeURIComponent(JSON.stringify(link))}</script>`;
    const shown = /desolate ui --open|desolate's git VM|refused/;
    // A browser that never opened `desolate git`'s address: told, in the terminal, what to run.
    const stranger = await openBrowser(
      chrome,
      fs.mkdtempSync(path.join(stack.work, "chrome-git-new-")),
    );
    after(() => stranger.close());
    const told = await stranger.load(fromElsewhere, { until: shown, ms: 60_000 });
    assert.doesNotMatch(told.stdout, /refused/, told.stdout.slice(0, 300));
    assert.match(told.stdout, /desolate ui --open/, told.stdout.slice(-600));
    // The person's browser, which opened that address once: a shell opens. Then the button,
    // in the same browser, after that tab went: the shell it left is still open, and offered.
    const person = await openBrowser(chrome, fs.mkdtempSync(path.join(stack.work, "chrome-git-")));
    after(() => person.close());
    const address = /(http:\S+)/.exec(stack.desolate("git", "acme/widgets").stdout)![1]!;
    // (A shell an earlier test left open is offered back instead of a new one's greeting:
    // waiting for the greeting alone spent the whole minute every run.)
    const first = await person.load(address, {
      until: /desolate's git VM|Back to shell \d+/,
      ms: 60_000,
    });
    assert.match(first.stdout, /desolate's git VM|Back to shell \d+/, first.stdout.slice(-600));
    const opened = await person.load(fromElsewhere, {
      until: /Back to shell \d+|desolate's git VM|desolate ui --open|refused/,
      ms: 60_000,
    });
    assert.match(
      opened.stdout,
      /Back to shell \d+ \(left [^)]*\)<\/button>[\s\S]*New shell/,
      opened.stdout.slice(-600),
    );
  });

  it("a link in the out-box is not followed: the host neither reads, moves nor writes what it names", async () => {
    // A file of the person's on the Mac, and a request whose bundle is a link to it. The
    // request is written whole, by a rename, as the git VM's own are: a plain `>` was read
    // half written, and answered "not JSON".
    const canary = path.join(stack.work, "canary.txt");
    fs.writeFileSync(canary, "the person's file\n");
    const id = "aaaaaaaaaaaaaaaa";
    const request = JSON.stringify({
      repo: "acme/widgets",
      branch: "linked",
      commit: "b".repeat(40),
      forced: false,
      lfs: ["c".repeat(64)],
    });
    const planted = stack.inVm(gitVm(), [
      "bash",
      "-c",
      `cd /desolate/out && ln -s ${canary} ${id}.bundle && ln -s ${canary} ${id}.${"c".repeat(64)}.lfs && printf '%s' '${request}' > ${id}.json.part && mv ${id}.json.part ${id}.json && ln -s ${canary} /desolate/answers/${id}.json 2>/dev/null; echo planted`,
    ]);
    assert.match(planted.stdout, /planted/);
    let answer = "";
    for (let i = 0; i < 40 && !answer; i++) {
      answer = stack.inVm(gitVm(), [
        "bash",
        "-c",
        `cat /desolate/answers/${id}.json 2>/dev/null; true`,
      ]).stdout;
      if (!answer) await sleep(250);
    }
    assert.match(answer, /not a plain file/, "refused, and said so where the git VM reads it");
    assert.equal(
      fs.readFileSync(canary, "utf8"),
      "the person's file\n",
      "the file the links named is as it was, and where it was",
    );
    assert.ok(
      !fs.lstatSync(path.join(stack.home, "git-answers", `${id}.json`)).isSymbolicLink(),
      "the answers are the host's: the git VM could not leave a link there",
    );
  });

  it("a push the forge would refuse is refused in the git VM at once, with the bound and the size, and leaves nothing", () => {
    // An LFS object over the forge's largest (sparse: nothing that size is written), named by
    // a pointer in a commit. The old helper read it whole to hash it, and the host refused it
    // as "not a plain file" after the bundle was made and copied.
    const oid = "e".repeat(64);
    const started = Date.now();
    const ran = stack.inVm(gitVm(), [
      "bash",
      "-c",
      `cd /git/acme/widgets && git switch -q -c too-big origin/main && printf 'version https://git-lfs.github.com/spec/v1\\noid sha256:${oid}\\nsize 5368709121\\n' > huge.bin && git add huge.bin && git -c user.name=p -c user.email=p@example.invalid commit -qm huge && mkdir -p .git/lfs/objects/ee/ee && truncate -s 5368709121 .git/lfs/objects/ee/ee/${oid} && git push origin HEAD:refs/heads/too-big 2>&1; echo "left: $(ls /desolate/out | wc -l)"; rm -f .git/lfs/objects/ee/ee/${oid}; git switch -q main; git branch -q -D too-big`,
    ]);
    assert.match(
      ran.stdout,
      /the LFS object eeeeeeeeeeee is 5368709121 bytes, over the 5368709120 the forge stores/,
      ran.stdout + ran.stderr,
    );
    assert.match(ran.stdout, /left: 0$/m, "nothing was bundled or copied into the out-box");
    assert.ok(Date.now() - started < 60_000, "refused at once, not after a wait");
    assert.equal(forgeRefs("acme/widgets")["too-big"], undefined);
  });

  it("a push of 1,500 LFS objects from the git VM reaches the approval page and the remote", async () => {
    // The control is the old host: its 64 KiB bound on the request was met at about 970
    // objects, and it removed such a request unanswered, so git push waited 20 minutes.
    const port = Number(stack.env.DESOLATE_EDITOR_PORT);
    const started = stack.inVm(gitVm(), [
      "bash",
      "-c",
      "cd /git/acme/widgets && git switch -q -c many-lfs origin/main && git lfs track '*.bin' >/dev/null && mkdir many && for i in $(seq 1500); do echo \"object $i\" > many/$i.bin; done && git add .gitattributes many && git -c user.name=p -c user.email=p@example.invalid commit -qm 'many LFS objects' && git rev-parse HEAD && (setsid nohup git push origin HEAD:refs/heads/many-lfs > /tmp/many-lfs.log 2>&1 &)",
    ]);
    assert.equal(started.code, 0, started.stdout + started.stderr);
    const commit = started.stdout.trim().split("\n").pop()!;
    const approvals = client("desolate-approve.localhost", port);
    await approvals.login(
      /approvals {4}(http:\S+)/.exec(stack.desolate("approve", "--web").stdout)![1]!,
    );
    type Waiting = {
      nonce: string;
      token: string;
      branch: string;
      // (The page's answer since limits 02: where the reviewer is with it, and a token over
      // the very account shown, which an approval names.)
      review: { working?: unknown; error?: string; account?: unknown };
      shown?: string;
    };
    let push: Waiting | undefined;
    for (let i = 0; i < 480 && !push; i++) {
      push = (
        JSON.parse((await approvals.get("/pending")).body) as { pending: Waiting[] }
      ).pending.find((p) => p.branch === "many-lfs" && !p.review.working);
      if (!push) await sleep(250);
    }
    const log = () => stack.inVm(gitVm(), ["cat", "/tmp/many-lfs.log"]).stdout;
    assert.ok(push, `the push waits on the approval page: ${log()}`);
    assert.ok(push!.review.account, JSON.stringify(push!.review).slice(0, 800));
    const approved = await approvals.post("/approve", {
      nonce: push!.nonce,
      token: push!.token,
      commit,
      shown: push!.shown,
    });
    assert.equal(approved.status, 200, approved.body);
    let said = "";
    for (let i = 0; i < 720 && !/\[new branch\]/.test(said); i++) {
      said = log();
      if (!/\[new branch\]/.test(said)) await sleep(250);
    }
    assert.match(said, /\* \[new branch\]\s+HEAD -> many-lfs/, said);
    assert.equal(forgeRefs("acme/widgets")["many-lfs"], commit, "the remote has that commit");
    const first = stack
      .inVm(gitVm(), ["bash", "-c", "printf 'object 1\\n' | sha256sum | cut -d' ' -f1"])
      .stdout.trim();
    assert.doesNotThrow(() => stack.forge("lfs-has", "acme/widgets", first), "and its LFS objects");
    stack.inVm(gitVm(), ["bash", "-c", "cd /git/acme/widgets && git switch -q main"]);
  });

  it("a new branch at a commit the remote has already (main's, which two of its refs name) is described, not left blank", async () => {
    // Found recording the demo: the reviewer was sent origin/HEAD and origin/main at one
    // commit, and refused the whole bundle; the page could not say what the push was.
    const port = Number(stack.env.DESOLATE_EDITOR_PORT);
    stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git/acme/widgets && (timeout 150 git push origin origin/main:refs/heads/same-as-main >/tmp/same.log 2>&1 &)",
    ]);
    const approvals = client("desolate-approve.localhost", port);
    await approvals.login(
      /approvals {4}(http:\S+)/.exec(stack.desolate("approve", "--web").stdout)![1]!,
    );
    type Waiting = {
      nonce: string;
      token: string;
      branch: string;
      commit: string;
      review: { working?: unknown; error?: string; account?: { commits: { items: unknown[] } } };
    };
    let push: Waiting | undefined;
    for (let i = 0; i < 120 && !push; i++) {
      push = (
        JSON.parse((await approvals.get("/pending")).body) as { pending: Waiting[] }
      ).pending.find((p) => p.branch === "same-as-main" && !p.review.working);
      if (!push) await sleep(250);
    }
    assert.ok(push, "the push waits on the approval page");
    assert.ok(push!.review.account, JSON.stringify(push!.review));
    assert.deepEqual(push!.review.account!.commits.items, [], "no commit the remote does not have");
    assert.equal(
      (
        await approvals.post("/refuse", {
          nonce: push!.nonce,
          token: push!.token,
          commit: push!.commit,
        })
      ).status,
      200,
    );
  });

  it("every branch a workspace makes reaches the git VM unoffered; a branch from there is delivered to a domain; desolate fetch refreshes", async () => {
    // (A domain with its repository in one command, and a workspace on a branch of its own.)
    assert.equal(stack.quiet("domain", "create", "dev", "--repo", "acme/widgets").code, 0);
    const up = stack.quiet("up", "dev", "--name", "w1", "--branch", "task/one");
    assert.equal(up.code, 0, up.stderr);
    assert.match(
      stack.desolate("list", "dev").stdout,
      /dev\/w1 {2}running.*acme\/widgets@task\/one/,
      "the checkout is on the branch --branch named",
    );
    const ws = (script: string) =>
      stack.desolate("exec", "dev/w1", "--checkout", "acme/widgets", "--", "bash", "-lc", script);
    // An agent's branch, never offered: the root imports it as the workspace writes it out.
    const made = ws(
      "git switch -q -c wip/unoffered && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m 'work in progress' && git rev-parse HEAD",
    );
    assert.equal(made.code, 0, made.stderr);
    const wip = made.stdout.trim();
    // (A new remote for the new domain: desolate git sets the clone up again.)
    assert.equal(stack.desolate("git", "acme/widgets").code, 0);
    let seen = "";
    for (let i = 0; i < 60 && !seen.includes(wip); i++) {
      seen = stack.inVm(gitVm(), [
        "bash",
        "-lc",
        "cd /git/acme/widgets && git fetch -q dev 2>&1; git rev-parse dev/wip/unoffered 2>/dev/null; true",
      ]).stdout;
      if (!seen.includes(wip)) await sleep(500);
    }
    assert.match(
      seen,
      new RegExp(wip),
      "the unoffered branch is the git VM's to read, as dev/wip/unoffered",
    );
    const branches = stack.desolate("branches", "dev");
    assert.match(
      branches.stdout,
      /dev {2}acme\/widgets {2}wip\/unoffered {2}[0-9a-f]{12} {2}checked out in w1/,
    );
    // A branch from the git VM, delivered: no approval, and the workspace has it as root/<branch>.
    const sent = stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git/acme/widgets && git switch -q -c review/notes origin/main && echo notes > NOTES.md && git add NOTES.md && git -c user.name=r -c user.email=r@r commit -qm 'Review notes' && git push dev review/notes 2>&1 && git rev-parse HEAD; git switch -q main",
    ]);
    assert.match(sent.stdout, /delivered to dev/, sent.stdout + sent.stderr);
    const notes = sent.stdout.trim().split("\n").pop()!;
    let there = "";
    for (let i = 0; i < 40 && !there.includes(notes); i++) {
      there = ws("git rev-parse root/review/notes 2>/dev/null; true").stdout;
      if (!there.includes(notes)) await sleep(500);
    }
    assert.match(there, new RegExp(notes), "the workspace sees the delivery as root/review/notes");
    assert.equal(
      forgeRefs("acme/widgets")["refs/heads/review/notes"],
      undefined,
      "a delivery goes nowhere near the remote",
    );
    // A delivery to a domain without the repository is refused by the root.
    assert.equal(stack.quiet("domain", "create", "empty").code, 0);
    const refused = stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git/acme/widgets && git push desolate-out::acme/widgets@empty review/notes 2>&1; true",
    ]);
    assert.match(refused.stdout, /not in the domain 'empty'/);
    // desolate fetch: the root refreshes the mirror, and every remote is fetched: of this
    // clone and of every other clone of its domains, said by name (dogfooding, 2026-11-22: the
    // other clone's main was two merges old). A clone of no domain of its is not fetched.
    for (const repo of ["acme/gadgets", "acme/loner"]) {
      stack.seed(repo, (dir) => {
        fs.writeFileSync(path.join(dir, "README.md"), `# ${repo}\n`);
        git(dir, "add", "-A");
        git(dir, "commit", "--quiet", "-m", "seed");
      });
      assert.equal(stack.quiet("clone", repo, "--no-domain").code, 0);
    }
    assert.equal(
      stack.quiet("domain", "create", "pair", "--repo", "acme/widgets", "--repo", "acme/gadgets")
        .code,
      0,
    );
    for (const repo of ["acme/widgets", "acme/gadgets", "acme/loner"])
      assert.equal(stack.desolate("git", repo).code, 0);
    const fetched = stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git/acme/widgets && desolate fetch 2>&1; echo EXIT=$?",
    ]);
    assert.match(
      fetched.stdout,
      /the root is refreshing acme\/widgets from its remote[\s\S]*Fetching origin[\s\S]*Fetching dev[\s\S]*the root is refreshing acme\/gadgets from its remote[\s\S]*Fetching pair[\s\S]*desolate: fetched 2 of 2: acme\/widgets, acme\/gadgets \(the clones of its domains; in \/git, desolate fetch fetches every clone\)\nEXIT=0/,
      fetched.stdout,
    );
    assert.doesNotMatch(fetched.stdout, /loner/);
    const everyOne = stack.inVm(gitVm(), [
      "bash",
      "-lc",
      "cd /git && desolate fetch 2>&1; echo EXIT=$?",
    ]);
    assert.match(
      everyOne.stdout,
      /desolate: fetched 3 of 3: [\s\S]*acme\/loner[\s\S]*\nEXIT=0/,
      everyOne.stdout,
    );
  });

  it("Open in git from a review: your clone, on the domain's branch, ahead of the remote's by what a push would send", async () => {
    // What the review's button does (dogfooding, 2026-11-18: the git VM said "up to date with
    // origin/main" where the workspace was two commits ahead). Two commits on from-git, a
    // branch the remote has (the push above), in the workspace.
    const ws = (script: string) =>
      stack.desolate("exec", "dev/w1", "--checkout", "acme/widgets", "--", "bash", "-lc", script);
    const made = ws(
      "git fetch -q origin && git switch -q -c from-git origin/from-git && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m one && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m two && git rev-parse HEAD",
    );
    assert.equal(made.code, 0, made.stderr);
    const head = made.stdout.trim();
    let seen = "";
    for (let i = 0; i < 60 && !seen.includes(head); i++) {
      seen = stack.inVm(gitVm(), [
        "bash",
        "-lc",
        "cd /git/acme/widgets && git fetch -q dev 2>&1; git rev-parse dev/from-git 2>/dev/null; true",
      ]).stdout;
      if (!seen.includes(head)) await sleep(500);
    }
    assert.match(seen, new RegExp(head), "the root has the workspace's from-git");
    const port = Number(stack.env.DESOLATE_EDITOR_PORT);
    const terminal = client("desolate-git.localhost", port);
    await terminal.login(/(http:\S+)/.exec(stack.desolate("git", "acme/widgets").stdout)![1]!);
    const first = async (body: Record<string, string>) => {
      const opened = await terminal.post("/session", body);
      assert.equal(opened.status, 200, opened.body);
      const { id, token } = JSON.parse(opened.body) as { id: string; token: string };
      const stream = await terminal.get(`/session/${id}/stream?token=${token}`, 1500);
      // (Done with it, as a person is: a shell whose tab closes stays open, for the tab to
      // come back to.)
      await terminal.post(`/session/${id}/input`, {
        token,
        data: Buffer.from("exit\n").toString("base64"),
      });
      return stream.body
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => Buffer.from(line.slice(6), "base64").toString())
        .join("")
        .replace(/\r/g, "");
    };
    const opened = await first({ repo: "acme/widgets", domain: "dev", branch: "from-git" });
    assert.match(opened, /desolate: made from-git at dev\/from-git/, opened);
    assert.match(
      opened,
      /On branch from-git\nYour branch is ahead of 'origin\/from-git' by 2 commits\./,
    );
    assert.equal(
      stack
        .inVm(gitVm(), ["git", "-C", "/git/acme/widgets", "rev-parse", "from-git"])
        .stdout.trim(),
      head,
    );
    // Again: already there, and said so.
    assert.match(
      await first({ repo: "acme/widgets", domain: "dev", branch: "from-git" }),
      /desolate: from-git is at dev\/from-git/,
    );
    // CONTROL: with no branch named, the clone as it was, and nothing said first.
    assert.doesNotMatch(await first({ repo: "acme/widgets" }), /desolate: /);
    // And a name that is not a domain's or a branch's is not passed on.
    assert.doesNotMatch(
      await first({ repo: "acme/widgets", domain: "--all", branch: "from-git" }),
      /desolate: /,
    );
  });

  it("a shell survives its tab closing: the page is offered it back, as it was", async () => {
    const terminal = client("desolate-git.localhost", Number(stack.env.DESOLATE_EDITOR_PORT));
    await terminal.login(/(http:\S+)/.exec(stack.desolate("git", "acme/widgets").stdout)![1]!);
    const opened = await terminal.post("/session", { repo: "acme/widgets" });
    assert.equal(opened.status, 200, opened.body);
    const { id, token } = JSON.parse(opened.body) as { id: string; token: string };
    const type = (text: string) =>
      terminal.post(`/session/${id}/input`, { token, data: Buffer.from(text).toString("base64") });
    const read = async (ms: number) =>
      (await terminal.get(`/session/${id}/stream?token=${token}`, ms)).body
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => Buffer.from(line.slice(6), "base64").toString())
        .join("");
    assert.equal((await type("KEPT=$((6*7)); cd /git/acme/widgets/.git\n")).status, 200);
    await read(1500);
    // The tab has closed. (The host ended such a shell 30 s after, looking every 5 s; there
    // is no such timer now, release/host/git-web.ts, so nothing is waited out here.)
    const listed = await terminal.get("/sessions");
    assert.equal(listed.status, 200, listed.body);
    const left = (JSON.parse(listed.body) as { left: { id: string; token: string }[] }).left;
    assert.ok(
      left.some((s) => s.id === id && s.token === token),
      `the page is offered it back: ${listed.body}`,
    );
    assert.equal((await type('echo "kept-$KEPT in $PWD"\n')).status, 200, "it still takes input");
    let said = "";
    for (let i = 0; i < 20 && !/kept-42 in \/git\/acme\/widgets\/\.git/.test(said); i++)
      said = await read(700);
    assert.match(said, /kept-42 in \/git\/acme\/widgets\/\.git/, said.slice(-800));
    await type("exit\n");
  });

  it("a reload of Open in git's address goes back to the tab's own shell, and shells left are told apart", async () => {
    // (Dogfooding, 2026-11-22: a reload asked to check out again and left a second shell, and
    // the bare page then offered two "Back to the shell in" one folder.)
    const chrome = findChrome();
    assert.ok(chrome, "this check needs Chrome or Chromium");
    const browser = await openBrowser(
      chrome,
      fs.mkdtempSync(path.join(stack.work, "chrome-git-reload-")),
    );
    after(() => browser.close());
    const address = /(http:\S+)/.exec(stack.desolate("git", "acme/widgets").stdout)![1]!;
    const tab = await browser.tab(`${address}&domain=dev&branch=from-git`);
    await tab.click("button", "Check out from-git from dev");
    const mine = await tab.until<string>(
      `document.body.innerText.includes("from-git is at dev/from-git") && JSON.parse(sessionStorage.getItem("desolate-git-shell") || "{}").id`,
      "the checkout, in a shell",
      60_000,
    );
    const left = `fetch("/sessions", { credentials: "same-origin", headers: window.desolateKey.headers }).then((r) => r.json()).then((b) => b.left)`;
    await tab.reload();
    await tab.until(
      `document.body.innerText.includes("from-git is at dev/from-git") && document.getElementById("status").textContent === ""`,
      "the same shell, as it was",
    );
    assert.equal(
      await tab.evaluate(
        `[...document.querySelectorAll("button")].some((b) => b.innerText.includes("Check out"))`,
      ),
      false,
      "nothing asked again",
    );
    assert.equal(
      await tab.evaluate<string>(`JSON.parse(sessionStorage.getItem("desolate-git-shell")).id`),
      mine,
    );
    assert.equal(
      (await tab.evaluate<{ id: string }[]>(left)).some((s) => s.id === mine),
      false,
      "the tab reads it again: no shell of its was left behind for another",
    );
    // CONTROL: another tab, which has no shell of its own: offered the one left, by a number
    // and what it shows last (its prompt: where it is now). Both are waited for: the button is
    // in the page at once, but xterm.js draws the line on a later frame, and a look between
    // the two read no line.
    await tab.close();
    const other = await browser.tab(address.replace(/tkn=[0-9a-f]+&/, ""));
    await other.until(
      `/Back to shell \\d+ \\(left just now\\)/.test(document.body.innerText) && /\\d+\\. opened in \\/git\\/acme\\/widgets, left just now; it shows: \\S*\\/git\\/acme\\/widgets\\$/.test(document.body.innerText)`,
      "the shell left, offered back: its button, and its line in the terminal",
    );
    const ours = (await other.evaluate<{ id: string; last: string }[]>(left)).find(
      (s) => s.id === mine,
    );
    assert.match(ours?.last ?? "", /\/git\/acme\/widgets\$$/);
    await other.close();
  });

  it("the git terminal draws text readable on its background whatever colour it is printed in, black on black too (control: the default colour)", async () => {
    // A line of a diff printed in its background's colour is hidden from the person reading
    // it (a reviewer's, 38;5;16 on this black). xterm.js's minimumContrastRatio (git.js)
    // acts only as it draws, so it is measured here, as the browser draws it.
    const chrome = findChrome();
    assert.ok(chrome, "this check needs Chrome or Chromium");
    const browser = await openBrowser(
      chrome,
      fs.mkdtempSync(path.join(stack.work, "chrome-git-contrast-")),
    );
    after(() => browser.close());
    const address = /(http:\S+)/.exec(stack.desolate("git", "acme/widgets").stdout)![1]!;
    const tab = await browser.tab(address);
    // Shells earlier tests left open are offered first: this one opens its own.
    const status = `document.getElementById("status").textContent`;
    const shown = await tab.until<string>(
      `${status} === "waiting for you" ? "offered" : ${status} === "" && sessionStorage.getItem("desolate-git-shell") ? "attached" : ""`,
      "a shell, or the shells left offered back",
      60_000,
    );
    if (shown === "offered") {
      await tab.click("button", "New shell");
      await tab.until(
        `${status} === "" && sessionStorage.getItem("desolate-git-shell")`,
        "a new shell",
        60_000,
      );
    }
    // Each marker is one run of one colour, on a line of its own, so one span holds it whole
    // (the DOM renderer starts a span where a cell's attributes change). Each is written as
    // two quoted halves: the command line the shell echoes holds INK''…, never the marker.
    const printed: [marker: string, sgr: string][] = [
      ["INKBLACKPALETTE", "\\033[38;5;16m"], // black, from the 256 colours
      ["INKBLACKRGB", "\\033[38;2;0;0;0m"], // black, as truecolour
      ["INKBLACKANSI", "\\033[30m"], // ANSI black
      ["INKWHITEONWHITE", "\\033[48;5;15m\\033[38;5;15m"], // its background set too
      ["INKPLAIN", ""], // the control: the default colour
    ];
    const line = printed.map(([m, sgr]) => `${sgr}${m.slice(0, 3)}''${m.slice(3)}\\033[m\\n`);
    await tab.evaluate(`document.querySelector(".xterm-helper-textarea").focus()`);
    await tab.type(`printf '${line.join("")}'`);
    await tab.key("Enter");
    const markers = JSON.stringify(printed.map(([m]) => m));
    await tab.until(
      `${markers}.every((m) => document.querySelector(".xterm-rows").textContent.includes(m))`,
      "every marker in the terminal's rows",
    );
    // Each marker's colour, and what is behind it: its own background where it has one, else
    // the terminal's, which xterm.js paints on .xterm-viewport (the rows lie over it).
    const drawn = await tab.evaluate<
      Record<string, { color: string; background: string }>
    >(`(() => {
      const terminal = getComputedStyle(document.querySelector(".xterm-viewport")).backgroundColor;
      const walk = document.createTreeWalker(document.querySelector(".xterm-rows"), NodeFilter.SHOW_TEXT);
      const found = {};
      for (let n = walk.nextNode(); n; n = walk.nextNode())
        for (const m of ${markers})
          if (n.data.includes(m)) {
            const style = getComputedStyle(n.parentElement);
            const own = style.backgroundColor;
            found[m] = { color: style.color, background: own === "rgba(0, 0, 0, 0)" ? terminal : own };
          }
      return found;
    })()`);
    const ratios = Object.fromEntries(
      printed.map(([m]) => {
        assert.ok(drawn[m], `${m} is in a span of the terminal's rows: ${JSON.stringify(drawn)}`);
        return [m, contrast(drawn[m]!.color, drawn[m]!.background)];
      }),
    );
    // 4.5:1 is what git.js asks for; 4.4 leaves room for the rounding of a colour to whole
    // bytes. Without minimumContrastRatio, the black-on-black marker measures 1: reasoned, not
    // run, from the colours: git.js sets no theme, so the background is xterm.js's default
    // #000000, and the palette's 16 is #000000 too (truecolour black the same; ANSI black,
    // #2e3436, about 1.7; white on white, the palette's 15 on itself, 1).
    for (const [m, sgr] of printed.slice(0, -1))
      assert.ok(
        ratios[m]! >= 4.4,
        `${m} (printed after ${sgr}) is drawn ${drawn[m]!.color} on ${drawn[m]!.background}: ${ratios[m]!.toFixed(2)}:1`,
      );
    // CONTROL: the default colour, white on black, is far above it: the measure reads the
    // colours drawn, not 4.5 whatever they are.
    assert.ok(
      ratios.INKPLAIN! >= 15,
      `INKPLAIN is drawn ${drawn.INKPLAIN!.color} on ${drawn.INKPLAIN!.background}: ${ratios.INKPLAIN!.toFixed(2)}:1`,
    );
    await tab.type("exit");
    await tab.key("Enter");
  });

  it("an offered branch's new LFS file checks out in the git VM, from the root's store, whole", async () => {
    // (git-lfs's own file transfer runs git inside the bare mirror, which the git VM's
    // safe.bareRepository refuses: no LFS file was ever checked out there. desolate's agent,
    // git/lfs-file.ts, reads the mirror's store and the root clone's.)
    const ws = (script: string) =>
      stack.desolate("exec", "dev/w1", "--checkout", "acme/widgets", "--", "bash", "-lc", script);
    const made = ws(
      "git switch -q -c lfs/art && git lfs track '*.bin' >/dev/null && head -c 40000 /dev/urandom > art.bin && git add .gitattributes art.bin && git -c user.name=a -c user.email=a@a commit -qm art && sha256sum art.bin | cut -d' ' -f1 && desolate offer >/dev/null && echo OFFERED",
    );
    assert.match(made.stdout, /OFFERED/, made.stdout + made.stderr);
    const oid = made.stdout.trim().split("\n")[0]!;
    assert.equal(stack.desolate("git", "acme/widgets").code, 0);
    let got = "";
    for (let i = 0; i < 40 && !got.includes(oid); i++) {
      got = stack.inVm(gitVm(), [
        "bash",
        "-lc",
        "cd /git/acme/widgets && git fetch -q dev 2>&1; git switch -q -c look dev/lfs/art 2>&1 && sha256sum art.bin; git switch -q main 2>/dev/null; git branch -q -D look 2>/dev/null; true",
      ]).stdout;
      if (!got.includes(oid)) await sleep(500);
    }
    assert.match(
      got,
      new RegExp(`^${oid}  art\\.bin$`, "m"),
      `the file itself, not its pointer: ${got}`,
    );
  });

  it("a review against the domain's own main still warns about, and counts, everything a push would send", async () => {
    // (The domain's main is the agent's to write: a workflow hidden there, then a harmless
    // branch on top, reviewed --against domain. Found by the audit of #92.)
    const ws = (script: string) =>
      stack.desolate("exec", "dev/w1", "--checkout", "acme/widgets", "--", "bash", "-lc", script);
    const made = ws(
      "git switch -q -c hide origin/main && mkdir -p .github/workflows && echo 'on: push' > .github/workflows/x.yml && git add -A && git -c user.name=a -c user.email=a@a commit -qm ci && git update-ref refs/heads/main HEAD && git switch -q -c harmless && echo hi > hi.txt && git add hi.txt && git -c user.name=a -c user.email=a@a commit -qm hi && echo MADE",
    );
    assert.match(made.stdout, /MADE/, made.stdout + made.stderr);
    let out = "";
    // (Until the root has the branch with its commit: it can see `harmless` made and not yet
    // committed on, the same commit as main, and say 0. Seen once in 163.)
    for (let i = 0; i < 40 && !/beyond dev's main: 1 commit/.test(out); i++) {
      const asked = stack.desolate(
        "review",
        "dev",
        "acme/widgets",
        "harmless",
        "--against",
        "domain",
      );
      out = asked.stdout || asked.stderr;
      if (!/beyond dev's main: 1 commit/.test(out)) await sleep(500);
    }
    assert.match(out, /beyond dev's main: 1 commit\(s\)/, out);
    assert.match(out, /A push would send 2 commit\(s\) \(against origin\)/, out);
    assert.match(out, /WARNING: changes \.github\//, "the hidden workflow is warned about");
  });
});
