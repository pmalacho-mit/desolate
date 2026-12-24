// T2 (fake backend). A domain sent to a box and brought back (host/move.ts): what goes, what
// stays, what is told, and a move cut or answered by a box that lies. The box is a second stack on
// this machine, behind a stand-in for ssh. With MOVE_BOX=<user>@<host> it is a real one, set up by
// `desolate box add`, and the stand-in only stands between (.github/workflows/linux-box.yml).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
real() { exec /usr/bin/ssh "$@"; }
case " $* " in *"/boxes/"*) ;; *) real "$@" ;; esac
for last; do :; done
op=$(sed -n "s/^desolate box-end '\\([a-z]*\\)'.*/\\1/p" <<<"$last")
[ -z "$op" ] || [ ! -e "${ssh}/instead-$op" ] || . "${ssh}/instead-$op"
${far ? `case " $* " in *" -MNf "*|*" -O exit "*) exit 0 ;; esac\n${env}export PATH=${ssh}:$PATH\nexec bash -c "$last"` : `real "$@"`}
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
const onBox = (script: string) =>
  ok(mac.quiet("box", "run", "den", "--", "exec", "dev/w1", "--vm", "--", "bash", "-ec", script));
const send = () => mac.quiet("domain", "dev", "send", "--to", "den", "--stop");
const bring = () => mac.quiet("domain", "dev", "bring", "--stop");

/** Every name in the Mac's copy, with its kind, mode, time to the nanosecond, and content. */
const held = () => {
  const repos = path.join(mac.home, "domains/dev/repos");
  return (fs.readdirSync(repos, { recursive: true, encoding: "buffer" }) as unknown as Buffer[])
    .map((name) => {
      const at = Buffer.concat([Buffer.from(`${repos}/`), name]);
      const s = fs.lstatSync(at, { bigint: true });
      const what = s.isSymbolicLink()
        ? fs.readlinkSync(at)
        : s.isFile()
          ? `${s.mtimeNs} ${fs.readFileSync(at).toString("base64").slice(0, 400)}`
          : "";
      return `${name.toString("latin1")} ${s.mode} ${what}`;
    })
    .sort();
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
      ["exec", "dev/w1", "--", "true"],
    ]) {
      const refused = mac.quiet(...words);
      assert.equal(refused.code, 75);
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
      mkdir -p node_modules; echo box > node_modules/m; echo second >> ~/.claude/projects/talk.jsonl`);
    const was = held();
    const lies: Record<string, [op: string, script: string, said: RegExp]> = {
      "a line cut": [
        "server",
        "real() { /usr/bin/ssh \"$@\"; }; exec bash -c 'head -c 300 >/dev/null'",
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

  it("brought back: the box's work is here, deletions too, and what is ignored here stayed", () => {
    // Rules of the box's own making hold nothing of the Mac's: names that rsync would read as
    // patterns for all, in the list of what is ignored there.
    onBox(`cd ${REPO}; mkdir -p '**' '[a-z]*'; echo x > '**/x.log'; echo x > '[a-z]*/x.log'`);
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
    const now =
      onMac(`cd ${REPO}; git log -1 --format=%s; cat done.txt; ls -d gone.txt 'odd[1]*?' .worktrees/one 2>/dev/null || true
      cat node_modules/m .worktrees/two/node_modules/m a.log; git status --short; cat ~/.claude/projects/talk.jsonl; ls -A ~/.claude`);
    assert.deepEqual(now.trim().split("\n"), [
      ...["on the box", "done", "mac", "m", "l", " M README.md"],
      ...["?? link", '?? "new\\nline"', "?? run.sh", "first", "second"],
      ...[".credentials.json", "cache", "projects"],
    ]);
    assert.ok(fs.existsSync(path.join(mac.home, "domains/dev/repos.before/acme/widgets/gone.txt")));
    const there = mac.quiet("box", "run", "den", "--", "start", "dev/w1");
    assert.notEqual(there.code, 0);
    assert.match(there.stderr, /is on the Mac it came from/);
  });

  it("a ref written again in the same second, at the same size, goes", () => {
    const refs = `cd ${REPO}; f=.git/refs/heads/same; old=$(git rev-parse HEAD~1) new=$(git rev-parse HEAD)`;
    onMac(`${refs}; echo $old > $f; touch -d '2026-01-01 00:00:00.1' $f`);
    ok(send());
    onBox(`${refs}; test $(cat $f) = $old; echo $new > $f; touch -d '2026-01-01 00:00:00.2' $f`);
    ok(bring());
    ok(mac.quiet("start", "dev/w1"));
    onMac(`${refs}; test $(cat $f) = $new`);
  });
});
