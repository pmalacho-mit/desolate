// Harness for the in-source tests of release/workspace/exec-server.ts: the exec server on a real
// socket, asked as `desolate exec` asks it. It stands in for the workspace around it: one checkout
// (the temporary folder), a share with nothing to forget, no devcontainer to enter (the words run
// as they are), and an ending by process group instead of by the mark, which needs /proc.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { connect, createServer } from "node:net";
import type { Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { onTestFinished } from "./vitest.ts";
import { FRAME, frame, unframe } from "../shared/exec.ts";
import type { execOn } from "../workspace/exec-server.ts";

type Serve = typeof execOn;
const HEAD =
  "GET /exec HTTP/1.1\r\nHost: w2.workspace.internal\r\nConnection: Upgrade\r\nUpgrade: desolate-exec\r\n\r\n";

const served = async (serve: Serve, end: () => void = () => {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "x-"));
  const socket = path.join(dir, "s");
  const on = serve({
    checkouts: () => [{ repo: "acme/app", path: fs.realpathSync(dir) }],
    refresh: async () => {},
    enter: (_dir, _vm, command) => command,
    end: async () => end(),
    running: () => {},
  });
  const server = createServer(on);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  onTestFinished(() => (server.close(), fs.rmSync(dir, { recursive: true, force: true })));
  return connect(socket);
};
const asks = (command: string[]) =>
  frame(FRAME.run, JSON.stringify({ command, cwd: "/", checkout: null, vm: false }));

/** One command, with `stdin` bytes sent and ended (none: ended at once), to its end. */
export const conversation = async (serve: Serve, command: string[], stdin = 0, head = HEAD) => {
  const client = await served(serve);
  const heard = { status: 0, out: "", err: "", code: null as number | null };
  const take = unframe((what, body) => {
    if (what === FRAME.stdout) heard.out += body.toString();
    if (what === FRAME.stderr) heard.err += body.toString();
    if (what === FRAME.ended) {
      heard.code = (JSON.parse(body.toString()) as { code: number }).code;
      client.destroy();
    }
  });
  let held = Buffer.alloc(0);
  client.on("data", (chunk: Buffer) => {
    if (heard.status) return heard.status === 101 ? take(chunk) : undefined;
    held = Buffer.concat([held, chunk]);
    const at = held.indexOf("\r\n\r\n");
    if (at < 0) return;
    heard.status = Number(/^HTTP\/1\.1 (\d+)/.exec(held.toString("latin1"))?.[1]);
    if (heard.status === 101) take(held.subarray(at + 4));
  });
  client.write(head);
  client.write(asks(command));
  for (let left = stdin; left > 0; left -= 50_000)
    client.write(frame(FRAME.stdin, Buffer.alloc(Math.min(left, 50_000), "x")));
  client.write(frame(FRAME.stdin));
  await ended(client);
  return heard;
};
const ended = (client: Socket) =>
  new Promise<void>((resolve) => {
    client.on("error", () => client.destroy());
    client.on("close", () => resolve());
  });

const running = (mark: string) =>
  spawnSync("pgrep", ["-f", mark], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).length;
/** A command that never reads its stdin, sent more than a pipe holds; then the asking side goes, or
 *  stays: whether the command ran before, and runs after. */
export const leftRunning = async (serve: Serve, goes: boolean) => {
  // (A number no other process's command line holds, and a sleep that would end by itself.)
  const mark = `60.${process.pid}${Date.now()}`;
  const client = await served(serve);
  client.on("error", () => {});
  client.resume();
  client.write(HEAD);
  client.write(asks(["sleep", mark]));
  const one = () => Math.min(1, running(`^sleep ${mark}`));
  for (let i = 0; i < 100 && one() === 0; i++) await new Promise((r) => setTimeout(r, 20));
  for (let i = 0; i < 20; i++) client.write(frame(FRAME.stdin, Buffer.alloc(50_000, "x")));
  const before = one();
  if (goes) client.destroy();
  for (let i = 0; i < 40 && one() > (goes ? 0 : 1); i++)
    await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 100));
  const after = one();
  spawnSync("pkill", ["-f", `^sleep ${mark}`]);
  client.destroy();
  return { before, after };
};

/** How much of an answer of `bytes` reaches a side that takes a rest at every read. */
export const slowReader = async (serve: Serve, bytes: number) => {
  const client = await served(serve);
  let got = 0;
  const take = unframe((what, body) => {
    if (what === FRAME.stdout) got += body.length;
    if (what === FRAME.ended) client.destroy();
  });
  let open = false;
  client.on("data", (chunk: Buffer) => {
    const at = open ? -4 : chunk.indexOf("\r\n\r\n");
    open = true;
    take(chunk.subarray(at + 4));
    client.pause();
    setTimeout(() => client.resume(), 1);
  });
  client.write(HEAD);
  client.write(asks(["head", "-c", String(bytes), "/dev/zero"]));
  await ended(client);
  return got;
};
