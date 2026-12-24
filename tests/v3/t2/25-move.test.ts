// T2 (fake backend). A domain sent to a box and brought back (host/move.ts): what goes, what
// stays, what is told, and a move cut or answered by a box that lies. The box is a second stack on
// this machine, behind a stand-in for ssh. With MOVE_BOX=<user>@<host> it is a real one, set up by
// `desolate box add`, and the stand-in only stands between (.github/workflows/linux-box.yml).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { bootstrap, git, newStack } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

const REAL = process.env.MOVE_BOX;
const CLI = path.resolve(import.meta.dirname, "../../../release/cli.sh");
const REPO = "/workspaces/acme/widgets";
let mac: Stack;
let far: Stack | null = null;
let ssh: string;
/** Whether the box holds Foo beside foo: a Mac standing in for one has one file. */
let pair: boolean;
/** In the stand-in: ends the command that asked for the step, as a crash would. */
const DIE = 'touch "${0%/*}/died"; kill -9 $PPID; exit';

/** What the stand-in does with the next of the box's steps named: a line of bash, or nothing. */
const meddle = (op: string, script: string | null) => {
  const file = path.join(ssh, `instead-${op}`);
  if (script === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, script);
};
const standIn = () => {
  ssh = path.join(mac.work, "ssh");
  fs.mkdirSync(ssh);
  const env = Object.entries(far?.env ?? {})
    .filter(([key]) => /^(DESOLATE_|NODE_OPTIONS|LIMA_HOME|GIT_CONFIG_GLOBAL)/.test(key))
    .map(([key, value]) => `export ${key}='${value}'\n`)
    .join("");
  fs.writeFileSync(path.join(ssh, "desolate"), `#!/bin/bash\nexec '${CLI}' "$@"\n`, {
    mode: 0o755,
  });
  // Only a box's own connections (boxes.ts names its files): anything else is ssh's.
  fs.writeFileSync(
    path.join(ssh, "ssh"),
    `#!/bin/bash
case " $* " in *"/boxes/"*) ;; *) exec /usr/bin/ssh "$@" ;; esac
[ ! -e "${ssh}/lost" ] || { echo "ssh: connect to host box.invalid port 22: Operation timed out" >&2; exit 255; }
for last; do :; done
unset DIE_BEFORE
reach() {
  ${far ? `case " $* " in *" -MNf "*|*" -O exit "*) return 0 ;; esac\n${env}export PATH=${ssh}:$PATH\nbash -c "$last"` : `/usr/bin/ssh "$@"`}
}
op=$(sed -n "s/^desolate box-end '\\([a-z]*\\)'.*/\\1/p" <<<"$last")
[ -z "$op" ] || [ ! -e "${ssh}/instead-$op" ] || . "${ssh}/instead-$op"
reach "$@"
`,
    { mode: 0o755 },
  );
  mac.env.PATH = `${ssh}:${mac.env.PATH}`;
};

const ok = (r: { code: number; stdout: string; stderr: string }) => {
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return r.stdout;
};
const onMac = (script: string) =>
  ok(mac.quiet("exec", "dev/w1", "--vm", "--", "bash", "-ec", script));
const onBox = (script: string, start = false) => {
  if (start) ok(mac.quiet("box", "run", "den", "--", "start", "dev/w1"));
  const words = ["exec", "dev/w1", "--vm", "--", "bash", "-ec", script];
  return ok(mac.quiet("box", "run", "den", "--", ...words));
};
const send = () => mac.quiet("domain", "dev", "send", "--to", "den", "--stop");
const bring = () => mac.quiet("domain", "dev", "bring", "--stop");

/** Every name in the Mac's copy, with its kind, mode, time to the nanosecond, and content. */
const held = (copy = "repos") => {
  const top = path.join(mac.home, "domains/dev", copy);
  const names: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const at = path.join(dir, name);
      const s = fs.lstatSync(at, { bigint: true });
      const what = s.isSymbolicLink() ? fs.readlinkSync(at) : s.isFile() ? fs.readFileSync(at) : "";
      names.push(
        `${path.relative(top, at)} ${s.mode} ${s.isDirectory() ? "" : s.mtimeNs} ${what.toString("base64")}`,
      );
      if (s.isDirectory()) walk(at);
    }
  };
  walk(top);
  return names;
};

/** The Mac's next command ends, as a crash would end it, before a folder or file takes the name. */
const dieBefore = (name: string | null) => {
  const file = path.join(ssh, "die.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const real = fs.renameSync;
fs.renameSync = (from, to) => {
  if (String(to).endsWith(process.env.DIE_BEFORE)) {
    fs.writeFileSync(${JSON.stringify(path.join(ssh, "died"))}, "");
    process.kill(process.pid, "SIGKILL");
  }
  return real(from, to);
};
syncBuiltinESMExports();`,
  );
  mac.env.NODE_OPTIONS = (mac.env.NODE_OPTIONS ?? "").replace(` --import ${file}`, "");
  if (name) mac.env.NODE_OPTIONS += ` --import ${file}`;
  mac.env.DIE_BEFORE = name ?? undefined;
};
/** Whether the Mac's mover is there: a VM that only a move may have. */
const mover = () => {
  const name = createHash("sha256").update("dev").digest("hex").slice(0, 9);
  return mac.inVm(`dsl-${mac.instance}-m${name}`, ["true"]).code === 0;
};
/** That it did end so, and not with a refusal. */
const died = (r: { code: number; stdout: string; stderr: string }, what: string) => {
  const mark = path.join(ssh, "died");
  assert.ok(fs.existsSync(mark), `${what}: ${r.stdout}${r.stderr}`);
  assert.doesNotMatch(r.stderr, /^desolate: /m, what);
  assert.notEqual(r.code, 0, what);
  fs.rmSync(mark);
};

describe("T2 a domain goes to a box and comes back", () => {
  before(() => {
    mac = newStack("move");
    if (!REAL) {
      far = newStack("box");
      ok(bootstrap(far));
    }
    mac.seed("acme/widgets", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# widgets\n");
      fs.writeFileSync(path.join(dir, "gone.txt"), "deleted on the box\n");
      fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n.env\n*.log\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    ok(bootstrap(mac));
    standIn();
    if (REAL) ok(mac.quiet("box", "add", "den", REAL));
    else {
      const at = path.join(mac.home, "state/boxes/den");
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(
        path.join(at, "box.json"),
        '{"host":"box.invalid","port":"22","target":"x"}',
      );
    }
    ok(mac.quiet("clone", "acme/widgets", "--no-domain"));
    ok(mac.quiet("domain", "create", "dev", "--repo", "acme/widgets"));
    ok(mac.quiet("up", "dev", "--name", "w1", "--checkout", "acme/widgets=main"));
    for (const name of ["MOVE-GOES-KEY", "MOVE-STAYS-KEY"]) {
      const words = ["domain", "dev", "secret", "set", name, "--hosts", "example.com"];
      const set = spawnSync(CLI, [...words, "--headers", "authorization"], {
        ...{ env: mac.env, input: "made-up-value\n", encoding: "utf8" },
      });
      assert.equal(set.status, 0, set.stderr);
    }
    ok(mac.quiet("domain", "dev", "carry", "add", "secret:MOVE-GOES-KEY"));
    ok(mac.quiet("domain", "dev", "carry", "add", "acme/widgets/.env"));
    onMac(`cd ${REPO}
      echo aside >> README.md; git stash push -qm aside; echo wip >> README.md
      git worktree add -q .worktrees/one -b one; echo wt > .worktrees/one/wip
      git worktree add -q .worktrees/two -b two; mkdir -p .worktrees/two/node_modules; echo m > .worktrees/two/node_modules/m
      mkdir -p node_modules 'odd[1]*?' ~/.claude/projects ~/.claude/cache; echo mac > node_modules/m; echo KEY=made-up > .env; echo l > a.log
      echo odd > 'odd[1]*?/a b'; echo nl > $'new\nline'; ln -s /etc/hostname link; printf '#!/bin/sh\n' > run.sh; chmod 755 run.sh
      echo first > ~/.claude/projects/talk.jsonl; echo no > ~/.claude/.credentials.json; echo no > ~/.claude/cache/c`);
  });
  after(() => {
    mac?.destroy();
    far?.destroy();
  });

  it("refuses to stop a workspace unasked; sent, all but what git ignores is there", () => {
    const asked = mac.quiet("domain", "dev", "send", "--to", "den");
    assert.equal(asked.code, 75);
    assert.match(asked.stderr, /dev\/w1 would be stopped/);
    const was = held();
    const said = ok(send());
    assert.match(said, /secrets that stayed: MOVE-STAYS-KEY/);
    const now = onBox(`cd ${REPO}
      git stash show -p stash@{0} | grep '^+aside'; grep wip README.md; cat .worktrees/one/wip 'odd[1]*?/a b' $'new\nline'
      readlink link; test -x run.sh; cat .env; git -C .worktrees/one status --short; git worktree list | wc -l
      ls -d node_modules a.log .worktrees/two/node_modules 2>/dev/null || true; echo; git fsck --no-dangling 2>&1
      cat ~/.claude/projects/talk.jsonl; test -O ~/.claude/projects/talk.jsonl; ls -A ~/.claude`);
    assert.deepEqual(now.trim().split("\n"), [
      ...["+aside", "wip", "wt", "odd", "nl", "/etc/hostname", "KEY=made-up", "?? wip", "3", ""],
      ...["first", "projects"],
    ]);
    const secrets = ok(mac.quiet("box", "run", "den", "--", "domain", "dev", "secret", "list"));
    assert.match(secrets, /MOVE-GOES-KEY/);
    assert.doesNotMatch(secrets, /MOVE-STAYS-KEY/);
    assert.deepEqual(held(), was, "the Mac's copy is not touched");
  });

  it("away, it is not used here; the command says where it is", () => {
    for (const words of [
      ["start", "dev/w1"],
      ["up", "dev"],
      ["up", "dev", "--name", "w2", "--checkout", "acme/widgets=main"],
      ["exec", "dev/w1", "--", "true"],
      ["editor", "dev/w1"],
      ["agent", "start", "dev/w1", "--", "true"],
      ["resize", "dev/w1", "--cpus", "2"],
      ["rm", "dev/w1"],
      ["rm", "dev", "--discard"],
      ["domain", "dev", "remove", "--repo", "acme/widgets", "--discard"],
      ["domain", "dev", "add", "--repo", "acme/widgets"],
    ]) {
      const refused = mac.quiet(...words);
      assert.equal(refused.code, 75, `${words.join(" ")}: ${refused.stdout}${refused.stderr}`);
      assert.match(
        refused.stderr,
        /the domain dev is on the box den\n {2}fix: desolate box run den --/,
      );
    }
    assert.equal(mac.quiet("list").code, 0, "control: what does not use it still runs");
  });

  it("a line cut anywhere, or a box that lies, leaves the Mac's copy as it was", () => {
    onBox(`cd ${REPO}; git rm -q gone.txt; echo done > done.txt; git add done.txt
      git -c user.name=b -c user.email=b@x commit -qm "on the box"; rm -r 'odd[1]*?'; git worktree remove --force .worktrees/one
      mkdir -p node_modules; echo box > node_modules/m; echo second >> ~/.claude/projects/talk.jsonl
      # Names that rsync would read as patterns for all, in the list of what is ignored there.
      mkdir -p '**' '[a-z]*'; echo x > '**/x.log'; echo x > '[a-z]*/x.log'
      # A link to a folder of the Mac's own, and names that are one file on its disk.
      ln -s '${path.join(mac.work, "own")}' away; mkdir pair; echo x > pair/foo; echo x > pair/Foo`);
    pair = onBox(`ls ${REPO}/pair | wc -l`).trim() === "2";
    fs.mkdirSync(path.join(mac.work, "own"));
    fs.writeFileSync(path.join(mac.work, "own/f"), "the Mac's");
    const was = held();
    const lies: Record<string, [op: string, script: string, said: RegExp]> = {
      "a line cut": [
        "server",
        'reach "$@" | dd bs=1 count=2000 2>/dev/null; exit',
        /did not all go/,
      ],
      "a step that fails": ["leave", "echo no >&2; exit 1", /the box den/],
      "a path that climbs": [
        "list",
        "printf 'gacme/../../x\\0end\\0'; exit",
        /a name that is none/,
      ],
      "a list cut short": ["list", "printf 'gacme/widgets\\0inode_mod'; exit", /has no end/],
      "a list with no end": ["list", "exec yes iiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii", /has no end/],
      "words for a terminal": [
        "ready",
        "printf '\\e]52;c;aGk=\\a\\e[2J' | tee /dev/stderr; exit 1",
        /the box den/,
      ],
    };
    for (const [what, [op, script, said]] of Object.entries(lies)) {
      meddle(op, script);
      const failed = bring();
      meddle(op, null);
      assert.notEqual(failed.code, 0, what);
      assert.match(failed.stderr, said, what);
      assert.doesNotMatch(failed.stdout + failed.stderr, /\x1b|\x07/, what);
      assert.deepEqual(held(), was, what);
      assert.equal(mac.quiet("start", "dev/w1").code, 75, `${what}: still away`);
    }
  });

  it("killed anywhere on the way back, the next bring goes on, and no copy is lost", () => {
    const was = held();
    const left = path.join(ssh, "left");
    const points: [what: string, copy: string, stop: () => void][] = [
      [
        "the clone not in its place",
        "repos",
        () => {
          // (One that a bring before this left whole would be used again.)
          fs.rmSync(path.join(mac.home, "domains/dev/repos.coming"), { recursive: true });
          dieBefore("/repos.coming");
        },
      ],
      ["the first pass", "repos", () => meddle("server", DIE)],
      ["between the passes", "repos", () => meddle("leave", `reach "$@"; ${DIE}`)],
      [
        "the last pass",
        "repos",
        () => {
          meddle("leave", `touch '${left}'; reach "$@"; exit`);
          meddle("server", `[ ! -e '${left}' ] || { ${DIE}; }`);
        },
      ],
      ["before the first rename", "repos", () => dieBefore("/repos.before")],
      ["between the renames", "repos.before", () => dieBefore("/repos")],
      ["before the box lets go", "repos.before", () => meddle("gone", DIE)],
      ["after it let go", "repos.before", () => meddle("gone", `reach "$@"; ${DIE}`)],
      ["before the Mac's note", "repos.before", () => dieBefore("/moved/dev.json")],
    ];
    for (const [what, copy, stop] of points) {
      stop();
      const killed = bring();
      for (const op of ["server", "leave", "gone"]) meddle(op, null);
      dieBefore(null);
      fs.rmSync(left, { force: true });
      died(killed, what);
      assert.deepEqual(held(copy), was, what);
      if (what === "the first pass") {
        assert.ok(mover(), "control: killed, it leaves its mover for the next one to replace");
        meddle("server", "kill -INT $PPID; sleep 30; exit");
        assert.notEqual(bring().code, 0);
        meddle("server", null);
        assert.ok(!mover(), "stopped by hand, it takes its mover with it");
      }
      const next = mac.quiet("start", "dev/w1");
      assert.equal(next.code, 75, what);
      assert.match(next.stderr, /or bring it back: desolate domain dev bring/, what);
    }
  });

  it("brought back: the box's work is here, deletions too, and what is ignored here stayed", () => {
    assert.equal(/! one file on a Mac: .*pair\/.oo and .*pair\/.oo/.test(ok(bring())), pair);
    ok(mac.quiet("start", "dev/w1"));
    const now =
      onMac(`cd ${REPO}; git log -1 --format=%s; cat done.txt; ls -d gone.txt 'odd[1]*?' .worktrees/one 2>/dev/null || true
      cat node_modules/m .worktrees/two/node_modules/m a.log; git status --short; cat ~/.claude/projects/talk.jsonl; ls -A ~/.claude`);
    assert.deepEqual(now.trim().split("\n"), [
      ...["on the box", "done", "mac", "m", "l", " M README.md"],
      ...["?? away", "?? link", '?? "new\\nline"', "?? pair/", "?? run.sh", "first", "second"],
      ...[".credentials.json", "cache", "projects"],
    ]);
    assert.equal(
      fs.readlinkSync(
        path.join(mac.home, "domains/dev", REPO.replace("/workspaces", "repos"), "away"),
      ),
      path.join(mac.work, "own"),
    );
    assert.equal(fs.readFileSync(path.join(mac.work, "own/f"), "utf8"), "the Mac's");
    assert.ok(fs.existsSync(path.join(mac.home, "domains/dev/repos.before/acme/widgets/gone.txt")));
    const there = mac.quiet("box", "run", "den", "--", "start", "dev/w1");
    assert.notEqual(there.code, 0);
    assert.match(there.stderr, /is on the Mac it came from/);
  });

  it("killed anywhere on the way there, both ends never hold it, and send goes on", () => {
    onMac(`echo third >> ~/.claude/projects/talk.jsonl; echo late > ${REPO}/late.txt`);
    for (const [what, op, script] of [
      ["the first pass", "server", DIE],
      ["before the box takes it", "rules", DIE],
      ["the box has it, the Mac was not told", "rules", `reach "$@"; ${DIE}`],
    ] as const) {
      meddle(op, script);
      const killed = send();
      meddle(op, null);
      died(killed, what);
      const use = ["exec", "dev/w1", "--vm", "--", "true"];
      const here = mac.quiet(...use).stderr;
      const there = mac.quiet("box", "run", "den", "--", ...use).stderr;
      const away = [here, there].map((said) => /the domain dev (is on|was being)/.test(said));
      assert.ok(away[0] || away[1], `${what}: ${here}${there}`);
      assert.equal(away[0], op === "rules", what);
      if (away[0])
        for (const said of [here, bring().stderr])
          assert.match(said, /fix: desolate domain dev send --to den/, what);
    }
    ok(send());
    assert.equal(onBox(`cat ${REPO}/late.txt`, true), "late\n");
    // Back, and there again with its workspace never started here: what waits to be taken in is
    // newer than what is in it, and is what goes.
    onBox(`echo fourth >> ~/.claude/projects/talk.jsonl`);
    ok(bring());
    ok(send());
    assert.match(onBox(`cat ~/.claude/projects/talk.jsonl`, true), /third\nfourth\n$/);
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
    assert.match(onMac(`cat ~/.claude/projects/talk.jsonl`), /third\nfourth\n$/);
  });

  it("a ref written again in the same second, at the same size, goes", () => {
    const refs = `cd ${REPO}; f=.git/refs/heads/same; old=$(git rev-parse HEAD^) new=$(git rev-parse HEAD)`;
    onMac(`${refs}; echo $old > $f; touch -d '2026-01-01 00:00:00.1' $f`);
    ok(send());
    onBox(`${refs}; test $(cat $f) = $old; echo $new > $f; touch -d '2026-01-01 00:00:00.2' $f`);
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
    onMac(`${refs}; test $(cat $f) = $new`);
  });

  it("a box that is lost: the Mac's copy as it was sent; the work left there is not run over", () => {
    ok(send());
    onBox(`echo there > ${REPO}/there.txt`);
    // (Every connection to it fails, as to a machine that is gone.)
    fs.writeFileSync(path.join(ssh, "lost"), "");
    const failed = bring();
    assert.match(failed.stderr, /was not reached/);
    assert.match(failed.stderr, /if that box is lost: desolate domain dev bring --without-box/);
    assert.match(mac.quiet("start", "dev/w1").stderr, /bring --without-box/);
    const was = held();
    const said = ok(mac.quiet("domain", "dev", "bring", "--without-box"));
    assert.match(said, /as it was sent to den, .*\d.* What was done on den since is not in it/);
    assert.deepEqual(held(), was);
    ok(mac.quiet("start", "dev/w1"));
    onMac(`test ! -e ${REPO}/there.txt; echo here > ${REPO}/here.txt`);
    fs.rmSync(path.join(ssh, "lost"));
    const again = send();
    assert.notEqual(again.code, 0);
    assert.match(again.stderr, /at work, and what was done in it may be nowhere else/);
    assert.match(again.stderr, /box run den -- rm dev\/<workspace>/);
    assert.equal(
      onBox(`cat ${REPO}/there.txt; ls ${REPO}/here.txt 2>/dev/null || true`, true),
      "there\n",
    );
    // Control: removed there, as it says, it is sent.
    ok(mac.quiet("box", "run", "den", "--", "rm", "dev/w1"));
    ok(mac.quiet("box", "run", "den", "--", "rm", "dev", "--discard"));
    ok(send());
    onBox(`test ! -e ${REPO}/there.txt; test -e ${REPO}/here.txt`, true);
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
  });

  // Not a claim: the numbers behind the docs' "later trips take only what changed".
  it("times", { skip: !process.env.MOVE_FILES }, () => {
    const files = Number(process.env.MOVE_FILES);
    const change = `for i in 1 2 3 4 5 6 7 8 9 10; do date +%s%N >> ${REPO}/load/$i/0; done`;
    onMac(`cd ${REPO}; node -e '
      const { mkdirSync, writeFileSync } = require("node:fs"), { randomBytes } = require("node:crypto");
      for (let n = 0; n < ${files}; n++) {
        if (n % 100 === 0) mkdirSync("load/" + n / 100, { recursive: true });
        writeFileSync("load/" + Math.floor(n / 100) + "/" + n % 100, randomBytes(5000).toString("hex") + "\\n".repeat(10000));
      }'; git add load; git -c user.name=m -c user.email=m@x commit -qm load`);
    for (const ms of [0, 40]) {
      // Only what goes over ssh is held back, half on each way.
      const tc = (line: string) => spawnSync("sudo", ["tc", ...line.split(" ")]);
      tc("qdisc del dev lo root");
      if (ms) {
        tc(`qdisc add dev lo root handle 1: prio bands 3 priomap${" 0".repeat(16)}`);
        tc(`qdisc add dev lo parent 1:3 handle 30: netem delay ${ms / 2}ms limit 100000`);
        for (const [ip, end] of ["ip", "ipv6"].flatMap((p) => [
          [p, "sport"],
          [p, "dport"],
        ]))
          tc(
            `filter add dev lo parent 1:0 protocol ${ip} prio ${ip === "ip" ? 1 : 2} u32 match ${ip === "ip" ? ip : "ip6"} ${end} 22 0xffff flowid 1:3`,
          );
      }
      const told = (what: string, said: string) =>
        console.log(
          `# TIME ${ms} ms, ${files} files, ${what}: ${said.match(/^(everything|what changed|nothing could).*$/gm)!.join("; ")}`,
        );
      // (The box's copy goes, so that all of it crosses.)
      ok(mac.quiet("box", "run", "den", "--", "rm", "dev/w1"));
      ok(mac.quiet("box", "run", "den", "--", "rm", "dev", "--discard"));
      told("the first trip", ok(send()));
      const scan = `time find /workspaces -printf '%s %T@ %p\\n' | wc -l`;
      console.log(
        `# TIME a bare walk on the box: ${onBox(`{ ${scan}; } 2>&1 | tr '\\n' ' '`, true)}`,
      );
      told("back, nothing changed", ok(bring()));
      ok(mac.quiet("start", "dev/w1"));
      onMac(change);
      told("there again, ten files changed", ok(send()));
      told("back again, nothing changed", ok(bring()));
      ok(mac.quiet("start", "dev/w1"));
    }
    spawnSync("sudo", ["tc", "qdisc", "del", "dev", "lo", "root"]);
  });
});
