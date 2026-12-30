// The child's side of `desolate exec` between workspaces (shared/exec.ts), and the refresh both
// sides need. Run by wsd.ts, as the workspace's user. Nothing here is a boundary (P5): the host
// decides who reaches the socket, and a child that changed this lies only about itself.
//
// WHY A REFRESH. /workspaces is one folder of the Mac's shown to every VM of the domain, and a
// VM keeps what it last knew of a name for about a second. So after an edit made in one VM (an
// editor writes a new file and renames it over the old), another reads the OLD file for up to a
// second: on the M1, 36 reads of 100 made straight after an edit, and nearly every read the other
// way. An agent that edits a file and runs the tests would see the old code tested. Before a
// command runs here, and after it ended on the asking side, this VM forgets what it knew.
//
// WHY A TOUCH. A file changed in another VM is no event here either, so a dev server's watcher
// never hears of it. The asking side says which files changed there (exec.ts, watchEdits), and
// each is given its own mode again here, which changes nothing in it and is an event.
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXEC_SOCKET,
  FRAME,
  frame,
  FRESH_SOCKET,
  runOf,
  STDIN_WINDOW,
  unframe,
} from "../shared/exec.ts";
import type { Run } from "../shared/exec.ts";
import { readJson } from "../shared/json.ts";
import { run, sleep, started } from "../shared/run.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { conversation, leftRunning, slowReader } from "../.harness/workspace-exec.ts";

type Checkout = { repo: string; path: string };

/** How long a VM may go on knowing an old name, with room: what is waited where the share cannot
 *  be told to forget. */
const STALE_MS = 1_100;
const SHARE = "/workspaces";
/** What this VM remembers of names under /workspaces, forgotten: remounting a filesystem as it is
 *  drops its remembered names and nothing else (its files' pages stay). Only a virtiofs share
 *  has any to forget. */
export const refresh = async () => {
  const mounts = fs.readFileSync("/proc/mounts", "utf8");
  if (!mounts.split("\n").some((line) => / \/workspaces virtiofs /.test(` ${line} `))) return;
  const did = await run("sudo", ["-n", "mount", "-o", "remount", SHARE]);
  if (did.code !== 0) await sleep(STALE_MS);
};

/** Where a command runs: the asking side's own directory when it is in one of this workspace's
 *  checkouts (`cd` into the child's checkout, then `desolate exec`), else the checkout named, else
 *  the first. Null: no such checkout. A main checkout holds the other workspaces' worktrees, which
 *  are not its. */
export const dirFor = (checkouts: Checkout[], { cwd, checkout }: Pick<Run, "cwd" | "checkout">) => {
  if (checkout !== null) return checkouts.find((c) => c.repo === checkout)?.path ?? null;
  const at = path.posix.normalize(cwd);
  const inOne = checkouts.some(
    (c) =>
      at === c.path || (at.startsWith(`${c.path}/`) && !at.startsWith(`${c.path}/.worktrees/`)),
  );
  return inOne ? at : (checkouts[0]?.path ?? null);
};

declare namespace dirFor {
  type Two = [
    { repo: "acme/app"; path: "/workspaces/acme/app/.worktrees/w2" },
    { repo: "acme/lib"; path: "/workspaces/acme/lib" },
  ];
  export type Where = Table<
    typeof dirFor,
    [
      /** asked from its own checkout: the child's first */
      [
        args: [checkouts: Two, asked: { cwd: "/workspaces/acme/app"; checkout: null }],
        expected: "/workspaces/acme/app/.worktrees/w2",
      ],
      /** asked from a folder of the child's: there */
      [
        args: [
          checkouts: Two,
          asked: { cwd: "/workspaces/acme/app/.worktrees/w2/src"; checkout: null },
        ],
        expected: "/workspaces/acme/app/.worktrees/w2/src",
      ],
      /** another workspace's worktree inside the child's main checkout is not the child's */
      [
        args: [
          checkouts: Two,
          asked: { cwd: "/workspaces/acme/lib/.worktrees/w1"; checkout: null },
        ],
        expected: "/workspaces/acme/app/.worktrees/w2",
      ],
      [
        args: [checkouts: Two, asked: { cwd: "/"; checkout: "acme/lib" }],
        expected: "/workspaces/acme/lib",
      ],
      [args: [checkouts: Two, asked: { cwd: "/"; checkout: "acme/nope" }], expected: null],
      [args: [checkouts: [], asked: { cwd: "/"; checkout: null }], expected: null],
    ]
  >;
}

/** Everything a command started, ended: found by the mark in its environment, which what it
 *  starts inherits, in the devcontainer or not (ending `docker exec` here does not end what it
 *  runs there). Told, then killed. (By what grep prints: it fails whenever a process it was
 *  reading ended meanwhile, found or not.) As root where this user may: a container's own user is
 *  another. */
const END_MARKED = `for signal in TERM KILL; do
  found=$(grep -lzxF "DESOLATE_EXEC=$1" /proc/[0-9]*/environ 2>/dev/null)
  [ -n "$found" ] || exit 0
  for file in $found; do pid=\${file#/proc/}; kill -"$signal" "\${pid%/environ}" 2>/dev/null; done
  [ "$signal" = KILL ] || sleep 2
done`;
const endMarked = async (mark: string) => {
  const how = ["bash", "-c", END_MARKED, "_", mark];
  if ((await run("sudo", ["-n", ...how])).code !== 0) await run(how[0]!, how.slice(1));
};

type Around = {
  checkouts: () => Checkout[];
  refresh: () => Promise<void>;
  /** the words that run `command` in `dir`, in the devcontainer if there is one */
  enter: (dir: string, vm: boolean, command: string[]) => string[];
  end: (mark: string) => Promise<void>;
  /** the command with this mark runs, or no longer does */
  running: (mark: string, is: boolean) => void;
};

const plain = (status: string, text: string) =>
  `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`;
const HEAD_MOST = 8 * 1024;

/** One command on one connection. The connection is the command's life: when it goes before the
 *  command ended (the asking side was interrupted, its workspace stopped), everything the command
 *  started is ended. The other side closes once it has read how it ended: a relay on the way
 *  drops what it still holds when this side closes first. */
export const execOn = (around: Around) => (socket: Socket) => {
  let head = Buffer.alloc(0);
  let asked = false;
  let child: ChildProcess | null = null;
  let over = false;
  let gone = false;
  const mark = randomBytes(16).toString("hex");
  const touched = new Set<string>();
  let touching: Promise<void> | null = null;
  const no = (status: string, why: string) => {
    socket.removeAllListeners("data");
    socket.resume();
    socket.end(plain(status, `desolate: ${why}\n`));
  };
  const touch = async () => {
    while (touched.size > 0) {
      const files = [...touched];
      touched.clear();
      await around.refresh();
      for (const file of files)
        try {
          fs.chmodSync(file, fs.statSync(file).mode & 0o7777);
        } catch {
          // Removed, or not this user's: no event to give.
        }
    }
    touching = null;
  };
  const ended = (code: number, why?: string) => {
    if (over) return;
    over = true;
    around.running(mark, false);
    if (!gone) socket.write(frame(FRAME.ended, JSON.stringify({ code, why })));
  };
  const start = async (what: Run) => {
    const dir = dirFor(around.checkouts(), what);
    if (dir === null) {
      const has = around.checkouts().map((c) => c.repo);
      return ended(
        255,
        `it has no checkout of ${what.checkout ?? "a repository"}: it has ${has.join(", ") || "none"}`,
      );
    }
    socket.write(frame(FRAME.folder, dir));
    await around.refresh();
    if (gone) return;
    around.running(mark, true);
    const words = around.enter(dir, what.vm, ["env", `DESOLATE_EXEC=${mark}`, ...what.command]);
    const it = (child = started(words[0]!, words.slice(1), {
      detached: true,
      env: { ...process.env, HOME: os.userInfo().homedir },
    }));
    it.stdin!.on("error", () => {});
    for (const chunk of early.splice(0)) feed(chunk);
    for (const [stream, what] of [
      [it.stdout!, FRAME.stdout],
      [it.stderr!, FRAME.stderr],
    ] as const)
      stream.on("data", (chunk: Buffer) => {
        if (socket.write(frame(what, chunk))) return;
        stream.pause();
        socket.once("drain", () => stream.resume());
      });
    it.on("close", (code, signal) =>
      ended(code ?? 128 + (signal ? os.constants.signals[signal] : 0)),
    );
  };
  /** stdin that came while the command was still being started */
  const early: Buffer[] = [];
  const feed = (chunk: Buffer) => {
    if (!child) return void early.push(Buffer.from(chunk));
    if (chunk.length === 0) return void child.stdin!.end();
    const size = Buffer.alloc(4);
    size.writeUInt32BE(chunk.length);
    // (Taken, too, by a command that no longer reads: what is sent to it is dropped, as a pipe
    // to a program that closed its stdin would have it.)
    child.stdin!.write(chunk, () => socket.writable && socket.write(frame(FRAME.taken, size)));
  };
  let waiting = 0;
  const take = unframe((what, body) => {
    if (what === FRAME.run && !asked) {
      asked = true;
      const command = runOf(body.toString());
      if (!command) return ended(255, "that is not a command");
      // (Such as words past what the kernel takes.)
      void start(command).catch((error: Error) => ended(255, error.message));
    } else if (what === FRAME.stdin && asked) {
      if (!child && (waiting += body.length) > STDIN_WINDOW) return void socket.destroy();
      feed(body);
    } else if (what === FRAME.touched && asked) {
      for (const file of body.toString().split("\0")) if (path.isAbsolute(file)) touched.add(file);
      touching ??= touch();
    }
  });
  const frames = (chunk: Buffer) => {
    try {
      take(chunk);
    } catch {
      socket.destroy();
    }
  };
  const reading = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return head.length > HEAD_MOST ? void socket.destroy() : undefined;
    const said = head.subarray(0, end + 2).toString("latin1");
    if (!/^GET \/exec HTTP\/1\.1\r\n/.test(said) || !/\r\nupgrade: desolate-exec\r\n/i.test(said))
      return no("426 Upgrade Required", "this is for desolate exec, inside a workspace");
    socket.off("data", reading);
    socket.on("data", frames);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: desolate-exec\r\n\r\n",
    );
    frames(head.subarray(end + 4));
  };
  socket.on("data", reading);
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    gone = true;
    if (!child || over) return;
    over = true;
    // The client of the devcontainer's command goes with its group; what runs is found by mark.
    void around.end(mark).then(() => {
      around.running(mark, false);
      try {
        process.kill(-child!.pid!, "SIGKILL");
      } catch {
        // gone with what it ran
      }
    });
  });
};

declare namespace execOn {
  /** words in, and out: both streams kept apart, the exit code, and no shell in between */
  export type Runs = Table<
    typeof conversation,
    [
      [
        args: [serve: typeof execOn, command: ["sh", "-c", "echo out; echo err >&2; exit 7"]],
        expected: { status: 101; out: "out\n"; err: "err\n"; code: 7 },
      ],
      [
        args: [serve: typeof execOn, command: ["printf", "%s|", "a b", "$(id)", ""]],
        expected: { status: 101; out: "a b|$(id)||"; err: ""; code: 0 },
      ],
      /** its stdin, to its end */
      [
        args: [serve: typeof execOn, command: ["sh", "-c", "echo $(wc -c)"], stdin: 1000000],
        expected: { status: 101; out: "1000000\n"; err: ""; code: 0 },
      ],
      /** ended by a signal: as a shell says it */
      [
        args: [serve: typeof execOn, command: ["sh", "-c", "kill -TERM $$"]],
        expected: { status: 101; out: ""; err: ""; code: 143 },
      ],
    ]
  >;
  /** what is not the upgrade runs nothing: a page can send neither that header nor a command */
  export type NotAPage = Table<
    typeof conversation,
    [
      [
        args: [
          serve: typeof execOn,
          command: ["echo", "ran"],
          stdin: 0,
          head: "GET /exec HTTP/1.1\r\nHost: w2.workspace.internal\r\nUpgrade: websocket\r\n\r\n",
        ],
        expected: { status: 426; out: ""; err: ""; code: null },
      ],
      [
        args: [
          serve: typeof execOn,
          command: ["echo", "ran"],
          stdin: 0,
          head: "POST /exec HTTP/1.1\r\nHost: w2.workspace.internal\r\n\r\n",
        ],
        expected: { status: 426; out: ""; err: ""; code: null },
      ],
    ]
  >;
  /** a side that goes ends what it asked for, and what that started, though the command never
   *  reads what was sent to it; the control: one that stays leaves it running */
  export type Ends = Table<
    typeof leftRunning,
    [
      [args: [serve: typeof execOn, goes: true], expected: { before: 1; after: 0 }],
      [args: [serve: typeof execOn, goes: false], expected: { before: 1; after: 1 }],
    ]
  >;
  /** all of a long answer reaches a side that reads slowly */
  export type Slow = Expect<
    Invoke<typeof slowReader, [serve: typeof execOn, bytes: 5000000]>,
    "=",
    5000000
  >;
}

const ENTER = path.join(path.dirname(fileURLToPath(import.meta.url)), "enter.sh");
const listen = (socket: string, mode: number, connection: (socket: Socket) => void) => {
  fs.rmSync(socket, { force: true });
  createServer(connection).listen(socket, () => fs.chmodSync(socket, mode));
};

/** A file for each command running, by its mark: what a daemon that died left running, the next
 *  one ends. (Not what a command that did end left in the background: that was meant to stay.) */
const RUNNING = "/run/desolate/exec";
const running = (mark: string, is: boolean) => {
  const file = path.join(RUNNING, mark);
  if (is) fs.writeFileSync(file, "");
  else fs.rmSync(file, { force: true });
};

/** Both sockets, for as long as this VM's daemon runs. */
export const serveExec = async () => {
  fs.mkdirSync(RUNNING, { recursive: true, mode: 0o700 });
  for (const mark of fs.readdirSync(RUNNING)) {
    await endMarked(mark);
    running(mark, false);
  }
  listen(
    EXEC_SOCKET,
    0o600,
    execOn({
      checkouts: () =>
        readJson<{ checkouts?: Checkout[] }>(
          path.join(os.homedir(), ".desolate", "workspace.json"),
          {},
        ).checkouts ?? [],
      refresh,
      enter: (dir, vm, command) => [
        "bash",
        "-l",
        ENTER,
        ...(vm ? ["--vm"] : []),
        dir,
        "--",
        ...command,
      ],
      end: endMarked,
      running,
    }),
  );
  listen(FRESH_SOCKET, 0o666, (socket) => {
    socket.on("error", () => socket.destroy());
    void refresh().then(
      () => socket.end("ok\n"),
      () => socket.destroy(),
    );
  });
};
