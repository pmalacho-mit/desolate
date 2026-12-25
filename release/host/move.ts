// A domain sent to a box and brought back: its repositories with the work in them that no commit
// holds, and the files marked to go with them (a conversation with an agent). Its files are read
// and written in a VM of the domain at each end, its mover (workspace/mover.ts), and rsync runs
// between the two; this process passes the bytes. It reads no name out of them, runs no git and
// opens no archive: what a box sends reaches what a workspace of the domain reaches, no more. Of
// the box itself it takes an exit code, and lines to show.
//
// The Mac's files stay where they are while the domain is away, and what comes back is put
// together beside them, so a move that stops anywhere leaves the Mac as it was.
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EXIT, refuse } from "../shared/exit.ts";
import { readJson, writeJson } from "../shared/json.ts";
import { formatBytes } from "../shared/limits.ts";
import { machineHolder, withLock } from "../shared/lock.ts";
import { isSlug, parseRepo } from "../shared/names.ts";
import type { WorkspacePlan } from "../shared/plan.ts";
import { run, started } from "../shared/run.ts";
import { printable, printableLines } from "../shared/text.ts";
import { boxesReady, DESOLATE, quoted, sshTo } from "./boxes.ts";
import { because as shown } from "./failures.ts";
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
import type { Expect, Given, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { emptyHome, writeState } from "../.harness/home.ts";

type Out = (line: string) => void;
/** `because`, each line of the other end's, or of a file's name, marked as said by another: one that
 *  begins as desolate's own ("desolate: ", "  fix: ") is not read for it, here or on the card. */
const because = (...of: Parameters<typeof shown>) => shown(...of).replaceAll("\n", "\n  | ");
/** A program started at one end, its three pipes here. */
type Start = (argv: string[]) => ChildProcess;

/** What this end keeps of a domain's moves. `away`: where it is, when not here. `stage`, only with
 *  it: "going", the last of it is on its way there; "back", all of it has come (at `came`), and the
 *  box is still to be told. `box`: the last it was sent to; `at`: when, by this machine's clock,
 *  which the times of its mirrors' files are in; `repos`: with which. `list`: what the list of what
 *  this end ignores is named, from when a move here begins until it has ended. `names`, on a box:
 *  the instance of the Mac it came from, whose browser opens its workspaces' addresses. */
type Moved = {
  away?: string;
  stage?: "going" | "back";
  came?: number;
  list?: string;
  box?: string;
  repos?: string[];
  at?: number;
  carry?: string[];
  stayed?: string;
  names?: string;
};
export const FILES = path.join(paths.state, "moved");
/** `away`, on a box: no box's name (a slug). */
const HOME = "(home)";
const fileOf = (domain: string) => path.join(FILES, `${domain}.json`);
const movedOf = (domain: string) => readJson<Moved>(fileOf(domain), {});
export const namesOf = (domain: string) => movedOf(domain).names ?? INSTANCE;
/** Set once this process was told to end: what it was in the middle of then says nothing more. */
let told = false;
const note = (domain: string, change: Moved) => {
  if (told) refuse("the move was stopped", "the same again: it goes on");
  writeJson(fileOf(domain), { ...movedOf(domain), ...change });
};
export const forgetMoves = (domain: string) => fs.rmSync(fileOf(domain), { force: true });
/** A move that ended before the last of it went: the domain is here as it was. */
const stays = (domain: string) => {
  if (movedOf(domain).stage === "going") note(domain, { away: undefined, stage: undefined });
};

export const awayOn = (box: string) =>
  (fs.existsSync(FILES) ? fs.readdirSync(FILES) : [])
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .filter((domain) => movedOf(domain).away === box);

const ifLost = (domain: string) =>
  `; or, if that box is lost: desolate domain ${domain} bring --without-box`;

/** A domain that is not here is used by nothing here: work begun on both copies would be lost from
 *  one of them. Asked where a workspace is made, found, started or removed (workspaces.ts) and
 *  where a repository joins or leaves a domain, so a click and another program's ask meet it too. */
export const refuseAway = (domain: string, removing = false) => {
  const { away, stage } = isSlug(domain) ? movedOf(domain) : ({} as Moved);
  if (!away || (away === HOME && removing && !stage)) return;
  const bring = `desolate domain ${domain} bring`;
  if (stage === "going")
    refuse(
      `the domain ${domain} is on its way to ${away === HOME ? "the Mac it came from, which may have all of it" : `the box ${away}`}`,
      away === HOME
        ? `on the Mac: ${bring} --stop. Only if the Mac has not got it (look there first), go on here: ${bring} --without-box`
        : `wait for it; or, if that was stopped, the same again (desolate domain ${domain} send --to ${away} --stop), or go on here: ${bring} --without-box`,
      EXIT.busy,
    );
  if (stage === "back")
    refuse(
      `the domain ${domain} has come back from the box ${away}, which was not told yet`,
      `${bring}${ifLost(domain)}`,
      EXIT.busy,
    );
  if (away === HOME)
    refuse(
      `the domain ${domain} is on the Mac it came from`,
      `send it from there; or remove what is left of it here: desolate rm ${domain}/<workspace>, then desolate rm ${domain} --discard`,
    );
  refuse(
    `the domain ${domain} is on the box ${away}`,
    `desolate box run ${away} -- <the same>, or bring it back: ${bring}${ifLost(domain)}`,
    EXIT.busy,
  );
};

/** What goes with a domain from outside its repositories unless its person says otherwise: Claude
 *  Code's conversations and settings. Not its sign-in, nor what is of one machine: caches, and
 *  backups of a file that may hold a key. */
const CARRY = [
  "~/.claude",
  ...[
    ".credentials.json",
    ".claude.json",
    "backups",
    "cache",
    "debug",
    "ide",
    "session-env",
    "sessions",
  ].map((name) => `!~/.claude/${name}`),
  ...["shell-snapshots", "statsig", "telemetry"].map((name) => `!~/.claude/${name}`),
];
const carryOf = (domain: string) => movedOf(domain).carry ?? CARRY;

/** `moving`: the process that moves it, or 0. */
type Whereabouts = { domain: string; moving: number; box?: string; stage?: string; at?: number };
/** What the dashboard is told of moves (daemon.ts tellRoot): the boxes, by name; `carry`, what
 *  goes with a domain whose own list was never changed; and each domain that was ever sent, or is
 *  being moved now, from here or a terminal: the box it is on, or on its way to or from. */
export type MoveFacts = {
  boxes: string[];
  carry: string[];
  domains: (Whereabouts & { carry?: string[] | null })[];
};
/** Undefined for who has no box and never sent one. */
export const moveFacts = (): MoveFacts | undefined => {
  const boxes = boxesReady();
  const files = fs.existsSync(FILES) ? fs.readdirSync(FILES) : [];
  const names = new Set(files.map((file) => file.replace(/\.(json|lock)$/, "")).filter(isSlug));
  const domains = [...names].sort().map((domain) => {
    const { away, stage, at, carry } = movedOf(domain);
    const moving = machineHolder(path.join(FILES, `${domain}.lock`))?.pid ?? 0;
    return { domain, box: away, stage, at, moving, carry };
  });
  return boxes.length || domains.length ? { boxes, carry: CARRY, domains } : undefined;
};

declare namespace moveFacts {
  type State<Name extends string, Text extends string> = Invoke<
    typeof writeState,
    [name: Name, text: Text]
  >;
  /** nothing for who has no box; else each box that was set up, by its name alone, and where each
   *  domain is */
  export type Away = Given<
    [Invoke<typeof emptyHome>],
    [
      Expect<Invoke<typeof moveFacts>, "=", undefined>,
      Given<
        [
          State<
            "boxes/den/box.json",
            '{"host":"box.example","port":"22","target":"me@box.example"}'
          >,
          State<"boxes/half/key", "made up">,
          State<"moved/acme.json", '{"away":"den","at":1766500000,"list":"x"}'>,
        ],
        Expect<
          Invoke<typeof moveFacts>,
          "matches",
          { boxes: ["den"]; domains: [{ domain: "acme"; box: "den"; moving: 0 }] }
        >
      >,
    ]
  >;
}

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
  if (stayed)
    out(
      `stayed here the last time, as git ignores them (KiB):\n${stayed}`.replaceAll("\n", "\n  | "),
    );
};

const NODE = ["node", "--disable-warning=ExperimentalWarning"];
const MOVER = [...NODE, `${guest.release}/workspace/mover.ts`];
/** (As long as a workspace's VM name, and never one: "m" is not hex.) */
const moverVm = (domain: string) =>
  `dsl-${INSTANCE}-m${createHash("sha256").update(domain).digest("hex").slice(0, 9)}`;

/** What is carried is in a folder of one mode at both ends. Then, every few seconds for as long as
 *  the mover lives, its kernel lets go of the files it has read.
 *  A share's file that a guest remembers is one the Mac holds open, of the 263,168 it can: a
 *  domain of so many files would stop every program on it. */
const FORGET = `cd /desolate/cache && if [ -d carried ] && [ ! -L carried ]; then chmod 755 carried; else rm -rf carried; fi; setsid sh -c 'while echo 2 >/proc/sys/vm/drop_caches; do sleep 1; done' >/dev/null 2>&1 </dev/null &`;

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

const ended = (child: ChildProcess) =>
  new Promise<number>((done) => child.on("close", (code) => done(code ?? 1)));
/** One program here, given what one there says; `both`: and that one what this one says, which else
 *  is given nothing. The exit code is 0 when the one here says 0 and, for `both`, the one there
 *  too: what sends knows only that all went out. With it, the start of what the one here printed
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
  const far = there && ended(there);
  if (there) there.stdout!.pipe(here.stdin!);
  else here.stdin!.end();
  if (both) here.stdout!.pipe(there!.stdin!);
  else there?.stdin!.end();
  here.stdout!.on("data", (chunk: Buffer) => (answer = `${answer}${chunk}`.slice(0, 100)));
  let code = await ended(here);
  if (both && code === 0) {
    // (One that has nothing left to say or hear, and does not end, is ended.)
    const late = setTimeout(() => there!.kill(), 60_000);
    code = (await far)!;
    clearTimeout(late);
  }
  there?.kill();
  return { code, answer, said };
};

type Way = "send" | "bring";
const CLASH = /could not make way for [^:]*: /;
/** Everything once over, a few jobs at a time. A first pass runs beside the domain's own programs,
 *  so a file that went as it was read (24) or could not be (23) is the last pass's to bring.
 *  `kept`: the name of this end's list, when this is the one that receives. */
export const pass = async (
  here: Start,
  there: Start,
  way: Way,
  last: boolean,
  marked: string[],
  out: Out,
  kept = "",
) => {
  const from = Date.now();
  const meter = { bytes: 0 };
  const failed = (said: string) => {
    refuse(
      because("the files did not all go", "move", said),
      CLASH.test(said)
        ? `what is named above is a folder at one end, with what git ignores in it, and a file or a link at the other: remove yours ${way === "send" ? "here" : "on the box"}, or give it another name, then the same again`
        : "the same again: it goes on",
    );
  };
  // What the end that receives ignores is asked in the first pass alone.
  const list = way === "bring" || !last ? there([...MOVER, "list"]) : null;
  const how = [...MOVER, "plan", way, last ? "last" : "first", kept, ...marked];
  let [next, jobs] = [0, 0];
  // (A list of many files takes minutes, and a box that is stuck never ends one.)
  const beat = setInterval(
    () =>
      out(
        jobs
          ? `  ... ${next} of ${jobs} parts, ${formatBytes(meter.bytes)}`
          : `  ... waiting for ${list ? "the box's list of its files" : "the list of files"}, ${Math.round((Date.now() - from) / 1000)} s`,
      ),
    15_000,
  );
  const work = async (most: number) => {
    while (next < most) {
      const job = here([...MOVER, "client", way, String(next++)]);
      const { code, said } = await joined(job, there(SERVER), true, meter);
      // (Files that changed or went as the first pass read them are the last one's.)
      const later = [23, 24].includes(code) && !last && !CLASH.test(said);
      if (code !== 0 && !later) failed(said);
      for (const line of said.match(/^one file on a Mac: .*$/gm) ?? [])
        if (last) out(`! ${printable(line)}`);
    }
  };
  try {
    const plan = await joined(here(how), list, false, meter);
    const [all, gits, unmade] = plan.answer.split(" ").map(Number);
    jobs = all!;
    if (plan.code !== 0 || !Number.isInteger(jobs) || jobs > 100_000) failed(plan.said);
    const beside = (most: number) => Promise.all(Array.from({ length: BESIDE }, () => work(most)));
    // The first and the last are done alone (mover.ts says why).
    await work(1);
    if (unmade) {
      await beside(1 + gits!);
      const filled = await joined(there([...MOVER, "fill"]), null, false);
      if (filled.code !== 0) failed(filled.said);
    }
    await beside(jobs - 1);
    await work(jobs);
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

/** That nothing of the domain runs but its mover, asked once the last pass is over: one whose start
 *  had begun before it was refused, or a builder of its template, has written beside it. (Not
 *  before: a VM whose start is under way reads as stopped until its process is there.) */
const alone = async (domain: string, again: string) => {
  const beside = (await backend().list()).filter(
    (vm) => vm.labels.domain === domain && vm.status !== "stopped" && vm.name !== moverVm(domain),
  );
  if (beside.length)
    refuse(
      `${beside.map((vm) => printable(vm.labels.title ?? vm.name)).join(", ")} was started meanwhile`,
      again,
      EXIT.busy,
    );
};

/** Each workspace's marked files, put in the domain's cache by its own VM, which is then stopped. */
const collect = async (
  domain: string,
  from: { vm: string; workspace: string }[],
  entries: string[],
) => {
  const b = backend();
  for (const { vm, workspace } of from) {
    if ((await b.info(vm)).status !== "running") await b.start(vm);
    const did = await b.exec(vm, [...MOVER, "out", workspace, ...entries], { root: true });
    await workspaces.stop(`${domain}/${workspace}`, () => {}, false);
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
  // (Whether anything came is asked there: a workspace can write the folder it is in.)
  if (!fs.existsSync(fileOf(domain))) return "";
  const did = await backend().exec(vm, [...MOVER, "in", workspace], { root: true });
  return did.code === 0 ? "" : `; ${because("what was carried", "carry", did.stderr)}`;
};

/** Both ends are of one release: their movers and their words to each other are. */
const version = () =>
  createHash("sha256")
    .update(fs.readFileSync(path.join(RELEASE_DIR, "workspace/mover.ts")))
    .update(fs.readFileSync(path.join(RELEASE_DIR, "host/move.ts")))
    .digest("hex");

/** How many jobs of a move go side by side. */
const BESIDE = 4;
const reach = (box: string, domain: string, out: Out) => {
  // Connections for all of a move's commands, its own: another costs four trips there and back, and
  // a session on the box beside it must not end with it. (One domain, one move: its lock.) As many
  // as go side by side, each what goes on it alone: on a line that loses a little, one had 2 Mbit/s
  // and four had 11. A command whose own is not up yet makes one for itself.
  const lines = Array.from({ length: BESIDE }, (_, n) =>
    sshTo(box, undefined, `c${n}-${moverVm(domain).slice(-9)}`),
  );
  const ssh = lines[0]!;
  let turn = 0;
  const close = () => {
    for (const line of lines) spawnSync("ssh", ["-O", "exit", ...line], { stdio: "ignore" });
  };
  // (What a move that was killed left open, and this one's however it ends.)
  close();
  process.once("exit", close);
  // In the background, with none of our pipes: it would hold them open after us. (auto, not -M,
  // which leaves the socket of one that was killed where it is, and then makes none.)
  for (const [n, line] of lines.entries())
    (n ? spawn : spawnSync)("ssh", ["-Nf", "-o", "ControlMaster=auto", ...line], {
      stdio: "ignore",
    });
  const line = (op: string, domain: string, ...more: string[]) =>
    `${DESOLATE()} box-end ${quoted([op, domain, version(), ...more])}`;
  return {
    start: (op: string, domain: string, ...more: string[]) =>
      started("ssh", [...lines[turn++ % BESIDE]!, line(op, domain, ...more)], {}),
    /** One step there, its lines shown; `fine`, exit codes that are answers. */
    ask: async (
      op: string,
      domain: string,
      input: unknown = {},
      fine: number[] = [],
      fix = "the same again, once that is right",
    ) => {
      const did = await runStreamed("ssh", [...ssh, line(op, domain)], {
        input: JSON.stringify(input),
        lines: (text) => text.trim() && out(`  ${box}: ${printable(text, 500)}`),
        // (A step says a few lines: more is no box of ours.)
        maxBytes: 1 << 20,
      });
      if (did.code === 255)
        refuse(
          because(`the box ${box} was not reached`, "box", did.stderr),
          `the same again, once it is${movedOf(domain).away ? ifLost(domain) : ""}`,
        );
      if (did.code !== 0 && !fine.includes(did.code))
        refuse(
          because(`the box ${box}`, "box", did.stderr),
          // (Its own words say `desolate bootstrap`, which typed here would be this Mac's.)
          /root is not running/.test(did.stderr)
            ? `desolate box run ${box} -- bootstrap, then the same again`
            : fix,
        );
      return did.code;
    },
    close,
  };
};
type Reach = ReturnType<typeof reach>;

/** A history's packs larger than this go in pieces of it, each on from what the box has of it: one
 *  of 300 MB takes ten minutes on a hotel's line, and began anew each time the line went. */
const PIECE = 8 * 1024 * 1024;

/** The mirrors, from this root VM to the box's: all but the objects, and the objects made since
 *  each one's `since`. One way: what holds the keys here reads nothing of a box, but where in a
 *  piece to go on from, a number this process has checked. */
const mirrors = async (
  box: Reach,
  domain: string,
  repos: string[],
  since: (repo: string) => number,
  out: Out,
) => {
  const each = repos.flatMap((repo) => [`${since(repo)}`, `${repo}.git`]);
  /** What goes, by find in each mirror: `what` of it, then `then`. */
  const found = (what: string, then: string) => {
    const find = `find "$2" \\( ! -path '*/objects/*' -o -type f -newerct "@$1" \\) ${what}`;
    const script = `cd ${guest.mirrors} && while [ $# -gt 0 ]; do ${find} || exit; shift 2; done${then}`;
    return ["bash", "-o", "pipefail", "-c", script, "_", ...each];
  };
  const sizes = found(
    "-type f -printf '%s %p\\n'",
    ` | awk '{ s += $1 } $1 > ${PIECE} && $2 ~ /\\/pack-[^\\/]*$/; END { print s + 0 }'`,
  );
  const lines = (await backend().exec(ROOT_VM, sizes)).stdout.trim().split("\n");
  const all = Number(lines.pop());
  const meter = { bytes: 0 };
  const beat = setInterval(
    () => out(`  ... its history, ${formatBytes(meter.bytes)} of ${formatBytes(all)}`),
    15_000,
  );
  const lost = (said: string) =>
    refuse(because("its history did not all go", "move", said), "the same again: it goes on");
  const went = async (to: ChildProcess, argv: string[]) => {
    const from = backend().spawn(ROOT_VM, argv);
    const ended = new Promise((done) => from.on("close", done));
    const { code, said } = await joined(to, from, false, meter);
    if (code !== 0 || (await ended) !== 0) lost(said);
  };
  const piece = async (name: string, at: number, size: number) => {
    // (As long as each other, so that their names have the order of what is in them.)
    const part = `${name}.${String(at).padStart(15, "0")}.part`;
    const to = box.start("piece", domain, part, `${size}`);
    // How much of it the box has: a number, or nothing goes.
    let said = "";
    to.stderr!.on("data", (chunk: Buffer) => (said = `${said}${chunk}`.slice(-20_000)));
    const has = await new Promise<number>((done) => {
      to.stdout!.once("data", (chunk) => done(Number(String(chunk))));
      to.once("close", () => done(NaN));
    });
    if (!Number.isInteger(has) || has < 0 || has > size) lost(said);
    meter.bytes += has;
    const rest = 'tail -c "+$2" "$1" | head -c "$3"';
    const [from, most] = [`${at + has + 1}`, `${size - has}`];
    if (has === size) to.stdin!.end();
    else await went(to, ["bash", "-c", rest, "_", `${guest.mirrors}/${name}`, from, most]);
  };
  let next = 0;
  try {
    for (const line of lines) {
      const [size, name] = [Number(line.split(" ")[0]), line.slice(line.indexOf(" ") + 1)];
      const read = await backend().exec(ROOT_VM, ["sha256sum", `${guest.mirrors}/${name}`]);
      const pack = { name, size, sum: read.stdout.slice(0, 64) };
      if ((await box.ask("pack", domain, pack, [3])) === 0) {
        meter.bytes += size;
        continue;
      }
      next = 0;
      const work = async () => {
        for (let at = next; at < size; at = next) {
          next += PIECE;
          await piece(name, at, Math.min(PIECE, size - at));
        }
      };
      await Promise.all(Array.from({ length: BESIDE }, work));
      await box.ask("pack", domain, pack);
    }
    // (But for those: one that came since, as by a fetch, goes with the refs that need it.)
    const rest = lines.map((line) => `! -path '${line.slice(line.indexOf(" ") + 1)}'`).join(" ");
    await went(
      box.start("mirrors", domain),
      found(`${rest} -print0`, " | tar -c --no-recursion --null -T -"),
    );
  } finally {
    // (No piece more, of what goes beside one that failed.)
    next = Infinity;
    clearInterval(beat);
  }
};

const send = async (domain: string, to: string, stop: boolean, out: Out) => {
  const again = `desolate domain ${domain} send --to ${to} --stop`;
  const { ran, stopped } = await running(domain, stop, again);
  const shown = await rootctl("domain.show", { slug: domain }, { quiet: true });
  const entries = carryOf(domain);
  const of = (kind: string) => entries.filter((e) => kindOf(e) === kind);
  const box = reach(to, domain, out);
  const b = backend();
  try {
    // (All of it is there: whether the box heard so, or made all its workspaces, is asked again.)
    if (movedOf(domain).away && !movedOf(domain).stage)
      return await handOver(box, domain, ran, out);
    let at = Math.floor(Date.now() / 1000);
    const was = movedOf(domain);
    note(domain, was.box === to ? {} : { box: to, at: undefined, repos: undefined });
    const since = was.box === to && was.at ? was.at : 0;
    const has = await box.ask("open", domain, { title: shown.title, since, to }, [3]);
    // (One that was not in the last send is new to the box, however old its objects are.)
    const sent = has === 3 ? [] : (was.repos ?? []);
    await mirrors(box, domain, shown.repos, (repo) => (sent.includes(repo) ? since : 0), out);
    const [here] = await Promise.all([openMover(domain), box.ask("adopt", domain, shown.repos)]);
    const there: Start = (argv) => box.start(argv === SERVER ? "server" : argv.at(-1)!, domain);
    // (What stayed is looked at beside the first pass: sizes take a while.)
    const stayed = b.exec(moverVm(domain), [...MOVER, "stayed"], { maxBytes: 65_536 });
    await pass(here, there, "send", false, of("marked"), out);
    await collect(domain, stopped, of("carried"));
    // From here nothing of it starts here. Stopped before all of it is there, it is here again.
    const paused = Date.now();
    note(domain, { away: to, stage: "going" });
    if (ran.length) out(`stopping ${ran.map((w) => w.workspace).join(", ")}`);
    await collect(domain, (await running(domain, true, again)).ran, of("carried"));
    const first = at;
    at = Math.floor(Date.now() / 1000);
    await mirrors(box, domain, shown.repos, () => first, out);
    await pass(here, there, "send", true, of("marked"), out);
    const now = { stayed: printableLines((await stayed).stdout.trim()), repos: shown.repos };
    await alone(domain, again);
    // From here it is not here, whatever this process meets: at no moment do both ends hold it for
    // theirs. Sent again, it goes on from here.
    note(domain, { ...now, away: to, stage: undefined, at });
    await b.destroy(moverVm(domain));
    await handOver(box, domain, ran, out, paused);
  } finally {
    stays(domain);
    await b.destroy(moverVm(domain));
    box.close();
    await cleared(domain);
  }
};

/** The end of a send: the box is told the domain's rules, takes it for its own, and makes its
 *  workspaces. */
const handOver = async (
  box: Reach,
  domain: string,
  ran: { vm: string }[],
  out: Out,
  paused = 0,
) => {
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
  const policy = await rootctl("net.policy", { domain }, { quiet: true });
  const author = { name: mine("user.name"), email: mine("user.email") };
  const held =
    (await box.ask("rules", domain, { secrets, policy, author, at, names: INSTANCE }, [3])) === 3;
  // What the last move kept here goes: this one's copy is the backup.
  aside(domain, "repos.before", "repos.coming", "repos.half");
  out(
    `${domain} is on ${to}. Making its workspaces there (a devcontainer is built anew: minutes, the first time).`,
  );
  const kept = listed.filter((s) => !entries.includes(`secret:${s.name}`)).map((s) => s.name);
  if (kept.length)
    out(
      `secrets that stayed: ${kept.join(", ")} (to take one: desolate domain ${domain} carry add secret:<NAME>)`,
    );
  const plans = shown.workspaces.map(({ workspace, checkouts, env, vm }) => ({
    ...{ name: workspace, env, held, ran: ran.some((w) => w.vm === vm) },
    checkouts: checkouts.map((c) =>
      c.kind === "main" ? `${c.repo}=main` : `${c.repo}=worktree:${c.branch}`,
    ),
  }));
  const start = `desolate box run ${to} -- start ${domain}/<workspace>`;
  await box.ask("settle", domain, plans, [], start);
  if (paused)
    out(`its workspaces could not be used for ${Math.round((Date.now() - paused) / 1000)} s`);
  out(
    `next: desolate box run ${to} -- exec ${domain}/<workspace> -- <command>\n      desolate domain ${domain} bring     back to this Mac`,
  );
};

const inDomain = (domain: string, name: string) => path.join(paths.domain(domain), name);
/** A workspace can leave a folder shut to all: it is not copied, nor removed, until it is opened. */
const opened = (dir: string) => run("chmod", ["-R", "u+rwX", dir]);
/** Copies no longer wanted: out of the way at once, and gone once nothing waits for it (so many
 *  files take a while), as well as can be. */
const aside = (domain: string, ...names: string[]) => {
  const old = inDomain(domain, "repos.old");
  for (const name of names)
    if (fs.existsSync(inDomain(domain, name))) {
      fs.mkdirSync(old, { recursive: true });
      fs.renameSync(inDomain(domain, name), path.join(old, randomUUID()));
    }
};
const cleared = async (domain: string) => {
  const old = inDomain(domain, "repos.old");
  if ((await run("rm", ["-rf", old])).code === 0) return;
  await opened(old);
  await run("rm", ["-rf", old]);
};

/** A folder's copy, sharing its blocks until one is changed (APFS): in one call for the whole of
 *  it, which `cp` has no flag for (8.8 s where `cp -c` took 42, 228,000 files), then by `cp`. */
const cloned = async (domain: string) => {
  const [from, half] = [inDomain(domain, "repos"), inDomain(domain, "repos.half")];
  const script = `ObjC.bindFunction("clonefile", ["int", ["char *", "char *", "int"]]); function run(a) { return $.clonefile(a[0], a[1], 1) }`;
  const mac = process.platform === "darwin";
  const copy = async () => {
    aside(domain, "repos.half");
    const did = mac && (await run("osascript", ["-l", "JavaScript", "-e", script, from, half]));
    if (did && did.stdout.trim() === "0") return "";
    aside(domain, "repos.half");
    const copied = await run("cp", [mac ? "-cRP" : "-a", from, half]);
    return copied.code === 0 ? "" : copied.stderr || "cp";
  };
  let wrong = await copy();
  if (wrong) {
    await opened(from);
    wrong = await copy();
  }
  if (wrong)
    refuse(because("the domain's files were not copied", "move", wrong), "desolate doctor");
  fs.renameSync(half, inDomain(domain, "repos.coming"));
};

const bring = async (domain: string, stop: boolean, lost: boolean, out: Out) => {
  const { away, at, stage, came, list } = movedOf(domain);
  if (!away) refuse(`the domain ${domain} is here`, `desolate up ${domain}`);
  const entries = carryOf(domain);
  const of = (kind: string) => entries.filter((e) => kindOf(e) === kind);
  /** What came takes its place; stopped halfway, the rest of that. */
  const swap = () => {
    if (!fs.existsSync(inDomain(domain, "repos.coming"))) return;
    if (fs.existsSync(inDomain(domain, "repos"))) {
      aside(domain, "repos.before");
      fs.renameSync(inDomain(domain, "repos"), inDomain(domain, "repos.before"));
    }
    // (What was seen here before says nothing of what came: a removal would go by it.)
    workspaces.forgetLooks(domain);
    fs.renameSync(inDomain(domain, "repos.coming"), inDomain(domain, "repos"));
  };
  const here = (line: string) => {
    note(domain, { away: undefined, stage: undefined, came: undefined, list: undefined });
    out(`${line}\nnext: desolate start ${domain}/<workspace>`);
  };
  if (lost) {
    if (stage === "back") swap();
    const when = new Date(stage === "back" ? came! : at! * 1000).toLocaleString();
    here(
      away === HOME
        ? `${domain} is here as it was. If the Mac has all of it too, go on in one of them only.`
        : stage === "going"
          ? `${domain} is here as it was: it had not left`
          : stage === "back"
            ? `${domain} is here as it was on ${away} at ${when}; anything done there since is not in it.`
            : `${domain} is here as it was sent to ${away}, ${when}. What was done on ${away} since is not in it.`,
    );
    aside(domain, "repos.coming", "repos.half");
    return void (await cleared(domain));
  }
  const box = reach(away!, domain, out);
  try {
    if (stage !== "back") {
      await box.ask("ready", domain, { stop, box: away });
      let kept = list;
      if (!kept || !fs.existsSync(inDomain(domain, "repos.coming"))) {
        note(domain, { list: (kept = randomUUID()) });
        aside(domain, "repos.coming");
        await cloned(domain);
      }
      const mover = await openMover(domain, inDomain(domain, "repos.coming"));
      const there: Start = (argv) => box.start(argv === SERVER ? "server" : "list", domain);
      await pass(mover, there, "bring", false, of("marked"), out, kept);
      await box.ask("leave", domain, of("carried"));
      await pass(mover, there, "bring", true, of("marked"), out, kept);
      const marked = await backend().exec(moverVm(domain), [...MOVER, "arrived"]);
      if (marked.code !== 0)
        refuse(because("the last step", "move", marked.stderr), "the same again");
      await backend().destroy(moverVm(domain));
      await box.ask("left", domain);
      // From here the box's copy is not the one to go on with, whatever this process meets: brought
      // again, what came is put in its place, and the box is told.
      note(domain, { stage: "back", came: Date.now() });
    }
    swap();
    // (The box's lets go first: at no moment do both ends hold it for theirs.)
    await box.ask("gone", domain);
    const before = inDomain(domain, "repos.before");
    here(`${domain} is here again. As it was before: ${before}, until it is sent again.`);
  } catch (error) {
    // (Best effort: what is in the way may be the box's to change, by a workspace of it there.)
    if (movedOf(domain).stage !== "back") await box.ask("stays", domain).catch(() => {});
    throw error;
  } finally {
    await backend().destroy(moverVm(domain));
    box.close();
    await cleared(domain);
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
  const { away, stage } = movedOf(domain);
  const lost = values["without-box"] === true;
  // On its box it is not brought or sent, but for a move that the Mac left halfway.
  if (
    verb === "bring"
      ? away === HOME
        ? !lost || !stage
        : stage === "going" && !lost
      : stage === "back" || (away && away !== values.to)
  )
    refuseAway(domain);
  if (verb === "send" && !values.to)
    refuse("send it to which box?", `desolate domain ${domain} send --to <box>`, EXIT.usage);
  const work = () => {
    // Begun by the dashboard, it outlives the daemon that reads its lines (a bootstrap ends that).
    process.stdout.removeAllListeners("error").on("error", () => {});
    // (A mover is for the move alone: stopped by hand, it goes too.)
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.once(signal, () => {
        if (!told) stays(domain);
        told = true;
        backend()
          .destroy(moverVm(domain))
          .finally(() => process.exit(EXIT.failed));
      });
    return verb === "send"
      ? send(domain, String(values.to), values.stop === true, out)
      : bring(domain, values.stop === true, lost, out);
  };
  await withLock(path.join(FILES, `${domain}.lock`), work, {
    wait: false,
    busy: ({ pid }) =>
      refuse(
        `the domain ${domain} is being moved`,
        `wait for it to end, or end it: kill ${pid}`,
        EXIT.busy,
      ),
  });
};

/** The box's end of the above: one step of a move, asked by the Mac over its ssh. */
export const boxEnd = async ([op, domain = "", asked, ...more]: string[], out: Out) => {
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
  // (Asked while a send comes, it is this end's own, kept.)
  if (op === "list" || op === "fill")
    return through(b.spawn(vm, [...MOVER, op, movedOf(domain).list ?? ""]));
  if (op === "server") return through(b.spawn(vm, SERVER));
  const all = (await rootctl("domain.list", {}, { quiet: true })).domains;
  const known = all.find((d) => d.slug === domain);
  if (!known && op !== "open") refuse(`there is no domain ${domain} here`, "send it from the Mac");
  // (On a box each domain's mirrors are in its numbered place, which its name leads to.)
  const into = () =>
    b.places
      ? `/desolate/places/${path.basename(fs.readlinkSync(paths.domain(domain)))}/mirrors`
      : guest.mirrors;
  if (op === "piece") {
    const [name = "", size = ""] = more;
    // How much of it is here is said first, and the rest comes. (More than all of it is two
    // connections' at once: none of that is kept.)
    const take =
      'of() { stat -c %s "$1"; }; mkdir -p "${1%/*}" && touch "$1" && { [ "$(of "$1")" -le "$2" ] || : >"$1"; } && of "$1" && cat >>"$1" && [ "$(of "$1")" = "$2" ]';
    return through(b.spawn(ROOT_VM, ["bash", "-c", take, "_", `${into()}/${name}`, size]));
  }
  if (op === "mirrors") {
    // The refs it had go first: one deleted since would stay. (And pieces of a pack that is no more.)
    const unpack =
      'mkdir -p "$1" && cd "$1" && for r in "${@:2}"; do rm -rf "$r.git/refs" "$r.git/packed-refs" "$r.git/objects/pack/"*.part; done && tar -x';
    return through(b.spawn(ROOT_VM, ["bash", "-c", unpack, "_", into(), ...(known?.repos ?? [])]));
  }
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const given = JSON.parse(text);
  if (op === "pack") {
    // Here already, or made here of its pieces: 0. Else 3: the pieces, please. (All there and not
    // what was sent, as after a crash of the box, they are not gone on from.)
    const make = `
      sized() { [ "$(stat -c %s "$1" 2>/dev/null)" = "$2" ]; }
      same() { sha256sum --status -c <<<"$2  $1"; }
      if ! { sized "$1" "$2" && same "$1" "$3"; }; then
        ls "$1".*.part >/dev/null 2>&1 || exit 3
        cat "$1".*.part >"$1.whole" && sized "$1.whole" "$2" || { rm -f "$1.whole"; exit 3; }
        same "$1.whole" "$3" || { rm -f "$1".*; echo "not what was sent" >&2; exit 3; }
        mv "$1.whole" "$1"
      fi
      rm -f "$1".*.part`;
    const args = [`${into()}/${given.name}`, `${given.size}`, given.sum];
    const made = await b.exec(ROOT_VM, ["bash", "-c", make, "_", ...args]);
    process.stderr.write(made.stderr);
    process.exitCode = made.code;
  } else if (op === "open") {
    if (!known) {
      await b.places?.give(domain);
      await rootctl("domain.create", { slug: domain, title: given.title }, { quiet: true });
      await ensureProxyUser(domain);
      // (Not in use here until all of it has come: `rules`, below.)
      note(domain, { away: HOME });
    } else if (!movedOf(domain).away || movedOf(domain).stage)
      refuse(
        `there is a domain ${domain} here, at work, and what was done in it may be nowhere else`,
        `${movedOf(domain).stage ? `make it usable there: desolate box run ${given.to} -- domain ${domain} bring --without-box; ` : ""}look at it (desolate box run ${given.to} -- exec ${domain}/<workspace> -- bash), then remove it there: desolate box run ${given.to} -- rm ${domain}/<workspace>, and -- rm ${domain} --discard`,
      );
    note(domain, { list: movedOf(domain).list ?? randomUUID() });
    if (movedOf(domain).at !== given.since) process.exitCode = 3;
  } else if (op === "adopt") {
    for (const repo of given as string[]) {
      await b.places?.repo(domain, parseRepo(repo)!);
      await rootctl("repo.adopt", { repo }, { quiet: true });
      await rootctl("domain.add-repo", { slug: domain, repo }, { quiet: true });
    }
    await openMover(domain);
  } else if (op === "rules") {
    // (Asked again by a Mac that did not hear the answer, or gave up a bring: it is this box's.)
    stays(domain);
    if (!movedOf(domain).away) return void (process.exitCode = 3);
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
    workspaces.forgetLooks(domain);
    note(domain, { away: undefined, at: given.at, list: undefined, names: given.names });
    await b.destroy(vm);
  } else if (op === "settle") {
    // (Of what `up` says, what a person on the Mac can use.)
    const brief = (line: string) => void (/^workspace |^  devcontainer/.test(line) && out(line));
    const failed: string[] = [];
    for (const { name, ran, held, ...w } of given) {
      const target = `${domain}/${name}`;
      const plan = () =>
        rootctl(
          "workspace.plan",
          {
            ...{ instance: INSTANCE, domain, name, ...w, fetch: false },
            size: workspaces.stackDefaults(),
          },
          { quiet: true },
        );
      const had = known!.workspaces.find((one) => one.workspace === name);
      const as = had?.checkouts.map(
        (c) => `${c.repo}=${c.kind === "main" ? "main" : `worktree:${c.branch}`}`,
      );
      try {
        if (had && JSON.stringify(as) === JSON.stringify(w.checkouts)) {
          if (ran) await workspaces.start(target, brief);
          continue;
        }
        if (had && held) {
          out(`${target} was left as it is: its checkouts are not those it has on the Mac`);
          continue;
        }
        if (had) await workspaces.remove(target, out);
        if (!ran) await plan();
        else
          await workspaces.up(domain, { name, checkouts: w.checkouts, fetch: false }, brief, false);
      } catch (error) {
        failed.push(`${target} did not start: ${(error as Error).message}`);
        // (One that did not come up is not kept: planned, `start` makes it.)
        await plan().catch(() => {});
      }
    }
    if (failed.length) refuse(failed.join("\n"), `desolate start ${domain}/<workspace>`);
  } else if (op === "ready") {
    if (movedOf(domain).away && !movedOf(domain).stage)
      refuse(
        `the box was not told yet that it has all of ${domain}`,
        `on the Mac: desolate domain ${domain} send --to ${given.box} --stop`,
      );
    await running(domain, given.stop, `desolate domain ${domain} bring --stop, on the Mac`);
    await openMover(domain);
  } else if (op === "leave") {
    note(domain, { away: HOME, stage: "going" });
    const { ran, stopped } = await running(domain, true, "");
    await collect(domain, [...stopped, ...ran], given);
  } else if (op === "left")
    await alone(domain, `desolate domain ${domain} bring --stop, on the Mac`);
  else if (op === "stays") stays(domain);
  else if (op === "gone") {
    if (!movedOf(domain).away)
      refuse(
        `${domain} is at work on the box again, and the Mac has not what was done in it since`,
        `look at both; to go on with the Mac's, on the Mac: desolate domain ${domain} bring --without-box`,
      );
    await b.destroy(vm);
    note(domain, { away: HOME, stage: undefined });
  } else refuse(`'${op}' is no step of a move`, "send it from the Mac", EXIT.usage);
};
