// A domain sent to a box and brought back: its repositories with the work in them that no commit
// holds, and the files marked to go with them (a conversation with an agent). Its files are read
// and written in a VM of the domain at each end, its mover (workspace/mover.ts), and rsync runs
// between the two; this process passes the bytes. It reads no name out of them, runs no git and
// opens no archive: what a box sends reaches what a workspace of the domain reaches, no more. Of
// the box itself it takes an exit code, and lines to show.
//
// The Mac's files stay where they are while the domain is away, and what comes back is put
// together beside them, so a move that stops anywhere leaves the Mac as it was.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EXIT, refuse } from "../shared/exit.ts";
import { readJson, writeJson } from "../shared/json.ts";
import { formatBytes } from "../shared/limits.ts";
import { withLock } from "../shared/lock.ts";
import { isSlug, parseRepo } from "../shared/names.ts";
import type { WorkspacePlan } from "../shared/plan.ts";
import { run, started } from "../shared/run.ts";
import { printable, printableLines } from "../shared/text.ts";
import { quoted, sshTo } from "./boxes.ts";
import { because } from "./failures.ts";
import { guest, INSTANCE, paths, RELEASE_DIR } from "./paths.ts";
import {
  backend,
  changeSecrets,
  ensureProxyUser,
  revealSecret,
  ROOT_VM,
  rootctl,
} from "./stack.ts";
import { runStreamed } from "./vm/stream.ts";
import * as workspaces from "./workspaces.ts";
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

type Out = (line: string) => void;
/** A program started at one end, its three pipes here. */
type Start = (argv: string[]) => ChildProcess;

/** What this end keeps of a domain's moves. `away`: where it is, when not here; `leaving`: all of it
 *  is there, and that the box took it over is not known here yet. `at`: when the mirrors were last
 *  sent, by this machine's clock, which their files' times are in. */
type Moved = {
  away?: string;
  leaving?: true;
  box?: string;
  at?: number;
  carry?: string[];
  stayed?: string;
};
const FILES = path.join(paths.state, "moved");
/** `away`, on a box: no box's name (a slug). */
const HOME = "(home)";
const fileOf = (domain: string) => path.join(FILES, `${domain}.json`);
const movedOf = (domain: string) => readJson<Moved>(fileOf(domain), {});
const note = (domain: string, change: Moved) =>
  writeJson(fileOf(domain), { ...movedOf(domain), ...change });
export const forgetMoves = (domain: string) => fs.rmSync(fileOf(domain), { force: true });

export const awayOn = (box: string) =>
  (fs.existsSync(FILES) ? fs.readdirSync(FILES) : [])
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .filter((domain) => movedOf(domain).away === box);

const ifLost = (domain: string) =>
  `; or, if that box is lost: desolate domain ${domain} bring --without-box`;

/** A domain that is not here is used by nothing here: work begun on both copies would be lost from
 *  one of them. Asked where a workspace is made, found or removed (workspaces.ts) and where a
 *  repository joins or leaves a domain, so a click and another program's ask meet it too. */
export const refuseAway = (domain: string, removing = false) => {
  const { away, leaving } = isSlug(domain) ? movedOf(domain) : ({} as Moved);
  if (away === HOME && !removing)
    refuse(
      `the domain ${domain} is on the Mac it came from`,
      `send it from there; or remove what is left of it here: desolate rm ${domain}/<workspace>, then desolate rm ${domain} --discard`,
    );
  if (away === HOME) return;
  if (leaving)
    refuse(
      `the domain ${domain} was being sent to the box ${away}, and its files are there`,
      `desolate domain ${domain} send --to ${away}${ifLost(domain)}`,
      EXIT.busy,
    );
  if (away)
    refuse(
      `the domain ${domain} is on the box ${away}`,
      `desolate box run ${away} -- <the same>, or bring it back: desolate domain ${domain} bring${ifLost(domain)}`,
      EXIT.busy,
    );
};
/** Said beside a stopped workspace on the dashboard (daemon.ts). */
export const awayNotes = (domain = "") => {
  const { away } = isSlug(domain) ? movedOf(domain) : {};
  return away
    ? [`its domain is on ${away === HOME ? "the Mac it came from" : `the box ${away}`}`]
    : [];
};

/** What goes with a domain from outside its repositories unless its person says otherwise: Claude
 *  Code's conversations and settings. Not its sign-in, nor what is of one machine: caches, and
 *  backups of a file that may hold a key. */
const CARRY = [
  "~/.claude",
  ...[".credentials.json", "backups", "cache", "debug", "ide", "session-env", "sessions"].map(
    (name) => `!~/.claude/${name}`,
  ),
  ...["shell-snapshots", "statsig", "telemetry"].map((name) => `!~/.claude/${name}`),
];
const carryOf = (domain: string) => movedOf(domain).carry ?? CARRY;

/** What an entry of the list is: a path in each workspace's own home or container, a path in a
 *  repository that git ignores, or a secret. */
export const kindOf = (entry: string): "carried" | "marked" | "secret" | null => {
  if (/^secret:[A-Z][A-Z0-9_-]{7,63}$/.test(entry)) return "secret";
  if (/[\0-\x1f\x7f]|(^|\/)\.\.?(\/|$)|\/\/|\/$/.test(entry)) return null;
  if (/^!?(~\/|\/)./.test(entry)) return "carried";
  return /^[\w.-]+\/[\w.-]+\/./.test(entry) ? "marked" : null;
};

declare namespace kindOf {
  export type Kinds = Table<
    typeof kindOf,
    [
      [args: [entry: "~/notes"], expected: "carried"],
      [args: [entry: "!~/.claude/cache"], expected: "carried"],
      [args: [entry: "/data/x"], expected: "carried"],
      [args: [entry: "acme/web/.env"], expected: "marked"],
      [args: [entry: "secret:ACME-API-KEY"], expected: "secret"],
      /** nothing that climbs, and no whole home, root or repository */
      [args: [entry: "~/../x"], expected: null],
      [args: [entry: "acme/web/../../x"], expected: null],
      [args: [entry: "~/"], expected: null],
      [args: [entry: "acme/web"], expected: null],
    ]
  >;
}

const carry = (domain: string, [verb, entry = ""]: string[], out: Out) => {
  const now = carryOf(domain);
  if (verb && !kindOf(entry))
    refuse(
      `'${entry}' is not something to carry`,
      "a path outside the repositories (~/notes, /data/x; !~/notes/tmp to leave out), an ignored file in one (<owner>/<repo>/.env), or secret:<NAME>",
      EXIT.usage,
    );
  if (verb === "add") note(domain, { carry: [...new Set([...now, entry])] });
  if (verb === "remove") note(domain, { carry: now.filter((e) => e !== entry) });
  for (const e of carryOf(domain)) out(e);
  const { stayed } = movedOf(domain);
  if (stayed) out(`stayed here the last time, as git ignores them (KiB):\n${stayed}`);
};

const NODE = ["node", "--disable-warning=ExperimentalWarning"];
const MOVER = [...NODE, `${guest.release}/workspace/mover.ts`];
/** (As long as a workspace's VM name, and never one: "m" is not hex.) */
const moverVm = (domain: string) =>
  `dsl-${INSTANCE}-m${createHash("sha256").update(domain).digest("hex").slice(0, 9)}`;

/** Every few seconds, for as long as the mover lives, its kernel lets go of the files it has read.
 *  A share's file that a guest remembers is one the Mac holds open, of the 263,168 it can: a
 *  domain of so many files would stop every program on it. */
const FORGET = `setsid sh -c 'while echo 2 >/proc/sys/vm/drop_caches; do sleep 1; done' >/dev/null 2>&1 </dev/null &`;

const openMover = async (domain: string, files = paths.domainRepos(domain)): Promise<Start> => {
  const b = backend();
  const vm = moverVm(domain);
  const { repos } = await rootctl("domain.show", { slug: domain }, { quiet: true });
  const size = { cpus: Math.min(4, os.cpus().length), memoryMiB: 4096, diskGiB: 30 };
  const spec = workspaces.specOf({ vm, domain, workspace: "mover", size } as WorkspacePlan, repos);
  await b.destroy(vm);
  await b.create({
    ...spec,
    shares: spec.shares.map((s) => (s.guest === guest.workspaces ? { ...s, host: files } : s)),
  });
  await b.start(vm);
  await b.exec(vm, ["sh", "-c", FORGET], { root: true });
  return (argv) => b.spawn(vm, argv);
};

/** The other end's half of a job: rsync's server, by the line the Mac's mover sends first. */
const SERVER = [
  "bash",
  "-c",
  'set -f; read -r line; [[ $line == "rsync --server "* ]] && exec $line',
];

/** One program here, given what one there says; `both`: and that one what this one says, which else
 *  is given nothing. It is over when the one here is: its exit code, the start of what it printed
 *  (`answer`), and the end of what either said on stderr. */
export const joined = async (
  here: ChildProcess,
  there: ChildProcess | null,
  both: boolean,
  meter = { bytes: 0 },
) => {
  let [answer, said] = ["", ""];
  for (const child of [here, there]) {
    child?.stdin!.on("error", () => {});
    child?.stderr!.on("data", (chunk: Buffer) => (said = `${said}${chunk}`.slice(-20_000)));
    child?.stdout!.on("data", (chunk: Buffer) => (meter.bytes += chunk.length));
  }
  if (there) there.stdout!.pipe(here.stdin!);
  else here.stdin!.end();
  if (both) here.stdout!.pipe(there!.stdin!);
  else there?.stdin!.end();
  here.stdout!.on("data", (chunk: Buffer) => (answer = `${answer}${chunk}`.slice(0, 100)));
  const code = await new Promise<number>((done) => here.on("close", (c) => done(c ?? 1)));
  there?.kill();
  return { code, answer, said };
};

type Way = "send" | "bring";
/** Everything once over, a few jobs at a time. A first pass runs beside the domain's own programs,
 *  so a file that went as it was read (24) or could not be (23) is the last pass's to bring. */
export const pass = async (
  here: Start,
  there: Start,
  way: Way,
  last: boolean,
  marked: string[],
  out: Out,
) => {
  const from = Date.now();
  const meter = { bytes: 0 };
  const failed = (said: string) =>
    refuse(because("the files did not all go", "move", said), "the same again: it goes on");
  // Sending, the last pass needs no list from there: what stays there was asked in the first.
  const list = way === "bring" || !last ? there([...MOVER, "list"]) : null;
  const how = [...MOVER, "plan", way, last ? "last" : "first", ...marked];
  const plan = await joined(here(how), list, false, meter);
  const jobs = Number(plan.answer);
  if (plan.code !== 0 || !Number.isInteger(jobs) || jobs > 100_000) failed(plan.said);
  let next = 0;
  const beat = setInterval(
    () => out(`  ... ${next} of ${jobs} parts, ${formatBytes(meter.bytes)}`),
    15_000,
  );
  const work = async (most: number) => {
    while (next < most) {
      const job = here([...MOVER, "client", way, String(next++)]);
      const { code, said } = await joined(job, there(SERVER), true, meter);
      if (code !== 0 && (last || ![23, 24].includes(code))) failed(said);
      for (const line of said.match(/^one file on a Mac: .*$/gm) ?? [])
        if (last) out(`! ${printable(line)}`);
    }
  };
  try {
    await work(1); // (the first makes the others' folders)
    await Promise.all(Array.from({ length: 4 }, () => work(jobs)));
  } finally {
    next = jobs;
    clearInterval(beat);
  }
  out(
    `${last ? "what changed since" : "everything"}: ${formatBytes(meter.bytes)} in ${((Date.now() - from) / 1000).toFixed(1)} s`,
  );
};

/** The domain's workspaces by whether they run; refuses to stop any unless told it may. */
const running = async (domain: string, stop: boolean, again: string) => {
  const { workspaces: all } = await rootctl("domain.show", { slug: domain }, { quiet: true });
  const vms = new Map((await backend().list()).map((vm) => [vm.name, vm.status]));
  const ran = all.filter((w) => vms.get(w.vm) === "running");
  if (ran.length && !stop) {
    let agents: { workspace: string; name: string; state: string }[] = [];
    await (await import("./agent.ts")).list(domain, (line) => (agents = JSON.parse(line)), true);
    const at = agents.filter((a) => a.state === "running").map((a) => `${a.workspace} (${a.name})`);
    refuse(
      `${ran.map((w) => `${domain}/${w.workspace}`).join(", ")} would be stopped${at.length ? `, with the agents at work in ${at.join(", ")}` : ""}`,
      again,
      EXIT.busy,
    );
  }
  return { ran, stopped: all.filter((w) => vms.get(w.vm) === "stopped") };
};

/** Each workspace's marked files, put in the domain's cache by its own VM, which is then stopped. */
const collect = async (
  domain: string,
  from: { vm: string; workspace: string }[],
  entries: string[],
) => {
  const b = backend();
  for (const { vm, workspace } of from) {
    const ran = (await b.info(vm)).status === "running";
    if (!ran) await b.start(vm);
    const did = await b.exec(vm, [...MOVER, "out", workspace, ...entries], { root: true });
    if (ran) await workspaces.stop(`${domain}/${workspace}`, () => {});
    else await b.stop(vm);
    if (did.code !== 0)
      refuse(
        because(`what to carry from ${domain}/${workspace} was not collected`, "carry", did.stderr),
        `desolate domain ${domain} carry`,
      );
  }
};

/** What came for a workspace from outside its repositories, put in it by its own VM once its
 *  container is there (workspaces.ts startServices). Answers what is wrong, or "". */
export const takeIn = async ({ domain, workspace, vm }: WorkspacePlan): Promise<string> => {
  if (!fs.existsSync(path.join(paths.domainCache(domain), "carried", workspace, "arrived")))
    return "";
  const did = await backend().exec(vm, [...MOVER, "in", workspace], { root: true });
  return did.code === 0 ? "" : `; ${because("what was carried", "carry", did.stderr)}`;
};

/** Both ends are of one release: their movers and their words to each other are. */
const version = () =>
  createHash("sha256")
    .update(fs.readFileSync(path.join(RELEASE_DIR, "workspace/mover.ts")))
    .update(fs.readFileSync(path.join(RELEASE_DIR, "host/move.ts")))
    .digest("hex");

const reach = (box: string, out: Out) => {
  const ssh = sshTo(box);
  // In the background, with none of our pipes: it would hold them open after us.
  spawnSync("ssh", ["-MNf", ...ssh], { stdio: "ignore" });
  const line = (op: string, domain: string) =>
    `desolate box-end ${quoted([op, domain, version()])}`;
  return {
    start: (op: string, domain: string) => started("ssh", [...ssh, line(op, domain)], {}),
    /** One step there, its lines shown; `fine`, exit codes that are answers. */
    ask: async (op: string, domain: string, input: unknown = {}, fine: number[] = []) => {
      const did = await runStreamed("ssh", [...ssh, line(op, domain)], {
        input: JSON.stringify(input),
        lines: (text) => out(`  ${box}: ${printable(text, 500)}`),
      });
      if (did.code === 255)
        refuse(
          because(`the box ${box} was not reached`, "box", did.stderr),
          `the same again, once it is${movedOf(domain).away ? ifLost(domain) : ""}`,
        );
      if (did.code !== 0 && !fine.includes(did.code))
        refuse(because(`the box ${box}`, "box", did.stderr), "the same again, once that is right");
      return did.code;
    },
    close: () => spawnSync("ssh", ["-O", "exit", ...ssh], { stdio: "ignore" }),
  };
};
type Reach = ReturnType<typeof reach>;

/** The mirrors, from this root VM to the box's: all but the objects, and the objects made since
 *  `since`. One way: what holds the keys here reads nothing of a box. */
const mirrors = async (box: Reach, domain: string, repos: string[], since: number) => {
  const pack = `cd ${guest.mirrors} && find "\${@:2}" \\( ! -path '*/objects/*' -o -type f -newerct "@$1" \\) -print0 | tar -c --no-recursion --null -T -`;
  const dirs = repos.map((repo) => `${parseRepo(repo)!.owner}/${parseRepo(repo)!.name}.git`);
  const from = backend().spawn(ROOT_VM, [
    "bash",
    "-o",
    "pipefail",
    "-c",
    pack,
    "_",
    `${since}`,
    ...dirs,
  ]);
  const to = box.start("mirrors", domain);
  const ended = new Promise((done) => from.on("close", done));
  const { code, said } = await joined(to, from, false);
  if (code !== 0 || (await ended) !== 0)
    refuse(because("the mirrors did not go", "move", said), "the same again: it goes on");
};

const send = async (domain: string, to: string, stop: boolean, out: Out) => {
  const again = `desolate domain ${domain} send --to ${to} --stop`;
  const { ran, stopped } = await running(domain, stop, again);
  const shown = await rootctl("domain.show", { slug: domain }, { quiet: true });
  const entries = carryOf(domain);
  const of = (kind: string) => entries.filter((e) => kindOf(e) === kind);
  const box = reach(to, out);
  const b = backend();
  try {
    if (movedOf(domain).leaving) return await handOver(box, domain, ran, out);
    let at = Math.floor(Date.now() / 1000);
    const was = movedOf(domain);
    const since = was.box === to && was.at ? was.at : 0;
    const has = await box.ask("open", domain, { title: shown.title, since, to }, [3]);
    await mirrors(box, domain, shown.repos, has === 3 ? 0 : since);
    const [here] = await Promise.all([openMover(domain), box.ask("adopt", domain, shown.repos)]);
    const there: Start = (argv) => box.start(argv === SERVER ? "server" : "list", domain);
    // (What stayed is looked at beside the first pass: sizes take a while.)
    const stayed = b.exec(moverVm(domain), [...MOVER, "stayed"], { maxBytes: 65_536 });
    await pass(here, there, "send", false, of("marked"), out);
    await collect(domain, stopped, of("carried"));
    const paused = Date.now();
    if (ran.length) out(`stopping ${ran.map((w) => w.workspace).join(", ")}`);
    await collect(domain, (await running(domain, true, again)).ran, of("carried"));
    const first = at;
    at = Math.floor(Date.now() / 1000);
    await mirrors(box, domain, shown.repos, first);
    await pass(here, there, "send", true, of("marked"), out);
    // From here it is not used here, whatever this process meets: at no moment do both ends hold
    // it for theirs. Sent again, it goes on from here.
    const now = { stayed: printableLines((await stayed).stdout.trim()), leaving: true as const };
    note(domain, { ...now, away: to, box: to, at });
    await b.destroy(moverVm(domain));
    out(`nothing could be used for ${Math.round((Date.now() - paused) / 1000)} s`);
    await handOver(box, domain, ran, out);
  } finally {
    await b.destroy(moverVm(domain));
    box.close();
  }
};

/** The end of a send: the box is told the domain's rules, takes it for its own, and makes its
 *  workspaces. */
const handOver = async (box: Reach, domain: string, ran: { vm: string }[], out: Out) => {
  const { box: to, at } = movedOf(domain);
  const entries = carryOf(domain);
  const shown = await rootctl("domain.show", { slug: domain }, { quiet: true });
  const listed = await rootctl("secret.list", { domain }, { quiet: true });
  const secrets = [];
  for (const { name, hosts, headers } of listed)
    if (entries.includes(`secret:${name}`))
      secrets.push({ name, hosts, headers, value: await revealSecret(domain, name) });
  const mine = (key: string) =>
    spawnSync("git", ["config", "--global", key], { encoding: "utf8" }).stdout?.trim() ?? "";
  await box.ask("rules", domain, {
    secrets,
    policy: await rootctl("net.policy", { domain }, { quiet: true }),
    author: { name: mine("user.name"), email: mine("user.email") },
    at,
  });
  // What the last move kept here goes: this one's copy is the backup.
  for (const old of ["repos.before", "repos.coming"])
    fs.rmSync(path.join(paths.domain(domain), old), { recursive: true, force: true });
  note(domain, { leaving: undefined });
  out(
    `${domain} is on ${to}. Making its workspaces there (a devcontainer is built anew: minutes, the first time).`,
  );
  const kept = listed.filter((s) => !entries.includes(`secret:${s.name}`)).map((s) => s.name);
  if (kept.length)
    out(
      `secrets that stayed: ${kept.join(", ")} (to take one: desolate domain ${domain} carry add secret:<NAME>)`,
    );
  const plans = shown.workspaces.map(({ workspace, checkouts, env, vm }) => ({
    ...{ name: workspace, env, ran: ran.some((w) => w.vm === vm) },
    checkouts: checkouts.map((c) =>
      c.kind === "main" ? `${c.repo}=main` : `${c.repo}=worktree:${c.branch}`,
    ),
  }));
  await box.ask("settle", domain, plans);
  out(
    `next: desolate box run ${to} -- exec ${domain}/<workspace> -- <command>\n      desolate domain ${domain} bring     back to this Mac`,
  );
};

/** A folder's copy, sharing its blocks until one is changed (APFS): in one call for the whole of
 *  it, which `cp` has no flag for (8.8 s where `cp -c` took 42, 228,000 files), then by `cp`. */
const cloned = async (from: string, to: string) => {
  const half = `${to}.half`;
  const script = `ObjC.bindFunction("clonefile", ["int", ["char *", "char *", "int"]]); function run(a) { return $.clonefile(a[0], a[1], 1) }`;
  fs.rmSync(half, { recursive: true, force: true });
  const mac = process.platform === "darwin";
  const did = mac && (await run("osascript", ["-l", "JavaScript", "-e", script, from, half]));
  if (!did || did.stdout.trim() !== "0") {
    fs.rmSync(half, { recursive: true, force: true });
    const copied = await run("cp", [mac ? "-cRP" : "-a", from, half]);
    if (copied.code !== 0)
      refuse(
        because("the domain's files were not copied", "move", copied.stderr),
        "desolate doctor",
      );
  }
  fs.renameSync(half, to);
};

const bring = async (domain: string, stop: boolean, lost: boolean, out: Out) => {
  const { away, at } = movedOf(domain);
  if (!away) refuse(`the domain ${domain} is here`, `desolate up ${domain}`);
  const entries = carryOf(domain);
  const of = (kind: string) => entries.filter((e) => kindOf(e) === kind);
  const [repos, coming, before] = ["repos", "repos.coming", "repos.before"].map((name) =>
    path.join(paths.domain(domain), name),
  ) as [string, string, string];
  // (Stopped between the two renames below: the first, undone.)
  if (!fs.existsSync(repos)) fs.renameSync(before, repos);
  if (lost) {
    // (Stopped after both: all of it had come, and only the box was still to be told.)
    out(
      fs.existsSync(before)
        ? `all that was on ${away} had come: ${domain} is here with it`
        : `${domain} is here as it was sent to ${away}, ${new Date(at! * 1000).toLocaleString()}. What was done on ${away} since is not in it.`,
    );
    for (const half of [coming, `${coming}.half`])
      fs.rmSync(half, { recursive: true, force: true });
    note(domain, { away: undefined, leaving: undefined });
    return out(`next: desolate start ${domain}/<workspace>`);
  }
  const box = reach(away!, out);
  try {
    await box.ask("ready", domain, { stop });
    if (!fs.existsSync(coming)) await cloned(repos, coming);
    const here = await openMover(domain, coming);
    const there: Start = (argv) => box.start(argv === SERVER ? "server" : "list", domain);
    await pass(here, there, "bring", false, of("marked"), out);
    await box.ask("leave", domain, of("carried"));
    await pass(here, there, "bring", true, of("marked"), out);
    const marked = await backend().exec(moverVm(domain), [...MOVER, "arrived"]);
    if (marked.code !== 0)
      refuse(because("the last step", "move", marked.stderr), "the same again");
    await backend().destroy(moverVm(domain));
    // (There is a `before` already if this was stopped after its renames: that one is the Mac's.)
    const old = fs.existsSync(before) ? `${coming}.half` : before;
    fs.rmSync(old, { recursive: true, force: true });
    fs.renameSync(repos, old);
    fs.renameSync(coming, repos);
    if (old !== before) fs.rmSync(old, { recursive: true, force: true });
    // (The box's lets go first: at no moment do both ends hold it for theirs.)
    await box.ask("gone", domain);
    note(domain, { away: undefined });
    out(`${domain} is here again. As it was before: ${before}, until it is sent again.`);
    out(`next: desolate start ${domain}/<workspace>`);
  } finally {
    await backend().destroy(moverVm(domain));
    box.close();
  }
};

/** `desolate domain <d> send | bring | carry`. */
export const moveCommand = async (
  [domain = "", verb, ...rest]: string[],
  values: Record<string, unknown>,
  out: Out,
) => {
  await rootctl("domain.show", { slug: domain }, { quiet: true });
  if (verb === "carry") return carry(domain, rest, out);
  const { away, leaving } = movedOf(domain);
  const lost = values["without-box"] === true;
  if (leaving && (verb === "bring" ? !lost : values.to !== away)) refuseAway(domain);
  if (verb === "send" && ((away && !leaving) || !values.to))
    refuse(
      away ? `the domain ${domain} is on the box ${away}` : "send it to which box?",
      away ? `desolate domain ${domain} bring` : `desolate domain ${domain} send --to <box>`,
      EXIT.usage,
    );
  const work = () =>
    verb === "send"
      ? send(domain, String(values.to), values.stop === true, out)
      : bring(domain, values.stop === true, lost, out);
  // (A mover is for the move alone: stopped by hand, it goes too.)
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () =>
      backend()
        .destroy(moverVm(domain))
        .finally(() => process.exit(EXIT.failed)),
    );
  await withLock(path.join(FILES, `${domain}.lock`), work, {
    wait: false,
    busy: () => `the domain ${domain} is being moved`,
  });
};

/** The box's end of the above: one step of a move, asked by the Mac over its ssh. */
export const boxEnd = async ([op, domain = "", asked]: string[], out: Out) => {
  if (!isSlug(domain)) refuse("which domain?", "send it from the Mac", EXIT.usage);
  if (asked !== version())
    refuse("this box's desolate is not the Mac's", "desolate box add, again, on the Mac");
  const b = backend();
  const vm = moverVm(domain);
  const through = async (child: ChildProcess) => {
    process.stdin.pipe(child.stdin!).on("error", () => {});
    child.stdout!.pipe(process.stdout);
    child.stderr!.pipe(process.stderr);
    process.exitCode = await new Promise((done) => child.on("close", (code) => done(code ?? 1)));
    process.stdin.destroy();
  };
  if (op === "list") return through(b.spawn(vm, [...MOVER, "list"]));
  if (op === "server") return through(b.spawn(vm, SERVER));
  const all = (await rootctl("domain.list", {}, { quiet: true })).domains;
  const known = all.find((d) => d.slug === domain);
  if (op === "mirrors") {
    // (On a box each domain's mirrors are in its numbered place, which its name leads to.)
    const place = b.places && path.basename(fs.readlinkSync(paths.domain(domain)));
    const into = place ? `/desolate/places/${place}/mirrors` : guest.mirrors;
    // The refs it had go first: one deleted since would stay.
    const unpack =
      'mkdir -p "$1" && cd "$1" && for r in "${@:2}"; do rm -rf "$r.git/refs" "$r.git/packed-refs"; done && tar -x';
    return through(b.spawn(ROOT_VM, ["bash", "-c", unpack, "_", into, ...(known?.repos ?? [])]));
  }
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const given = JSON.parse(text);
  if (op === "open") {
    if (!known) {
      await b.places?.give(domain);
      await rootctl("domain.create", { slug: domain, title: given.title }, { quiet: true });
      await ensureProxyUser(domain);
      // (Not in use here until all of it has come: `rules`, below.)
      note(domain, { away: HOME });
    } else if (!movedOf(domain).away)
      refuse(
        `there is a domain ${domain} here, at work, and what was done in it may be nowhere else`,
        `look at it (desolate box run ${given.to} -- exec ${domain}/<workspace> -- bash), then remove it there: desolate box run ${given.to} -- rm ${domain}/<workspace>, and -- rm ${domain} --discard`,
      );
    if (movedOf(domain).at !== given.since) process.exitCode = 3;
  } else if (op === "adopt") {
    for (const repo of given as string[]) {
      await b.places?.repo(domain, parseRepo(repo)!);
      await rootctl("repo.adopt", { repo }, { quiet: true });
      await rootctl("domain.add-repo", { slug: domain, repo }, { quiet: true });
    }
    await openMover(domain);
  } else if (op === "rules") {
    // (Asked again by a Mac that did not hear the answer: it is this box's already.)
    if (!movedOf(domain).away) return;
    if ((await b.info(vm)).status !== "running") await openMover(domain);
    const now = await rootctl("net.policy", { domain }, { quiet: true });
    const { mode, hosts, heldMiB } = given.policy;
    const change = { mode, allow: hosts, held: heldMiB ? `${heldMiB}m` : "default" };
    const deny = now.hosts.filter((host) => !hosts.includes(host));
    await rootctl("net.policy", { domain, change: { ...change, deny } }, { quiet: true });
    for (const secret of given.secrets) await changeSecrets(domain, "set", secret);
    for (const [key, value] of Object.entries(given.author as Record<string, string>))
      if (value) spawnSync("git", ["config", "--global", `user.${key}`, value]);
    const marked = await b.exec(vm, [...MOVER, "arrived"]);
    if (marked.code !== 0) refuse(because("the last step", "move", marked.stderr), "again");
    note(domain, { away: undefined, at: given.at });
    await b.destroy(vm);
  } else if (op === "settle") {
    // (Of what `up` says, what a person on the Mac can use.)
    const brief = (line: string) => void (/^workspace |^  devcontainer/.test(line) && out(line));
    for (const { name, ran, ...w } of given) {
      const had = known!.workspaces.find((one) => one.workspace === name);
      const as = had?.checkouts.map(
        (c) => `${c.repo}=${c.kind === "main" ? "main" : `worktree:${c.branch}`}`,
      );
      if (had && JSON.stringify(as) === JSON.stringify(w.checkouts)) {
        if (ran) await workspaces.start(`${domain}/${name}`, brief);
        continue;
      }
      if (had) await workspaces.remove(`${domain}/${name}`, out);
      if (ran)
        await workspaces.up(domain, { name, checkouts: w.checkouts, fetch: false }, brief, false);
      else
        await rootctl(
          "workspace.plan",
          {
            instance: INSTANCE,
            domain,
            name,
            ...w,
            fetch: false,
            size: workspaces.stackDefaults(),
          },
          { quiet: true },
        );
    }
  } else if (op === "ready") {
    await running(domain, given.stop, `desolate domain ${domain} bring --stop, on the Mac`);
    await openMover(domain);
  } else if (op === "leave") {
    const { ran, stopped } = await running(domain, true, "");
    await collect(domain, [...stopped, ...ran], given);
  } else if (op === "gone") {
    await b.destroy(vm);
    note(domain, { away: HOME });
  } else refuse(`'${op}' is no step of a move`, "send it from the Mac", EXIT.usage);
};
