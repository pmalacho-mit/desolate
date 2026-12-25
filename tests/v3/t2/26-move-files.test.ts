// T2, but for no stack: which files a move takes, keeps and removes (release/workspace/mover.ts),
// with the host's own `pass` (host/move.ts) between two ends. Each end is a mount view of one
// container: its own /workspaces, /desolate/cache and /tmp, as in a mover VM.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, describe, it } from "node:test";

const INSIDE = process.env.MOVE_ENDS === "1";
const MOVER = [
  "node",
  "--disable-warning=ExperimentalWarning",
  "/desolate/release/workspace/mover.ts",
];

if (!INSIDE)
  it("T2 a move's files, between two ends in a container", () => {
    const release = path.resolve(import.meta.dirname, "../../../release");
    const mounts = ["-v", `${release}:/desolate/release:ro`, "-v", `${import.meta.dirname}:/h:ro`];
    const node = ["node", "--disable-warning=ExperimentalWarning", "--test"];
    const did = spawnSync(
      "docker",
      [
        ...["run", "--rm", "--privileged", "--network", "none", "--user", "0", ...mounts],
        ...["-e", "MOVE_ENDS=1", "desolate/base:latest", ...node, "/h/26-move-files.test.ts"],
      ],
      { encoding: "utf8", maxBuffer: 1 << 26 },
    );
    assert.equal(did.status, 0, did.stdout + did.stderr);
  });

/** A command at one end, as the user the shares are. */
const at = (end: string, argv: string[], root = false) => [
  "-m",
  "bash",
  "-c",
  `for d in workspaces desolate/cache tmp; do mount --bind /ends/$0/$d /$d; done; cd /workspaces
   ${root ? "" : 'exec setpriv --reuid=desolate --regid=desolate --clear-groups env HOME=/tmp LC_ALL=C "$@"'}
   exec "$@"`,
  end,
  ...argv,
];
const sh = (end: string, script: string) =>
  execFileSync("unshare", at(end, ["bash", "-ec", script]), { encoding: "utf8" });
const mac = (script: string) => sh("mac", script);
const box = (script: string) => sh("box", script);
const repo = (script: string) => mac(`mkdir -p acme/web; cd acme/web; git init -q; ${script}`);
const commit = "git add -A; git commit -qm x";

/** What the last `go` told. */
let told: string[] = [];
/** What the move's own list at the end that receives is named (move.ts), until it has ended. */
let named = "";
/** Both passes, in movers of their own; `first`: cut after the first. What was said, if refused. */
const go = async (way: "send" | "bring", first = false, marked: string[] = []) => {
  told = [];
  const { pass } = await import("/desolate/release/host/move.ts" as string);
  named ||= randomUUID();
  const mac = (argv: string[]) => spawn("unshare", at("mac", argv));
  const box = (argv: string[]) =>
    spawn(
      "unshare",
      at("box", way === "send" && /^(list|fill)$/.test(argv.at(-1)!) ? [...argv, named] : argv),
    );
  const say = (line: string) => void told.push(line);
  for (const name of ["mac", "box"]) execFileSync("bash", ["-c", `rm -rf /ends/${name}/tmp/mover`]);
  try {
    for (const last of first ? [false] : [false, true])
      await pass(mac, box, way, last, marked, say, way === "bring" ? named : "");
  } catch (error) {
    return `${(error as Error).message}\n${(error as { fix?: string }).fix}`;
  }
  if (!first) named = "";
  return "";
};

describe("T2 a move's files", { skip: !INSIDE }, () => {
  beforeEach(() => {
    named = "";
    const git = "git config --system";
    execFileSync("bash", [
      "-ec",
      `id desolate >/dev/null 2>&1 || useradd -m -s /bin/bash desolate
       mkdir -p /workspaces /desolate/cache; umount -l /ends/box/workspaces 2>/dev/null || true; rm -rf /ends
       mkdir -p /ends/{mac,box}/{workspaces,desolate/cache/carried,tmp}; chown -R desolate /ends
       ${git} safe.directory '*'; ${git} user.name t; ${git} user.email t@example.invalid`,
    ]);
  });

  it("is whole only if both ends say so: a box with no room left", async () => {
    repo(`${commit} --allow-empty; mkdir many; for i in $(seq 300); do echo $i > many/$i; done`);
    execFileSync("mount", [
      "-t",
      "tmpfs",
      "-o",
      "nr_inodes=200,mode=777",
      "x",
      "/ends/box/workspaces",
    ]);
    execFileSync("chown", ["desolate", "/ends/box/workspaces"]);
    assert.match(await go("send"), /No space left on device/);
    execFileSync("umount", ["-l", "/ends/box/workspaces"]);
    assert.equal(await go("send"), "", "control: with room, it goes");
    assert.equal(box("ls acme/web/many | wc -l").trim(), "300");
  });

  it("cut and run again, it keeps what was ignored when it began, at either end", async () => {
    repo(`echo mine > .gitignore; ${commit}; echo mac > mine`);
    assert.equal(await go("send"), "");
    // The new .gitignore comes first; what it no longer names is still the Mac's own.
    box("cd acme/web; echo none > .gitignore; git commit -qam y");
    assert.equal(await go("bring", true), "");
    assert.equal(await go("bring"), "");
    assert.equal(mac("cat acme/web/mine; cat acme/web/.gitignore"), "mac\nnone\n");
    // And the same at the box: it ignores a file of its own that the Mac has not.
    mac("cd acme/web; rm mine; echo mine > .gitignore; git commit -qam z");
    assert.equal(await go("send"), "");
    box("echo box > acme/web/mine");
    mac("cd acme/web; echo none > .gitignore; git commit -qam w");
    assert.equal(await go("send", true), "");
    assert.equal(await go("send"), "");
    assert.equal(box("cat acme/web/mine; cat acme/web/.gitignore"), "box\nnone\n");
  });

  it("a worktree beside its repository goes when it was removed there, and nothing is stuck", async () => {
    repo(`${commit} --allow-empty; git worktree add -q ../side -b s; echo wip > ../side/wip`);
    assert.equal(await go("send"), "");
    assert.equal(box("cat acme/side/wip"), "wip\n");
    box("git -C acme/web worktree remove --force ../side");
    assert.equal(await go("bring", true), "");
    assert.equal(await go("bring"), "");
    assert.equal(mac("ls acme"), "web\n");
    assert.equal(await go("send"), "");
  });

  it("a new checkout is written there from its history: its files, and its worktrees', do not go", async () => {
    const large = "head -c 3000000 /dev/urandom > large";
    repo(`${large}; ${commit}; git worktree add -q .worktrees/w; echo wip >> .worktrees/w/large
      touch .git/worktrees/.DS_Store; rm large; echo small > large`);
    mac(`mkdir -p acme/other; cd acme/other; git init -q; ${large}; ${commit}`);
    assert.equal(await go("send"), "");
    const [, size, unit] = /^everything: ([\d.]+) (\w+)/m.exec(told.join("\n"))!;
    // (Both histories go, here: 6 MB. Their three checkouts are 9 more.)
    assert.ok(unit === "MiB" && Number(size) < 6.5, `${size} ${unit}`);
    const sums =
      "cd acme; sha256sum web/large web/.worktrees/w/large other/large; git -C web status --short";
    assert.equal(box(sums), mac(sums));
  });

  it("a folder git has, with what it ignores in its place, is not brought back by that", async () => {
    repo(`mkdir vendor lib; echo v > vendor/v; echo l > lib/l; ${commit}; printf 'vendor\nlib\n' > .gitignore
      rm -r vendor lib; ln -s /etc vendor; echo mine > lib`);
    const seen = "cd acme/web; readlink vendor; cat lib; git status --short";
    const was = mac(seen);
    assert.equal(await go("send"), "");
    assert.equal(box("ls -A acme/web"), ".git\n.gitignore\n");
    assert.equal(await go("bring"), "");
    assert.equal(mac(seen), was);
  });

  it("a repository in what the box ignores is left as it is, whatever new comes beside it", async () => {
    repo(`echo build/ > .gitignore; ${commit}`);
    assert.equal(await go("send"), "");
    box(
      `mkdir -p acme/web/build/dep; cd acme/web/build/dep; git init -q; echo a > a; ${commit}; rm a`,
    );
    mac(`mkdir -p acme/other; cd acme/other; git init -q; echo o > o; ${commit}`);
    assert.equal(await go("send"), "");
    assert.equal(box("cat acme/other/o; ls -A acme/web/build/dep"), "o\n.git\n");
  });

  it("another file with the same size and date goes", async () => {
    const pack = (v: string) => `echo ${v} > pack; touch -d 1985-10-26T08:15:00Z pack`;
    repo(`${pack("v1")}; ${commit}`);
    assert.equal(await go("send"), "");
    box(`cd acme/web; ${pack("v2")}`);
    assert.equal(await go("bring"), "");
    assert.equal(mac("cat acme/web/pack; stat -c %Y acme/web/pack"), "v2\n499162500\n");
  });

  it("repositories in repositories, and at any depth, keep what they ignore", async () => {
    const one = `git init -q; echo mine > .gitignore; echo mac > mine; ${commit}`;
    repo(`${commit} --allow-empty; mkdir -p packages/in; cd packages/in; ${one}`);
    mac(`mkdir -p acme/a/b/deep; cd acme/a/b/deep; ${one}`);
    const both = "cat acme/web/packages/in/mine acme/a/b/deep/mine 2>/dev/null || true";
    assert.equal(await go("send"), "");
    assert.equal(box(both), "", "neither went");
    box(
      "for d in acme/web/packages/in acme/a/b/deep; do echo box > $d/mine; echo new > $d/new; done",
    );
    assert.equal(await go("bring"), "");
    assert.equal(
      mac(`${both}; cat acme/web/packages/in/new acme/a/b/deep/new`),
      "mac\nmac\nnew\nnew\n",
    );
  });

  it("a filter whose program is not here keeps no repository from going", async () => {
    repo(`echo '*.one filter=one' > .gitattributes; echo '*.two filter=t.wo' > .git/info/attributes
      echo mine > .gitignore; echo 1 > a.one; echo 1 > a.two; ${commit}; echo mac > mine
      for f in one t.wo; do git config filter.$f.clean not-here; git config filter.$f.required true; done
      touch -d 2020-01-01 a.one a.two`);
    assert.throws(() => mac("cd acme/web; git status 2>&1"), "control: git asks for it");
    assert.equal(await go("send"), "");
    box("cd acme/web; echo box > mine; echo 2 > a.one");
    assert.equal(await go("bring"), "");
    assert.equal(mac("cd acme/web; cat mine a.one"), "mac\n2\n");
  });

  it("a submodule in a folder called worktrees is none: taken out there, its files here stay", async () => {
    repo(`${commit} --allow-empty; git init -q ../lib; git -C ../lib commit -q --allow-empty -m l
      git -c protocol.file.allow=always submodule --quiet add /workspaces/acme/lib worktrees/lib
      git commit -qm s; echo mine > .git/modules/worktrees/lib/info/exclude; echo mac > worktrees/lib/mine`);
    assert.equal(await go("send"), "");
    box("cd acme/web; git submodule deinit -f worktrees/lib");
    assert.equal(await go("bring"), "");
    assert.equal(mac("cat acme/web/worktrees/lib/mine"), "mac\n");
  });

  it("the mode of the folder all is in stays each end's own, and loose files keep theirs", async () => {
    const talk = "/desolate/cache/carried/w1/talk";
    repo(`${commit} --allow-empty; cd ../..; echo x > run; chmod 700 run; chmod 700 .
      mkdir ${path.dirname(talk)}; echo x > ${talk}; chmod 644 ${talk}`);
    assert.equal(await go("send"), "");
    assert.equal(box(`stat -c %a ${talk}`), "644\n");
    box(`chmod 600 ${talk}; chmod 775 .; chmod 600 run; echo new > new; chmod 600 new`);
    assert.equal(await go("bring"), "");
    assert.equal(mac("stat -c '%a %n' . new"), "700 .\n600 new\n");
    assert.equal(mac(`stat -c %a ${talk}`), "600\n");
    assert.equal(mac("test ! -x run && echo not to be run"), "not to be run\n");
  });

  it("a name with a pattern's characters is that name", async () => {
    repo(`echo '*.env' > .gitignore; ${commit}`);
    assert.equal(await go("send"), "");
    box(`cd acme/web; echo right > 'a[1].env'; echo wrong > a1.env
      for i in 'fix[1]' fix1 'b\\c'; do git worktree add -q ".worktrees/$i" -b f$RANDOM; echo "$i" > ".worktrees/$i/wip"; done`);
    assert.equal(await go("bring", false, ["acme/web/a[1].env"]), "");
    assert.equal(mac("cd acme/web; ls *.env; cat *.env"), "a[1].env\nright\n");
    assert.equal(
      mac(`cd acme/web/.worktrees; cat 'fix[1]/wip' fix1/wip 'b\\c/wip'`),
      "fix[1]\nfix1\nb\\c\n",
    );
  });

  it("names that are one file on a Mac's disk are named, on every trip back", async () => {
    repo(
      `printf 'Data/\\nÉtat\\n' > .gitignore; echo r > Readme; ${commit}; mkdir Data; echo mine > Data/m; echo > État`,
    );
    assert.equal(await go("send"), "");
    assert.doesNotMatch(told.join("\n"), /one file/, "control: none are");
    box("cd acme/web; mkdir pair data; touch pair/foo pair/Foo data/d état; git mv Readme readme");
    for (const trip of ["first", "again, all of them here"]) {
      assert.equal(await go("bring"), "");
      assert.match(told.join("\n"), /! one file on a Mac: pair\/.oo and pair\/.oo/, trip);
      assert.match(told.join("\n"), /! one file on a Mac: Data\/ and data\//, trip);
      assert.match(told.join("\n"), /! one file on a Mac: État and /, trip);
      assert.doesNotMatch(told.join("\n"), /readme/i, "one that was renamed is one");
    }
  });

  it("a deleted file does not come back because ignored ones lie beside it", async () => {
    repo(`mkdir -p old; echo code > old/index.js; echo node_modules/ > .gitignore; ${commit}`);
    assert.equal(await go("send"), "");
    box(
      "cd acme/web; git rm -rq old; git commit -qm y; mkdir -p old/node_modules; echo m > old/node_modules/m",
    );
    mac("cd acme/web; mkdir old/node_modules; echo mac > old/node_modules/m");
    assert.equal(await go("bring"), "");
    assert.equal(mac("cd acme/web; find old -type f; git status --short"), "old/node_modules/m\n");
  });

  it("a folder at one end and a link at the other: said in the first pass, with its path", async () => {
    repo(`echo node_modules/ > .gitignore; ${commit}; mkdir node_modules; echo m > node_modules/m`);
    assert.equal(await go("send"), "");
    box("ln -s elsewhere acme/web/node_modules");
    const said = await go("bring", true);
    assert.match(
      said,
      /node_modules\n[^]*in \/workspaces\/acme\/web\/\n[^]*is a folder at one.*yours on the box/,
    );
    assert.equal(mac("cat acme/web/node_modules/m"), "m\n");
    // On the way there it is the Mac's that can go: the box's workspaces do not run.
    box("cd acme/web; rm node_modules; mkdir node_modules; echo box > node_modules/m");
    mac("cd acme/web; rm -r node_modules; ln -s elsewhere node_modules");
    named = "";
    assert.match(
      await go("send", true),
      /node_modules[^]*is a folder at one end.*remove yours here/,
    );
    assert.equal(box("cat acme/web/node_modules/m"), "box\n");
  });

  it("a marked file is no part of what goes from its folder as the rest of the checkout comes", async () => {
    // The checkout's job reaches zz last, after the marked file has begun to come under another name.
    repo(`echo 'zz/big' > .gitignore; mkdir -p zz many; touch zz/a
      for d in $(seq 200); do mkdir many/$d; touch many/$d/{1..100}; done; ${commit}`);
    assert.equal(await go("send"), "");
    for (const [from, way] of [
      [box, "bring"],
      [mac, "send"],
    ] as const)
      for (const _ of [1, 2, 3]) {
        from("cd acme/web; head -c 150000000 /dev/urandom > zz/big; echo x >> zz/a");
        assert.equal(await go(way, false, ["acme/web/zz/big"]), "");
        assert.equal(box("sha256sum < acme/web/zz/big"), mac("sha256sum < acme/web/zz/big"));
      }
  });

  it("what is carried: nothing left out stays in the copy, nor goes where it would be lost", () => {
    const home = execFileSync("bash", ["-c", "getent passwd desolate | cut -d: -f6"], {
      encoding: "utf8",
    }).trim();
    const as = (argv: string[]) =>
      spawnSync("unshare", at("mac", argv, true), { encoding: "utf8" });
    fs.mkdirSync("/run/desolate", { recursive: true });
    const user = (script: string) =>
      execFileSync("runuser", ["-u", "desolate", "--", "bash", "-ec", script], {
        encoding: "utf8",
      });
    const carried = "/ends/mac/desolate/cache/carried/w1";
    user(
      `mkdir -p ${home}/.move-notes; echo one > ${home}/.move-notes/a; echo key > ${home}/.move-notes/key`,
    );
    assert.equal(as([...MOVER, "out", "w1", "~/.move-notes"]).status, 0);
    assert.ok(
      fs.existsSync(`${carried}/home/.move-notes/key`),
      "control: it went while it was marked",
    );
    const without = as([...MOVER, "out", "w1", "~/.move-notes", "!~/.move-notes/key"]);
    assert.equal(without.status, 0, without.stderr);
    assert.deepEqual(fs.readdirSync(`${carried}/home/.move-notes`), ["a"]);
    assert.equal(
      mac("cat /desolate/cache/carried/w1/home/.move-notes/a"),
      "one\n",
      "as who sends it",
    );
    // Its devcontainer failed: it waits, and says so.
    fs.writeFileSync(`${carried}/arrived`, "");
    user(`rm -r ${home}/.move-notes`);
    fs.writeFileSync("/run/desolate/devcontainer.json", '{"state":"failed"}');
    const failed = as([...MOVER, "in", "w1"]);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /it waits for the devcontainer/);
    assert.ok(fs.existsSync(`${carried}/arrived`) && !fs.existsSync(`${home}/.move-notes`));
    fs.writeFileSync("/run/desolate/devcontainer.json", '{"state":"none"}');
    const taken = as([...MOVER, "in", "w1"]);
    assert.equal(taken.status, 0, taken.stderr);
    assert.equal(user(`cat ${home}/.move-notes/a`), "one\n");
    assert.ok(!fs.existsSync(`${carried}/arrived`));
  });
});
