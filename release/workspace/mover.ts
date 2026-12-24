// What runs in a domain's mover: the short-lived VM, at each end, in which all of a move's work on
// the domain's files is done (host/move.ts makes it, and passes the bytes between the two). What
// the other end sends can make it do what a workspace of the domain can do, and no more.
//
//   list                   this end's checkouts, and what git ignores in each, for `plan`
//   plan <send|bring> <last|first> [<marked path>...]    the other end's list on stdin
//                          prints how many jobs there are: one rsync for each checkout, each .git
//   client <send|bring> <n>        a job's rsync, over stdin and stdout, to the other end's `server`
//   stayed                 the largest of what git ignores here, with sizes
//   arrived                the carried files came whole: each workspace takes them as it starts
// and in a workspace's own VM, for what is carried from outside the repositories:
//   out <workspace> <entry>...     as root, its container stopped    in <workspace>
//
// The client is always the Mac's: that rsync ended with 0 is how the Mac knows that all came.
import { execFile, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { readJson, writeJson } from "../shared/json.ts";
import { GUEST_USER } from "../host/vm/types.ts";
import type { Expect, Invoke, Table, Throws } from "../../suede.nests/dsl.import.meta.vitest.ts";

const ROOT = "/workspaces";
const CARRIED = "/desolate/cache/carried";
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
    ...ignored(from).map((n) => `- /${literal(n)}`),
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
  export type Folder = Expect<Names<"b\\c/">, "=", ["P /b\\\\c/***"]>;
}

/** The most of the other end's list that is read: more is no list of a domain's. */
const LIST_MOST = 256 * 1024 * 1024;
const git = async (dir: string, ...args: string[]) => {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  const options = { encoding: "latin1", maxBuffer: LIST_MOST, env } as const;
  const said = await promisify(execFile)("git", ["-C", at(dir), ...args], options);
  return said.stdout.split("\0").filter(Boolean);
};
const at = (name: string) => Buffer.from(`${ROOT}/${name}`, "latin1").toString();

/** This end's checkouts: the repositories where desolate and a person put them (two folders deep
 *  at most), and each one's worktrees and submodules, wherever they are. One in another place goes
 *  as plain files. A checkout git cannot list ends the move: what must be kept is not known. */
const listed = async (): Promise<Unit[]> => {
  const found: Unit[] = [];
  const add = async (name: string, worktree = false, loose = false): Promise<void> => {
    if (found.some((u) => u.path === name)) return;
    const git_ = fs.lstatSync(at(`${name}/.git`), { throwIfNoEntry: false });
    if (!git_) return;
    const unit: Unit = { path: name, worktree, git: git_.isDirectory(), ignored: [] };
    found.push(unit);
    unit.ignored = await git(
      name,
      ...["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    ).catch((error: Error) => (loose ? [] : Promise.reject(error)));
    if (unit.git)
      for (const line of await git(name, "worktree", "list", "--porcelain", "-z"))
        if (line.startsWith(`worktree ${ROOT}/`))
          await add(line.slice(`worktree ${ROOT}/`.length), true);
    // One its repository no longer has is a worktree still: a move cut short after .git came
    // leaves such a folder, which is to go.
    if (unit.git && fs.existsSync(at(`${name}/.worktrees`)))
      for (const one of fs.readdirSync(at(`${name}/.worktrees`), "latin1"))
        await add(`${name}/.worktrees/${one}`, true, true);
    if (fs.existsSync(at(`${name}/.gitmodules`)))
      for (const line of await git(name, "ls-files", "--stage", "-z"))
        if (line.startsWith("160000 ")) await add(`${name}/${line.slice(line.indexOf("\t") + 1)}`);
  };
  const top = spawnSync("find", [ROOT, "-mindepth", "2", "-maxdepth", "3", "-name", ".git"], {
    encoding: "latin1",
  });
  const repos = top.stdout.split("\n").filter(Boolean).sort();
  // Two at once: each is a walk of the whole checkout, over the share.
  const next = async () => {
    for (let r = repos.shift(); r; r = repos.shift())
      await add(r.slice(ROOT.length + 1, -"/.git".length));
  };
  await Promise.all([next(), next()]);
  return found;
};

/** `only`: these alone, of /workspaces (`folders`: each without what is in it). */
type Job = { from: string; rules?: string; only?: string[]; folders?: true; packed?: true };
type Way = "send" | "bring";

const plan = async (way: Way, last: boolean, marked: string[]) => {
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
  // What the receiving end ignores is asked once, before the first job: a .gitignore that came
  // with it must not make a file there one that may go.
  const kept = readJson<Unit[] | null>(`${T}/kept.json`, null);
  const [mine, other] = await Promise.all([way === "bring" && kept ? kept : listed(), theirs()]);
  const [from, to] = way === "send" ? [mine, kept ?? other] : [other, mine];
  if (!from || !to) throw new Error("the other end sent no list");
  writeJson(`${T}/kept.json`, to);
  const gits = from.filter((u) => u.git).map((u) => `${u.path}/.git`);
  const jobs: Job[] = [
    // First, and alone: jobs side by side that each make a folder's parents trip on each other.
    { from: ROOT, only: [...from.map((u) => u.path), ...gits], folders: true },
    ...gits.map((git) => ({ from: `${ROOT}/${git}/`, packed: true as const })),
    ...from.map((u, i) => ({ from: `${ROOT}/${u.path}/`, rules: `${T}/${i}` })),
    { from: `${ROOT}/`, rules: `${T}/rest` },
  ];
  for (const [name, file] of [...from.map((u, i) => [u.path, i]), ["", "rest"]])
    fs.writeFileSync(
      `${T}/${file}`,
      rules(name as string, from, to)
        .map((rule) => `${rule}\0`)
        .join(""),
      "latin1",
    );
  if (last && marked.length) jobs.push({ from: ROOT, only: marked });
  if (last) jobs.push({ from: `${CARRIED}/` });
  writeJson(`${T}/jobs.json`, jobs);
  console.log(jobs.length);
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
  const side = (far: boolean, name: string) => Buffer.from(far ? `box:${name}` : name, "latin1");
  const far = way === "bring";
  const args = [
    ...[
      "-s",
      job.folders ? "-dlptO" : "-rlptO",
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
    ...(job.packed ? [] : ["-z", "--zc=zstd", "--zl=1"]),
    ...(job.rules ? ["--from0", `--filter=merge ${job.rules}`] : []),
    // (Every name, on the way to a Mac, whose disk takes Foo and foo for one.)
    ...(far ? ["-ii", "--out-format=%n"] : []),
    ...(job.only
      ? ["-R", "--ignore-missing-args", ...job.only.map((m) => side(far, `${ROOT}/./${m}`))]
      : [side(far, job.from)]),
    side(!far, job.only ? `${ROOT}/` : job.from),
  ];
  if (job.from === `${CARRIED}/`) fs.mkdirSync(CARRIED, { recursive: true });
  const child = spawn("rsync", args as string[], { stdio: ["ignore", far ? "pipe" : 2, 2, 0, 1] });
  const seen = new Map<string, string>();
  if (child.stdout)
    for await (const line of (await import("node:readline")).createInterface(child.stdout)) {
      const key = line.normalize("NFC").toLowerCase();
      const same = seen.get(key);
      if (same && same !== line) console.error(`one file on a Mac: ${same} and ${line}`);
      seen.set(key, line);
    }
  process.exitCode = await new Promise((done) =>
    child.exitCode === null ? child.on("close", (code) => done(code ?? 1)) : done(child.exitCode),
  );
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
  const without = entries.filter((e) => e.startsWith("!"));
  const wrong = sh(
    'mkdir -p "$2" && rsync -rlpt --chmod=ug-s,o-t,u+rwX "${@:3}" "$1/" "$2/"',
    ...[temp, to, waits ? "--update" : "--delete"],
    ...without.map((e) => `--exclude=/${literal(placed(e.slice(1)))}`),
  );
  fs.rmSync(temp, { recursive: true, force: true });
  if (wrong) throw new Error(wrong);
};

/** What was carried here, put into the workspace as its user: added and replaced, none deleted. */
const taken = (workspace: string) => {
  const from = `${CARRIED}/${workspace}`;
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
  if (command === "list") process.stdout.write(Buffer.from(written(await listed()), "latin1"));
  else if (command === "plan") await plan(args[0] as Way, args[1] === "last", args.slice(2));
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
