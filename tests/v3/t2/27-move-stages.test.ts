// T2, but for no stack: whose a domain is at each moment of a move (release/host/move.ts), when it
// is stopped, refused or met by something else there. Both ends are in one container, over a
// stand-in for their stacks (lib/move-sim.ts); the files go as they do in a real one.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, it } from "node:test";

const INSIDE = process.env.MOVE_ENDS === "1";
if (!INSIDE)
  it("T2 whose a domain is as it moves, between two ends in a container", () => {
    const at = (dir: string) => path.resolve(import.meta.dirname, dir);
    const mounts = ["-v", `${at("../../../release")}:/release:ro`, "-v", `${at("..")}:/h:ro`];
    // (As the user whose the files are: root may open what is shut to all. Its code is a copy: a box
    // is brought up to each change of it, and one made as this runs is no part of the test.)
    const run = `useradd -m desolate 2>/dev/null; echo 'ALL ALL=(ALL) NOPASSWD: ALL' >/etc/sudoers.d/t
      cp -r /release /desolate/release; mkdir -p /workspaces /desolate/cache /desolate/mirrors /ends; chown desolate /ends
      exec setpriv --reuid=desolate --regid=desolate --clear-groups env HOME=/ends MOVE_ENDS=1 node --disable-warning=ExperimentalWarning --test /h/t2/27-move-stages.test.ts`;
    const did = spawnSync(
      "docker",
      [
        ...[
          "run",
          "--rm",
          "--privileged",
          "--network",
          "none",
          "--hostname",
          "localhost",
          "--user",
          "0",
          ...mounts,
        ],
        ...["desolate/base:latest", "bash", "-c", run],
      ],
      { encoding: "utf8", maxBuffer: 1 << 26 },
    );
    assert.equal(did.status, 0, did.stdout + did.stderr);
  });

const [MAC, BOX] = ["/ends/mac", "/ends/box"];
const SIM = ["--disable-warning=ExperimentalWarning", "--import", "/h/lib/move-sim.ts"];
const at = (end: string, env = {}) => ({
  env: { ...process.env, PATH: `/ends/bin:${process.env.PATH}`, DESOLATE_HOME: end, ...env },
  encoding: "utf8" as const,
});
const words = (line: string) => [...SIM, "/h/lib/move-sim.ts", ...line.split(" ")];
const run = (end: string, line: string) => {
  const did = spawnSync("node", words(line), at(end));
  return { code: did.status, said: did.stdout + did.stderr };
};
const send = () => run(MAC, "domain acme send --to den");
const bring = (more = "") => run(MAC, `domain acme bring${more}`);
const ok = ({ code, said }: { code: number | null; said: string }) => {
  assert.equal(code, 0, said);
  return said;
};
/** In an end's repositories, as a workspace of it. */
const files = (end: string, script: string) =>
  execFileSync("bash", ["-ec", script], {
    ...at(end),
    cwd: `${end}/domains/acme/repos`,
  }).trim();
/** Whether an end's own commands would use the domain there: none of them, or both, is the fault. */
const holds = (end: string) => {
  const did = run(end, "start acme/w1");
  if (did.code === 0) run(end, "running vm-w1 no");
  return did.code === 0;
};
const whose = () => [holds(MAC) ? "mac" : "", holds(BOX) ? "box" : ""].filter(Boolean).join();
/** A line of bash in ssh's stand-in, as the Mac asks the box for a step. */
const meddle = (op: string, script: string) => fs.writeFileSync(`/ends/instead-${op}`, script);
const nothing = () => {
  for (const file of fs.readdirSync("/ends"))
    if (/^(instead-|n-)|^lost$/.test(file)) fs.rmSync(`/ends/${file}`);
};
/** The end of the command that asked, as a crash is, `nth` time that the step is asked for. */
const dies = (op: string, nth: number, after: boolean) =>
  meddle(
    op,
    `n=$(($(cat /ends/n-${op} 2>/dev/null || echo 0) + 1)); echo $n >/ends/n-${op}
     [ $n != ${nth} ] || { ${after ? "reach >/dev/null 2>&1;" : ""} kill -9 $PPID; exit; }`,
  );

/** Both ends as they are, put aside under a name, or `back`. */
const kept = (name: string, back = false) => {
  const [from, to] = back ? [`/saved-${name}`, "/ends"] : ["/ends", `/saved-${name}`];
  execFileSync("sudo", ["bash", "-c", `mkdir -p ${to}; rm -rf ${to}/*; cp -a ${from}/. ${to}`]);
};

describe("T2 whose a domain is", { skip: !INSIDE }, () => {
  beforeEach(async () => {
    const { releaseSum } = await import("/desolate/release/host/boxes.ts" as string);
    const root = { root: { status: "running", labels: {}, shares: {} as Record<string, string> } };
    const ends = (end: string) => ({
      domains: {},
      vms: { root: { ...root.root, shares: { "/desolate/mirrors": `${end}/mirrors` } } },
    });
    spawnSync("bash", ["-c", "sudo rm -rf /ends/*"]);
    for (const end of [MAC, BOX]) {
      fs.mkdirSync(`${end}/mirrors`, { recursive: true });
      fs.writeFileSync(`${end}/records.json`, JSON.stringify(ends(end)));
    }
    fs.mkdirSync(`${MAC}/state/boxes/den`, { recursive: true });
    fs.writeFileSync(
      `${MAC}/state/boxes/den/box.json`,
      JSON.stringify({ host: "x", port: "22", target: "x", release: releaseSum() }),
    );
    fs.mkdirSync(`${MAC}/mirrors/acme/web.git/objects`, { recursive: true });
    fs.mkdirSync(`${MAC}/domains/acme/repos/acme/web`, { recursive: true });
    fs.mkdirSync(`${MAC}/domains/acme/cache/carried`, { recursive: true });
    const checkouts = [{ repo: "acme/web", kind: "main" }];
    const records = JSON.parse(fs.readFileSync(`${MAC}/records.json`, "utf8"));
    records.domains.acme = {
      ...{ title: "Acme", repos: ["acme/web"] },
      workspaces: [{ workspace: "w1", vm: "vm-w1", env: null, checkouts }],
    };
    fs.writeFileSync(`${MAC}/records.json`, JSON.stringify(records));
    fs.mkdirSync("/ends/bin");
    fs.writeFileSync(
      "/ends/bin/ssh",
      `#!/bin/bash
case " $* " in *" -Nf "*|*" -O exit "*) exit 0 ;; esac
for last; do :; done
op=$(sed -n "s/^desolate box-end '\\([a-z]*\\)'.*/\\1/p" <<<"$last"); [ -z "$op" ] || echo "$op" >>/ends/asked
reach() { DESOLATE_HOME=${BOX} bash -c "$last"; }
[ ! -e /ends/lost ] || exit 255
[ ! -e /ends/instead-$op ] || . /ends/instead-$op
reach
`,
      { mode: 0o755 },
    );
    const desolate = `#!/bin/bash\nexec node ${SIM.join(" ")} /h/lib/move-sim.ts "$@"\n`;
    fs.writeFileSync("/ends/bin/desolate", desolate, { mode: 0o755 });
    execFileSync("bash", [
      "-c",
      "git config --global user.name t; git config --global user.email t@example.invalid; git config --global safe.directory '*'",
    ]);
    files(
      MAC,
      "cd acme/web; git init -q; echo a > a; echo data > .gitignore; git add -A; git commit -qm 1",
    );
    ok(run(MAC, "start acme/w1"));
  });

  it("killed before or after any step: never both ends, and each way on has the work", () => {
    const steps = {
      send: [
        "open 1",
        "has 1",
        "piece 1",
        "mirrors 1",
        "adopt 1",
        "list 1",
        "server 1",
        "mirrors 2",
        "server 5",
        "rules 1",
        "settle 1",
      ],
      bring: ["ready 1", "list 1", "server 3", "leave 1", "list 2", "server 7", "left 1", "gone 1"],
    };
    // (The two begin from the same: a domain at home, or away, with work done since.)
    const way = { send, bring };
    for (const verb of ["send", "bring"] as const) {
      kept("home", verb === "bring");
      if (verb === "bring") ok(send());
      files(verb === "send" ? MAC : BOX, "echo work > acme/web/work");
      kept("begun");
      for (const step of steps[verb])
        for (const after of step.startsWith("server") ? [false] : [false, true]) {
          const what = `${verb}, killed ${after ? "after" : "before"} ${step}`;
          const [op, nth] = step.split(" ") as [string, string];
          kept("begun", true);
          dies(op, Number(nth), after);
          assert.equal(way[verb]().code, null, what);
          nothing();
          kept("stopped");
          assert.notEqual(whose(), "mac,box", what);
          ok(way[verb]());
          // (Stopped by the one that was killed, it is started there by the one that goes on.)
          if (verb === "send" && steps.send.indexOf(step) >= steps.send.indexOf("mirrors 2"))
            assert.match(run(BOX, "status vm-w1").said, /^running$/m, what);
          assert.equal(whose(), verb === "send" ? "box" : "mac", what);
          assert.equal(files(verb === "send" ? BOX : MAC, "cat acme/web/work"), "work", what);
          // The other way on, with no box to ask: the Mac has it, with all that it has had.
          kept("stopped", true);
          fs.writeFileSync("/ends/lost", "");
          const { said } = bring(" --without-box");
          nothing();
          assert.ok(holds(MAC), `${what}: ${said}`);
          const has = verb === "send" || /as it was on den at/.test(said);
          assert.equal(files(MAC, "cat acme/web/work 2>/dev/null || true") === "work", has, what);
          assert.equal(has, verb === "send" || op === "gone", what);
        }
    }
  });

  it("a piece of its history that is damaged there is sent again; nothing cut from it is left here", () => {
    // (A branch whose name has a folder of git's own in it goes too.)
    const ref = "mirrors/acme/web.git/refs/heads/new/objects/one";
    fs.mkdirSync(path.dirname(`${MAC}/${ref}`), { recursive: true });
    fs.writeFileSync(`${MAC}/${ref}`, "made up\n");
    meddle("mirrors", "echo no >&2; exit 1");
    assert.notEqual(send().code, 0);
    nothing();
    assert.deepEqual(fs.readdirSync(`${MAC}/mirrors`), ["acme"]);
    const pieces = `${BOX}/mirrors/.pieces`;
    const [piece] = fs.readdirSync(pieces);
    execFileSync("sudo", ["truncate", "-s", "10", `${pieces}/${piece}`]);
    ok(send());
    assert.equal(fs.readFileSync(`${BOX}/${ref}`, "utf8"), "made up\n");
  });

  it("told to end as the last of it went, it is here, and what is done here then goes too", async () => {
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      const child = spawn("node", words("domain acme send --to den"), at(MAC, { SLOW: "1" }));
      let said = "";
      await new Promise<void>((done) => {
        for (const from of [child.stdout, child.stderr])
          from.on(
            "data",
            (chunk) => /what changed since/.test((said += chunk)) && child.kill(signal),
          );
        child.on("close", () => done());
      });
      assert.match(said, /what changed since/);
      assert.ok(!/is on den/.test(said), said);
      assert.equal(whose(), "mac", signal);
    }
    files(MAC, "echo later > acme/web/later");
    ok(send());
    assert.equal(files(BOX, "cat acme/web/later"), "later");
  });

  it("a VM that comes up beside the last pass ends the move, at either end", () => {
    const beside = (end: string, nth: number) =>
      meddle(
        "server",
        `n=$(($(cat /ends/n-server 2>/dev/null || echo 0) + 1)); echo $n >/ends/n-server
         [ $n != ${nth} ] || DESOLATE_HOME=${end} desolate running vm-w1 yes </dev/null`,
      );
    beside(MAC, 5);
    const sent = send();
    nothing();
    assert.match(sent.said, /acme\/w1 was started meanwhile/);
    assert.equal(whose(), "mac");
    ok(send()); // (control: undisturbed, it goes)
    files(BOX, "echo work > acme/web/work");
    ok(run(BOX, "start acme/w1"));
    beside(BOX, 7);
    const brought = bring();
    nothing();
    assert.match(brought.said, /acme\/w1 was started meanwhile/);
    assert.equal(whose(), "box");
    ok(bring());
    assert.equal(files(MAC, "cat acme/web/work"), "work");
  });

  it("once the Mac has all of it, the box is not to go on with, and is only to be told", () => {
    ok(send());
    files(BOX, "echo work > acme/web/work");
    meddle("gone", "echo no >&2; exit 1");
    assert.notEqual(bring().code, 0);
    nothing();
    assert.equal(whose(), "", "neither, until the box was told");
    assert.match(run(BOX, "start acme/w1").said, /which may have all of it[^]*look there first/);
    assert.match(
      run(MAC, "start acme/w1").said,
      /has come back from the box den, which was not told/,
    );
    assert.notEqual(send().code, 0);
    fs.writeFileSync("/ends/asked", "");
    ok(bring());
    assert.equal(fs.readFileSync("/ends/asked", "utf8"), "gone\n", "no file is asked for again");
    assert.equal(whose(), "mac");
    // Gone on with there all the same, by its person's word: what was done there is not let go.
    ok(send());
    meddle("gone", "exit 1");
    bring();
    nothing();
    ok(run(BOX, "domain acme bring --without-box"));
    files(BOX, "echo more > acme/web/more");
    assert.match(
      bring().said,
      /at work on the box again[^]*, on the Mac: desolate domain acme bring --without-box/,
    );
    const kept = ok(bring(" --without-box"));
    assert.match(kept, /as it was on den at .*\d.*; anything done there since is not in it/);
    assert.match(send().said, /at work, and what was done in it may be nowhere else/);
    assert.equal(files(BOX, "cat acme/web/more"), "more");
  });

  it("what was seen of its files before they came says nothing of them after, at either end", () => {
    const seen = (end: string) => fs.existsSync(`${end}/looks`);
    for (const end of [MAC, BOX]) fs.writeFileSync(`${end}/looks`, "");
    ok(send());
    assert.deepEqual([seen(MAC), seen(BOX)], [true, false]);
    ok(bring());
    assert.equal(seen(MAC), false);
  });

  it("what a workspace shut to all, or left in the cache, stops no move", () => {
    // (What git ignores: rsync says so of the rest, by name.)
    const shut = `cd acme/web; mkdir -p data/in; echo mine > data/in/f; chmod 000 data/in; chmod 500 data`;
    const cache = `${MAC}/domains/acme/cache`;
    ok(send());
    ok(bring());
    files(MAC, shut);
    files(BOX, `cd acme/web; mkdir data; echo box > data/f`);
    // A copy in its way that nobody may open, and lists that no move made.
    files(MAC, `cd ../; mkdir -p repos.before/shut/in; chmod 000 repos.before/shut`);
    for (const name of ["kept-send.json", "kept-bring.json", "kept-"]) {
      fs.mkdirSync(`${cache}/${name}/in`, { recursive: true });
      fs.chmodSync(`${cache}/${name}`, 0o000);
    }
    assert.throws(
      () => fs.readdirSync(`${MAC}/domains/acme/repos/acme/web/data/in`),
      /EACCES/,
      "control: it is shut",
    );
    ok(send());
    assert.equal(files(BOX, "cat acme/web/data/f"), "box");
    ok(bring());
    ok(send());
    ok(bring());
    assert.equal(files(MAC, "chmod -R u+rwX acme/web/data; cat acme/web/data/in/f"), "mine");
    assert.deepEqual(
      fs.readdirSync(`${MAC}/domains/acme`).sort(),
      ["cache", "repos", "repos.before"],
      "nothing else is left",
    );
  });

  it("each end's own list of what it ignores holds from a move's start to its end, and no longer", () => {
    ok(send());
    files(BOX, "echo box > acme/web/data");
    ok(bring());
    // Cut in the last pass, when the .gitignore that no longer names it had come; then used here.
    files(MAC, "cd acme/web; echo none > .gitignore; git commit -qam 2");
    dies("server", 7, false);
    assert.equal(send().code, null);
    nothing();
    ok(bring(" --without-box"));
    const [list] = fs.readdirSync(`${BOX}/domains/acme/cache`).filter((n) => /^kept-/.test(n));
    ok(send());
    assert.equal(files(BOX, "cat acme/web/data; cat acme/web/.gitignore"), "box\nnone");
    // Now the Mac's own, and lists of before in its way, by the names that they had.
    ok(bring());
    files(MAC, "cd acme/web; echo mac > data; echo data > .gitignore; git commit -qam 3");
    ok(send());
    for (const end of [MAC, BOX]) files(end, `printf 'end\\0' > ../cache/${list}`);
    files(BOX, "cd acme/web; echo none > .gitignore; rm -f data; git commit -qam 4");
    dies("leave", 1, false);
    assert.equal(bring().code, null);
    nothing();
    // One cut short as it was written is asked for again.
    const now = fs.readdirSync(`${MAC}/domains/acme/cache`).filter((n) => /^kept-/.test(n));
    assert.equal(now.length, 1, "the one of this move alone");
    ok(bring());
    assert.equal(files(MAC, "cat acme/web/data; cat acme/web/.gitignore"), "mac\nnone");
  });

  it("sent again while it is at work there: what is there is left, and what is not is made", () => {
    const workspaces = (end: string, change = (_: { workspace: string }[]) => {}) => {
      const now = JSON.parse(fs.readFileSync(`${end}/records.json`, "utf8"));
      change(now.domains.acme.workspaces);
      fs.writeFileSync(`${end}/records.json`, JSON.stringify(now));
      return now.domains.acme.workspaces.map(
        (w: { workspace: string; checkouts: unknown[] }) => `${w.workspace} ${w.checkouts.length}`,
      );
    };
    ok(send());
    // There it gained a checkout, and here the domain has one more workspace.
    const more = { repo: "acme/web", kind: "worktree", branch: "more" };
    workspaces(BOX, ([w1]) => (w1 as unknown as { checkouts: object[] }).checkouts.push(more));
    workspaces(MAC, (all) => all.push({ ...all[0]!, ...{ workspace: "w2", vm: "vm-w2" } }));
    const said = ok(send());
    assert.deepEqual(workspaces(BOX), ["w1 2", "w2 1"]);
    assert.match(said, /acme\/w1 was left as it is/);
    // (Control: on a trip of its own, it is made as it is on the Mac.)
    ok(bring());
    ok(send());
    assert.deepEqual(workspaces(BOX), ["w2 1", "w1 1"]);
  });

  it("a send refused for the work left there says what can be done there, in its order", () => {
    ok(send());
    dies("leave", 1, true);
    assert.equal(bring().code, null);
    nothing();
    ok(bring(" --without-box"));
    assert.match(run(BOX, "start acme/w1").said, /on its way/, "control: it is shut there");
    const first = /fix: [^;]*desolate box run den -- (domain acme bring --without-box); look at it/;
    ok(run(BOX, first.exec(send().said)?.[1] ?? "no such advice"));
    ok(run(BOX, "start acme/w1"));
    assert.match(send().said, /fix: look at it/);
  });

  it("a workspace that did not start there: the rest is done, and what is said to run runs it", () => {
    fs.writeFileSync(`${BOX}/records.json`, fs.readFileSync(`${BOX}/records.json`));
    fs.writeFileSync(`${BOX}/no-start`, "");
    const { code, said } = send();
    assert.notEqual(code, 0);
    assert.match(said, /acme\/w1 did not start: no room for it/);
    assert.match(said, /fix: desolate start acme\/<workspace>/);
    fs.rmSync(`${BOX}/no-start`);
    ok(run(BOX, "start acme/w1"));
    assert.ok(!holds(MAC));
  });
});
