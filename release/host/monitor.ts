// The monitor page's host side (root/ui/monitor.html): what each running VM takes of this Mac,
// and what each workspace says runs in it, sampled while a monitor page is open, and sent to
// the root, which pushes it to the page. Nothing is sampled while none is: the root's state
// says how many are open (`monitors`), and the daemon calls `want` as it changes.
//
// WHERE EACH NUMBER COMES FROM
//   a VM's CPU and memory  this Mac's ps of the Virtualization.framework process that runs it
//                          (which VM: the disk it holds open, asked of lsof once a process).
//                          CPU: the time it used in the last round, a share of one core.
//                          Memory: what the VM holds of the Mac's, its caches included.
//   inside a workspace     its own daemon's answer (workspace/wsd.ts, `processes`): memory in
//                          use, disk, its busiest processes. Not trusted: shownInside.
//   this Mac               its CPUs, memory and load average (node's os).
import * as os from "node:os";
import type { Duplex } from "node:stream";
import { shownInside } from "../shared/monitor.ts";
import { run } from "../shared/run.ts";
import { LIMA_HOME } from "./vm/lima.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

/** How often a round is taken while a monitor page is open: every 3 s. A CPU number is an
 *  average over the round, which reads steadily at 3 s and is gone before it is read at 1 s;
 *  Activity Monitor offers 1, 2 and 5. */
export const EVERY_MS = 3000;
/** How long a workspace's daemon has to answer: a round waits for none longer. */
const ASK_MS = 2000;
/** The most of one round sent to the root, in bytes: the root takes a line of 256 KiB from the
 *  host (root/stated.ts, BODY_BYTES). Past it each workspace's list of processes is halved. */
const ROUND_BYTES = 200 * 1024;
const VZ = "/com.apple.Virtualization.VirtualMachine";

/** A running VM, and whether it has a workspace's daemon to ask (not the root or the git VM). */
type Vm = { vm: string; domain: string | null; workspace: string | null; asks: boolean };

/** The Mac's ps of this user's processes (`pid time rss comm`), read: each process that runs a
 *  VM, with its CPU seconds so far (macOS writes minutes:seconds, past sixty minutes too) and
 *  its resident memory in KiB. */
export const vzProcesses = (ps: string) =>
  ps
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+):([\d.]+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && m[5]!.endsWith(VZ))
    .map((m) => ({
      pid: Number(m[1]),
      seconds: Number(m[2]) * 60 + Number(m[3]),
      rssKiB: Number(m[4]),
    }));

declare namespace vzProcesses {
  /** the VM's process only, its minutes past sixty read; the hostagent beside it is not one */
  export type Read = Expect<
    Invoke<
      typeof vzProcesses,
      [
        ps: "14904  21:27.10 143792 /opt/homebrew/bin/limactl\n14910 2813:26.01 1403888 /System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine\n",
      ]
    >,
    "=",
    [{ pid: 14910; seconds: 168806.01; rssKiB: 1403888 }]
  >;
}

/** Which VM a process runs, from lsof's answer (`-Fn`, the names of its open files): the folder
 *  under Lima's home its disk is in. null: none of this stack's (another Lima home's, Colima's);
 *  undefined: lsof did not answer (the process ending, or starting), to ask again. */
export const vmOfFiles = (lsof: { code: number; stdout: string }, home: string) => {
  if (lsof.code !== 0 || !lsof.stdout.includes("\nn/")) return undefined;
  for (const line of lsof.stdout.split("\n"))
    if (line.startsWith(`n${home}/`)) return line.slice(home.length + 2).split("/")[0]!;
  return null;
};

declare namespace vmOfFiles {
  /** the VM whose folder holds its disk; another home's is none; a failed lsof is not known,
   *  though what it printed names a VM (the control: the same, answered) */
  export type Named = Table<
    typeof vmOfFiles,
    [
      [
        args: [
          lsof: { code: 0; stdout: "p1\nn/usr/lib/dyld\nn/h/lima/dsl-main-root/disk\n" },
          home: "/h/lima",
        ],
        expected: "dsl-main-root",
      ],
      [
        args: [lsof: { code: 0; stdout: "p1\nn/c/_lima/colima/disk\n" }, home: "/h/lima"],
        expected: null,
      ],
      [
        args: [lsof: { code: 1; stdout: "p1\nn/h/lima/dsl-main-root/disk\n" }, home: "/h/lima"],
        expected: undefined,
      ],
    ]
  >;
}

/** One question to a workspace's daemon on a stream `open` makes: its one line, as JSON, or
 *  null when it did not answer in time, or not with an object. */
export const askOnce = (open: () => Duplex, question: string, most = 64 * 1024, ms = ASK_MS) =>
  new Promise<Record<string, unknown> | null>((resolve) => {
    const stream = open();
    let text = "";
    const done = (value: Record<string, unknown> | null) => {
      clearTimeout(timer);
      stream.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(null), ms);
    for (const gone of ["error", "end", "close"]) stream.on(gone, () => done(null));
    // Decoded as a stream: a character split across two chunks is one character.
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return text.length > most ? done(null) : undefined;
      try {
        const value: unknown = JSON.parse(text.slice(0, end));
        done(value && typeof value === "object" && !Array.isArray(value) ? Object(value) : null);
      } catch {
        done(null);
      }
    });
    stream.write(`${JSON.stringify({ op: question })}\n`);
  });

/** What this Mac's ps says each running VM takes: a function that answers, for each VM of this
 *  stack, its CPU since it was last called (null the first time) and its resident memory. */
export const macUse = () => {
  /** Which VM each process of the Mac runs (lsof's word, once a process), and its CPU
   *  seconds at the last call. */
  const vmOf = new Map<number, string | null>();
  let last = { at: 0, seconds: new Map<number, number>() };
  return async () => {
    const ps = await run(
      "ps",
      ["-x", "-U", String(process.getuid!()), "-o", "pid=,time=,rss=,comm="],
      { timeoutMs: ASK_MS },
    );
    const now = Date.now();
    const procs = vzProcesses(ps.stdout);
    for (const pid of vmOf.keys()) if (!procs.some((p) => p.pid === pid)) vmOf.delete(pid);
    const use = new Map<string, { cpu: number | null; rssKiB: number }>();
    // A call long after the last (a monitor opened again) is a first: no CPU across it.
    const span = now - last.at < 30_000 ? (now - last.at) / 1000 : 0;
    for (const p of procs) {
      if (!vmOf.has(p.pid)) {
        // Kept once lsof answered; one that did not is asked again next round.
        const lsof = await run("lsof", ["-a", "-p", String(p.pid), "-Fn"], { timeoutMs: ASK_MS });
        const vm = vmOfFiles(lsof, LIMA_HOME);
        if (vm !== undefined) vmOf.set(p.pid, vm);
      }
      const vm = vmOf.get(p.pid);
      const then = last.seconds.get(p.pid);
      if (vm)
        use.set(vm, {
          cpu:
            then === undefined || span <= 0
              ? null
              : Math.round(((p.seconds - then) / span) * 1000) / 10,
          rssKiB: p.rssKiB,
        });
    }
    last = { at: now, seconds: new Map(procs.map((p) => [p.pid, p.seconds])) };
    return use;
  };
};

/** A round of every running VM, taken every EVERY_MS (`every`) while `want(true)`, each sent
 *  with `send`; `want(false)` stops it at once (a round under way is not sent). `mac`: this
 *  Mac's numbers for each VM (macUse). */
export const monitor = (on: {
  running: () => Promise<Vm[]>;
  ask: (vm: string) => Promise<Record<string, unknown> | null>;
  mac: () => Promise<Map<string, { cpu: number | null; rssKiB: number }>>;
  send: (round: Record<string, unknown>) => Promise<unknown>;
  log: (line: string) => void;
  every?: number;
}) => {
  const every = on.every ?? EVERY_MS;
  let wanted = false;
  let timer: NodeJS.Timeout | null = null;

  const round = async () => {
    const vms = await on.running();
    const [use, inside] = await Promise.all([
      on.mac(),
      Promise.all(vms.map(async (v) => (v.asks ? await on.ask(v.vm) : null))),
    ]);
    const shown = vms.map((v, i) => ({
      vm: v.vm,
      domain: v.domain,
      workspace: v.workspace,
      mac: use.get(v.vm) ?? null,
      // (A daemon that does not know the question answers ok: false: none, not an empty VM.)
      inside: inside[i]?.ok === true ? shownInside(inside[i]!) : null,
    }));
    const sample = {
      at: new Date().toISOString(),
      everyMs: every,
      mac: {
        cpus: os.cpus().length,
        memoryMiB: Math.floor(os.totalmem() / 1048576),
        load: os.loadavg().map((n) => Math.round(n * 100) / 100),
      },
      vms: shown,
    };
    while (
      Buffer.byteLength(JSON.stringify(sample)) > ROUND_BYTES &&
      shown.some((v) => v.inside?.processes.length)
    )
      for (const v of shown)
        if (v.inside) {
          const keep = Math.floor(v.inside.processes.length / 2);
          v.inside.more += v.inside.processes.length - keep;
          v.inside.processes = v.inside.processes.slice(0, keep);
        }
    return sample;
  };

  let busy = false;
  const tick = async () => {
    timer = null;
    if (busy) return;
    busy = true;
    // A round that does not end (a question to the root or a program that hangs) is given up
    // after three rounds' time, so that the next can begin.
    let late: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          const sample = await round();
          if (wanted) await on.send(sample);
        })(),
        new Promise((_, fail) => {
          late = setTimeout(
            () => fail(new Error(`it took over ${(3 * every) / 1000} s`)),
            3 * every,
          );
        }),
      ]);
    } catch (error) {
      on.log(`monitor: a round was not sent: ${(error as Error).message}`);
    }
    clearTimeout(late);
    busy = false;
    if (wanted) timer = setTimeout(tick, every);
  };
  return {
    want: (yes: boolean) => {
      wanted = yes;
      if (!yes) {
        if (timer) clearTimeout(timer);
        timer = null;
      } else if (!timer && !busy) void tick();
    },
  };
};
