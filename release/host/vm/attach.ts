// A session in a VM on the person's own terminal (`desolate root shell`, a push's run, the
// git VM's `desolate upstream`): the VM's program is interactive, so the terminal is passed
// to it, but what it prints is not passed through raw. The root's shell shows commit
// messages and file names an agent wrote, and a terminal acts on some escape sequences beyond
// the screen (the clipboard, files, the title). On a terminal, its output is kept to what a
// screen needs (host/terminal-filter.ts), as `desolate exec` and `desolate agent attach`
// already did; to a pipe or a file, it is passed as it is.
import { spawn } from "node:child_process";
import { resetOnExit, screenOf, terminalFilter } from "../terminal-filter.ts";
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

/** The child's stdio: the terminal (stdin) always its own; stdout and stderr piped here, to be
 *  filtered, only where they are a terminal. */
export const stdioFor = (
  out: boolean,
  err: boolean,
): ["inherit", "pipe" | "inherit", "pipe" | "inherit"] => [
  "inherit",
  out ? "pipe" : "inherit",
  err ? "pipe" : "inherit",
];

declare namespace stdioFor {
  /** a terminal gets only what a screen needs; a pipe or a file gets the bytes as they are */
  export type Streams = Table<
    typeof stdioFor,
    [
      [args: [out: true, err: true], expected: ["inherit", "pipe", "pipe"]],
      [args: [out: false, err: true], expected: ["inherit", "inherit", "pipe"]],
      [args: [out: false, err: false], expected: ["inherit", "inherit", "inherit"]],
    ]
  >;
}

export const attachFiltered = (
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<number> => {
  const out = process.stdout.isTTY,
    err = process.stderr.isTTY;
  const child = spawn(command, args, { stdio: stdioFor(out, err), env: env ?? process.env });
  // One terminal, one idea of what it was left in, and one reset: at the end, or on the way out.
  const screen = screenOf();
  const shown = terminalFilter(screen),
    said = terminalFilter(screen);
  const settle = resetOnExit(shown, out ? 1 : 2);
  if (out) child.stdout!.on("data", (chunk: Buffer) => process.stdout.write(shown(chunk)));
  if (err) child.stderr!.on("data", (chunk: Buffer) => process.stderr.write(said(chunk)));
  return new Promise((resolve) =>
    child.on("close", (code) => {
      // A full-screen program's modes, off again: the terminal is the person's shell's. (After
      // plain output, which changed nothing, reset() is empty.)
      settle();
      resolve(code ?? 1);
    }),
  );
};
