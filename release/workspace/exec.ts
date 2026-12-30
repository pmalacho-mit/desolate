// `desolate exec <workspace> -- <command...>`, inside a workspace: a command run in one this
// workspace started, as if it were here (shared/exec.ts has the way there; exec-server.ts, the
// other end). Its stdin, stdout, stderr and exit code are passed through; interrupted, it takes
// what it started with it. While it runs, files this workspace changes in the child's checkout
// are said to the child, whose dev server hears of them (watchEdits).
import * as fs from "node:fs";
import { connect } from "node:net";
import type { Socket } from "node:net";
import * as path from "node:path";
import { childHost, FRAME, frame, FRESH_SOCKET, STDIN_WINDOW, unframe } from "../shared/exec.ts";
import type { Run } from "../shared/exec.ts";
import { slugRefusal } from "../shared/names.ts";
import { run } from "../shared/run.ts";
import { printable } from "../shared/text.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

export const EXEC_USAGE =
  "desolate exec <workspace> [--checkout <owner/repo>] [--vm] -- <command> [args...]";
export const EXEC_HELP = `${EXEC_USAGE}
  Runs a command in a workspace this one started (desolate spawn), and passes its input, output and
  exit code through. In that workspace's devcontainer, in its first checkout: or in the folder you
  are in, when that is one of its checkouts; or in --checkout. --vm: in the VM itself.
  Stopped here, it is stopped there. No shell reads the words: sh -c '...' for one. No terminal.
  Files changed on either side are seen by the other. A dev server run this way hears of your edits.
`;

type Asked = { child: string; checkout: string | null; vm: boolean; command: string[] };
/** The workspace, the flags, and the words after `--`, which are the command's whatever they are. */
export const execArgs = (
  args: string[],
): Asked | { help: true } | { refused: string; fix: string } => {
  const dash = args.indexOf("--");
  const own = dash >= 0 ? args.slice(0, dash) : args;
  const command = dash >= 0 ? args.slice(dash + 1) : [];
  const no = (refused: string) => ({ refused, fix: EXEC_USAGE });
  let child: string | undefined;
  let checkout: string | null = null;
  let vm = false;
  for (let i = 0; i < own.length; i++) {
    const word = own[i]!;
    if (word === "--help" || word === "-h") return { help: true };
    if (word === "--vm") vm = true;
    else if (word === "--checkout") checkout = own[++i] ?? "";
    else if (word.startsWith("-")) return no(`exec does not take '${printable(word, 60)}'`);
    else if (child !== undefined)
      return no(`the command goes after --: '${printable(word, 60)}' is before it`);
    else child = word;
  }
  if (child === undefined) return no("exec in which workspace?");
  const name = slugRefusal(child, "workspace");
  if (name) return no(name);
  return command.length === 0 ? no("exec needs a command") : { child, checkout, vm, command };
};

declare namespace execArgs {
  type Usage = "desolate exec <workspace> [--checkout <owner/repo>] [--vm] -- <command> [args...]";
  /** everything after `--` is the command's, flags and another `--` included */
  export type Asks = Table<
    typeof execArgs,
    [
      [
        args: [args: ["w2", "--", "npm", "test", "--", "--vm"]],
        expected: {
          child: "w2";
          checkout: null;
          vm: false;
          command: ["npm", "test", "--", "--vm"];
        },
      ],
      [
        args: [args: ["w2", "--vm", "--checkout", "acme/app", "--", "ls"]],
        expected: { child: "w2"; checkout: "acme/app"; vm: true; command: ["ls"] },
      ],
      [args: [args: ["--help"]], expected: { help: true }],
    ]
  >;
  /** a command without its `--` is refused, not guessed at */
  export type Refuses = Table<
    typeof execArgs,
    [
      [args: [args: []], expected: { refused: "exec in which workspace?"; fix: Usage }],
      [args: [args: ["w2"]], expected: { refused: "exec needs a command"; fix: Usage }],
      [
        args: [args: ["w2", "npm", "test"]],
        expected: { refused: "the command goes after --: 'npm' is before it"; fix: Usage },
      ],
      [
        args: [args: ["w2", "-t", "--", "bash"]],
        expected: { refused: "exec does not take '-t'"; fix: Usage },
      ],
      [
        args: [args: ["../w2", "--", "ls"]],
        expected: {
          refused: "a workspace name is a slug: lowercase letters, digits and single dashes, at most 40, starting with a letter or digit";
          fix: Usage;
        },
      ],
    ]
  >;
}

/** This VM forgets what it knew of files the child changed (exec-server.ts, refresh): asked of
 *  its own daemon, since a devcontainer's user cannot do it. */
const refreshHere = () =>
  new Promise<void>((resolve) => {
    const socket = connect(FRESH_SOCKET);
    socket.on("close", () => resolve());
    socket.on("error", () => resolve());
    socket.resume();
  });

/** Folders watched at most, each a watch of the kernel's. */
const WATCHES = 8192;
/** The files under the checkout `dir` is in that are written in THIS VM, told to `changed` a
 *  moment after. Only the folders git tracks something in, and new ones it does not ignore: a
 *  recursive watch would walk node_modules. Another VM's writes are no event here, so nothing the
 *  child writes comes back to it. */
const watchEdits = async (dir: string, changed: (files: string[]) => void) => {
  const git = async (...args: string[]) => {
    const did = await run("git", ["-C", dir, ...args]);
    return did.code === 0 ? did.stdout : "";
  };
  const top = (await git("rev-parse", "--show-toplevel")).trim();
  if (!top) return;
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  const watched = new Set<string>();
  const watch = (folder: string) => {
    if (watched.has(folder) || watched.size >= WATCHES) return;
    try {
      const watcher = fs.watch(folder, (_, name) => {
        if (!name) return;
        const file = path.join(folder, name);
        if (name === ".git" || watched.has(file)) return;
        pending.add(file);
        timer ??= setTimeout(() => void tell(), 50);
      });
      watcher.on("error", () => (watcher.close(), watched.delete(folder)));
      watcher.unref();
      watched.add(folder);
    } catch {
      // gone since it was listed, or the kernel's own limit
    }
  };
  const tell = async () => {
    timer = null;
    const files = [...pending];
    pending.clear();
    for (const file of files)
      if (
        fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() &&
        !(await git("check-ignore", "--", file))
      )
        watch(file);
    changed(files);
  };
  watch(top);
  for (const file of (await git("-C", top, "ls-files", "-z")).split("\0"))
    for (let at = path.dirname(file); at !== "."; at = path.dirname(at)) {
      const folder = path.join(top, at);
      if (watched.has(folder)) break;
      watch(folder);
    }
};

/** How long a command has run before edits are watched for: most end sooner, and what is edited
 *  before a server is up it reads as it starts. */
const WATCH_AFTER_MS = 1_000;

/** Runs it. The exit code is the command's; 255, as ssh's, when it could not be run there or the
 *  connection was lost, said on stderr. */
export const execIn = async ({ child, checkout, vm, command }: Asked): Promise<number> => {
  const asked: Run = { command, cwd: process.cwd(), checkout, vm };
  const fail = (why: string, fix: string) => {
    process.stderr.write(`desolate: ${why}\n  fix: ${fix}\n`);
    return 255;
  };
  // Any address does: port 80 of every one is this workspace's relay, which goes by the name.
  const socket: Socket = connect(80, childHost(child));
  socket.write(
    `GET /exec HTTP/1.1\r\nHost: ${childHost(child)}\r\nConnection: Upgrade\r\nUpgrade: desolate-exec\r\n\r\n`,
  );
  socket.write(frame(FRAME.run, JSON.stringify(asked)));
  let onItsWay = 0;
  process.stdin.on("data", (chunk: Buffer) => {
    // (A frame holds what one read gives, 64 KiB; the window is a few of them.)
    socket.write(frame(FRAME.stdin, chunk));
    if ((onItsWay += chunk.length) >= STDIN_WINDOW / 2) process.stdin.pause();
  });
  process.stdin.on("end", () => socket.write(frame(FRAME.stdin)));
  process.stdin.on("error", () => socket.write(frame(FRAME.stdin)));
  let end: { code: number; why?: string } | null = null;
  let later: NodeJS.Timeout | null = null;
  const take = unframe((what, body) => {
    if (what === FRAME.stdout || what === FRAME.stderr) {
      const out = what === FRAME.stdout ? process.stdout : process.stderr;
      if (out.write(body)) return;
      socket.pause();
      out.once("drain", () => socket.resume());
    } else if (what === FRAME.taken) {
      onItsWay -= body.readUInt32BE();
      if (onItsWay < STDIN_WINDOW / 2) process.stdin.resume();
    } else if (what === FRAME.ended) {
      end = JSON.parse(body.toString()) as { code: number; why?: string };
      socket.destroy();
    }
  });
  let answer = Buffer.alloc(0);
  let open = false;
  socket.on("data", (chunk: Buffer) => {
    if (open) return take(chunk);
    answer = Buffer.concat([answer, chunk]);
    const at = answer.indexOf("\r\n\r\n");
    if (at < 0) return;
    const head = answer.subarray(0, at + 2).toString("latin1");
    if (!head.startsWith("HTTP/1.1 101 ")) return;
    open = true;
    const dir = /\r\nX-Desolate-Dir: ([^\r\n]*)\r\n/i.exec(head)?.[1];
    if (dir)
      later = setTimeout(
        () =>
          void watchEdits(decodeURI(dir), (files) =>
            socket.write(frame(FRAME.touched, files.join("\0"))),
          ).catch(() => {}),
        WATCH_AFTER_MS,
      );
    take(answer.subarray(at + 4));
  });
  await new Promise<void>((resolve) => {
    socket.on("close", () => resolve());
    socket.on("error", () => socket.destroy());
  });
  if (later) clearTimeout(later);
  process.stdin.destroy();
  const ended = end as { code: number; why?: string } | null;
  if (ended) {
    await refreshHere();
    return ended.why ? fail(ended.why, "desolate events --follow") : ended.code;
  }
  if (open)
    return fail(
      `the connection to ${child} ended before the command did: it was stopped, or its services started again`,
      "desolate domain stats, then run it again",
    );
  const said = /\r\n\r\ndesolate: ([\s\S]+)$/.exec(answer.toString())?.[1];
  return fail(
    said
      ? printable(said.trim())
      : `${child} did not answer: it may still be starting (desolate spawn --wait waits for that)`,
    "desolate domain stats   (the workspaces here, who started each, and which are running)",
  );
};
