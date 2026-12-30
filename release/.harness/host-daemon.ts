// Harness for the in-source tests of release/host/daemon.ts and daemon-client.ts.
import * as fs from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import * as path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { onTestFinished, vi } from "./vitest.ts";
import type { backend } from "../host/stack.ts";
import { INSTANCE } from "../host/paths.ts";
import { devHostname, editorHostname, HOSTNAME_SUFFIX, workspaceVmName } from "../shared/names.ts";
import { sniff } from "../shared/sniff.ts";
import type { Sniffed } from "../shared/sniff.ts";
import { clientHello } from "./shared-bytes.ts";
import { clientSending } from "./shared-socket.ts";

// ------------------------------------------------------------------ a stand-in daemon
/** Stands in for a running host daemon: a socket where the real one keeps its own
 *  (state/daemon.sock, in the test file's home), answering every request with `reply`.
 *  Nothing outside that home is touched; it is closed when the test ends. */
export const daemonAnswering = (reply: Record<string, unknown>) =>
  new Promise<void>((resolve, reject) => {
    const socket = path.join(process.env.DESOLATE_HOME!, "state", "daemon.sock");
    fs.mkdirSync(path.dirname(socket), { recursive: true });
    fs.rmSync(socket, { force: true });
    const server = createServer((connection) => {
      let buffer = "";
      connection.on("error", () => connection.destroy());
      connection.on("data", (chunk) => {
        buffer += chunk.toString();
        if (buffer.includes("\n")) connection.end(`${JSON.stringify(reply)}\n`);
      });
    });
    server.once("error", reject);
    server.listen(socket, () => resolve());
    onTestFinished(
      () =>
        new Promise<void>((done) =>
          server.close(() => (fs.rmSync(socket, { force: true }), done())),
        ),
    );
  });

// ------------------------------------------------------------------ a VM that answers
/** Stands in for the VM layer (host/vm): every exec, into whichever VM, ends with this. */
export const vmAnswering = (code: number, stdout: string, stderr: string) =>
  ({ exec: async () => ({ code, stdout, stderr }) }) as unknown as ReturnType<typeof backend>;

// ------------------------------------------------------------------ a page's request
const logged: string[] = [];
/** A log line kept, as the daemon's own log would keep it. */
export const keepLog = (line: string) => void logged.push(line);

/** A page that fails before it answers (the root did not answer it, say). */
export const failsAtOnce = async () => {
  throw new Error("the root's state service is not there");
};
/** A page that sent its head and part of a body, then failed. */
export const failsHalfway = async (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.write("<p>half");
  throw new Error("the reviewer went away");
};
/** A page that answers. */
export const answers = async (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(200, { "content-type": "text/plain" });
  res.end("ok");
};

/** A page with a bug on one path (`/boom`), answering every other. */
export const failsOnBoom = async (req: IncomingMessage, res: ServerResponse) => {
  if (req.url === "/boom") throw new ReferenceError("same is not defined");
  res.end("fine");
};
/** What a real HTTP server on 127.0.0.1 serving `handler` answers a request for each of
 *  `paths` in turn, and what was logged meanwhile. */
export const servedInTurn = async (
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  paths: string[],
) => {
  const server = createHttpServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void (server.close(), server.closeAllConnections()));
  const { port } = server.address() as AddressInfo;
  const answers: { status: number; body: string }[] = [];
  for (const at of paths) {
    const res = await fetch(`http://127.0.0.1:${port}${at}`);
    answers.push({ status: res.status, body: await res.text() });
  }
  return { answers, logged };
};

/** What a request handler sent, as a browser would see it, and what was logged meanwhile.
 *  The request and the response are stand-ins with the few members a page uses. */
export const answerOf = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
  const answer = { status: 0, heads: 0, body: "", ended: false, logged };
  let ended!: () => void;
  const done = new Promise<void>((resolve) => (ended = resolve));
  const res = {
    headersSent: false,
    writeHead(status: number) {
      answer.status = status;
      answer.heads += 1;
      res.headersSent = true;
      return res;
    },
    write(text: string) {
      answer.body += text;
      return true;
    },
    end(text = "") {
      answer.body += text;
      answer.ended = true;
      ended();
      return res;
    },
  };
  handler({} as IncomingMessage, res as unknown as ServerResponse);
  await done;
  return answer;
};

// ------------------------------------------------------------------ the forwarder's inputs
// Workspaces' names carry a hex of the stack's instance and end in its suffix (shared/names.ts),
// which another environment may set otherwise. So a test writes `dev-w1-HEX.localhost` for
// workspace w1 of domain dev (`dev-w1-editor-HEX.localhost` for its editor), and these turn
// that into this stack's name, and this stack's names back into that. (A domain and a
// workspace written so have no dash of their own.)
const SUFFIX = HOSTNAME_SUFFIX.replace(/\./g, "\\.");
const named = (text: string) =>
  text.replace(
    /([a-z0-9]+)-([a-z0-9]+)-(editor-)?HEX\.localhost|\.localhost\b/g,
    (_, domain?: string, workspace?: string, editor?: string) =>
      domain === undefined
        ? `.${HOSTNAME_SUFFIX}`
        : (editor ? editorHostname : devHostname)(INSTANCE, domain, workspace!),
  );
const unnamed = (text: string) =>
  text.replace(new RegExp(`-[0-9a-f]{6}\\.${SUFFIX}|\\.${SUFFIX}`, "g"), (whole) =>
    whole.startsWith("-") ? "-HEX.localhost" : ".localhost",
  );

/** A workspace as the daemon keeps it (`at`: "domain/workspace"), listening on `listening`. */
export const ws = (
  at: string,
  listening: number[],
  more: {
    reserved?: number[];
    editorTokenEpoch?: number;
    low?: number[];
    notes?: string[];
    answeredAt?: number;
  } = {},
) => {
  const [domain = "", workspace = ""] = at.split("/");
  return {
    vm: workspaceVmName(INSTANCE, domain, workspace),
    domain,
    workspace,
    listeners: new Set(listening),
    reserved: new Set(more.reserved ?? []),
    editorTokenEpoch: more.editorTokenEpoch ?? 0,
    answeredAt: more.answeredAt ?? 0,
    ...(more.low ? { low: more.low } : {}),
    ...(more.notes ? { notes: more.notes } : {}),
  };
};

/** What a connection said first, as sniffSocket hands it over: `text` (names written as above)
 *  as bytes, and what they are. `undecided`: the wait ran out, or the client left, first. */
export const said = (text: string, undecided = false) => {
  const head = Buffer.from(named(text), "latin1");
  if (undecided) return { sniffed: { kind: "raw" } as Sniffed, head, undecided: true };
  const sniffed = sniff(head);
  if (sniffed.kind === "more")
    throw new Error(`the harness: ${JSON.stringify(text)} is not all of a first message`);
  return { sniffed, head };
};
/** A TLS ClientHello with `name` (written as above) as its server name, or none. */
export const helloTo = (name: string | null) => {
  const head = clientHello(name === null ? null : named(name));
  return { sniffed: sniff(head), head };
};
/** Only what the bytes are (shared/sniff.ts), as the pages server reads them. */
export const asked = (text: string) => said(text).sniffed;
/** `text`, its names written as above, as bytes. */
export const wire = (text: string) => Buffer.from(named(text), "latin1");
/** What `judge` (forward.ts, strangersSocket) says of a request to workspace w1 of domain dev, beside
 *  w2 of it and w1 of domain other, with `headers` after its Host (names written as above). */
export const judged = (
  judge: (head: Buffer, domain: string, workspaces: Iterable<ReturnType<typeof ws>>) => boolean,
  headers: string,
) =>
  judge(
    wire(`GET /ws HTTP/1.1\r\nHost: dev-w1-HEX.localhost:5173\r\n${headers}`),
    "dev",
    ["dev/w1", "dev/w2", "other/w1"].map((at) => ws(at, [5173])),
  );
/** What a line reader (daemon.ts, lineReader) gave of `chunks`, handed it one at a time: the
 *  lines, and the error it stopped at, if it did. */
export const linesInPieces = (
  reader: (most?: number) => (chunk: Buffer) => string[] | Error,
  chunks: string[],
  most?: number,
) => {
  const take = reader(most);
  const lines: string[] = [];
  for (const chunk of chunks) {
    const got = take(Buffer.from(chunk));
    if (got instanceof Error) return { lines, error: got.message };
    lines.push(...got);
  }
  return { lines };
};

/** A watch (daemon.ts, holdWatch) over stand-ins for dials to a workspace's daemon, one per
 *  open, in turn: each sends its `chunks` once it has been written to, then ends if `end`.
 *  Reopened at once. Once the last has been opened and has answered, the watch is closed.
 *  What each was sent, the lines handed on (one with ok other than true refused, as the
 *  daemon refuses one that does not say what listens), the misses, and how many streams were
 *  opened after the close. `paceMs`: the watch's own. */
export const heldWatch = async (
  hold: (watch: {
    open: () => Duplex;
    first: () => string;
    line: (reply: Record<string, unknown>) => Promise<void>;
    missed: (error: unknown) => void;
    delay: (previous: number, livedMs: number) => number;
    paceMs?: number;
  }) => { close: () => void },
  streams: { chunks: (string | Buffer)[]; end: boolean }[],
  paceMs = 0,
) => {
  const sent: string[] = [];
  const lines: string[] = [];
  const missed: string[] = [];
  let opened = 0;
  const watch = hold({
    open: () => {
      const script = streams[opened++] ?? { chunks: [], end: false };
      let written = false;
      const stream: Duplex = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          sent.push(String(chunk));
          if (!written) {
            written = true;
            for (const piece of script.chunks)
              stream.push(typeof piece === "string" ? Buffer.from(piece) : piece);
            if (script.end) stream.push(null);
          }
          done();
        },
      });
      return stream;
    },
    first: () => '{"op":"watch"}\n',
    line: async (reply) => {
      if (reply.ok !== true) throw new Error(String(reply.error));
      lines.push(JSON.stringify(reply));
    },
    missed: (error) => void missed.push((error as Error).message),
    delay: () => 1,
    paceMs,
  });
  for (let waited = 0; opened < streams.length && waited < 2000; waited += 10)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const before = opened;
  watch.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  return { sent, lines, missed, openAfterClose: opened - before };
};

/** Questions asked over a held asker (daemon.ts, heldAsker) of stand-ins for the root's state
 *  service, one per dial, in turn: after its i-th question has been written, a stream sends
 *  `replies[i]`, and after the `endAfter`-th it ends. Each round of questions is asked at
 *  once, each given 300 ms, and the next round once all are settled. What each question was
 *  answered, as the asker took it (a refusal's words), how many streams were dialed, and how
 *  many ended. */
export const askedOver = async (
  asker: (
    open: () => Duplex,
    ended?: () => void,
    most?: number,
  ) => { ask: (op: any, asked?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown> },
  rounds: [op: string, asked: Record<string, unknown>][][],
  streams: { replies: (string | Buffer)[][]; endAfter?: number }[],
  most?: number,
) => {
  let opened = 0;
  let ended = 0;
  const held = asker(
    () => {
      const script = streams[opened++] ?? { replies: [] };
      let heard = 0;
      const stream: Duplex = new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          const now = heard++;
          for (const line of script.replies[now] ?? [])
            stream.push(typeof line === "string" ? Buffer.from(line) : line);
          if (script.endAfter === heard) stream.push(null);
          done();
        },
      });
      return stream;
    },
    () => void ended++,
    most,
  );
  const answers: unknown[] = [];
  for (const round of rounds)
    answers.push(
      ...(await Promise.all(
        round.map(([op, asked]) =>
          held.ask(op, asked, 300).then(
            (answer) => answer,
            (error: Error) => error.message,
          ),
        ),
      )),
    );
  return { answers, opened, ended };
};

/** `count` ports from `from` on, which a type would take a long time to write. */
export const portRange = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => from + i);
/** Lines "1" to `count`, the first of them `first` when given. */
export const numbered = (count: number, first?: string) =>
  Array.from({ length: count }, (_, i) => (i === 0 && first !== undefined ? first : String(i + 1)));
/** How many lines, and the first two and the last: what a reader checks of a long list. */
export const endsOf = (lines: string[]) => ({
  count: lines.length,
  first: lines[0],
  second: lines[1],
  last: lines[lines.length - 1],
});
/** A set, which a type cannot write. */
export const setOf = (items: any[]): Set<any> => new Set(items);
/** Which workspace (`at`) had each raw port first, as the daemon keeps it: by VM. */
export const rawOwners = (owners: Record<string, string>) =>
  new Map(Object.entries(owners).map(([port, at]) => [Number(port), ws(at, []).vm]));
/** Which workspace ("domain/workspace") a port with no name reaches once `owner` had it and
 *  the workspaces are now `entries`: rawOwnerFor over those that listen there, in order, as
 *  the daemon's reconcile asks it. */
export const rawOwnerAmong = (
  rawOwnerFor: (current: string | undefined, holders: { vm: string }[]) => string,
  port: number,
  owner: string,
  entries: { listeners: ReadonlySet<number> }[],
): string => {
  const kept = entries as { vm: string; listeners: ReadonlySet<number> }[];
  const vm = rawOwnerFor(
    ws(owner, []).vm,
    kept.filter((entry) => entry.listeners.has(port)),
  );
  return shown(kept.find((entry) => entry.vm === vm));
};
/** A workspace at work here, or (`box`) carried from one, as the daemon keeps it. */
export const boxed = (at: string, listening: number[], box = "") => ({
  ...ws(at, listening),
  box,
});
/** What lsof would say holds a port. */
export const heldByColima = () => "colima, pid 812";
/** The stack's default memory for a workspace, in MiB. */
export const sixGiB = () => 6144;

/** A decision as a reader would check it: a workspace kept by the daemon as "domain/workspace",
 *  a set as its items, an error as its message, and this stack's names as written above. */
export const shown = (value: unknown): any => {
  if (typeof value === "string") return unnamed(value);
  if (value instanceof Error) return { error: value.message };
  if (value instanceof Set) return [...value].map(shown);
  if (Array.isArray(value)) return value.map(shown);
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (
      typeof o.vm === "string" &&
      typeof o.domain === "string" &&
      typeof o.workspace === "string" &&
      o.listeners instanceof Set
    )
      return `${o.domain}/${o.workspace}`;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, shown(v)]));
  }
  return value;
};
/** A name, written as above, as this stack spells it. */
export const nameOf = (text: string) => named(text);
/** Only what a TLS ClientHello to `name` is, as the pages server reads it. */
export const askedTls = (name: string | null) => helloTo(name).sniffed;

// ------------------------------------------------------------------ clients that say nothing
/** `count` clients that connect and say nothing, each handed in turn to `hear` (daemon.ts's
 *  heard) with one set of the silent, `most` at most: which of them were closed for it. */
export const silentClients = async (
  hear: (silent: Set<Socket>, client: Socket, quietMs: number, most: number) => Promise<unknown>,
  count: number,
  most: number,
): Promise<boolean[]> => {
  const silent = new Set<Socket>();
  const clients: Socket[] = [];
  for (let i = 0; i < count; i++) {
    const client = await clientSending([]);
    clients.push(client);
    void hear(silent, client, 60_000, most);
  }
  await new Promise((resolve) => setImmediate(resolve));
  return clients.map((client) => client.destroyed);
};

// ------------------------------------------------------------------ connections carried
type Carrying = (
  most: number,
  log: (line: string) => void,
) => {
  carry: (
    entry: {
      vm: string;
      carried: Record<"in" | "out", number>;
      refused: Record<"in" | "out", Refused>;
    },
    way: "in" | "out",
    client: Duplex,
    open: () => Duplex,
    head: Buffer,
    http: boolean,
  ) => void;
  all: () => number;
};
type Refused = { count: number; at: string; why: string; logged: number };
const counted = (vm: string) => ({
  vm,
  carried: { in: 0, out: 0 },
  refused: {
    in: { count: 0, at: "", why: "", logged: 0 },
    out: { count: 0, at: "", why: "", logged: 0 },
  },
});
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** Connections carried (daemon.ts, carrying) at `most` a workspace a way, a step at a time:
 *  `count` more of `vm`'s `way`, each a stand-in client piped to a stand-in dial and held; or,
 *  a negative `count`, that many of those held ended by their client. Per step: how many were
 *  carried and the reasons the rest were refused, or how many ended and how many this Mac
 *  then carries in all. */
export const opened = async (
  carrying: Carrying,
  most: number,
  steps: [vm: string, way: "in" | "out", count: number][],
) => {
  const { carry, all } = carrying(most, () => {});
  const entries = new Map<string, ReturnType<typeof counted>>();
  const held = new Map<string, Duplex[]>();
  const results: ({ carried: number; refused: string[] } | { ended: number; all: number })[] = [];
  for (const [vm, way, count] of steps) {
    if (!entries.has(vm)) entries.set(vm, counted(vm));
    const key = `${vm} ${way}`;
    const mine = held.get(key) ?? [];
    held.set(key, mine);
    if (count < 0) {
      for (const client of mine.splice(0, -count)) client.destroy();
      await settled();
      results.push({ ended: -count, all: all() });
      continue;
    }
    let carried = 0;
    const refused = new Set<string>();
    for (let i = 0; i < count; i++) {
      const client = new PassThrough();
      let piped = false;
      const entry = entries.get(vm)!;
      const before = entry.refused[way].count;
      carry(entry, way, client, () => ((piped = true), new PassThrough()), Buffer.alloc(0), false);
      if (piped) (carried++, mine.push(client));
      if (entry.refused[way].count > before) refused.add(entry.refused[way].why);
    }
    await settled();
    results.push({ carried, refused: [...refused] });
  }
  for (const clients of held.values()) for (const client of clients) client.destroy();
  return results;
};

let connections = 0;
/** A connection over a unix socket in the test file's home: the daemon's end (`client`), and
 *  the far end, a stand-in browser. */
const connection = async () => {
  const file = path.join(
    process.env.DESOLATE_HOME!,
    `carried-${process.pid}-${connections++}.sock`,
  );
  const server = createServer();
  const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
  await new Promise<void>((resolve) => server.listen(file, resolve));
  const browser = connect(file);
  browser.on("error", () => {});
  const client = await accepted;
  onTestFinished(() => {
    browser.destroy();
    client.destroy();
    server.close();
    fs.rmSync(file, { force: true });
  });
  return { browser, client };
};

/** What the far end of a connection refused (daemon.ts, carrying: its workspace already
 *  carries the one it may) reads before it is closed, `http` or not. */
export const refusedAs = async (carrying: Carrying, http: boolean) => {
  const { carry } = carrying(1, () => {});
  const entry = counted("w1");
  carry(entry, "in", new PassThrough(), () => new PassThrough(), Buffer.alloc(0), false);
  const { browser, client } = await connection();
  let read = "";
  browser.on("data", (chunk: Buffer) => (read += chunk.toString()));
  const closed = new Promise((resolve) => browser.once("close", resolve));
  carry(entry, "in", client, () => new PassThrough(), Buffer.alloc(0), http);
  browser.end();
  await closed;
  return read;
};

/** One connection carried (daemon.ts, carrying) over a real socket, its client's far end a
 *  stand-in browser and its dial a stand-in for one into a VM, then ended so: `client` (the
 *  browser hangs up), `upstream` (the dial's end closes), `error` (the dial fails),
 *  `unstarted` (a dial that could not start: daemon.ts's dial() gives one already destroyed
 *  when the VM layer throws), `gone` (the client went before it was carried), `none`. How
 *  many this Mac carried just after it was carried, and once its ends had settled. */
export const pipeEnds = async (
  carrying: Carrying,
  end: "client" | "upstream" | "error" | "unstarted" | "gone" | "none",
) => {
  const { carry, all } = carrying(2, () => {});
  const { browser, client } = await connection();
  if (end === "gone") {
    client.destroy();
    await settled();
  }
  const upstream = new PassThrough();
  if (end === "unstarted") upstream.destroy();
  carry(counted("w1"), "in", client, () => upstream, Buffer.alloc(0), false);
  const held = all();
  if (end === "client") browser.end();
  if (end === "upstream") upstream.destroy();
  if (end === "error") upstream.destroy(new Error("the dial's ssh went away"));
  for (let i = 0; i < 20 && all() > 0 && end !== "none"; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  await settled();
  return { held, after: all() };
};

/** How many of `bytes` reach a browser that reads nothing for a while (a slow line), of an answer
 *  whose server has sent it all and closed (daemon.ts, carrying). */
export const readSlowly = async (carrying: Carrying, bytes: number) => {
  const { browser, client } = await connection();
  const upstream = new PassThrough();
  carrying(2, () => {}).carry(counted("w1"), "in", client, () => upstream, Buffer.alloc(0), false);
  browser.pause();
  upstream.end(Buffer.alloc(bytes));
  await new Promise((resolve) => setTimeout(resolve, 100));
  let read = 0;
  browser.on("data", (chunk: Buffer) => (read += chunk.length)).resume();
  await new Promise((resolve) => browser.once("close", resolve));
  return read;
};

/** `silent` link connections (daemon.ts, linkClient) that say nothing, at `most` a workspace,
 *  then one more that asks for a name: the heads heard, and the first line the last one's far
 *  end read before it was closed ("" if none). */
export const headsHeld = async (
  carrying: (most: number, log: (line: string) => void) => unknown,
  link: (
    counted: any,
    entry: ReturnType<typeof counted>,
    client: Socket,
    rest: Buffer,
    heard: (head: string) => void,
  ) => void,
  most: number,
  silent: number,
) => {
  const counting = carrying(most, () => {});
  const entry = counted("w1");
  const heard: string[] = [];
  for (let i = 0; i < silent; i++)
    link(counting, entry, (await connection()).client, Buffer.alloc(0), (h) => heard.push(h));
  const { browser, client } = await connection();
  let read = "";
  browser.on("data", (chunk: Buffer) => (read += chunk.toString("latin1")));
  browser.write("CONNECT model.mac.internal:80 HTTP/1.1\r\n\r\n");
  link(counting, entry, client, Buffer.alloc(0), (h) => heard.push(h));
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { heard, answered: read.split("\r\n")[0] ?? "" };
};

// ------------------------------------------------------------------ services on the Mac
type Carrier = (on: {
  holder: (port: number) => Promise<{ found: string | null }>;
  ours: () => ReadonlySet<number>;
  dial: (port: number) => Duplex;
  turnAway: (client: Duplex, answer: string) => void;
  log: (line: string) => void;
}) => {
  carry: (
    entry: { vm: string; domain: string },
    client: Duplex,
    to: { to: "local"; name: string; port: number },
    head: string,
  ) => Promise<void>;
  end: (domain: string, name: string) => void;
};
const HEAD = (name: string) => `CONNECT ${name}.mac.internal:80 HTTP/1.1\r\n\r\n`;
const firstLine = (text: string) => text.split("\r\n")[0] ?? "";

/** One connection carried (daemon.ts, localCarrier) to `model` at 11434, over a real socket,
 *  its lookup answered `lsof` once the port has (`becomesOurs`) or has not become this
 *  stack's own meanwhile, and its dial a stand-in that connects when told: the ports dialed,
 *  and the first line the far end read before the dial connected and after. A refusal is
 *  answered as the daemon's turnAway answers: written, then closed. */
export const carriedTo = async (carrier: Carrier, lsof: string, becomesOurs: boolean) => {
  let answer!: (said: { found: string }) => void;
  // A new set each time it is asked, as the daemon's stackPorts() makes one: what was read
  // before lsof answered does not see a port added since.
  let isOurs = false;
  const dialed: number[] = [];
  const service = new PassThrough();
  const { carry } = carrier({
    holder: () => new Promise((resolve) => (answer = resolve)),
    ours: () => new Set(isOurs ? [11434] : []),
    dial: (port) => (dialed.push(port), service),
    turnAway: (client, text) => void client.end(text),
    log: () => {},
  });
  const { browser, client } = await connection();
  let read = "";
  browser.on("data", (chunk: Buffer) => (read += chunk.toString("latin1")));
  const carried = carry(
    { vm: "w1", domain: "dev" },
    client,
    { to: "local", name: "model", port: 11434 },
    HEAD("model"),
  );
  isOurs = becomesOurs;
  answer({ found: lsof });
  await carried;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const beforeConnect = firstLine(read);
  service.emit("connect");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { dialed, beforeConnect, afterConnect: firstLine(read) };
};

/** Three connections of the domain dev (daemon.ts, localCarrier): to `model`, carried; to
 *  `model`, its lookup not yet answered; to `other`, carried. Then `end("dev", "model")`, a
 *  change to model's rule: which of them were ended. */
export const endedByChange = async (carrier: Carrier) => {
  const { carry, end } = carrier({
    holder: (port) =>
      port === 11435
        ? new Promise(() => {})
        : Promise.resolve({ found: `p4242\nf3\nn127.0.0.1:${port}\n` }),
    ours: () => new Set(),
    dial: () => {
      const service = new PassThrough();
      setImmediate(() => service.emit("connect"));
      return service;
    },
    turnAway: (client, text) => void client.end(text),
    log: () => {},
  });
  const entry = { vm: "w1", domain: "dev" };
  const [carried, waiting, otherName] = [
    await connection(),
    await connection(),
    await connection(),
  ];
  void carry(entry, carried.client, { to: "local", name: "model", port: 11434 }, HEAD("model"));
  void carry(entry, waiting.client, { to: "local", name: "model", port: 11435 }, HEAD("model"));
  void carry(entry, otherName.client, { to: "local", name: "other", port: 11434 }, HEAD("other"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  end("dev", "model");
  await settled();
  return {
    carried: carried.client.destroyed,
    waiting: waiting.client.destroyed,
    otherName: otherName.client.destroyed,
  };
};

/** Connections carried at once (daemon.ts, localCarrier) to each of `ports`: how many times
 *  lsof was asked. */
export const lookupsFor = async (carrier: Carrier, ports: number[]) => {
  let asked = 0;
  const { carry } = carrier({
    holder: async () => (asked++, { found: "" }),
    ours: () => new Set(),
    dial: () => new PassThrough(),
    turnAway: (client) => void client.destroy(),
    log: () => {},
  });
  await Promise.all(
    ports.map((port) =>
      carry(
        { vm: "w1", domain: "dev" },
        new PassThrough(),
        { to: "local", name: "model", port },
        HEAD("model"),
      ),
    ),
  );
  return asked;
};

/** Two connections (daemon.ts, localCarrier) to one port, the second `gapMs` after the first
 *  asked lsof, on a fake clock (Date alone: the sockets' own timers keep real time). The first
 *  lookup is answered `answeredAfterMs` after it was asked, with an answer (`answered`) or
 *  with none (lsof timed out). How many times lsof was asked. */
export const lookupsAcross = async (
  carrier: Carrier,
  gapMs: number,
  answeredAfterMs = 0,
  answered = true,
) => {
  const start = Date.now();
  vi.setSystemTime(start);
  onTestFinished(() => vi.useRealTimers());
  let asked = 0;
  const { carry } = carrier({
    holder: async () => {
      asked++;
      vi.setSystemTime(start + answeredAfterMs);
      return { found: asked === 1 && !answered ? null : "" };
    },
    ours: () => new Set(),
    dial: () => new PassThrough(),
    turnAway: (client) => void client.destroy(),
    log: () => {},
  });
  const to = { to: "local", name: "model", port: 11434 } as const;
  await carry({ vm: "w1", domain: "dev" }, new PassThrough(), to, HEAD("model"));
  vi.setSystemTime(start + gapMs);
  await carry({ vm: "w1", domain: "dev" }, new PassThrough(), to, HEAD("model"));
  return asked;
};

/** The daemon's op `local` (daemon.ts, localOp) setting dev's `model`, which the rules in the
 *  test file's home have at 11434, to `port`: the names whose connections it ended. */
export const localOpEnds = (
  op: (
    request: Record<string, unknown>,
    ours: ReadonlySet<number>,
    end: (domain: string, name: string) => void,
  ) => void,
  port: number,
) => {
  const state = path.join(process.env.DESOLATE_HOME!, "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "local-services.json"), '{"dev":{"model":11434}}');
  const ended: string[] = [];
  op({ op: "local", domain: "dev", name: "model", port }, new Set(), (domain, name) =>
    ended.push(`${domain} ${name}`),
  );
  return ended;
};

/** `dial` (daemon.ts, dialLocal) at the port of a listener on `address` alone: whether it
 *  connected there or was refused. */
export const dialedAt = async (dial: (port: number) => Duplex, address: string) => {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) =>
    server.listen(
      { port: 0, host: address, exclusive: true, ipv6Only: address === "::1" },
      resolve,
    ),
  );
  onTestFinished(() => void server.close());
  const socket = dial((server.address() as AddressInfo).port);
  return new Promise<string>((resolve) => {
    socket.once("connect", () => (socket.destroy(), resolve("connected")));
    socket.once("error", () => resolve("refused"));
  });
};

/** A link's connection (daemon.ts, linkClient) whose client says `says`, its head bound 50 ms:
 *  the heads heard, and whether it was ended, a little past the bound. */
export const linkHeard = async (
  carrying: (most: number, log: (line: string) => void) => unknown,
  link: (
    counted: any,
    entry: ReturnType<typeof counted>,
    client: Socket,
    rest: Buffer,
    heard: (head: string) => void,
    ms?: number,
  ) => void,
  says: string,
) => {
  const { browser, client } = await connection();
  const heard: string[] = [];
  if (says) browser.write(says);
  link(
    carrying(4, () => {}),
    counted("w1"),
    client,
    Buffer.alloc(0),
    (h) => heard.push(h),
    50,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
  return { heard, ended: client.destroyed };
};

/** A link's connection routed (daemon.ts, routeLink) on `verdict`, its head and the start of
 *  a request after it read together: what the stand-in proxy was sent, and whether it went to
 *  the Mac's service instead. */
export const routedTo = async (
  route: (
    client: Duplex,
    head: string,
    verdict: any,
    to: {
      proxy: () => Duplex | null;
      local: (to: unknown) => Promise<void>;
      turnAway: (client: Duplex, answer: string) => void;
    },
  ) => void,
  verdict: unknown,
) => {
  const { client } = await connection();
  const proxy = new PassThrough();
  let sent = "";
  proxy.on("data", (chunk: Buffer) => (sent += chunk.toString("latin1")));
  let local = false;
  route(
    client,
    "CONNECT example.com:80 HTTP/1.1\r\nHost: example.com\r\n\r\nGET / HTTP/1.1\r\n",
    verdict,
    {
      proxy: () => proxy,
      local: async () => void (local = true),
      turnAway: (c) => void c.destroy(),
    },
  );
  await settled();
  return { proxy: sent, local };
};

/** What a CONNECT of the domain's workspace `lead` for `to` comes to (daemon.ts, childCarrier):
 *  `helper` runs in acme and lead started it, `stopped` it started too and does not run, `stranger`
 *  runs and it did not start. What was dialed, what the child was sent, and the answer. */
export const childReached = async (
  carrier: (on: any) => (asking: any, client: Duplex, to: any, head: string) => void,
  domain: string,
  to: { child: string } | { refused: string },
) => {
  const { browser, client } = await connection();
  let read = "";
  browser.on("data", (chunk: Buffer) => (read += chunk.toString("latin1")));
  let sent = "";
  const dialed: string[] = [];
  const upstream = new Duplex({
    read() {},
    write: (chunk: Buffer, _encoding, done) => ((sent += chunk.toString("latin1")), done()),
  });
  carrier({
    refused: (_domain: string, _parent: string, name: string) =>
      name === "stranger" ? "not started by it" : null,
    childAt: (d: string, name: string) =>
      d === "acme" && name !== "stopped" ? { vm: `vm-${d}-${name}` } : undefined,
    dial: (vm: string, target: string) => (dialed.push(`${vm} ${target}`), upstream),
    counted: { take: () => null, turnAway: (c: Duplex, text: string) => void c.end(text) },
  })({ domain, workspace: "lead" }, client, to, "CONNECT x:80 HTTP/1.1\r\n\r\nafter");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { dialed, sent, answer: firstLine(read) };
};

// ------------------------------------------------------------------ what the log says, once
/** What the log says (daemon.ts, failuresSaid, of "dashboard requests") of `events` in turn,
 *  each at its time (ms): a failure, with its words and how long its question had waited, or
 *  an answer. */
export const saidOf = (
  said: (
    log: (line: string) => void,
    what: string,
  ) => {
    failed: (why: string, waitedMs: number, now?: number) => void;
    answered: (now?: number) => void;
  },
  events: ([at: number, why: string, waitedMs: number] | [at: number])[],
) => {
  const lines: string[] = [];
  const run = said((line) => lines.push(line), "dashboard requests");
  for (const e of events)
    if (e.length === 1) run.answered(e[0]);
    else run.failed(e[1], e[2], e[0]);
  return lines;
};

// ------------------------------------------------------------------ a workspace's VM gone
/** The proxies stopped (daemon.ts, proxyGone: "<vm> <proxy>") of one workspace whose watch
 *  ended once for each of `running`, its VM running or not at each. */
export const proxyStops = (
  gone: (
    entry: { vm: string; proxy: string | null },
    running: boolean,
    stop: (vm: string, proxy: string) => void,
  ) => void,
  running: boolean[],
) => {
  const entry: { vm: string; proxy: string | null } = { vm: "dsl-a-1", proxy: "a.sock" };
  const stops: string[] = [];
  for (const r of running) gone(entry, r, (vm, proxy) => stops.push(`${vm} ${proxy}`));
  return stops;
};

// ------------------------------------------------------------------ the pusher's log
/** The root's end of the pusher's log (daemon.ts, PUSHER_WATCH), run with this node on a log
 *  in this test file's home (`rotated`: the name it reads a rotated log from), told to start
 *  where the log ends. What it says, each as it comes; `stop` ends it, and `go` starts another
 *  told where the last left off, as the daemon's follower opens a session again: what is
 *  written between is found all at once. (Not SIGSTOP: a process goes on for a moment after
 *  kill(2) returns, and one that read the log in that moment read what the test wrote next.) */
const pusherLogRun = async (
  program: string,
  rotatedName = "pusher.log.1",
  most = "1048576",
  begun = "old\n",
) => {
  const { spawn } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(process.env.DESOLATE_HOME!, "pusher-"));
  const file = path.join(dir, "pusher.log");
  // Where the log is rotated to (the root's log writer's `.1`), and where the program reads it.
  const rotated = path.join(dir, "pusher.log.1");
  if (begun !== null) fs.writeFileSync(file, begun);
  const said: Record<string, unknown>[] = [];
  const heard = new Set<() => void>();
  // Whether the program now running has said anything: it has read where to start.
  let spoke = false;
  const start = (from: Record<string, unknown>) => {
    spoke = false;
    const child = spawn(
      process.execPath,
      ["-e", program, file, path.join(dir, rotatedName), most],
      {
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    onTestFinished(() => void child.kill("SIGKILL"));
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      rest += chunk;
      for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
        said.push(JSON.parse(rest.slice(0, end)) as Record<string, unknown>);
        rest = rest.slice(end + 1);
        spoke = true;
      }
      for (const check of heard) check();
    });
    child.stdin.write(`${JSON.stringify(from)}\n`);
    return child;
  };
  /** Until it has said `count` in all (or what `count` looks for), or 5 s. While it waits, once
   *  the program has said anything, the log's times are touched every 50 ms, nothing written:
   *  on macOS fs.watch hears a folder only once FSEvents has started, on a thread of its own,
   *  after fs.watch returned (3 to 77 ms later with two busy cores, measured), and a change made
   *  before that is never heard: the program slept on, and the test waited out Vitest's 5 s.
   *  The touch reaches the program only through its watch, as a write does. (Not before it has
   *  spoken: woken before it read where to start, it says where the log ends, unasked.) */
  const until = (count: number | ((said: Record<string, unknown>[]) => boolean)) =>
    new Promise<void>((resolve) => {
      const done = () => (
        clearTimeout(timer),
        clearInterval(touch),
        heard.delete(check),
        resolve()
      );
      const check = () =>
        void ((typeof count === "number" ? said.length >= count : count(said)) && done());
      const timer = setTimeout(done, 5000);
      const touch = setInterval(() => {
        if (spoke && fs.existsSync(file)) fs.utimesSync(file, new Date(), new Date());
      }, 50);
      heard.add(check);
      check();
    });
  const end = () => {
    const ended = new Promise((resolve) => child.once("close", resolve));
    child.stdin.end();
    return ended;
  };
  let child = start({ gen: 0, inode: "", from: -1 });
  if (begun !== null) await until(1);
  const rotate = (rest: string) => {
    fs.renameSync(file, rotated);
    fs.writeFileSync(file, rest, { mode: 0o640 });
  };
  return {
    file,
    rotated,
    said,
    ask: (asked: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(asked)}\n`),
    until,
    rotate,
    stop: end,
    go: () => {
      const last = said.findLast((s) => "end" in s)!;
      child = start({ gen: last.gen, inode: last.inode, from: last.end });
    },
    end,
  };
};

/** Lines written to the log, and the log rotated while no program follows it: once mid-line
 *  ("tw", rotated, "o\n"), once after a line it had not read ("three\n", rotated, "four\n").
 *  What it said, without `n`, each file's inode written A, B, C in the order they came; the
 *  lines it said when it had no rotated log to read; and how it ended once its input did. */
export const pusherLogRotated = async (program: string) => {
  // (Each waits for as many as it should then have said: one fewer at the end without `.1`.)
  const lines = async (last: number, rotatedName?: string) => {
    const run = await pusherLogRun(program, rotatedName);
    fs.appendFileSync(run.file, "one\n");
    await run.until(2);
    await run.stop();
    fs.appendFileSync(run.file, "tw");
    run.rotate("o\n");
    run.go();
    await run.until(3);
    await run.stop();
    // (Kept, so that the next file is not given its inode again.)
    fs.renameSync(run.rotated, `${run.rotated}.kept`);
    fs.appendFileSync(run.file, "three\n");
    run.rotate("four\n");
    run.go();
    await run.until(last);
    const ended = await run.end();
    return { said: run.said, ended };
  };
  const { said, ended } = await lines(5);
  const inodes: string[] = [];
  const letter = (inode: string) =>
    "ABC"[inodes.includes(inode) ? inodes.indexOf(inode) : inodes.push(inode) - 1];
  const without = await lines(4, "not-there");
  return {
    lines: said.map((s) => ({ ...s, inode: letter(String(s.inode)) })),
    withoutRotated: without.said.flatMap((s) => (typeof s.line === "string" ? [s.line] : [])),
    ended,
  };
};

/** The program told to start at the start of `.1`, `lines` lines long (a session opened again
 *  after the log was rotated), and the log ("old\n") rotated again, to "next\n", once it has
 *  said the first of them: while it reads the rest, between its look at the log and its read
 *  of it. How many of them it said, then the rest of what it said, each with its generation. */
export const pusherLogRotatedReading = async (program: string, lines: number) => {
  const run = await pusherLogRun(program);
  fs.writeFileSync(run.rotated, "x\n".repeat(lines));
  run.ask({ gen: 0, inode: String(fs.statSync(run.rotated).ino), from: 0 });
  await run.until(2);
  run.rotate("next\n");
  await run.until((said) => said.some((s) => s.gen === 2));
  await run.end();
  const rest = run.said.slice(1).filter((s) => s.line !== "x");
  return {
    read: run.said.length - 1 - rest.length,
    then: rest.map((s) => ({ line: s.line, gen: s.gen, end: s.end })),
  };
};

/** A line longer than `most`, then another, written to the log: what was said of them. */
export const pusherLogLong = async (program: string, most: number) => {
  const run = await pusherLogRun(program, undefined, String(most));
  fs.appendFileSync(run.file, `${"a".repeat(most * 2)}\nnext\n`);
  await run.until(3);
  await run.end();
  return run.said
    .slice(1)
    .map((s) => (s.skipped ? { skipped: true } : { line: s.line, end: Number(s.end) - 4 }));
};

/** Stands in for the root's end of the pusher's log (daemon.ts, PUSHER_WATCH) for a follower
 *  (pusherFollower, its place kept 100 ms after the last listener): a log of 100 bytes, file
 *  "7". Told to start, it says where the log ends, then each of `appends` not yet said, as a
 *  line written; asked for a mark, where the log ends. How many watchers the words and a last
 *  mark were under. `wants` are told the follower in turn, `pauseMs` apart. Each start it was
 *  told, each word heard (its type and where its line ends), how many sessions were opened and
 *  how many closed. */
export const pusherSessions = async (
  follower: (
    open: () => Duplex,
    publish: (event: { type: string; log: { watcher: number; gen: number; end: number } }) => void,
    log: (line: string) => void,
    keptMs: number,
  ) => { want: (yes: boolean) => void },
  appends: string[],
  wants: boolean[],
  pauseMs: number,
) => {
  let size = 100;
  const left = [...appends];
  const asked: string[] = [];
  const heard: unknown[] = [];
  let opened = 0;
  let closed = 0;
  const follows = follower(
    () => {
      opened += 1;
      const stream: Duplex = new Duplex({
        read() {},
        write(chunk, _encoding, done) {
          for (const line of String(chunk).split("\n").filter(Boolean)) {
            const { mark } = JSON.parse(line) as { mark?: number };
            if (mark !== undefined) {
              setImmediate(() =>
                stream.push(`${JSON.stringify({ mark, gen: 0, offset: size })}\n`),
              );
              continue;
            }
            asked.push(line);
            const said: Record<string, unknown>[] = [{ gen: 0, inode: "7", end: size }];
            for (let more = left.shift(); more !== undefined; more = left.shift()) {
              size += Buffer.byteLength(more);
              said.push({ line: more.replace(/\n$/, ""), gen: 0, inode: "7", end: size });
            }
            setImmediate(() => {
              for (const s of said) stream.push(`${JSON.stringify(s)}\n`);
            });
          }
          done();
        },
        destroy(error, callback) {
          closed += 1;
          callback(error);
        },
      });
      return stream;
    },
    (event) => {
      if (!watchers.includes(event.log.watcher)) watchers.push(event.log.watcher);
      heard.push({ type: event.type, log: event.log });
    },
    () => {},
    100,
  );
  const watchers: number[] = [];
  for (const want of wants) {
    follows.want(want);
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  // (Which watcher the follower is under now: a mark says it.)
  const now = await (
    follows as unknown as { mark: () => Promise<{ watcher: number } | null> }
  ).mark();
  if (now && !watchers.includes(now.watcher)) watchers.push(now.watcher);
  const seen = { opened, closed, asked: [...asked], heard, watchers: watchers.length };
  follows.want(false);
  return seen;
};

/** The program on no log: a mark at once; then the log made ("a\n"); then, paused, cut and
 *  written shorter ("b"), and the line ended once the next has read it (a second mark). The
 *  first mark, and the lines with their generations. */
export const pusherLogCut = async (program: string) => {
  const run = await pusherLogRun(program, undefined, undefined, null as never);
  run.ask({ mark: 1 });
  await run.until(1);
  fs.writeFileSync(run.file, "a\n");
  await run.until(2);
  await run.stop();
  fs.writeFileSync(run.file, "b");
  run.go();
  run.ask({ mark: 2 });
  await run.until(3);
  fs.appendFileSync(run.file, "\n");
  await run.until(4);
  await run.end();
  return {
    mark: run.said[0],
    lines: run.said.flatMap((s) => ("line" in s ? [{ line: s.line, gen: s.gen, end: s.end }] : [])),
  };
};

/** The follower (pusherFollower) on the real program (PUSHER_WATCH) and a log here, and the
 *  approval page's rule (`ended`, approve-web.ts endedBy) for one approval of a move, marked
 *  at each step: which of the move's words end it. */
export const endedAcross = async (
  follower: (
    open: () => Duplex,
    publish: (event: Record<string, any>) => void,
    log: (line: string) => void,
    keptMs: number,
  ) => { want: (yes: boolean) => void; mark: () => Promise<unknown> },
  program: string,
  ended: (approvals: any[], said: any, now: number) => number[],
) => {
  const { spawn } = await import("node:child_process");
  const { duplexOf } = await import("../host/vm/stream.ts");
  const dir = fs.mkdtempSync(path.join(process.env.DESOLATE_HOME!, "pusher-"));
  const file = path.join(dir, "pusher.log");
  const rotated = `${file}.1`;
  fs.writeFileSync(file, "old\n");
  let child: ReturnType<typeof spawn> | null = null;
  const words: Record<string, any>[] = [];
  const follows = follower(
    () => {
      child = spawn(process.execPath, ["-e", program, file, rotated, "1048576"], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      const mine = child;
      onTestFinished(() => void mine.kill("SIGKILL"));
      return duplexOf(child);
    },
    (event) => words.push(event),
    () => {},
    100,
  );
  const move = {
    repo: "acme/widgets",
    branch: "main",
    commit: "0123456789abcdef0123456789abcdef01234567",
    onto: null,
  };
  const word = (type: string) => `EVENT ${JSON.stringify({ type, ...move })}\n`;
  const ends = (after: unknown, said: unknown) =>
    ended(
      [{ token: "t", ...move, squashes: null, at: Date.now(), pushed: false, after }],
      said,
      Date.now(),
    );
  const until = async (count: number) => {
    for (let waited = 0; words.length < count && waited < 5000; waited += 20)
      await new Promise((resolve) => setTimeout(resolve, 20));
  };
  follows.want(true);
  const before = await follows.mark();
  // Written, then the log rotated before the program read it; marked after.
  child!.kill("SIGSTOP");
  fs.appendFileSync(file, word("push-failed"));
  fs.renameSync(file, rotated);
  fs.writeFileSync(file, "", { mode: 0o640 });
  child!.kill("SIGCONT");
  const inNew = await follows.mark();
  await until(1);
  fs.appendFileSync(file, word("pushed"));
  await until(2);
  const beforeRotation = await follows.mark();
  fs.renameSync(file, rotated);
  fs.writeFileSync(file, word("pushed"), { mode: 0o640 });
  await until(3);
  const lastWatcher = await follows.mark();
  follows.want(false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  follows.want(true);
  const nextWatcher = await follows.mark();
  fs.appendFileSync(file, word("pushed"));
  await until(4);
  follows.want(false);
  return {
    lateFromRotated: ends(inNew, words[0]),
    lateFromRotatedMarkedBefore: ends(before, words[0]),
    afterMark: ends(inNew, words[1]),
    acrossRotation: ends(beforeRotation, words[2]),
    acrossWatchers: ends(lastWatcher, words[3]),
    lastWatcherMarkedSince: ends(nextWatcher, words[2]),
  };
};

/** A follower (pusherFollower) whose root's end ends at once each time it is opened, having
 *  said "node: not found" of itself: what the daemon's log said in the second it was tried
 *  (each line's time written "…"). */
export const pusherDies = async (
  follower: (
    open: () => Duplex & { said?: () => string },
    publish: (event: unknown) => void,
    log: (line: string) => void,
    keptMs: number,
  ) => { want: (yes: boolean) => void },
) => {
  const logged: string[] = [];
  const follows = follower(
    () => {
      const stream = new Duplex({ read() {}, write: (_chunk, _encoding, done) => done() });
      setImmediate(() => stream.push(null));
      return Object.assign(stream, { said: () => "node: not found\n" });
    },
    () => {},
    (line) => logged.push(line.replace(/\(after [\d.]+ s\)/, "(after …)")),
    100,
  );
  follows.want(true);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  follows.want(false);
  return logged;
};
