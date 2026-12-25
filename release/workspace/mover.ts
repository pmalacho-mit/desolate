// What runs in a domain's mover: the short-lived VM, at each end, in which all of a move's work on
// the domain's files is done (host/move.ts makes it, and passes the bytes between the two). What
// the other end sends can make it do what a workspace of the domain can do, and no more.
//
//   list [<name>]          this end's checkouts, and what git ignores in each, for `plan`; of the end
//                          that receives, as it was when it was first asked for by this name
//   plan <send|bring> <last|first> <name> [<marked path>...]    the other end's list on stdin
//                          prints how many jobs there are: one rsync for each checkout, each .git;
//                          how many are a .git's; and how many checkouts `fill` has to write
//   fill <name>            the checkouts that are new to a box, once each .git is there
//   client <send|bring> <n>        a job's rsync, over stdin and stdout, to the other end's `server`
//   stayed                 the largest of what git ignores here, with sizes
//   arrived                the carried files came whole: each workspace takes them as it starts
// and in a workspace's own VM, for what is carried from outside the repositories:
//   out <workspace> <entry>...     as root, its container stopped    in <workspace>
//
// The client is always the Mac's. All came when it and the other end's rsync both ended with 0.
import { execFile, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { readJson, writeJson } from "../shared/json.ts";
import { GUEST_USER } from "../host/vm/types.ts";
import type { Expect, Invoke, Table, Throws } from "../../suede.nests/dsl.import.meta.vitest.ts";

const ROOT = "/workspaces";
const CARRIED = "/desolate/cache/carried";
const KEPT = "/desolate/cache/kept-";
const T = "/tmp/mover";

/** A checkout, by its path under /workspaces; `ignored`, git's own list of what it ignores
 *  there. Names are bytes, a character each (latin1): git's and rsync's, whatever they hold. */
export type Unit = { path: string; worktree: boolean; git: boolean; ignored: string[] };

export const written = (units: Unit[]) =>
  units
    .flatMap((u) => [
      `${u.worktree ? "w" : u.git ? "g" : "s"}${u.path}\0`,
      ...u.ignored.map((name) => `i${name}\0`),
    ])
    .join("") + "end\0";

/** A list, read: the other end's too, so a name that would leave /workspaces is refused, and so
 *  is a list with no end (a cut one would leave out what must be kept). */
export const units = (text: string): Unit[] => {
  const found: Unit[] = [];
  const records = text.split("\0");
  if (records.pop() !== "" || records.pop() !== "end") throw new Error("the list has no end");
  for (const record of records) {
    const [kind, name] = [record[0], record.slice(1)];
    if (kind === "i" && found.length) found.at(-1)!.ignored.push(name);
    else if (/^[wgs]$/.test(kind!) && !/^$|^\/|(^|\/)\.{0,2}(\/|$)/.test(name))
      found.push({ path: name, worktree: kind === "w", git: kind === "g", ignored: [] });
    else throw new Error("the list has a name that is none");
  }
  return found;
};

declare namespace units {
  type Web = { path: "acme/web"; worktree: false; git: true; ignored: ["node_modules/", "a\nb"] };
  /** what `written` wrote, whatever a name holds */
  export type Reads = Expect<
    Invoke<typeof units, [text: Invoke<typeof written, [units: [Web]]>]>,
    "=",
    [Web]
  >;
  /** a list cut short, and a path that climbs out, or is absolute */
  export type Refuses = [
    Throws<Invoke<typeof units, [text: "gacme/web\0inode_mod"]>, "has no end">,
    Throws<Invoke<typeof units, [text: "gacme/../../etc\0end\0"]>, "a name that is none">,
    Throws<Invoke<typeof units, [text: "g/etc\0end\0"]>, "a name that is none">,
  ];
}

/** A name in an rsync rule. With none of `*?[` in it a rule is a plain string, and a backslash
 *  one more character; with one, each of them needs a backslash. */
const literal = (name: string, pattern = /[*?[]/.test(name)) =>
  pattern ? name.replace(/[\\*?[]/g, "\\$&") : name;
const whole = (name: string) => `/${literal(name.replace(/\/$/, ""), true)}/***`;

/** rsync's rules for one checkout (`at`; "" is what is in no checkout), in order: the first that
 *  fits a name holds. P and R speak only of what the receiving end deletes, `-` of both. */
export const rules = (at: string, from: Unit[], to: Unit[]): string[] => {
  const inside = (list: Unit[]) =>
    list
      .filter((u) => u.path !== at && (at === "" || u.path.startsWith(`${at}/`)))
      .map((u) => ({ ...u, path: u.path.slice(at === "" ? 0 : at.length + 1) }));
  const ignored = (list: Unit[]) => list.find((u) => u.path === at)?.ignored ?? [];
  // A worktree the sending end has removed is gone from its repository: its folder goes with it.
  const has = new Set(inside(from).map((u) => u.path));
  const there = inside(to);
  const gone = there.filter((u) => u.worktree && !has.has(u.path));
  const above = (name: string) =>
    name.split("/").map((_, i, parts) => `R /${literal(parts.slice(0, i + 1).join("/"))}/`);
  return [
    ...there.flatMap((u) => (gone.includes(u) ? [] : `P ${whole(u.path)}`)),
    ...gone.flatMap((u) => [`R ${whole(u.path)}`, ...above(u.path)]),
    ...ignored(to).map((n) => (n.endsWith("/") ? `P ${whole(n)}` : `P /${literal(n)}`)),
    ...inside(from).map((u) => `- /${literal(u.path)}/`),
    // (Of a checkout new to the other end, what is there where a file or a link is ignored here is
    // what `fill` wrote, and goes: H speaks of the sending end alone.)
    ...ignored(from).map(
      (n) => `${n.endsWith("/") || to.some((u) => u.path === at) ? "-" : "H"} /${literal(n)}`,
    ),
    ...(from.some((u) => u.path === at && u.git) ? ["- /.git/"] : []),
  ];
};

declare namespace rules {
  type Unit<P, W, I> = { path: P; worktree: W; git: false; ignored: I };
  /** each end's ignored files stay as they are; a checkout inside another has a job of its own;
   *  a worktree removed at the sending end is deleted, though git ignores the folder it is in */
  export type Order = Expect<
    Invoke<
      typeof rules,
      [
        at: "a/web",
        from: [
          Unit<"a/web", false, [".worktrees/", "node_modules/"]>,
          Unit<"a/web/.worktrees/w2", true, []>,
        ],
        to: [
          Unit<"a/web", false, [".worktrees/", ".env"]>,
          Unit<"a/web/.worktrees/w1", true, []>,
          Unit<"a/web/.worktrees/w2", true, []>,
        ],
      ]
    >,
    "=",
    [
      "P /.worktrees/w2/***",
      "R /.worktrees/w1/***",
      "R /.worktrees/",
      "R /.worktrees/w1/",
      "P /.worktrees/***",
      "P /.env",
      "- /.worktrees/w2/",
      "- /.worktrees/",
      "- /node_modules/",
    ]
  >;
  type Names<N extends string> = Invoke<
    typeof rules,
    [at: "a", from: [], to: [Unit<"a", false, [N]>]]
  >;
  /** a name is itself, whatever rsync would read in it */
  export type Literal = Table<
    typeof literal,
    [
      [args: [name: "od[d"], expected: "od\\[d"],
      [args: [name: "back\\slash"], expected: "back\\slash"],
      [args: [name: "back\\*"], expected: "back\\\\\\*"],
    ]
  >;
  /** a checkout new to the other end: what is there in the place of a file that is ignored here goes */
  export type New = Expect<
    Invoke<typeof rules, [at: "a", from: [Unit<"a", false, ["vendor", "out/"]>], to: []]>,
    "=",
    ["H /vendor", "- /out/"]
  >;
  export type Folder = Expect<Names<"b\\c/">, "=", ["P /b\\\\c/***"]>;
}

/** The most of the other end's list that is read: more is no list of a domain's. */
const LIST_MOST = 256 * 1024 * 1024;
const git = async (dir: string, args: string[], env = {}) => {
  const options = { encoding: "latin1", maxBuffer: LIST_MOST } as const;
  const said = await promisify(execFile)("git", ["-C", at(dir), ...args], {
    ...options,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env },
  });
  return said.stdout.split("\0").filter(Boolean);
};
/** A repository's filters (git-crypt's, nbstripout's), said to be none: git runs them to tell
 *  whether a file changed or to write one, which is not asked here, and ends at one whose program
 *  is not here. By
 *  their names, as a filter is given its files in .git/info/attributes too, which git always reads. */
const unfiltered = async (dir: string) => {
  const set = (await git(dir, ["config", "--list", "--name-only", "-z"])).flatMap((key) => {
    const [, filter] = /^(filter\.[^]*)\.[^.]*$/.exec(key) ?? [];
    return filter ? ["clean", "smudge", "process", "required"].map((k) => `${filter}.${k}`) : [];
  });
  const env = set.flatMap((key, n) => [
    [`GIT_CONFIG_KEY_${n}`, Buffer.from(key, "latin1").toString()],
    [`GIT_CONFIG_VALUE_${n}`, key.endsWith("required") ? "false" : ""],
  ]);
  return Object.fromEntries([...env, ["GIT_CONFIG_COUNT", String(set.length)]]);
};
const at = (name: string) => Buffer.from(`${ROOT}/${name}`, "latin1").toString();

/** This end's checkouts: every folder with a .git in it, wherever it is, with worktrees and
 *  submodules. What is inside one is git's to name: it is asked once for what it ignores (a folder
 *  it does not ignore itself, but all of whose files it does, by those files) and for the
 *  repositories it holds. One git cannot list ends the move: what must be kept is not known. */
const listed = async (): Promise<Unit[]> => {
  const found: Unit[] = [];
  const add = async (name: string): Promise<void> => {
    if (found.some((u) => u.path === name)) return;
    const dot = fs.lstatSync(at(`${name}/.git`), { throwIfNoEntry: false });
    if (!dot) return;
    // A worktree's is a file that names its folder in its repository's.
    const to = dot.isFile()
      ? path.resolve(
          at(name),
          fs.readFileSync(at(`${name}/.git`), "utf8").replace(/^gitdir: |\n$/g, ""),
        )
      : "";
    // (A submodule's folder there may be under one called worktrees: only a worktree's says whose.)
    const whose = fs.existsSync(to) ? `${to}/commondir` : "";
    const worktree = whose ? fs.existsSync(whose) : /(?<!\/modules)\/worktrees\/[^/]+$/.test(to);
    const unit: Unit = { path: name, worktree, git: dot.isDirectory(), ignored: [] };
    found.push(unit);
    // One its repository no longer has is a worktree still, and is to go: it was removed at the
    // other end, and .git came first.
    if (worktree && !whose) return;
    // (By size and time: the inodes in the index are another disk's, and every file would be read.)
    const quick = ["-c", "core.checkStat=minimal", "-c", "core.trustctime=false"];
    const all = ["--ignored=matching", "-uall", "--no-renames", "--ignore-submodules=all", "-z"];
    const status = [...quick, "status", "--porcelain", ...all];
    for (const line of await git(name, status, await unfiltered(name)))
      if (line.startsWith("!! ")) unit.ignored.push(line.slice(3));
      else if (/^\?\? [^]*\/$/.test(line)) await add(`${name}/${line.slice(3, -1)}`);
    if (unit.git)
      for (const line of await git(name, ["worktree", "list", "--porcelain", "-z"]))
        if (line.startsWith(`worktree ${ROOT}/`)) await add(line.slice(`worktree ${ROOT}/`.length));
    if (unit.git && fs.existsSync(at(`${name}/.worktrees`)))
      for (const one of fs.readdirSync(at(`${name}/.worktrees`), "latin1"))
        await add(`${name}/.worktrees/${one}`);
    for (const line of await git(name, ["ls-files", "--stage", "-z"]))
      if (line.startsWith("160000 ")) await add(`${name}/${line.slice(line.indexOf("\t") + 1)}`);
  };
  const repos: string[] = [];
  const walk = (dir: string) => {
    const options = { withFileTypes: true, encoding: "latin1" } as const;
    for (const entry of fs.readdirSync(Buffer.from(`${ROOT}/${dir}`, "latin1"), options)) {
      const name = `${dir}${entry.name}`;
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(at(`${name}/.git`))) repos.push(name);
      else walk(`${name}/`);
    }
  };
  walk("");
  repos.sort();
  // Two at once: each is a walk of the whole checkout, over the share.
  const next = async () => {
    for (let name = repos.shift(); name; name = repos.shift()) await add(name);
  };
  await Promise.all([next(), next()]);
  return found;
};

/** The list of the end that receives, as it was before the first job: a .gitignore that came must
 *  not make a file here one that may go. It is kept past this VM, for a move cut short and run
 *  again, by a name the host makes up for each move, so none that a workspace wrote, or an earlier
 *  move left, is read for it. */
const kept = async (name: string) => {
  try {
    return units(fs.readFileSync(`${KEPT}${name}`, "latin1"));
  } catch {
    // (None yet; or one cut short as it was written, before any job.)
    const now = await listed();
    sh('rm -rf "$1"*', KEPT);
    fs.writeFileSync(`${KEPT}${name}`, written(now), "latin1");
    return now;
  }
};

/** `only`: these alone, of /workspaces. `whole`: each file compared by all of it. `ignored`: what git
 *  ignores there at the end that receives. `as`: rsync's flags, if not what most are done with. */
type Job = {
  from: string;
  rules?: string;
  only?: string[];
  as?: string;
  packed?: true;
  whole?: boolean;
  ignored?: string[];
};
type Way = "send" | "bring";

const plan = async (way: Way, last: boolean, name: string, marked: string[]) => {
  fs.mkdirSync(T, { recursive: true });
  const theirs = async () => {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of process.stdin) {
      if ((size += part.length) > LIST_MOST) throw new Error("the other end's list has no end");
      parts.push(part);
    }
    return size ? units(Buffer.concat(parts).toString("latin1")) : null;
  };
  const file = `${T}/to`;
  const [from, to] = await Promise.all([
    way === "send" ? listed() : theirs(),
    last ? units(fs.readFileSync(file, "latin1")) : way === "send" ? theirs() : kept(name),
  ]);
  if (!from || !to) throw new Error("the other end sent no list");
  if (!last) fs.writeFileSync(file, written(to), "latin1");
  const gits = from.filter((u) => u.git).map((u) => `${u.path}/.git`);
  const jobs: Job[] = [
    // First, and alone: jobs side by side that each make a folder's parents trip on each other.
    { from: ROOT, only: [...from.map((u) => u.path), ...gits], as: "-dlptO" },
    ...gits.map((git) => ({ from: `${ROOT}/${git}/`, packed: true as const })),
    // Size and time do not tell a file from another that was unpacked with a fixed date: the first
    // pass, beside which the workspaces run, reads them.
    ...from.map((u, i) => {
      const there = to.find((t) => t.path === u.path);
      const whole = !last && (!!there || u.git || u.worktree);
      return { from: `${ROOT}/${u.path}/`, rules: `${T}/${i}`, whole, ignored: there?.ignored };
    }),
    ...(last ? [{ from: `${CARRIED}/` }] : []),
    // (No -p: no guest of the Mac's hypervisor may change the mode of a share's own folder.)
    { from: `${ROOT}/`, rules: `${T}/rest`, as: "-rltOE" },
  ];
  for (const [name, file] of [...from.map((u, i) => [u.path, i]), ["", "rest"]])
    fs.writeFileSync(
      `${T}/${file}`,
      rules(name as string, from, to)
        .map((rule) => `${rule}\0`)
        .join(""),
      "latin1",
    );
  // Last, and alone: a file has another name until all of it is there, and the job of the checkout
  // it is in deletes what the sending end has not.
  if (last && marked.length) jobs.push({ from: ROOT, only: marked });
  writeJson(`${T}/jobs.json`, jobs);
  const unmade = from.filter((u) => (u.git || u.worktree) && !to.some((t) => t.path === u.path));
  console.log(jobs.length, gits.length, way === "send" && !last ? unmade.length : 0);
};

/** Each checkout that was not here, written by git from the .git that came: its files need not come
 *  beside its history, which has them. Its own job brings what differs, or all of it if this
 *  fails. (`name`: as kept has it.) */
const fill = async (name: string) => {
  const before = units(fs.readFileSync(`${KEPT}${name}`, "latin1"));
  const had = new Set(before.map((u) => u.path));
  // (A repository in a folder ignored here is no part of a move.)
  const stays = before.flatMap((u) =>
    u.ignored.filter((n) => n.endsWith("/")).map((n) => `${u.path}/${n}`),
  );
  const find = [ROOT, "-name", ".git", "-type", "d", "-prune", "-printf", "%P\\0"];
  const { stdout } = spawnSync("find", find, { encoding: "latin1", maxBuffer: LIST_MOST });
  const write = async (repo: string, dot: string) => {
    const trees = [[repo, dot]];
    if (fs.existsSync(at(`${dot}/worktrees`)))
      for (const id of fs.readdirSync(at(`${dot}/worktrees`), "latin1")) {
        const file = at(`${dot}/worktrees/${id}/gitdir`);
        const its = fs.existsSync(file) ? fs.readFileSync(file, "latin1") : "";
        const tree = its.replace(/\/\.git\n$/, "").slice(ROOT.length + 1);
        if (its.startsWith(`${ROOT}/`)) trees.push([tree, `${dot}/worktrees/${id}`]);
      }
    for (const [tree, dir] of trees)
      if (!had.has(tree!))
        await git(repo, ["-c", "checkout.workers=4", "checkout-index", "-a", "-q"], {
          ...(await unfiltered(repo)),
          ...{ GIT_DIR: at(dir!), GIT_WORK_TREE: at(tree!) },
        });
  };
  for (const dot of stdout.split("\0").filter(Boolean)) {
    const repo = path.dirname(dot);
    if (!stays.some((n) => `${repo}/`.startsWith(n)))
      await write(repo, dot).catch((error) => console.error(String(error).slice(0, 500)));
  }
};

/** What rsync runs to reach the other end: its command line, then its two pipes, on ours. The
 *  line holds no name (-s: names go in the stream). It ends when what comes in does, which is
 *  what rsync waits for once it has sent all. */
const REACH = `#!/bin/bash
shift; echo "$*" >&4
exec 5<&0
cat <&5 >&4 3<&- & exec cat <&3 4>&- 5<&-
`;

const client = async (way: Way, n: number) => {
  const job = readJson<Job[]>(`${T}/jobs.json`, [])[n];
  if (!job) throw new Error(`there is no job ${n}`);
  fs.writeFileSync(`${T}/reach.${n}`, REACH, { mode: 0o755 });
  // (The far end reads a name it is given as a pattern.)
  const side = (far: boolean, name: string) =>
    Buffer.from(far ? `box:${literal(name)}` : name, "latin1");
  const far = way === "bring";
  const args = [
    ...[
      "-s",
      job.as ?? "-rlptO",
      ...(job.only ? [] : ["--delete"]),
      "--mkpath",
      "--chmod=ug-s,o-t",
      "-e",
      `${T}/reach.${n}`,
    ],
    // (What REACH writes to rsync is cat's to wait on: without it, a full pipe is an error.)
    "--blocking-io",
    // To the nanosecond: git writes a branch's file again within a second, at the same size.
    "--modify-window=-1",
    // (A list that goes in parts waits for the other end at each: for 100,000 files, 40 ms away,
    // 11 s against 2. Reading every file, both ends work as the parts go.)
    job.whole ? "--checksum" : "--no-inc-recursive",
    ...(job.packed ? [] : ["-z", "--zc=zstd", "--zl=1"]),
    ...(job.rules ? ["--from0", `--filter=merge ${job.rules}`] : []),
    // (Every name, on the way to a Mac, whose disk takes Foo and foo for one: with %i, which is 11
    // characters, the names of what did not change too; -8, as they are in any locale.)
    ...(far ? ["-ii", "-8", "--out-format=%i %n"] : []),
    ...(job.only
      ? ["-R", "--ignore-missing-args", ...job.only.map((m) => side(far, `${ROOT}/./${m}`))]
      : [side(far, job.from)]),
    side(!far, job.only ? `${ROOT}/` : job.from),
  ];
  if (job.from === `${CARRIED}/`) fs.mkdirSync(CARRIED, { recursive: true });
  const child = spawn("rsync", args as string[], { stdio: ["ignore", far ? "pipe" : 2, 2, 0, 1] });
  const alike = (name: string) => name.normalize("NFC").toLowerCase();
  const seen = new Map<string, string>();
  for (const bytes of job.ignored ?? []) {
    const name = Buffer.from(bytes, "latin1").toString();
    seen.set(alike(name), name);
  }
  if (child.stdout)
    for await (const line of (await import("node:readline")).createInterface(child.stdout)) {
      if (line.startsWith("*")) continue; // (one that goes)
      const name = line.slice(12);
      const same = seen.get(alike(name));
      if (same && same !== name) console.error(`one file on a Mac: ${same} and ${name}`);
      seen.set(alike(name), name);
    }
  const code: number = await new Promise((done) =>
    child.exitCode === null ? child.on("close", (code) => done(code ?? 1)) : done(child.exitCode),
  );
  // (Where the names are that either end's rsync speaks of, if this one is shown.)
  console.error(`in ${job.from}`);
  process.exitCode = code;
};

/** The project's container in this workspace, its user and that user's home; null: the VM itself. */
const inhabited = () => {
  const home = spawnSync("getent", ["passwd", GUEST_USER], { encoding: "utf8" });
  const vm = home.stdout.split(":")[5]!;
  const env = readJson<{ containerId: string; user: string; env: string[] } | null>(
    `${vm}/.desolate-devcontainer/exec-env.json`,
    null,
  );
  const there = env && spawnSync("docker", ["inspect", env.containerId]).status === 0;
  return there
    ? {
        id: env.containerId,
        user: env.user,
        home: env.env.find((e) => e.startsWith("HOME="))?.slice(5) ?? "/root",
      }
    : { id: null, user: GUEST_USER, home: vm };
};
const sh = (script: string, ...args: string[]) => {
  const did = spawnSync("bash", ["-o", "pipefail", "-c", script, "_", ...args], {
    stdio: ["ignore", 2, "pipe"],
    encoding: "utf8",
  });
  return did.status === 0 ? null : did.stderr.trim() || `exit ${did.status}`;
};

/** Where an entry of the list of what is carried is kept: `home/` or `root/`, and its path. */
const placed = (entry: string) =>
  entry.startsWith("~/") ? `home/${entry.slice(2)}` : `root${entry}`;

const out = (workspace: string, entries: string[]) => {
  spawnSync("systemctl", ["start", "docker.socket"]);
  const { id, home } = inhabited();
  // (A conversation is whole on the disk only once what writes it has ended.)
  if (id) sh('docker stop "$1"', id);
  const [to, temp] = [`${CARRIED}/${workspace}`, fs.mkdtempSync("/var/tmp/carry-")];
  for (const entry of entries.filter((e) => !e.startsWith("!"))) {
    const from = entry.replace(/^~/, home);
    const into = path.dirname(`${temp}/${placed(entry)}`);
    const copy = id ? 'docker cp "$3:$1" -' : 'tar -C "${1%/*}/" -c "${1##*/}"';
    const wrong = sh(`mkdir -p "$2" && ${copy} | tar -x -C "$2"`, from, into, id ?? "");
    if (wrong && !/Could not find the file|No such file/.test(wrong))
      throw new Error(`${entry}: ${wrong}`);
  }
  // Its owners stay behind (a share has one), and what was deleted since goes from the copy too;
  // unless what came is not in this workspace yet, as it has not started since: the newer stays.
  const waits = fs.existsSync(`${to}/arrived`);
  const without = entries.filter((e) => e.startsWith("!")).map((e) => placed(e.slice(1)));
  for (const left of without) fs.rmSync(`${to}/${left}`, { recursive: true, force: true });
  const wrong = sh(
    // (Written by root, which may write over whatever is there; then given to who reads it, on a
    // share that has owners.)
    `mkdir -p "$2" && rsync -rlpt --chmod=ug-s,o-t,u+rwX "\${@:3}" "$1/" "$2/" && { chown -R ${GUEST_USER} "$2" 2>/dev/null || :; }`,
    ...[temp, to, waits ? "--update" : "--delete"],
    ...without.map((left) => `--exclude=/${literal(left)}`),
  );
  fs.rmSync(temp, { recursive: true, force: true });
  if (wrong) throw new Error(wrong);
};

/** What was carried here, put into the workspace as its user: added and replaced, none deleted. */
const taken = (workspace: string) => {
  const from = `${CARRIED}/${workspace}`;
  if (!fs.existsSync(`${from}/arrived`)) return;
  // (devcontainer.ts's word. Put in the VM's own home, it would be where nothing looks for it.)
  if (readJson("/run/desolate/devcontainer.json", { state: "" }).state === "failed")
    throw new Error("it waits for the devcontainer to come up: start the workspace again then");
  const { id, user, home } = inhabited();
  const as = id ? 'docker exec -i -u "$3" "$4"' : 'runuser -u "$3" --';
  for (const [part, to] of [
    ["home", home],
    ["root", "/"],
  ])
    if (fs.existsSync(`${from}/${part}`)) {
      const files = 'cd "$1" && find . ! -type d -print0 | tar -c --null -T -';
      const wrong = sh(`${files} | ${as} tar -x -C "$2"`, `${from}/${part}`, to!, user, id ?? "");
      if (wrong) throw new Error(`what was carried did not all go in: ${wrong}`);
    }
  fs.rmSync(`${from}/arrived`, { force: true });
};

const main = async ([command, ...args]: string[]) => {
  if (command === "list")
    process.stdout.write(
      Buffer.from(written(await (args[0] ? kept(args[0]) : listed())), "latin1"),
    );
  else if (command === "plan")
    await plan(args[0] as Way, args[1] === "last", args[2]!, args.slice(3));
  else if (command === "fill") await fill(args[0]!);
  else if (command === "client") await client(args[0] as Way, Number(args[1]));
  else if (command === "stayed") {
    const all = (await listed()).flatMap((u) =>
      u.ignored.map((name) => `${ROOT}/${u.path}/${name}`),
    );
    const size = spawnSync("du", ["-sk", "--files0-from=-"], {
      input: Buffer.from(all.filter((name) => !name.endsWith("/.worktrees/")).join("\0"), "latin1"),
      maxBuffer: LIST_MOST,
      encoding: "utf8",
    });
    const rows = size.stdout.split("\n").filter(Boolean);
    rows.sort((a, b) => parseInt(b) - parseInt(a));
    console.log(rows.slice(0, 20).join("\n").replaceAll(`${ROOT}/`, ""));
  } else if (command === "arrived")
    for (const entry of fs.readdirSync(CARRIED, { withFileTypes: true }))
      if (entry.isDirectory()) fs.writeFileSync(`${CARRIED}/${entry.name}/arrived`, "");
  if (command === "out") out(args[0]!, args.slice(1));
  if (command === "in") taken(args[0]!);
};

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)
  await main(process.argv.slice(2)).catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
