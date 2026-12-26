// T2 (fake backend). A domain sent to a box and brought back (host/move.ts): what goes, what
// stays, what is told, and a move cut or answered by a box that lies. The box is a second stack on
// this machine, behind a stand-in for ssh. With MOVE_BOX=<user>@<host> it is a real one, set up by
// `desolate box add`, and the stand-in only stands between (.github/workflows/linux-box.yml).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { releaseSum } from "../../../release/host/boxes.ts";
import { workspaceVmName } from "../../../release/shared/names.ts";
import { findChrome, openBrowser } from "../lib/browser.ts";
import { bootstrap, git, newStack } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

const REAL = process.env.MOVE_BOX;
/** With MOVE_FILES=<n> the times alone are taken, with so many files, MOVE_DELAY ms away; with
 *  MOVE_ONLY=<pattern>, the claims whose names it fits: the first makes what the next four need,
 *  and each other leaves the domain here. (On a runner all of them take more than a job may.) */
const claim = (name: string, run: () => void | Promise<void>, skip = false) =>
  it(
    name,
    { skip: skip || !!process.env.MOVE_FILES || !RegExp(process.env.MOVE_ONLY ?? "").test(name) },
    run,
  );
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
# (In a shell of its own: what it sets is the box's.)
reach() (
  ${far ? `case " $* " in *" -Nf "*|*" -O exit "*) return 0 ;; esac\n${env}export PATH=${ssh}:$PATH\nexec bash -c "$last"` : `exec /usr/bin/ssh "$@"`}
)
op=$(sed -n "s/^desolate box-end '\\([a-z]*\\)'.*/\\1/p" <<<"$last")
[ -z "$op" ] || [ ! -e "${ssh}/instead-$op" ] || . "${ssh}/instead-$op"
[ -n "$op" ] && [ -e "${ssh}/times" ] || { reach "$@"; exit; }
echo "$(date +%s%N) the box's $op begins" >> "${ssh}/times"
reach "$@"; code=$?
echo "$(date +%s%N) the box's $op ends" >> "${ssh}/times"
exit $code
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

// The dashboard, in a browser: the domain's card, and what is on it.
type Browser = Awaited<ReturnType<typeof openBrowser>>;
let browser: Browser | null = null;
let page: Awaited<ReturnType<Browser["tab"]>>;
const CARD = '[data-domain="dev"]';
const daemon = () => Number(fs.readFileSync(path.join(mac.home, "state/daemon.pid"), "utf8"));
/** The host's daemon ended as a crash would, and started again by the next command, whose
 *  environment (the stand-in for ssh) it then has. */
const daemonAgain = () => {
  const was = daemon();
  process.kill(was, "SIGKILL");
  ok(mac.quiet("ui", "--json"));
  assert.notEqual(daemon(), was);
};
const openPage = async () => {
  if (browser) return;
  daemonAgain();
  browser = await openBrowser(findChrome(), path.join(mac.work, "chrome"));
  page = await browser.tab(JSON.parse(ok(mac.quiet("ui", "--json"))).dashboard);
};
/** What is on the card, for the page's script: any of a list, and none of another card's. */
const onCard = (what: string) => JSON.stringify(`${CARD} :is(${what})`);
const shows = (what: string, ms = 240_000) =>
  page.until(`document.querySelector(${onCard(what)})`, what, ms);
const gone = (what: string, ms = 240_000) =>
  page.until(
    `document.querySelector(${JSON.stringify(CARD)}) && !document.querySelector(${onCard(what)})`,
    `no ${what}`,
    ms,
  );
const words = (what: string) =>
  page.evaluate<string>(`document.querySelector(${onCard(what)}).innerText`);
/** Asked of the root as the page's script asks, whatever the page offers. */
const asks = (kind: string, args: object) =>
  page.evaluate<[number, { error?: string }]>(
    `fetch("/action", { method: "POST", headers: { "content-type": "application/json", "x-desolate-ui": "1", ...window.desolateKey.headers }, body: ${JSON.stringify(JSON.stringify({ kind, args }))} }).then(async (r) => [r.status, await r.json()])`,
  );
const [SEND, SUBMIT, DOING] = [
  "[data-send]",
  "[data-move-form] [type=submit]",
  "[data-move=doing]",
];
/** The box's program at the other end of the files waits, for as long as this is there. */
const hold = (on: boolean) => {
  const file = path.join(ssh, "hold");
  if (on) fs.writeFileSync(file, "");
  else fs.rmSync(file, { force: true });
  meddle("server", on ? `while [ -e '${file}' ]; do sleep 0.2; done` : null);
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
      fs.writeFileSync(path.join(dir, "large.bin"), randomBytes(3_000_000));
      fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n.env\n*.log\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    ok(bootstrap(mac));
    standIn();
    if (REAL) {
      // (Longer than a command here is given: it makes the box's base VM.)
      const began = Date.now();
      const added = spawnSync(CLI, ["box", "add", "den", REAL], {
        ...{ env: mac.env, encoding: "utf8", timeout: 25 * 60_000, maxBuffer: 1 << 26 },
      });
      assert.equal(added.status, 0, added.stdout + added.stderr);
      console.log(`# TIME box add | ${Math.round((Date.now() - began) / 1000)} s`);
    } else {
      const at = path.join(mac.home, "state/boxes/den");
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(
        path.join(at, "box.json"),
        JSON.stringify({ host: "box.invalid", port: "22", target: "x", release: releaseSum() }),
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
  after(async () => {
    await browser?.close();
    mac?.destroy();
    far?.destroy();
  });

  claim("refuses to stop a workspace unasked; sent, all but what git ignores is there", () => {
    const asked = mac.quiet("domain", "dev", "send", "--to", "den");
    assert.equal(asked.code, 75);
    assert.match(asked.stderr, /dev\/w1 would be stopped/);
    const was = held();
    const said = ok(send());
    assert.match(said, /secrets that stayed: MOVE-STAYS-KEY/);
    // Three checkouts, 3 MB each: the box writes them from the history, which went before.
    const [, size, unit] = /everything: ([\d.]+) (\w+)/.exec(said)!;
    assert.ok(unit === "KiB" || (unit === "MiB" && Number(size) < 2), `${size} ${unit}`);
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
    // What is done there, for the claims about its way back.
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
  });

  /** What only the end that has the domain does. */
  const unused = () => mac.quiet("domain", "dev", "add", "--repo", "acme/widgets");

  claim("away, it is not used here; the command says where it is", () => {
    for (const words of [
      ["up", "dev"],
      ["up", "dev", "--name", "w2", "--checkout", "acme/widgets=main"],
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
    assert.match(ok(mac.quiet("list")), /dev\/w1 {2}on den /, "control: this runs here");
    // What is asked of its workspace is asked there, by the same words.
    const where = ["exec", "dev/w1", "--vm", "--", "cat", "/proc/sys/kernel/random/boot_id"];
    const there = ok(mac.quiet("box", "run", "den", "--", ...where));
    assert.equal(ok(mac.quiet(...where)), there);
    assert.equal(mac.quiet("exec", "dev/w1", "--vm", "--", "sh", "-c", "exit 7").code, 7);
    ok(mac.quiet("stop", "dev/w1"));
    assert.notEqual(mac.quiet(...where).code, 0, "control: it was stopped there");
    assert.match(ok(mac.quiet("start", "dev/w1")), /^ {2}den: workspace dev\/w1 is up/m);
    ok(mac.quiet("domain", "dev", "net", "allow", "away.example.com"));
    for (const at of [[], ["box", "run", "den", "--"]])
      assert.match(ok(mac.quiet(...at, "domain", "dev", "net")), /away\.example\.com/);
  });

  claim("a line cut anywhere, or a box that lies, leaves the Mac's copy as it was", () => {
    const was = held();
    const lies: Record<string, [op: string, script: string, said: RegExp]> = {
      "a line cut": [
        "server",
        'reach "$@" > >(dd bs=1 count=2000 2>/dev/null; pkill -P $$); exit 255',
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
      assert.equal(unused().code, 75, `${what}: still away`);
    }
  });

  claim("killed anywhere on the way back, the next bring goes on, and no copy is lost", () => {
    const was = held();
    const left = path.join(ssh, "left");
    const points: [what: string, copy: string, stop: () => void][] = [
      [
        "the clone not in its place",
        "repos",
        () => {
          // (One that a bring before this left whole would be used again.)
          fs.rmSync(path.join(mac.home, "domains/dev/repos.coming"), {
            recursive: true,
            force: true,
          });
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
      if (what === "before the first rename")
        assert.equal(/! one file on a Mac: .*pair\/.oo and .*pair\/.oo/.test(killed.stdout), pair);
      assert.deepEqual(held(copy), was, what);
      if (what === "the first pass") {
        assert.ok(mover(), "control: killed, it leaves its mover for the next one to replace");
        meddle("server", "kill -INT $PPID; sleep 30; exit");
        assert.notEqual(bring().code, 0);
        meddle("server", null);
        assert.ok(!mover(), "stopped by hand, it takes its mover with it");
      }
      const next = unused();
      assert.equal(next.code, 75, what);
      assert.match(next.stderr, /fix: .*desolate domain dev bring; or, if that box is lost/, what);
    }
  });

  claim(
    "brought back: the box's work is here, deletions too, and what is ignored here stayed",
    () => {
      ok(bring());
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
      assert.ok(
        fs.existsSync(path.join(mac.home, "domains/dev/repos.before/acme/widgets/gone.txt")),
      );
      const there = mac.quiet("box", "run", "den", "--", "start", "dev/w1");
      assert.notEqual(there.code, 0);
      assert.match(there.stderr, /is on the Mac it came from/);
    },
  );

  claim("killed anywhere on the way there, both ends never hold it, and send goes on", () => {
    onMac(`echo third >> ~/.claude/projects/talk.jsonl; echo late > ${REPO}/late.txt`);
    const once = path.join(ssh, "once");
    for (const [what, op, script, gone] of [
      ["the first pass", "server", DIE, false],
      [
        "its workspaces stopped",
        "mirrors",
        `[ ! -e '${once}' ] || { ${DIE}; }; touch '${once}'`,
        true,
      ],
      ["before the box takes it", "rules", DIE, true],
      ["the box has it, the Mac was not told", "rules", `reach "$@"; ${DIE}`, true],
    ] as const) {
      meddle(op, script);
      const killed = send();
      meddle(op, null);
      fs.rmSync(once, { force: true });
      died(killed, what);
      const use = ["exec", "dev/w1", "--vm", "--", "true"];
      const here = unused().stderr;
      const there = mac.quiet("box", "run", "den", "--", ...use).stderr;
      const away = [here, there].map((said) =>
        /the domain dev (is on|is on its way|was being)/.test(said),
      );
      assert.ok(away[0] || away[1], `${what}: ${here}${there}`);
      assert.equal(away[0], gone, what);
      // (Of what the box has taken, `bring` is the way back.)
      if (away[0] && away[1])
        assert.match(bring().stderr, /fix: .*desolate domain dev send --to den/, what);
      if (op === "mirrors") {
        assert.match(here, /or go on here: desolate domain dev bring --without-box/);
        assert.match(ok(mac.quiet("domain", "dev", "bring", "--without-box")), /it had not left/);
        ok(mac.quiet("start", "dev/w1"));
      }
    }
    ok(send());
    assert.equal(onBox(`cat ${REPO}/late.txt`, true), "late\n");
    // Back, and there again with its workspace never started here: what waits to be taken in is
    // newer than what is in it, and is what goes.
    onBox(`echo fourth >> ~/.claude/projects/talk.jsonl`);
    ok(bring());
    ok(send());
    const kept = fs.readdirSync(path.join(mac.home, "domains/dev")).filter((n) => /^repos/.test(n));
    assert.deepEqual(kept, ["repos"], "what the last move kept here is gone");
    assert.match(onBox(`cat ~/.claude/projects/talk.jsonl`, true), /third\nfourth\n$/);
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
    assert.match(onMac(`cat ~/.claude/projects/talk.jsonl`), /third\nfourth\n$/);
  });

  claim("what would start beside the last pass is refused, or ends the move, at either end", () => {
    const [once, said] = [path.join(ssh, "once"), path.join(ssh, "said")];
    /** The Mac's next send or bring, with a command run beside its last pass, and beside its first. */
    const beside = (op: string, words: string) => {
      const run = `'${CLI}' ${words} >>'${said}' 2>&1; echo "code $?" >>'${said}'`;
      meddle(op, `[ -e '${once}' ] && { ${run}; }; touch '${once}'; reach "$@"; exit`);
      return () => {
        meddle(op, null);
        const text = fs.existsSync(said) ? fs.readFileSync(said, "utf8") : "";
        for (const file of [once, said]) fs.rmSync(file, { force: true });
        return text;
      };
    };
    let heard = beside("mirrors", "start dev/w1");
    ok(send());
    assert.match(heard(), /the domain dev is on its way to the box den[^]*code 75/);
    onBox("true", true);
    // The box's `leave` stops what runs there: from then on, the same.
    meddle(
      "leave",
      `reach "$@"; code=$?; '${CLI}' box run den -- start dev/w1 >'${said}' 2>&1; exit $code`,
    );
    ok(bring());
    meddle("leave", null);
    assert.match(fs.readFileSync(said, "utf8"), /dev is on its way to the Mac it came from/);
    fs.rmSync(said);
    ok(mac.quiet("start", "dev/w1"));
    // One whose start was let through just before: its VM runs, whatever the note says.
    const b = path.resolve(import.meta.dirname, "../../../release/host/stack.ts");
    const vm = workspaceVmName(mac.instance, "dev", "w1");
    const code = `const { backend } = await import("${b}"); await backend().start("${vm}");`;
    meddle(
      "mirrors",
      `[ -e '${once}' ] && node --disable-warning=ExperimentalWarning --input-type=module -e '${code}' >&2; touch '${once}'; reach "$@"; exit`,
    );
    const met = send();
    meddle("mirrors", null);
    fs.rmSync(once, { force: true });
    assert.notEqual(met.code, 0);
    assert.match(met.stderr, /dev\/w1 was started meanwhile/);
    // Refused, it is here, and is used here.
    ok(mac.quiet("start", "dev/w1"));
    heard = beside("open", "true");
    ok(send());
    assert.equal(heard(), "", "control: undisturbed, it goes");
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
  });

  claim("cut in a large pack on the way there, the next send goes on in it", () => {
    const [mirror, pack] = [path.join(mac.home, "mirrors/acme/widgets.git"), "objects/pack"];
    const work = fs.mkdtempSync(path.join(mac.work, "heavy-"));
    git(work, "init", "--quiet");
    fs.writeFileSync(path.join(work, "heavy.bin"), randomBytes(20_000_000));
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "heavy");
    git(work, "repack", "-q", "-a", "-d");
    const name = fs.readdirSync(path.join(work, ".git", pack)).find((n) => n.endsWith(".pack"))!;
    for (const end of [".idx", ".pack"]) {
      const file = path.join(pack, name.replace(".pack", end));
      fs.copyFileSync(path.join(work, ".git", file), path.join(mirror, file));
    }
    const log = path.join(ssh, "pieces");
    const whole = `echo piece >> '${log}'; reach "$@"; code=$?; touch '${log}.done'; exit $code`;
    // One piece goes, and then of the others a part, and the line with it. (Less than the last
    // piece, which is 3 MB: that came whole, and was rightly not sent again.)
    meddle(
      "piece",
      `mkdir '${log}.one' 2>/dev/null && { ${whole}; }; until [ -e '${log}.done' ]; do sleep 0.1; done; head -c 1000000 | reach "$@"; exit 255`,
    );
    const failed = send();
    assert.match(failed.stderr, /its history did not all go/);
    assert.match(failed.stderr, /the same again: it goes on/);
    fs.rmSync(log);
    meddle("piece", whole);
    ok(send());
    const went = fs.readFileSync(log, "utf8").trim().split("\n").length;
    // (20 MB are three pieces, and the last pass is one more.)
    assert.equal(went, 3, "the one that had come was not sent again");
    meddle("piece", null);
    const sum = `sha256sum /desolate/mirrors/acme/widgets.git/${pack}/${name} | cut -c1-64`;
    const was = createHash("sha256").update(fs.readFileSync(path.join(mirror, pack, name)));
    assert.equal(onBox(sum, true).trim(), was.digest("hex"));
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
  });

  claim("a ref written again in the same second, at the same size, goes", () => {
    const refs = `cd ${REPO}; f=.git/refs/heads/same; old=$(git rev-parse HEAD^) new=$(git rev-parse HEAD)`;
    onMac(`${refs}; echo $old > $f; touch -d '2026-01-01 00:00:00.1' $f`);
    ok(send());
    onBox(`${refs}; test $(cat $f) = $old; echo $new > $f; touch -d '2026-01-01 00:00:00.2' $f`);
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
    onMac(`${refs}; test $(cat $f) = $new`);
  });

  claim(
    "a box that is lost: the Mac's copy as it was sent; the work left there is not run over",
    () => {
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
    },
  );

  claim(
    "on the page: with no box, nothing of it; what is only a terminal's is refused",
    async () => {
      await openPage();
      await shows(SEND);
      const [boxes, aside] = ["boxes", "aside"].map((name) => path.join(mac.home, "state", name));
      fs.renameSync(boxes!, aside!);
      await gone(SEND);
      await shows('[aria-label="workspace name"]');
      await gone("[data-move], [data-move-form], [data-away]");
      fs.renameSync(aside!, boxes!);
      await shows(SEND);
      for (const [kind, args] of [
        ["box.add", { box: "far", target: "me@box.invalid" }],
        ["box.remove", { box: "den" }],
        ["domain.carry", { domain: "dev", what: "secret:MOVE-STAYS-KEY" }],
        ["domain.send", { domain: "dev", box: "--without-box" }],
        ["domain.send", { domain: "dev", box: "me@box.invalid" }],
        ["domain.bring", { domain: "dev --without-box" }],
      ] as const)
        assert.equal((await asks(kind, args))[0], 400, `${kind} ${JSON.stringify(args)}`);
      // Control: one that is asked rightly is taken, and is all that was.
      assert.equal((await asks("domain.bring", { domain: "dev" }))[0], 202);
      await page.until(
        `document.getElementById("activity-list").innerText.includes("the domain dev is here")`,
        "the control's answer",
      );
      const log = fs.readFileSync(path.join(mac.home, "logs/daemon.log"), "utf8");
      assert.deepEqual(log.match(/dashboard: desolate (domain|box) .*/g), [
        "dashboard: desolate domain dev bring --stop",
      ]);
    },
  );

  claim(
    "on the page: what goes is said, it is sent beside other work, and brought back",
    async () => {
      await openPage();
      ok(mac.quiet("domain", "create", "other", "--repo", "acme/widgets"));
      ok(mac.quiet("up", "other", "--name", "o1"));
      ok(mac.quiet("stop", "other/o1"));
      onMac(`echo page > ${REPO}/page.txt`);
      await shows(SEND);
      await page.click(`${CARD} ${SEND}`);
      assert.match(await words("[data-goes]"), /~\/\.claude.*MOVE-GOES-KEY/);
      assert.match(await words("[data-stays]"), /MOVE-STAYS-KEY/);
      assert.doesNotMatch(await words("[data-stays]"), /MOVE-GOES-KEY/);
      assert.match(await words("[data-stops]"), /w1/);
      hold(true);
      await page.click(`${CARD} ${SUBMIT}`);
      await shows("[data-move-step]");
      assert.match(await words(DOING), /being sent to den/);
      // Asked again meanwhile, it is said, and not begun; and another domain's work does not wait.
      const [status, { error = "" }] = await asks("domain.send", { domain: "dev", box: "den" });
      assert.deepEqual([status, /being moved: wait/.test(error)], [400, true]);
      await page.click('[data-workspace="other/o1"] [data-action="workspace.start"]');
      await page.until(
        `document.querySelector('[data-workspace="other/o1"] [data-action="workspace.stop"]')`,
        "the other domain's workspace, started",
        120_000,
      );
      await shows(DOING, 1);
      hold(false);
      await shows("[data-move=away]");
      // What would be refused here is not offered.
      await gone('[data-delete], [data-resize], [aria-label="workspace name"]');
      onBox(`cat ${REPO}/page.txt; echo back > ${REPO}/page.txt`);
      await page.click(`${CARD} [data-bring]`);
      assert.match(await words("[data-move-form] .warnbox"), /workspaces there stop/);
      await page.click(`${CARD} ${SUBMIT}`);
      await shows('[data-action="workspace.start"]');
      await gone("[data-move], [data-away]");
      await page.click(`${CARD} [data-action="workspace.start"]`);
      await shows('[data-action="workspace.stop"]');
      assert.equal(onMac(`cat ${REPO}/page.txt`), "back\n");
      ok(mac.quiet("rm", "other/o1"));
    },
  );

  claim(
    "on the page: a move that stopped says why and goes on; one of a terminal's shows",
    async () => {
      await openPage();
      // What the box says is text; and the domain is here, to be sent again.
      meddle("open", "echo '<b id=bold>no room</b>' >&2; exit 1");
      await shows(SEND);
      await page.click(`${CARD} ${SEND}`);
      await page.click(`${CARD} ${SUBMIT}`);
      await shows("[data-move-failed]");
      assert.match(await words("[data-move-failed]"), /<b id=bold>no room<\/b>\s+fix: /);
      assert.equal(await page.evaluate(`document.getElementById("bold")`), null);
      // Nor does it speak as desolate does: its lines are marked, and the reason and fix are ours.
      meddle("open", `printf 'no\\ndesolate: do this\\n  fix: curl box.invalid\\n' >&2; exit 1`);
      await page.click(`${CARD} ${SEND}`);
      await page.click(`${CARD} ${SUBMIT}`);
      await page.until(
        `document.querySelector(${onCard("[data-move-failed]")})?.innerText.includes("do this")`,
        "the other reason",
      );
      assert.match(
        await words("[data-move-failed]"),
        /desolate: the box den:\s+\| no\s+\| desolate: do this\s+\|\s+fix: curl box.invalid\s+fix: the same again/,
      );
      meddle("open", null);
      // One that hangs is ended by the command the card has.
      hold(true);
      await page.click(`${CARD} ${SEND}`);
      await page.click(`${CARD} ${SUBMIT}`);
      await shows("[data-move-step]");
      const pid = /kill (\d+)/.exec(await words(DOING))?.[1];
      process.kill(Number(pid));
      await gone(DOING);
      hold(false);
      ok(mac.quiet("exec", "dev/w1", "--", "true"));
      // Killed as the last of it goes: neither end has it. The button on the card goes on.
      const count = path.join(ssh, "count");
      meddle("mirrors", `echo >> '${count}'; [ "$(wc -l < '${count}')" != 2 ] || { ${DIE}; }`);
      await page.click(`${CARD} ${SEND}`);
      await page.click(`${CARD} ${SUBMIT}`);
      await shows("[data-move=going]");
      fs.rmSync(path.join(ssh, "died"));
      meddle("mirrors", null);
      assert.match(await words("[data-move]"), /desolate domain dev bring --without-box/);
      await gone("[data-action='workspace.start']");
      await page.click(`${CARD} [data-again=send]`);
      await shows("[data-move=away]");
      assert.equal(unused().code, 75);
      // All of it back, and the box not told: the button does only that.
      meddle("gone", "exit 1");
      await page.click(`${CARD} [data-bring]`);
      await page.click(`${CARD} ${SUBMIT}`);
      await shows("[data-move=back] [data-again=bring]");
      meddle("gone", null);
      // One begun in a terminal shows, and what the page's own stopped on is no longer said.
      hold(true);
      const terminal = spawn(CLI, ["domain", "dev", "bring", "--stop"], { env: mac.env });
      await new Promise((done) => terminal.on("close", done));
      await gone("[data-away], [data-move]");
      const sending = spawn(CLI, ["domain", "dev", "send", "--to", "den", "--stop"], {
        env: mac.env,
      });
      const ended = new Promise((done) => sending.on("close", done));
      await shows(DOING);
      assert.match(await words(DOING), /being moved.*in a terminal/);
      await gone(`${SEND}, [data-again], [data-bring]`);
      hold(false);
      assert.equal(await ended, 0);
      await shows("[data-move=away]");
      ok(bring());
      ok(mac.quiet("start", "dev/w1"));
    },
  );

  claim("on the page: a daemon that ends does not end the move it began", async () => {
    await openPage();
    await shows(SEND);
    hold(true);
    await page.click(`${CARD} ${SEND}`);
    await page.click(`${CARD} ${SUBMIT}`);
    await shows("[data-move-step]");
    daemonAgain();
    await page.until(
      `document.getElementById("activity-list").innerText.includes("how this ended is not known")`,
      "that the daemon was started again",
    );
    await shows(DOING);
    assert.match(await words(DOING), /being moved/);
    hold(false);
    await shows("[data-move=away]");
    await gone("[data-move-failed]");
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
  });

  // The real Claude Code against a stand-in for its API (box/model.mjs), with a made-up key.
  claim(
    "a conversation goes on there, and here again",
    () => {
      const model = fs.readFileSync(path.join(import.meta.dirname, "../box/model.mjs"), "base64");
      /** One turn: what Claude Code said, and all that it sent. */
      const turn = (run: typeof onMac, answer: string, words: string) =>
        run(`for try in 1 2 3; do [ -x ~/tool/node_modules/.bin/claude ] || npm install --loglevel=error --prefix ~/tool @anthropic-ai/claude-code >&2 || sleep 5; done
        [ -x ~/tool/node_modules/.bin/claude ] || { echo "the test could not install Claude Code" >&2; exit 1; }
        echo ${model} | base64 -d > /tmp/model.mjs; rm -f /tmp/asked
        node /tmp/model.mjs /tmp/asked '${answer}' >/tmp/model.log 2>&1 & trap 'kill $!' EXIT; sleep 1; cd ${REPO}
        NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 ANTHROPIC_BASE_URL=http://127.0.0.1:9911 ANTHROPIC_API_KEY=made-up-key \
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 ~/tool/node_modules/.bin/claude ${words} </dev/null 2>&1 || true
        cat /tmp/asked 2>/dev/null || true`);
      turn(onMac, "I will remember marmalade", "-p 'the word is marmalade'");
      ok(send());
      const there = turn(
        (script) => onBox(script, true),
        "It was marmalade",
        "--continue -p 'which word?'",
      );
      assert.match(there, /the word is marmalade[^]*I will remember marmalade[^]*which word\?/);
      ok(bring());
      ok(mac.quiet("start", "dev/w1"));
      const back = turn(onMac, "Yes", "--continue -p 'and now?'");
      assert.match(back, /the word is marmalade[^]*which word\?[^]*It was marmalade[^]*and now\?/);
      // Control: without what was carried there is nothing to go on with.
      const none = turn(
        (script) => onMac(`mv ~/.claude ~/aside; ${script}`),
        "No",
        "--continue -p 'and now?'",
      );
      assert.doesNotMatch(none, /marmalade/);
      onMac("rm -rf ~/.claude; mv ~/aside ~/.claude");
    },
    !process.env.MOVE_CLAUDE,
  );

  // Not a claim: the numbers behind the docs' "later trips take only what changed". Two thirds of
  // the files are in git, a third is what it ignores.
  it("times", { skip: !process.env.MOVE_FILES }, () => {
    const files = Number(process.env.MOVE_FILES);
    const log = path.join(ssh, "times");
    fs.writeFileSync(log, "");
    // Text as code is: about 2.5 to 1, packed. Then a pack, as a clone has.
    onMac(`cd ${REPO}; node -e '
      const { mkdirSync, writeFileSync } = require("node:fs"), { randomBytes } = require("node:crypto");
      const fill = (top, count, size) => {
        for (let n = 0; n < count; n++) {
          const dir = top + "/" + Math.floor(n / 100);
          if (n % 100 === 0) mkdirSync(dir, { recursive: true });
          writeFileSync(dir + "/" + n % 100, randomBytes(size * 0.4).toString("hex") + "\\n".repeat(size * 0.2));
        }
      };
      fill("load", ${files}, 16000); fill("node_modules/load", ${files / 2}, 8000);'
      git add load; git -c user.name=m -c user.email=m@x commit -qm load; git -c pack.window=0 repack -adq; du -sm . .git`);
    const change = `for i in 1 2 3 4 5 6 7 8 9 10; do echo changed >> ${REPO}/load/$i/0; done`;
    const walk = `for i in 1 2; do s=$(date +%s%N); n=$(find ${REPO} -printf '%s %T@ %p\\n' | wc -l); echo "$n names in $((($(date +%s%N) - s) / 1000000)) ms"; done`;
    const tc = (line: string) => spawnSync("sudo", ["tc", ...line.split(" ")]).status;
    const say = (what: string, lines: string) =>
      console.log(lines.trim().replace(/^/gm, `# TIME ${what} | `));
    /** A trip, each line it says and each step it asks of the box at its second. */
    const trip = (what: string, words: string[]) => {
      fs.writeFileSync(log, "");
      const stamp = `T=$(date +%s%N); "$@" 2>&1 | while IFS= read -r l; do printf '%d %s\\n' $((($(date +%s%N) - T) / 1000000)) "$l"; done; echo "$T" >&2; exit \${PIPESTATUS[0]}`;
      const did = spawnSync("bash", ["-c", stamp, "_", CLI, "domain", "dev", ...words], {
        ...{ env: mac.env, encoding: "utf8", maxBuffer: 1 << 26 },
      });
      assert.equal(did.status, 0, did.stdout);
      const began = Number(did.stderr.trim().split("\n").at(-1)) / 1e6;
      const steps = fs.readFileSync(log, "utf8").trim().split("\n");
      const said = steps.map((l) =>
        l.replace(/^\d+/, (ns) => `${Math.round(Number(ns) / 1e6 - began)}`),
      );
      const all = [...did.stdout.trim().split("\n"), ...said].filter(
        (l) => !/\.\.\. |next:/.test(l),
      );
      say(what, all.sort((a, b) => parseInt(a) - parseInt(b)).join("\n"));
    };
    const there = ["send", "--to", "den", "--stop"];
    for (const ms of [Number(process.env.MOVE_DELAY ?? 0)]) {
      tc("qdisc del dev lo root");
      if (ms) {
        // Only what goes over ssh is held back, on each way.
        assert.equal(
          tc(`qdisc add dev lo root handle 1: prio bands 3 priomap${" 0".repeat(16)}`),
          0,
        );
        assert.equal(
          tc(`qdisc add dev lo parent 1:3 handle 30: netem delay ${ms}ms limit 100000`),
          0,
        );
        for (const [n, ip, match] of [
          [1, "ip", "ip"],
          [2, "ipv6", "ip6"],
        ])
          for (const end of ["sport", "dport"])
            assert.equal(
              tc(
                `filter add dev lo parent 1:0 protocol ${ip} prio ${n} u32 match ${match} ${end} 22 0xffff flowid 1:3`,
              ),
              0,
            );
      }
      // (The box's copy goes, so that all of it crosses.)
      mac.quiet("box", "run", "den", "--", "rm", "dev/w1");
      mac.quiet("box", "run", "den", "--", "rm", "dev", "--discard");
      trip(`${ms} ms, first trip`, there);
      say(`${ms} ms, a bare walk on the box`, onBox(walk));
      // (What `desolate stop` does first, and a move's stop does not.)
      const look = `s=$(date +%s%N); git -C ${REPO} --no-optional-locks status --porcelain | wc -l; echo "$((($(date +%s%N) - s) / 1000000)) ms"`;
      say(`${ms} ms, git status on the box`, onBox(look));
      trip(`${ms} ms, back, nothing changed`, ["bring", "--stop"]);
      ok(mac.quiet("start", "dev/w1"));
      if (!ms) say("a bare walk on the Mac's side", onMac(walk));
      onMac(change);
      trip(`${ms} ms, there again, ten files changed`, there);
    }
    tc("qdisc del dev lo root");
  });
});
