// T2 (fake backend). `desolate agent`: an agent kept running in a workspace without tmux,
// attachable from the person's own terminal (workspace/agent-holder.py, host/agent.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { bootstrap, git, newStack, REPO_ROOT } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

let stack: Stack;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("T2 desolate agent: kept running, attached to, stopped", () => {
  before(() => {
    stack = newStack("agent");
    stack.seed("acme/widgets", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# widgets\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    assert.equal(bootstrap(stack).code, 0);
    assert.equal(stack.quiet("clone", "acme/widgets", "--no-domain").code, 0);
    assert.equal(stack.quiet("domain", "create", "dev", "--repo", "acme/widgets").code, 0);
    const up = stack.quiet("up", "dev", "--name", "w1", "--branch", "task/one");
    assert.equal(up.code, 0, up.stderr);
  });
  after(() => stack.destroy());

  it("an agent runs in the workspace's checkout, is listed, keeps a log, takes input, and stops", async () => {
    const started = stack.desolate(
      "agent",
      "start",
      "dev/w1",
      "--name",
      "echo",
      "--",
      "bash",
      "-c",
      'echo "in $(pwd)"; while read -r line; do echo "you said: $line"; done',
    );
    assert.equal(started.code, 0, started.stderr);
    assert.match(started.stdout, /agent echo is running in dev\/w1 \(acme\/widgets\)/);
    let listed = "";
    for (let i = 0; i < 20 && !/echo {2}running/.test(listed); i++) {
      listed = stack.desolate("agent", "list", "dev").stdout;
      if (!/echo {2}running/.test(listed)) await sleep(250);
    }
    assert.match(listed, /dev\/w1 {2}echo {2}running/);
    assert.equal(
      stack.desolate("agent", "start", "dev/w1", "--name", "echo", "--", "true").code,
      1,
      "one agent of a name at a time",
    );
    // What the person types in an attach reaches it (the holder's own protocol, as host/agent.ts speaks it).
    const typed = Buffer.from("hello agent\r").toString("base64");
    stack.desolate(
      "exec",
      "dev/w1",
      "--vm",
      "--",
      "bash",
      "-c",
      `printf 'i %s\\n' ${typed} | timeout 3 python3 -I /desolate/release/workspace/agent-holder.py attach echo >/dev/null; true`,
    );
    let log = "";
    for (let i = 0; i < 20 && !/you said: hello agent/.test(log); i++) {
      log = stack.desolate("agent", "log", "dev/w1", "--name", "echo").stdout;
      if (!/you said: hello agent/.test(log)) await sleep(250);
    }
    assert.match(
      log,
      /in \/workspaces\/acme\/widgets\/\.worktrees\/task-one/,
      "in the workspace's checkout",
    );
    assert.match(log, /you said: hello agent/);
    assert.equal(stack.desolate("agent", "stop", "dev/w1", "--name", "echo").code, 0);
    for (let i = 0; i < 40 && !/echo {2}exited/.test(listed); i++) {
      listed = stack.desolate("agent", "list", "dev/w1").stdout;
      if (!/echo {2}exited/.test(listed)) await sleep(250);
    }
    assert.match(
      listed,
      /echo {2}exited/,
      "stopped as a person would: interrupted, through its own terminal",
    );
    assert.equal(
      stack.desolate("agent", "start", "dev/w1", "--name", "../x", "--", "true").code,
      64,
      "a name is a name",
    );
  });

  const holderIn = (...args: string[]) =>
    stack.quiet(
      "exec",
      "dev/w1",
      "--vm",
      "--",
      "python3",
      "-I",
      "/desolate/release/workspace/agent-holder.py",
      ...args,
    );
  const stateIs = async (name: string, state: string) => {
    let listed = "";
    for (let i = 0; i < 80 && !new RegExp(`${name} {2}${state}`).test(listed); i++) {
      listed = stack.quiet("agent", "list", "dev/w1").stdout;
      if (!new RegExp(`${name} {2}${state}`).test(listed)) await sleep(250);
    }
    assert.match(listed, new RegExp(`dev/w1 {2}${name} {2}${state}`), listed);
  };

  it("an agent's log keeps the newest past its most, says so, is read by page or from the start, and outlives the agent", async () => {
    // A most of 1 MiB (the setting agent.logMiB; its default is a twentieth of the VM's disk).
    stack.env.DESOLATE_AGENT_LOG_MIB = "1";
    const started = stack.desolate(
      "agent",
      "start",
      "dev/w1",
      "--name",
      "loud",
      "--",
      "seq",
      "1",
      "400000",
    );
    delete stack.env.DESOLATE_AGENT_LOG_MIB;
    assert.equal(started.code, 0, started.stderr);
    await stateIs("loud", "exited");
    const all = stack.quiet("agent", "log", "dev/w1", "--name", "loud", "--all");
    assert.equal(all.code, 0, all.stderr);
    const head =
      /^\[desolate: ([\d.]+) MiB of older output was dropped here: the log keeps the newest 1\.0 MiB \(the setting agent\.logMiB\)\]\n(\d+)\n/.exec(
        all.stdout,
      );
    assert.ok(head, all.stdout.slice(0, 300));
    assert.ok(Number(head[2]) > 100000, "the oldest output went, from a whole line on");
    assert.match(
      all.stdout,
      /\n400000\n\n\[desolate: the agent ended, exit 0\]\n$/,
      "the newest is kept",
    );
    // A page from the end, and what comes before it said, on stderr: stdout is the log alone.
    // To a pipe, as text; --raw, as the terminal had it.
    const page = stack.desolate("agent", "log", "dev/w1", "--name", "loud", "--lines", "3");
    assert.equal(page.stdout, "400000\n\n[desolate: the agent ended, exit 0]\n");
    assert.equal(
      stack.desolate("agent", "log", "dev/w1", "--name", "loud", "--lines", "3", "--raw").stdout,
      "400000\r\n\r\n[desolate: the agent ended, exit 0]\r\n",
    );
    assert.match(
      page.stderr,
      /desolate: [\d.]+ (KiB|MiB) of earlier output is not shown \(all of it: desolate agent log dev\/w1 --name loud --all\)/,
    );
    // By time: all of it came in the last hour.
    const since = stack.quiet("agent", "log", "dev/w1", "--name", "loud", "--since", "1h");
    assert.equal(since.stdout, all.stdout);
    assert.equal(
      stack.quiet("agent", "log", "dev/w1", "--name", "loud", "--since", "soon").code,
      64,
    );
    // Ended: nothing holds it any more (no clock keeps it attachable), and it is still read.
    assert.equal(
      stack.quiet("exec", "dev/w1", "--vm", "--", "pgrep", "-f", "agent-holder.py start loud").code,
      1,
      "its holder ended with it (pgrep: nothing matched)",
    );
    const replayed = holderIn("attach", "loud");
    assert.match(replayed.stdout, /^\[desolate: earlier output is not replayed here/);
    assert.match(replayed.stdout, /400000\r\n[\s\S]*\[desolate: this agent is not running\]/);
    // (the control) an agent that printed less than its most: all of it, nothing said dropped.
    const echo = stack.quiet("agent", "log", "dev/w1", "--name", "echo");
    assert.match(echo.stdout, /^in \/workspaces\//);
    assert.doesNotMatch(echo.stdout + echo.stderr, /dropped|not shown/);
  });

  it("a program's colours are taken out of its log to a pipe (--raw keeps them); one whose holder is gone is lost, and how to start it again is said", async () => {
    assert.equal(
      stack.desolate(
        "agent",
        "start",
        "dev/w1",
        "--name",
        "watcher",
        "--",
        "bash",
        "-c",
        "printf '\\033[1;32m✓\\033[0m 3 passed\\n'; sleep 600",
      ).code,
      0,
    );
    await stateIs("watcher", "running");
    let log = "";
    for (let i = 0; i < 20 && !/passed/.test(log); i++) {
      log = stack.desolate("agent", "log", "dev/w1", "--name", "watcher").stdout;
      if (!/passed/.test(log)) await sleep(250);
    }
    assert.equal(log, "✓ 3 passed\n");
    assert.match(
      stack.desolate("agent", "log", "dev/w1", "--name", "watcher", "--raw").stdout,
      /^\u001b\[1;32m✓\u001b\[0m 3 passed\r\n$/,
      "(the control) --raw: as its terminal had it",
    );
    // Its holder gone, as when the workspace's VM stops: lost, not started again by anything.
    stack.quiet(
      "exec",
      "dev/w1",
      "--vm",
      "--",
      "pkill",
      "-9",
      "-f",
      "agent-holder.py start watcher",
    );
    await stateIs("watcher", "lost");
    const again =
      "desolate agent start dev/w1 --name watcher -- bash -c 'printf '\\''\\033[1;32m✓\\033[0m 3 passed\\n'\\''; sleep 600'";
    const listed = stack.quiet("agent", "list", "dev/w1").stdout;
    assert.ok(listed.includes(`    lost: it was running when its workspace's VM stopped`), listed);
    assert.ok(listed.includes(`To start it again: ${again}`), listed);
    assert.match(
      stack.quiet("agent", "list").stdout,
      /that ended in dev\/w1, \d+ of them lost when its VM stopped: desolate agent list dev\/w1 lists them, and how to start them again/,
    );
    const read = stack.desolate("agent", "log", "dev/w1", "--name", "watcher");
    assert.equal(read.stdout, "✓ 3 passed\n", "its log is kept");
    assert.ok(read.stderr.includes(`desolate: watcher is lost: `), read.stderr);
    // The command it gives starts it again, on the same log.
    const words = spawnSync("bash", ["-c", 'eval "set -- $1"; printf "%s\\0" "$@"', "_", again], {
      encoding: "utf8",
    }).stdout.split("\0");
    assert.equal(words.shift(), "desolate");
    assert.equal(stack.desolate(...words.slice(0, -1)).code, 0);
    await stateIs("watcher", "running");
    for (let i = 0; i < 20 && !/passed[\s\S]*passed/.test(log); i++) {
      log = stack.desolate("agent", "log", "dev/w1", "--name", "watcher").stdout;
      if (!/passed[\s\S]*passed/.test(log)) await sleep(250);
    }
    assert.match(log, /^✓ 3 passed\n[\s\S]*✓ 3 passed\n$/);
    assert.equal(stack.desolate("agent", "stop", "dev/w1", "--name", "watcher", "--kill").code, 0);
  });

  it("stop is Ctrl-C, then asks the person before anything is killed; --kill for scripts", async () => {
    const stubborn = (name: string) => {
      const started = stack.desolate(
        "agent",
        "start",
        "dev/w1",
        "--name",
        name,
        "--",
        "bash",
        "-c",
        'trap "echo not yet" INT; echo up; while :; do sleep 0.1; done',
      );
      assert.equal(started.code, 0, started.stderr);
    };
    stubborn("stubborn");
    await stateIs("stubborn", "running");
    // A script: asked, and told it has not ended, and how to end it.
    const asked = stack.desolate("agent", "stop", "dev/w1", "--name", "stubborn");
    assert.equal(asked.code, 0, asked.stderr);
    assert.match(
      asked.stdout,
      /asked agent stubborn in dev\/w1 to stop \(Ctrl-C\); it has not ended yet\. To end it at once: desolate agent stop dev\/w1 --name stubborn --kill/,
    );
    // (That the holder never kills it unasked, past the 3 s at which it once did, is T1's:
    // t1/agent-holder.test.ts.)
    await stateIs("stubborn", "running");
    // A person who says no: nothing is killed.
    const no = stack.person("Kill it now?", "n", "agent", "stop", "dev/w1", "--name", "stubborn");
    assert.equal(no.code, 0, no.stdout);
    assert.match(no.stdout, /waiting for it to end/);
    assert.match(no.stdout, /not killed: it may still be ending/);
    await stateIs("stubborn", "running");
    // A person who says yes.
    const yes = stack.person("Kill it now?", "y", "agent", "stop", "dev/w1", "--name", "stubborn");
    assert.equal(yes.code, 0, yes.stdout);
    assert.match(yes.stdout, /agent stubborn in dev\/w1 has ended \(exit -9\)/);
    await stateIs("stubborn", "exited");
    // A script that wants it gone.
    stubborn("stubborn-2");
    await stateIs("stubborn-2", "running");
    const killed = stack.desolate("agent", "stop", "dev/w1", "--name", "stubborn-2", "--kill");
    assert.equal(killed.code, 0, killed.stderr);
    assert.match(killed.stdout, /agent stubborn-2 in dev\/w1 has ended \(exit -9\)/);
    await stateIs("stubborn-2", "exited");
    // (the control) a program that ends on Ctrl-C ends on a plain stop, killed by nothing.
    assert.equal(
      stack.desolate("agent", "start", "dev/w1", "--name", "meek", "--", "sleep", "600").code,
      0,
    );
    await stateIs("meek", "running");
    assert.equal(stack.desolate("agent", "stop", "dev/w1", "--name", "meek").code, 0);
    await stateIs("meek", "exited");
    assert.doesNotMatch(
      stack.quiet("agent", "list", "dev/w1").stdout,
      /meek {2}exited \(exit -9\)/,
    );
  });

  it("the agent recipe: a sentence becomes a workspace on its own branch, a program at work in it, and an offer", async () => {
    // A recipe is a script of ordinary desolate commands (release/recipes/): run here as a
    // person runs it, with this stack's environment.
    const recipe = (...args: string[]) => {
      const ran = spawnSync(path.join(REPO_ROOT, "release", "recipes", "agent.sh"), args, {
        env: stack.env,
        encoding: "utf8",
      });
      return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
    };
    const agent = ["--", "bash", "/desolate/release/recipes/echo-agent.sh"];
    const started = recipe("dev", "Add a shout() greeting", ...agent);
    assert.equal(started.code, 0, started.stderr);
    assert.match(
      started.stdout,
      /dev\/add-a-shout-greeting: working on it, on task\/add-a-shout-greeting\.\n {2}watch it: {3}desolate agent attach dev\/add-a-shout-greeting/,
    );
    // The stand-in agent writes its task down, commits, offers the branch and goes green.
    let offers: { branch: string; workspace: string }[] = [];
    for (let i = 0; i < 120 && !offers.some((o) => o.branch === "task/add-a-shout-greeting"); i++) {
      offers = JSON.parse(stack.desolate("offers", "dev", "--json").stdout || "[]");
      if (!offers.some((o) => o.branch === "task/add-a-shout-greeting")) await sleep(500);
    }
    assert.ok(
      offers.some(
        (o) => o.branch === "task/add-a-shout-greeting" && o.workspace === "add-a-shout-greeting",
      ),
      JSON.stringify(offers),
    );
    const log = stack.desolate("agent", "log", "dev/add-a-shout-greeting").stdout;
    assert.match(log, /task: Add a shout\(\) greeting/, "the sentence is the agent's task");
    // The same sentence again: a workspace of its own, never the first one's.
    const again = recipe("dev", "Add a shout() greeting", ...agent);
    assert.equal(again.code, 0, again.stderr);
    assert.match(
      again.stdout,
      /dev\/add-a-shout-greeting-2: working on it, on task\/add-a-shout-greeting-2/,
    );
    // Refused before anything is made.
    assert.equal(recipe("dev").code, 64, "a task is a domain, a sentence and a command");
    assert.equal(recipe("dev", "Do it").code, 64, "... and the command");
    assert.notEqual(
      recipe("nowhere", "Do it", ...agent).code,
      0,
      "no such domain: `desolate up` refuses, and the recipe stops there",
    );
    // The old command says where it went.
    const old = stack.desolate("task", "dev", "Do it");
    assert.equal(old.code, 64);
    assert.match(old.stderr, /'desolate task' is a recipe now/);
    for (const name of ["add-a-shout-greeting", "add-a-shout-greeting-2"])
      stack.desolate("agent", "stop", `dev/${name}`);
  });

  it("the Claude recipe: Claude started with the token's name, auto mode and the task, its first run answered, in a workspace with no devcontainer", async () => {
    // These workspaces are their VMs (acme/widgets has no devcontainer.json): no
    // /desolate/bin/node there, only the VM's node, as on a Mac for such a project.
    const recipe = (...args: string[]) => {
      const ran = spawnSync(path.join(REPO_ROOT, "release", "recipes", "claude.sh"), args, {
        env: stack.env,
        encoding: "utf8",
      });
      return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
    };
    // A stand-in for Claude Code: it writes down what it was given, then waits.
    const standIn = `#!/bin/sh
python3 -I -c 'import json, os, sys
with open(os.path.expanduser("~/stand-in.new"), "w") as f: json.dump({"args": sys.argv[1:], "token": os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"),
  "outranking": [k for k in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN") if k in os.environ],
  "dir": os.getcwd()}, f)
os.replace(os.path.expanduser("~/stand-in.new"), os.path.expanduser("~/stand-in.json"))' "$@"
exec sleep 3600
`;
    const VALUE = "sk-ant-oat01-made-up-for-t2";
    const vmOf = (target: string) =>
      (
        JSON.parse(stack.quiet("list", "dev", "--json").stdout) as {
          workspaces: { workspace: string; vm: string }[];
        }[]
      )[0]!.workspaces.find((w) => `dev/${w.workspace}` === target)!.vm;
    const claudeIn = async (target: string) => {
      let agents: { name: string; state: string }[] = [];
      for (let i = 0; i < 40 && !agents.some((a) => a.name === "claude"); i++) {
        agents = JSON.parse(stack.quiet("agent", "list", target, "--json").stdout || "[]");
        if (!agents.some((a) => a.name === "claude")) await sleep(250);
      }
      let given = "";
      for (let i = 0; i < 40 && !given; i++) {
        given = stack.quiet("exec", target, "--", "sh", "-c", "cat ~/stand-in.json").stdout;
        if (!given) await sleep(250);
      }
      assert.ok(given, `${target}: the stand-in never ran`);
      const config = JSON.parse(
        stack.quiet("exec", target, "--", "sh", "-c", "cat ~/.claude.json").stdout,
      ) as {
        hasCompletedOnboarding?: boolean;
        projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
      };
      return {
        given: JSON.parse(given) as {
          args: string[];
          token: string;
          outranking: string[];
          dir: string;
        },
        state: agents.find((a) => a.name === "claude")?.state,
        config,
      };
    };
    const orders =
      "First read /desolate/release/AGENTS.md: this is a desolate workspace.\nWork until it is done and seen to work.";

    // The recipe at a terminal, as a person runs it: on a pseudo-terminal (lib/person.py),
    // typing `answer` and Enter when `secret set` asks for the token.
    const atTerminal = (answer: string, ...args: string[]) => {
      const ran = spawnSync(
        "python3",
        [
          path.join(REPO_ROOT, "tests", "v3", "lib", "person.py"),
          "Paste the value of CLAUDE-OAUTH",
          answer,
          "--",
          path.join(REPO_ROOT, "release", "recipes", "claude.sh"),
          ...args,
        ],
        { env: stack.env, encoding: "utf8", timeout: 10 * 60_000, killSignal: "SIGKILL" },
      );
      return { code: ran.status ?? 1, said: ran.stdout + ran.stderr };
    };
    const held = () =>
      (
        JSON.parse(stack.quiet("domain", "dev", "secret", "list", "--json").stdout) as {
          name: string;
          hosts: string[];
          headers: string[] | null;
        }[]
      )
        .filter((s) => s.name === "CLAUDE-OAUTH")
        .map(({ name, hosts, headers }) => ({ name, hosts, headers }));
    const made = () =>
      (
        JSON.parse(stack.quiet("list", "dev", "--json").stdout) as {
          workspaces: { workspace: string }[];
        }[]
      )[0]!.workspaces.map((w) => w.workspace);

    // No domain holds the token, and no terminal to ask on: refused before anything, saying
    // both ways to mend it.
    const refused = recipe("dev", "Greet the user by name", "--name", "w1", "--existing");
    assert.equal(refused.code, 1, refused.stderr);
    assert.match(
      refused.stderr,
      /^no domain holds CLAUDE-OAUTH\. Run this recipe in a terminal and it asks for the token \(claude setup-token on this Mac prints one\), or:\n {2}desolate domain dev secret set CLAUDE-OAUTH --hosts api\.anthropic\.com --headers authorization\n$/m,
    );
    assert.ok(!stack.quiet("agent", "list", "dev/w1").stdout.includes("claude"));
    assert.deepEqual(held(), [], "nothing was asked, and nothing set");

    // At a terminal, the person presses Enter with nothing pasted: `secret set` refuses, and
    // the recipe stops there. No secret, no workspace, no agent.
    const empty = atTerminal("", "dev", "Say nothing", "--name", "c-empty");
    assert.notEqual(empty.code, 0, empty.said);
    assert.match(
      empty.said,
      /^no domain holds a Claude token \(CLAUDE-OAUTH\) yet\. In another terminal on this Mac, claude setup-token prints one \(for a Pro, Max, Team or Enterprise subscription\)\.\nPaste the value of CLAUDE-OAUTH and press Enter \(it is not shown\): /m,
    );
    assert.deepEqual(held(), [], "an empty paste sets nothing");
    assert.ok(!made().includes("c-empty"), "no workspace was made");
    assert.doesNotMatch(empty.said, /Claude is working on it/);
    assert.ok(!stack.quiet("agent", "list", "dev").stdout.includes("claude"), "no agent");

    // Claude on the workspace's PATH, as a project's devcontainer feature would put it; then
    // the recipe at a terminal: it asks, the person pastes the token, and it goes on.
    const put = stack.inVm(
      vmOf("dev/w1"),
      ["sh", "-c", "cat >/usr/local/bin/claude && chmod 0755 /usr/local/bin/claude"],
      { root: true, input: standIn },
    );
    assert.equal(put.code, 0, put.stderr);
    const asked = atTerminal(VALUE, "dev", "Greet the user by name", "--name", "w1", "--existing");
    assert.equal(asked.code, 0, asked.said);
    assert.deepEqual(held(), [
      { name: "CLAUDE-OAUTH", hosts: ["api.anthropic.com"], headers: ["authorization"] },
    ]);
    assert.ok(!asked.said.includes(VALUE), "the value is not shown, nor printed by the recipe");
    assert.match(asked.said, /^dev\/w1: Claude is working on it\.\n/m);
    assert.doesNotMatch(asked.said, /installing/, "Claude was there: nothing is installed");
    const one = await claudeIn("dev/w1");
    assert.equal(one.state, "running");
    assert.deepEqual(one.given.args.slice(0, 2), ["--permission-mode", "auto"]);
    const task = `Greet the user by name\n\n${orders}`;
    assert.equal(one.given.args[2]!.slice(0, task.length), task, "the task, then its orders");
    assert.equal(one.given.args.length, 3);
    // Its token is the secret's NAME (the proxy puts the value in). Nothing that would outrank
    // it is set: nothing in these workspaces sets one either, so this sees the recipe's
    // `env -u` only where a project's environment has one.
    assert.equal(one.given.token, "CLAUDE-OAUTH");
    assert.deepEqual(one.given.outranking, []);
    assert.ok(!JSON.stringify(one).includes(VALUE), "the value is nowhere in the workspace");
    // Its first run answered, for the folder it runs in.
    assert.equal(one.config.hasCompletedOnboarding, true);
    assert.equal(one.config.projects?.[one.given.dir]?.hasTrustDialogAccepted, true);
    assert.match(one.given.dir, /^\/workspaces\/acme\/widgets\/\.worktrees\/task-one$/);
    assert.equal(
      stack.quiet("exec", "dev/w1", "--", "test", "-e", "/desolate/cache/claude-code").code,
      1,
      "nothing was installed into the domain's cache",
    );

    // A workspace made by the recipe: Claude from the domain's cache, where an earlier run of
    // the recipe installed it, which every workspace of the domain shares.
    const cached = stack.quiet(
      ...["exec", "dev/w1", "--", "sh", "-c"],
      "mkdir -p /desolate/cache/claude-code/bin && cp /usr/local/bin/claude /desolate/cache/claude-code/bin/claude",
    );
    assert.equal(cached.code, 0, cached.stderr);
    const fresh = recipe("dev", "Say goodbye too", "--name", "c-fresh");
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.match(fresh.stdout, /^dev\/c-fresh: Claude is working on it, on task\/c-fresh\.\n/m);
    assert.doesNotMatch(fresh.stdout, /installing/);
    const two = await claudeIn("dev/c-fresh");
    assert.equal(two.state, "running");
    assert.deepEqual(two.given.args.slice(0, 2), ["--permission-mode", "auto"]);
    const onBranch = `Say goodbye too\n\nYour branch, task/c-fresh, is checked out here. ${orders}`;
    assert.equal(two.given.args[2]!.slice(0, onBranch.length), onBranch);
    assert.equal(two.given.token, "CLAUDE-OAUTH");
    assert.deepEqual(two.given.outranking, []);
    assert.equal(two.config.hasCompletedOnboarding, true);
    assert.equal(two.config.projects?.[two.given.dir]?.hasTrustDialogAccepted, true);
    for (const w of ["dev/w1", "dev/c-fresh"])
      stack.quiet("agent", "stop", w, "--name", "claude", "--kill");
  });

  it("the issues recipe reads every labelled issue, and stops an agent only for an issue GitHub says is closed", async () => {
    // GitHub, through a stand-in for the person's gh (tests/v3/forge/gh.sh): 120 labelled open
    // issues, newest first, so #20 is the 101st; #130 open without the label; #150 closed.
    const bin = path.join(stack.work, "gh-bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(path.join(REPO_ROOT, "tests", "v3", "forge", "gh.sh"), path.join(bin, "gh"));
    const env = { ...stack.env, PATH: `${bin}:${stack.env.PATH}` };
    const recipe = (more: NodeJS.ProcessEnv = {}) => {
      const ran = spawnSync(
        path.join(REPO_ROOT, "release", "recipes", "issues.sh"),
        ["--repo", "acme/widgets", "--domain", "dev", "--max", "1", "--", "true"],
        { env: { ...env, ...more }, encoding: "utf8" },
      );
      return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
    };
    // Control: the list as the recipe read it before (its first 100) does not have #20.
    const before = spawnSync(
      "gh",
      [
        ...["issue", "list", "--repo", "acme/widgets", "--label", "desolate:run", "--state"],
        ...["open", "--limit", "100", "--json", "number", "--jq", ".[].number"],
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(before.status, 0, before.stderr);
    assert.equal(before.stdout.split("\n").filter(Boolean).length, 100);
    assert.ok(!before.stdout.split("\n").includes("20"), "control: #20 is past the first 100");
    // An agent at work on each of the three, as the recipe would have started them.
    const running = () =>
      (
        JSON.parse(stack.desolate("agent", "list", "dev", "--json").stdout || "[]") as {
          workspace: string;
          state: string;
        }[]
      )
        .filter((a) => a.state === "running" && a.workspace.startsWith("dev/issue-"))
        .map((a) => a.workspace)
        .sort();
    for (const n of ["20", "130", "150"]) {
      const up = stack.quiet("up", "dev", "--name", `issue-${n}`, "--branch", `issue/${n}`);
      assert.equal(up.code, 0, up.stderr);
      const started = stack.desolate(
        ...["agent", "start", `dev/issue-${n}`, "--name", "agent", "--"],
        ...["bash", "-c", "while sleep 1; do :; done"],
      );
      assert.equal(started.code, 0, started.stderr);
    }
    for (let i = 0; i < 40 && running().length < 3; i++) await sleep(250);
    assert.deepEqual(running(), ["dev/issue-130", "dev/issue-150", "dev/issue-20"]);

    // GitHub down: nothing is done, and the pass says why.
    const down = recipe({ GH_FAILS: "1" });
    assert.equal(down.code, 1);
    assert.match(
      down.stderr,
      /the issues of acme\/widgets labelled desolate:run could not be listed: nothing was done this pass/,
    );
    assert.deepEqual(running(), ["dev/issue-130", "dev/issue-150", "dev/issue-20"]);

    const pass = recipe();
    assert.equal(pass.code, 0, pass.stderr);
    assert.doesNotMatch(pass.stdout, /#20\b/, "the 101st is read, and is at work: nothing to say");
    assert.match(
      pass.stdout,
      /^#130 is open, without the label desolate:run: its agent is left running \(to stop it: desolate agent stop dev\/issue-130 --name agent\)$/m,
    );
    assert.match(
      pass.stdout,
      /^#150 is closed: stopping its agent \(the workspace stays: desolate rm dev\/issue-150\)$/m,
    );
    // The rest wait, said once: 119 (120 labelled issues, the pull request left out, #20 at work).
    assert.match(
      pass.stdout,
      /^--max 1 are working: 119 wait for the next pass \(#120 #119 .* #21 #19 .* #1\)$/m,
    );
    assert.doesNotMatch(pass.stdout, /#121/, "a pull request is not an issue");
    for (let i = 0; i < 40 && running().length > 2; i++) await sleep(250);
    assert.deepEqual(
      running(),
      ["dev/issue-130", "dev/issue-20"],
      "only the closed one's agent stopped",
    );
    for (const n of ["20", "130"])
      stack.desolate("agent", "stop", `dev/issue-${n}`, "--name", "agent");
  });
});
