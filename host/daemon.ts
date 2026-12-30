// The host daemon: one per stack, outside every VM (P5). Two jobs.
//
// THE FORWARDER (section 4.4). One listener per port on the host's 127.0.0.1, never another
// address. A port is published under the number it has inside the VM, with nothing declared:
// the daemon asks each workspace's own daemon what is listening. Several workspaces share a
// number BY NAME: each connection is routed by its HTTP Host or TLS SNI to the workspace
// that name belongs to, and a request that names no workspace gets 421 and reaches nothing.
// What has no name in its protocol (Postgres, Redis) reaches the first workspace that had
// the port; the others are asked to keep the number taken, so their servers move on.
// A port the host itself holds cannot be listened on: it is not forwarded, and `desolate
// ports` and the dashboard say so. Ports below 1024 are never forwarded.
//
// THE LINK. Each workspace's only way out is one stream to its own proxy in the root. The
// daemon owns the host end of it and carries each connection to that workspace's proxy and
// nowhere else, but for a name under mac.internal its domain is given (local-services.ts),
// which goes to the Mac's 127.0.0.1, and one under workspace.internal, which goes to a workspace
// the asking one started (shared/exec.ts): which link a connection arrived on is what attributes
// it.
import { formatBytes } from "../shared/limits.ts";
import { define, valueOf, whole } from "../shared/settings.ts";
import { printable } from "../shared/text.ts";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as os from "node:os";
import { merge } from "../shared/size.ts";
import type { Size } from "../shared/size.ts";
import * as fs from "node:fs";
import { connect, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { accept as acceptLink } from "../shared/link.ts";
import { HEAD, readHead, refusal } from "../shared/connect.ts";
import { childOf, EXEC_SOCKET } from "../shared/exec.ts";
import { hostArgv, SIGNED_KINDS, signedOf } from "../shared/actions.ts";
import type { Spawn } from "../shared/spawn.ts";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseApproval, parseSigned } from "../shared/approval.ts";
import type { PushApproval } from "../shared/approval.ts";
import {
  APPROVE_HOSTNAME,
  GIT_HOSTNAME,
  parseRepo,
  devHostname,
  EDITOR,
  editorHostPort,
  ROOT_HOSTNAME,
  ROOT_UI,
  workspaceVmName,
} from "../shared/names.ts";
import { handler as approvePage } from "./approve-web.ts";
import { askOnce, macUse, monitor } from "./monitor.ts";
import { signClicked } from "./approver.ts";
import { codeOf, DAEMON_LOCK, LOG, PIDFILE, SOCKET } from "./daemon-client.ts";
import { secretOps } from "./domains.ts";
import { decide, importEnv } from "./env-import.ts";
import { handler as gitPage, pageOf } from "./git-web.ts";
import { chain } from "./signin.ts";
import { hub, pusherEvent, stateEvents } from "./events.ts";
import type { Event } from "./events.ts";
import { duplexOf } from "./vm/stream.ts";
import { checkoutOffered, ensureGitClone, ensureGitVm, GIT_VM, watchGitOut } from "./git-vm.ts";
import type {
  Backend as ApprovalBackend,
  endedBy,
  LogEnd,
  LogMark,
  PusherSaid,
} from "./approve-web.ts";
import { statusDir } from "../shared/status.ts";
import { lostIn } from "../shared/plan.ts";
import { sleep } from "../shared/run.ts";
import { sniffSocket } from "../shared/sniff.ts";
import { BOX_DAEMON, boxChannels } from "./boxes.ts";
import { FILES as MOVES, moveFacts } from "./move.ts";
import { INSTANCE, paths, RELEASE_DIR } from "./paths.ts";
import { portHolder } from "./held-ports.ts";
import { holderRefusal, judge, ownPorts, readRules, writeRules } from "./local-services.ts";
import type { Verdict } from "./local-services.ts";
import { retire } from "./retired.ts";
import { reviewerSummary } from "./reviewer.ts";
import { opened as statedReply } from "./replies.ts";
import type { Answer, Stated } from "./replies.ts";
import { execRefusal } from "./spawn.ts";
import { backend, config, ROOT_VM, rootctl, rootctlBrief } from "./stack.ts";
import { withLock } from "../shared/lock.ts";
import {
  editorAddress,
  editorTokenOf,
  folderFor,
  folderFrom,
  greetingGoes,
  inboundRoute,
  listenersFrom,
  notesOf,
  pagesRoute,
  portsView,
  rawOwnerFor,
  rawPortsOf,
  reservedFor,
  spokeAsBrowser,
  tokenEpochOf,
  unasked,
  unforwardedOf,
} from "./forward.ts";
import type { Checkouts, PortView } from "./forward.ts";
import type { Listed } from "../shared/listed.ts";
import type { Row } from "./agent.ts";
import type { Looked } from "./workspaces.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  answerOf,
  answers,
  askedOver,
  boxed,
  failsAtOnce,
  failsOnBoom,
  failsHalfway,
  heldWatch,
  headsHeld,
  carriedTo,
  childReached,
  dialedAt,
  endedByChange,
  linkHeard,
  localOpEnds,
  lookupsAcross,
  lookupsFor,
  routedTo,
  keepLog,
  linesInPieces,
  endsOf,
  numbered,
  opened,
  pipeEnds,
  proxyStops,
  endedAcross,
  pusherDies,
  pusherLogCut,
  pusherLogLong,
  pusherLogRotated,
  pusherLogRotatedReading,
  pusherSessions,
  readSlowly,
  refusedAs,
  saidOf,
  servedInTurn,
  setOf,
  shown,
  silentClients,
  sixGiB,
} from "../.harness/host-daemon.ts";
import type { repeated } from "../.harness/shared-bytes.ts";

/** The workspace daemon's socket in its VM (workspace/wsd.ts). wsd runs as the VM's login
 *  user (workspace/start.sh: runuser with the Mac user's uid, which is the login user's, as
 *  Lima makes it), and a dial's socat runs as that user (the fake backend's as root): the
 *  socket's 0600 lets in all that must connect. */
const WSD_SOCKET = "/run/desolate/wsd.sock";
/** The longest line of a workspace daemon's that is read. The VM is not trusted, and an honest
 *  answer is a line of ports and a token; the daemon there caps a request at 64 KiB too. */
const WSD_MOST = 64 * 1024;

/** Lines as they come, in chunks cut anywhere: hand it each chunk, and it gives the whole
 *  lines that chunk ended, or an Error once a line is longer than `most` bytes. Never more
 *  than `most` bytes of an unfinished line are kept: what the VM sends past that is not read.
 *  The pieces of a line are joined once, when it ends: the root's state is one line of up to
 *  16 MiB (STATE_ANSWER_BYTES), and joined at every chunk, reading it was quadratic in its
 *  size. `who`: what sent the lines, as a refusal names it. */
export const lineReader = (most = WSD_MOST, who = "the workspace's daemon") => {
  let kept: Buffer[] = [];
  let size = 0;
  const tooLong = () => new Error(`${who} sent a line of more than ${most} bytes`);
  return (chunk: Buffer): string[] | Error => {
    const lines: string[] = [];
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10)) {
      if (size + end > most) return tooLong();
      lines.push(Buffer.concat([...kept, chunk.subarray(0, end)]).toString("utf8"));
      kept = [];
      size = 0;
      chunk = chunk.subarray(end + 1);
    }
    if (size + chunk.length > most) return tooLong();
    if (chunk.length > 0) kept.push(Buffer.from(chunk));
    size += chunk.length;
    return lines;
  };
};

declare namespace lineReader {
  /** two lines in one chunk, and a line split across chunks: each whole, in order */
  export type Lines = [
    Expect<
      Invoke<typeof linesInPieces, [reader: typeof lineReader, chunks: ['{"a":1}\n{"b":2}\n']]>,
      "=",
      { lines: ['{"a":1}', '{"b":2}'] }
    >,
    Expect<
      Invoke<
        typeof linesInPieces,
        [reader: typeof lineReader, chunks: ['{"lis', 'teners":[3000]}\n{"b"', ":2}\n"]]
      >,
      "=",
      { lines: ['{"listeners":[3000]}', '{"b":2}'] }
    >,
  ];
  /** what has not ended in a newline is not a line yet: a stream that ends there gave none */
  export type Unfinished = Expect<
    Invoke<typeof linesInPieces, [reader: typeof lineReader, chunks: ['{"ok":true}']]>,
    "=",
    { lines: [] }
  >;
  /** a line of `most` bytes is read; one byte more is refused, whether it came in one chunk
   *  or in several, and whether or not its newline had come */
  export type Bound = [
    Expect<
      Invoke<typeof linesInPieces, [reader: typeof lineReader, chunks: ["12345678\n"], most: 8]>,
      "=",
      { lines: ["12345678"] }
    >,
    Expect<
      Invoke<typeof linesInPieces, [reader: typeof lineReader, chunks: ["123456789\n"], most: 8]>,
      "=",
      { lines: []; error: "the workspace's daemon sent a line of more than 8 bytes" }
    >,
    Expect<
      Invoke<
        typeof linesInPieces,
        [reader: typeof lineReader, chunks: ["1\n12345", "6789"], most: 8]
      >,
      "=",
      { lines: ["1"]; error: "the workspace's daemon sent a line of more than 8 bytes" }
    >,
  ];
}

/** A line of a workspace daemon's (or of `who`), as JSON: an object, or an Error saying it was
 *  none. */
const wsdReply = (
  line: string,
  who = "the workspace's daemon",
): Record<string, unknown> | Error => {
  try {
    const value: unknown = JSON.parse(line);
    if (value !== null && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    /* said below */
  }
  return new Error(`${who} answered something that is not an answer`);
};

/** How long to wait before a workspace's watch that ended is opened again: a second, doubling
 *  to 30 s while each lasts less than 30 s, and a second again after one that lasted. Each
 *  open is one channel on the ssh connection to the VM (lima.ts, dial: no process), so a
 *  daemon there that is gone costs one every 30 s, and a daemon that
 *  comes back is watched within 30 s. In the first minute after the workspace was
 *  registered, a second: it is registered before its services start (workspaces.ts,
 *  startServices), and what its daemon says then (its editor's token, its dev servers) is
 *  wanted at once. */
export const reopenAfter = (previous: number, livedMs: number, registeredMs: number) =>
  livedMs >= 30_000 || registeredMs < 60_000
    ? 1000
    : Math.min(30_000, Math.max(1000, previous * 2));

declare namespace reopenAfter {
  export type Backoff = Table<
    typeof reopenAfter,
    [
      [args: [previous: 0, livedMs: 0, registeredMs: 600000], expected: 1000],
      [args: [previous: 1000, livedMs: 40, registeredMs: 600000], expected: 2000],
      [args: [previous: 16000, livedMs: 40, registeredMs: 600000], expected: 30000],
      [args: [previous: 30000, livedMs: 40, registeredMs: 600000], expected: 30000],
      /** one that had lasted: from a second again */
      [args: [previous: 30000, livedMs: 60000, registeredMs: 600000], expected: 1000],
      /** a workspace still starting: every second, for its first minute */
      [args: [previous: 16000, livedMs: 40, registeredMs: 5000], expected: 1000],
    ]
  >;
}

/** A watch held open: `open` makes its stream, which is sent `first()`; each line on it, as
 *  JSON, goes to `line`, one after another. A stream that ends or fails, sends a line past the
 *  bound, or whose line `line` refuses, goes to `missed`, and another is opened after
 *  `delay(previous, livedMs)` ms. So until `close`, there is always a stream, or one about to
 *  be opened: no path out of a stream's end leaves none. `write` sends on the open one, if any (the next one is sent `first()` again). `who` and `most`: whose
 *  stream it is, and its longest line (lineReader's). `paceMs`: after what came, no more is read
 *  for so long, and of what came at once only the last line counts, each saying all there is: a
 *  sender that floods waits at its own end. */
export const holdWatch = (watch: {
  who?: string;
  most?: number;
  open: () => Duplex;
  first: () => string;
  line: (reply: Record<string, unknown>) => Promise<void>;
  missed: (error: unknown) => void;
  delay: (previous: number, livedMs: number) => number;
  paceMs?: number;
}) => {
  let stream: Duplex | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  let previous = 0;
  const start = () => {
    timer = null;
    if (closed) return;
    const held = watch.open();
    const opened = Date.now();
    const read = lineReader(watch.most, watch.who);
    let applying = Promise.resolve();
    stream = held;
    const end = (error: unknown) => {
      if (stream !== held) return;
      stream = null;
      held.destroy();
      if (closed) return;
      watch.missed(error);
      previous = watch.delay(previous, Date.now() - opened);
      timer = setTimeout(start, previous);
    };
    held.on("data", (chunk: Buffer) => {
      const lines = read(chunk);
      if (lines instanceof Error) return end(lines);
      if (watch.paceMs && lines.length > 0) {
        held.pause();
        setTimeout(() => held.resume(), watch.paceMs);
      }
      for (const line of watch.paceMs ? lines.slice(-1) : lines) {
        const reply = wsdReply(line, watch.who);
        if (reply instanceof Error) return end(reply);
        // Kept though its stream ends just after (what it said, it said), not once closed.
        applying = applying.then(() => (closed ? undefined : watch.line(reply))).catch(end);
      }
    });
    // (Closed with our first line unread, it ends in one of these instead, by a race.)
    held.on("error", (error: NodeJS.ErrnoException) =>
      end(["ECONNRESET", "EPIPE"].includes(error.code!) ? new Error(WATCH_CLOSED) : error),
    );
    held.on("end", () => end(new Error(WATCH_CLOSED)));
    held.on("close", () => end(new Error(WATCH_CLOSED)));
    held.write(watch.first());
  };
  start();
  return {
    write: (text: string) => void stream?.write(text),
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      const held = stream;
      stream = null;
      held?.destroy();
    },
  };
};

declare namespace holdWatch {
  /** each line is handed on; a stream that ends, one that sends a line past the bound, one
   *  whose line is refused: each a miss, and another stream is opened every time */
  export type Reopens = Expect<
    Invoke<
      typeof heldWatch,
      [
        hold: typeof holdWatch,
        streams: [
          { chunks: ['{"ok":true,"listeners":[3000]}\n']; end: true },
          { chunks: [Invoke<typeof repeated, [text: "x", count: 70000]>]; end: false },
          { chunks: ['{"ok":false,"error":"busy"}\n']; end: false },
          { chunks: ['{"ok":true,"listeners":[5173]}\n']; end: false },
        ],
      ]
    >,
    "=",
    {
      sent: ['{"op":"watch"}\n', '{"op":"watch"}\n', '{"op":"watch"}\n', '{"op":"watch"}\n'];
      lines: ['{"ok":true,"listeners":[3000]}', '{"ok":true,"listeners":[5173]}'];
      missed: [
        "its watch closed",
        "the workspace's daemon sent a line of more than 65536 bytes",
        "busy",
      ];
      openAfterClose: 0;
    }
  >;
  type Flood = [
    {
      chunks: ['{"ok":true,"n":1}\n{"ok":true,"n":2}\n{"ok":true,"n":3}\n', '{"ok":true,"n":4}\n'];
      end: false;
    },
  ];
  /** paced, a sender that floods is read a chunk at a time, and of each only the last line; the
   *  control: unpaced, every line */
  export type Paced = [
    Expect<
      Invoke<typeof heldWatch, [hold: typeof holdWatch, streams: Flood, paceMs: 60000]>,
      "matches",
      { lines: ['{"ok":true,"n":3}']; missed: [] }
    >,
    Expect<
      Invoke<typeof heldWatch, [hold: typeof holdWatch, streams: Flood]>,
      "matches",
      {
        lines: ['{"ok":true,"n":1}', '{"ok":true,"n":2}', '{"ok":true,"n":3}', '{"ok":true,"n":4}'];
      }
    >,
  ];
}

type Registered = { vm: string; domain: string; workspace: string; proxy: string | null };
type Entry = Registered & {
  /** The box its domain is on (move.ts), or "": then this Mac has no VM of it running, and what is
   *  dialed goes to that box's daemon (`toBox`). `far`: those connections, ended when it leaves. */
  box: string;
  far: Set<Duplex>;
  listeners: Set<number>;
  reserved: Set<number>;
  /** Closes its link: its servers, and every connection they took. */
  link: (() => void) | null;
  /** Ends every connection its link took, its servers kept: its VM stopped running. */
  dropLinks?: () => void;
  /** When its daemon last answered (Date.now()): what it said is kept a while past a miss. */
  answeredAt: number;
  /** When it was registered (Date.now()), for its watch's first minute (reopenAfter). */
  registeredAt: number;
  /** Its watch (a dial to its daemon, held: holdWatch), and the reserve last sent on it. */
  watch: ReturnType<typeof holdWatch> | null;
  watchSent: string;
  /** Its checkouts' paths, as this host knows them: what its daemon is asked to look at, and
   *  the only ones an answer may name (lostIn). */
  paths: string[];
  /** What a remove would lose, as its daemon last said, and its agents (null: not said). */
  looked: Looked | null;
  agents: Listed<Row> | null;
  /** What was last logged of it not answering, so a daemon that is gone is said once. */
  missSaid: string;
  editorToken: string;
  editorTokenEpoch: number;
  devcontainer: string;
  folder: string;
  watchers: fs.FSWatcher[];
  /** Its listeners not forwarded for a bound's sake: below PORTS.min (`low`), a compose
   *  service's past its mirrors (`more`, the VM's count), past FORWARDS_MOST (`past`). */
  low: number[];
  more: number;
  past: number;
  /** Its connections carried each way, and of those refused how many, the last when and why,
   *  and when the daemon's log last said so (carrying). */
  carried: Record<Way, number>;
  refused: Record<Way, { count: number; at: string; why: string; logged: number }>;
};

/** A watch that ended without a word: of a box, one that was reached, with no daemon behind the
 *  socket. */
const WATCH_CLOSED = "its watch closed";
/** What a box's daemon answers for a workspace that is not up there. */
const NOT_THERE = "it does not run there";

/** Of a workspace on a box, by the last that was heard: it runs there; it is `stopped`; the box is
 *  reached and desolate is `off` there, as after a restart (nothing on a box starts by itself); or
 *  the box is `unreached`; `asked` until it has said anything. */
export const whereabouts = (runs: boolean, missed: string) =>
  runs
    ? "running"
    : missed === NOT_THERE
      ? "stopped"
      : missed === WATCH_CLOSED
        ? "off"
        : missed
          ? "unreached"
          : "asked";

declare namespace whereabouts {
  /** a line that has gone is never said to be a box that restarted, nor the other way round */
  export type Says = Table<
    typeof whereabouts,
    [
      [args: [runs: true, missed: ""], expected: "running"],
      [args: [runs: false, missed: "it does not run there"], expected: "stopped"],
      [args: [runs: false, missed: "its watch closed"], expected: "off"],
      [
        args: [runs: false, missed: "could not open desolate's connection to den"],
        expected: "unreached",
      ],
      [args: [runs: false, missed: ""], expected: "asked"],
    ]
  >;
}

/** The same in a sentence, with the command that starts it there (desolate ports). */
export const saidThere = (is: ReturnType<typeof whereabouts>, box: string, at: string) =>
  is === "running"
    ? `it runs on the box ${box}`
    : is === "unreached" || is === "asked"
      ? `it is on the box ${box}, which ${is === "asked" ? "has not answered yet" : "does not answer"}`
      : `it is on the box ${box}, ${is === "off" ? "where desolate is not running (it was restarted?)" : "where it is stopped"}: desolate start ${at}`;

/** A page's request that throws is that request's 500, logged: never the daemon's end (it
 *  carries every workspace's editor, ports and link). */
export const guarded =
  (
    log: (line: string) => void,
    page: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>,
  ) =>
  (req: IncomingMessage, res: ServerResponse) =>
    void page(req, res).catch((error: unknown) => {
      log(`a page's request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent)
        res.writeHead(500, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
      res.end("desolate: that request failed; the daemon's log says why\n");
    });

declare namespace guarded {
  /** a page that fails is that request's 500, with the reason in the log and not on the page */
  export type FailsAtOnce = Expect<
    Invoke<
      typeof answerOf,
      [handler: Invoke<typeof guarded, [log: typeof keepLog, page: typeof failsAtOnce]>]
    >,
    "=",
    {
      status: 500;
      heads: 1;
      body: "desolate: that request failed; the daemon's log says why\n";
      ended: true;
      logged: ["a page's request failed: the root's state service is not there"];
    }
  >;
  /** a page that already began its answer is ended, not given a second head */
  export type FailsHalfway = Expect<
    Invoke<
      typeof answerOf,
      [handler: Invoke<typeof guarded, [log: typeof keepLog, page: typeof failsHalfway]>]
    >,
    "matches",
    {
      status: 200;
      heads: 1;
      body: "<p>halfdesolate: that request failed; the daemon's log says why\n";
      logged: ["a page's request failed: the reviewer went away"];
    }
  >;
  /** a page that answers is untouched, and nothing is logged */
  export type Answers = Expect<
    Invoke<
      typeof answerOf,
      [handler: Invoke<typeof guarded, [log: typeof keepLog, page: typeof answers]>]
    >,
    "=",
    { status: 200; heads: 1; body: "ok"; ended: true; logged: [] }
  >;
  /** on a real server, the request after one that failed is answered: a bug in one page does
   *  not take the daemon down */
  export type GoesOn = Expect<
    Invoke<
      typeof servedInTurn,
      [
        handler: Invoke<typeof guarded, [log: typeof keepLog, page: typeof failsOnBoom]>,
        paths: ["/boom", "/"],
      ]
    >,
    "=",
    {
      answers: [
        { status: 500; body: "desolate: that request failed; the daemon's log says why\n" },
        { status: 200; body: "fine" },
      ];
      logged: ["a page's request failed: same is not defined"];
    }
  >;
}

// ------------------------------------------------------------------ the daemon itself
const CODE = codeOf();

/** How long a client that has said nothing yet is held, on a forwarded port or the pages',
 *  before it is closed: as long as an HTTP server waits for a request's head (node's own,
 *  `headersTimeout`, is a minute). An idle bound against a browser (R4): one that
 *  preconnects a socket says its request on it within this, or closes it itself (Chrome lets
 *  an unused socket go after 10 s). */
const SILENT_MS = 60_000;
/** On a port known to speak without a name (forward.ts, rawPortsOf), how long a client's
 *  silence takes to mean that its server speaks first (a database's greeting): a client of
 *  such a protocol says nothing at all, so a short wait is a decision, not a cut. */
const SERVER_FIRST_MS = 400;
/** The most clients held silent at once, on every forwarded port and the pages' together:
 *  each is a socket of this daemon's, which carries every workspace. When full, the one
 *  that has waited longest goes, not the newest: a program of another user's opening silent
 *  sockets could otherwise lock the person out (decisions.md, the audit of 2026-11-16). */
const SILENT_MOST = 512;

/** What `client` says first (shared/sniff.ts), held meanwhile among `silent`: the clients
 *  that have said nothing yet. When `most` are, the one that has waited longest is closed. */
const heard = async (silent: Set<Socket>, client: Socket, quietMs: number, most = SILENT_MOST) => {
  if (silent.size >= most) {
    const oldest = silent.values().next().value;
    if (oldest) (silent.delete(oldest), oldest.destroy());
  }
  silent.add(client);
  try {
    return await sniffSocket(client, quietMs);
  } finally {
    silent.delete(client);
  }
};

declare namespace heard {
  /** clients that open and say nothing (another user's program, on a forwarded port) are
   *  held `most` at a time: one more and the longest-waiting goes, not the newest, so they
   *  cannot keep the person's own out. The control: `most` of them, all held */
  export type Bounded = [
    Expect<
      Invoke<typeof silentClients, [hear: typeof heard, count: 4, most: 3]>,
      "=",
      [true, false, false, false]
    >,
    Expect<
      Invoke<typeof silentClients, [hear: typeof heard, count: 3, most: 3]>,
      "=",
      [false, false, false]
    >,
  ];
}
/** How long a refused connection is given to read its answer and close (carrying): a
 *  workspace's relay reads it at once, and so does a browser. */
const REFUSED_MS = 5000;
/** The most connections at once in their handshake on one vz link's loopback port
 *  (openLink). Each costs a socket of this daemon's, not a session into the root, and any
 *  program of any user's can open them: so far above what a guest needs that a flood must
 *  open this many within the guest's own handshake to keep it off its link. */
const PROVING_MOST = 1024;

/** The daemon's answer to `signin` (daemon-client.ts, signinAddress): the chain of sign-in
 *  codes (signin.ts), the host's pages first, a code made only for a page the browser is sent
 *  to: `approve --web --open` stops at the first, `git --open` at the second, on its
 *  repository. Only `ui --open`'s goes on to the dashboard, whose code is told to the root
 *  first (`tellRoot`), as a digest: a chain whose last link would be refused is not handed out. */
export const signinReply = async (
  request: { to?: unknown; repo?: unknown },
  tellRoot: (digest: string) => Promise<unknown>,
  port: number,
  set?: Parameters<typeof chain>[4],
): Promise<Record<string, unknown>> => {
  const stop = request.to === "approvals" || request.to === "git" ? request.to : null;
  const dashboard = stop ? "" : randomBytes(24).toString("hex");
  if (dashboard) {
    const refused = await tellRoot(createHash("sha256").update(dashboard).digest("hex")).then(
      () => null,
      (error: Error) => error.message,
    );
    if (refused !== null)
      return { ok: false, error: `the dashboard did not take its sign-in code (${refused})` };
  }
  const repoPage = pageOf(new URLSearchParams({ repo: String(request.repo ?? "") }).toString());
  return { ok: true, address: chain(stop, repoPage, dashboard, port, set) };
};

/** A workspace's link on its loopback port (vz): a connection is carried once it proves the
 *  token as the token is when its proof arrives, so one whose handshake straddles a start's
 *  new token (lima.ts) is refused. `drop` ends every connection it has taken, proven or not:
 *  the daemon calls it when the VM stops running and before a start makes the token new. */
export const linkOnPort = (
  token: () => string | undefined,
  carry: (client: Socket, rest: Buffer) => void,
) => {
  // Every process on this machine can connect to a loopback port. Until it has proved it is
  // the workspace's, a connection is nobody's: at most PROVING_MOST are in their handshake at
  // once (shared/link.ts gives each ten seconds), and past that the one that has been at it
  // longest is closed with no word. The longest, not the newest: another user's program
  // holding as many silent ones would otherwise keep the workspace off its link.
  const taken = new Set<Socket>();
  const proving = new Set<Socket>();
  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    const now = token();
    if (!now) return client.destroy();
    if (proving.size >= PROVING_MOST) {
      const longest = proving.values().next().value!;
      proving.delete(longest);
      longest.destroy();
    }
    taken.add(client);
    proving.add(client);
    client.once("close", () => (taken.delete(client), proving.delete(client)));
    void acceptLink(client, now)
      .then((rest) => {
        proving.delete(client);
        if (rest === null || token() !== now) return client.destroy();
        carry(client, rest);
      })
      .catch(() => client.destroy());
  });
  return { server, drop: () => taken.forEach((client) => client.destroy()) };
};

/** The most of one answer from the root's state service this host reads: a hard bound
 *  against the root's user, whose service parses what domains send (decisions.md, "the
 *  root's user's service is bounded"). The whole state is one line (heldAsker), and it
 *  grows with domains, offers and issues, so how near it is is said (`desolate doctor`,
 *  stateRoom): a state past it ends the stream it came on, and so stops `desolate events`
 *  and the dashboard's actions. */
const STATE_ANSWER_BYTES = 16 * 1024 * 1024;

/** How many connections out of one workspace are carried to its proxy at once; past it, one
 *  is refused at once, saying so. */
export const LINK_CONNECTIONS = define({
  name: "link.connections",
  env: "DESOLATE_LINK_CONNECTIONS",
  side: "host",
  default: () => 256,
  // Every connection out is a channel on the one ssh connection to the root VM, whose sshd
  // holds a file for each and may open 1024 (about 1017 channels: CONNECTIONS_MOST): no
  // workspace may have more than 1000.
  parse: whole(1, 1000),
  why: "How many connections out of one workspace (its downloads, its installs) are carried to its proxy at once; past it, one is refused at once. Each is a channel on desolate's one ssh connection to the VM: about 35 KB of this Mac's memory. One to a service on the Mac (net local) has the daemon ask lsof what holds that port: one lsof a port at a time, its answer used for a second.",
});

/** The most connections this Mac carries at once into and out of all its workspaces
 *  together. Each is a socket of this daemon's, which carries every workspace, and a channel
 *  on desolate's own ssh connection to the VM it reaches (lima.ts, dial): about 35 KB in
 *  that ssh here, no process here or there. Every connection out rides the one connection
 *  to the root VM, and so do the dashboard's pipes to the state service. sshd's MaxSessions
 *  does not count channels; what bounds them is the files sshd's process for the connection
 *  may hold, 1024 (measured in the root VM, Ubuntu 24.04, 2026-11-24: 1017 channels held at
 *  once answered, and each past them was closed as soon as it opened). So this stays under
 *  1,000, with room for the dashboard's own pipes on that connection. */
const CONNECTIONS_MOST = 800;

/** `n` connections, the word agreeing with the count. */
const connections = (n: number) => `${n} connection${n === 1 ? "" : "s"}`;

/** A connection into a workspace (to its dev servers, its editor) or out of it (its link). */
type Way = "in" | "out";

/** Why a connection `way` is refused, its workspace carrying `theirs` that way and this Mac
 *  `all` (both ways, every workspace); or null: it is carried. Each way has its own `most`
 *  (link.connections), so that a flood one way does not starve the other. */
const connectionRefusal = (way: Way, theirs: number, all: number, most: number) =>
  all >= CONNECTIONS_MOST
    ? `this Mac has ${connections(CONNECTIONS_MOST)} into and out of its workspaces carried at once, the most it may (a bound of desolate's own: one must end, or a workspace be stopped: desolate stop <domain>/<workspace>)`
    : theirs >= most
      ? `this workspace has ${connections(most)} ${way} carried at once, the most it may (the setting link.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap)`
      : null;

declare namespace connectionRefusal {
  /** carried below the workspace's bound each way and below this Mac's; refused at either,
   *  saying which. The controls: one below each bound, carried */
  export type Verdicts = Table<
    typeof connectionRefusal,
    [
      [args: [way: "in", theirs: 0, all: 0, most: 256], expected: null],
      [args: [way: "in", theirs: 255, all: 799, most: 256], expected: null],
      [args: [way: "out", theirs: 255, all: 799, most: 256], expected: null],
      [
        args: [way: "in", theirs: 256, all: 256, most: 256],
        expected: "this workspace has 256 connections in carried at once, the most it may (the setting link.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap)",
      ],
      [
        args: [way: "in", theirs: 1, all: 1, most: 1],
        expected: "this workspace has 1 connection in carried at once, the most it may (the setting link.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap)",
      ],
      [
        args: [way: "out", theirs: 2, all: 2, most: 2],
        expected: "this workspace has 2 connections out carried at once, the most it may (the setting link.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap)",
      ],
      [
        args: [way: "in", theirs: 0, all: 800, most: 256],
        expected: "this Mac has 800 connections into and out of its workspaces carried at once, the most it may (a bound of desolate's own: one must end, or a workspace be stopped: desolate stop <domain>/<workspace>)",
      ],
      [
        args: [way: "out", theirs: 0, all: 800, most: 256],
        expected: "this Mac has 800 connections into and out of its workspaces carried at once, the most it may (a bound of desolate's own: one must end, or a workspace be stopped: desolate stop <domain>/<workspace>)",
      ],
    ]
  >;
}

/** An answer of the forwarder's own, as text, with `heads` before its own. */
const httpAnswer = (status: string, text: string, heads = "") =>
  `HTTP/1.1 ${status}\r\n${heads}Content-Type: text/plain; charset=utf-8\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`;

/** What a refused connection is answered, out (as its proxy refuses: the workspace's relay,
 *  workspace/net/egress.ts, shows a plain-HTTP program the reason) or in (to a browser, which
 *  shows the text). */
const busyAnswer = (why: string) =>
  httpAnswer("503 Service Unavailable", `desolate: ${why}\n`, `X-Desolate-Reason: ${why}\r\n`);

declare namespace busyAnswer {
  export type Answer = Expect<
    Invoke<typeof busyAnswer, [why: "this workspace has 2 connections in carried at once"]>,
    "=",
    "HTTP/1.1 503 Service Unavailable\r\nX-Desolate-Reason: this workspace has 2 connections in carried at once\r\nContent-Type: text/plain; charset=utf-8\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: 62\r\n\r\ndesolate: this workspace has 2 connections in carried at once\n"
  >;
}

/** `client` piped to `upstream`, what the client already said (`head`) first: either side's
 *  close or error ends both. */
const pipe = (client: Duplex, upstream: Duplex, head: Buffer) => {
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on("error", close);
  upstream.on("error", close);
  client.on("close", close);
  // What was read of it goes out first: over a slow line (a box's) the end of a page waits here.
  upstream.on("close", () => client.end(close));
  if (head.length > 0) upstream.write(head);
  client.pipe(upstream);
  upstream.pipe(client);
  client.resume();
};

/** The pipes into and out of workspaces' VMs, counted. `carry` pipes a client to `open()`
 *  while its workspace carries fewer than `most` that way and this Mac fewer than
 *  CONNECTIONS_MOST; past either nothing is dialed, and the client is answered why (`http`)
 *  or closed. A connection counts until its client closes, which every end of a pipe comes
 *  to. A refusal is kept for `desolate ports` and logged at most once a minute a way (the
 *  workspace is not trusted with this Mac's disk). A refused client is let go: what it sends
 *  is dropped, and it is destroyed after REFUSED_MS, or at once past CONNECTIONS_MOST being
 *  answered: one held open would hold a descriptor of this daemon's. `take` is the count
 *  alone, for a connection piped otherwise (`counted`: 1 for one this Mac's count has already, as
 *  the asking side's), and `turnAway` that letting go, with its answer. */
export const carrying = (most: number, log: (line: string) => void) => {
  let all = 0;
  let answering = 0;
  const take = (
    entry: Pick<Entry, "vm" | "carried" | "refused">,
    way: Way,
    client: Duplex,
    counted = 0,
  ) => {
    const why = connectionRefusal(way, entry.carried[way], all - counted, most);
    if (why === null) {
      entry.carried[way] += 1;
      all += 1 - counted;
      client.once("close", () => ((entry.carried[way] -= 1), (all -= 1 - counted)));
      return null;
    }
    const refused = entry.refused[way];
    Object.assign(refused, { count: refused.count + 1, at: new Date().toISOString(), why });
    if (Date.now() - refused.logged > 60_000) {
      refused.logged = Date.now();
      log(`${entry.vm}: refused a connection ${way} (${refused.count} so far): ${why}`);
    }
    return why;
  };
  const carry = (
    entry: Pick<Entry, "vm" | "carried" | "refused">,
    way: Way,
    client: Duplex,
    open: () => Duplex,
    head: Buffer,
    http: boolean,
  ) => {
    // A client already gone is neither counted nor carried: its close has been and gone.
    if (client.destroyed) return;
    const why = take(entry, way, client);
    if (why === null) return pipe(client, open(), head);
    if (!http) return void client.destroy();
    turnAway(client, busyAnswer(why));
  };
  const turnAway = (client: Duplex, answer: string) => {
    if (answering >= CONNECTIONS_MOST) return void client.destroy();
    answering += 1;
    const timer = setTimeout(() => client.destroy(), REFUSED_MS);
    client.once("close", () => ((answering -= 1), clearTimeout(timer)));
    client.resume();
    client.end(answer);
  };
  return { take, carry, turnAway, all: () => all };
};

declare namespace carrying {
  /** each workspace's bound is its own, and each way's: three in to one workspace and the
   *  third is refused, while its connections out and another workspace's in are carried
   *  meanwhile (the controls); when one in ends, the next is carried */
  export type EachWay = Expect<
    Invoke<
      typeof opened,
      [
        carrying: typeof carrying,
        most: 2,
        steps: [
          [vm: "w1", way: "in", count: 3],
          [vm: "w1", way: "out", count: 2],
          [vm: "w2", way: "in", count: 2],
          [vm: "w1", way: "out", count: 1],
          [vm: "w1", way: "in", count: -1],
          [vm: "w1", way: "in", count: 1],
        ],
      ]
    >,
    "=",
    [
      {
        carried: 2;
        refused: [
          "this workspace has 2 connections in carried at once, the most it may (the setting link.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap)",
        ];
      },
      { carried: 2; refused: [] },
      { carried: 2; refused: [] },
      {
        carried: 0;
        refused: [
          "this workspace has 2 connections out carried at once, the most it may (the setting link.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap)",
        ];
      },
      { ended: 1; all: 5 },
      { carried: 1; refused: [] },
    ]
  >;
  /** this Mac's bound is in and out of every workspace together: 800 carried (the control),
   *  and the next is refused either way, in any workspace, until one ends */
  export type InAll = Expect<
    Invoke<
      typeof opened,
      [
        carrying: typeof carrying,
        most: 300,
        steps: [
          [vm: "w1", way: "in", count: 300],
          [vm: "w2", way: "out", count: 300],
          [vm: "w3", way: "in", count: 100],
          [vm: "w4", way: "out", count: 100],
          [vm: "w4", way: "in", count: 1],
          [vm: "w1", way: "out", count: 1],
          [vm: "w2", way: "out", count: -1],
          [vm: "w4", way: "in", count: 1],
        ],
      ]
    >,
    "=",
    [
      { carried: 300; refused: [] },
      { carried: 300; refused: [] },
      { carried: 100; refused: [] },
      { carried: 100; refused: [] },
      {
        carried: 0;
        refused: [
          "this Mac has 800 connections into and out of its workspaces carried at once, the most it may (a bound of desolate's own: one must end, or a workspace be stopped: desolate stop <domain>/<workspace>)",
        ];
      },
      {
        carried: 0;
        refused: [
          "this Mac has 800 connections into and out of its workspaces carried at once, the most it may (a bound of desolate's own: one must end, or a workspace be stopped: desolate stop <domain>/<workspace>)",
        ];
      },
      { ended: 1; all: 799 },
      { carried: 1; refused: [] },
    ]
  >;
  /** refused, a request is answered why (busyAnswer) and closed; anything else is closed
   *  with no word, since it named nothing that could be answered */
  export type Refused = Table<
    typeof refusedAs,
    [
      [
        args: [carrying: typeof carrying, http: true],
        expected: Invoke<
          typeof busyAnswer,
          [
            why: "this workspace has 1 connection in carried at once, the most it may (the setting link.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap)",
          ]
        >,
      ],
      [args: [carrying: typeof carrying, http: false], expected: ""],
    ]
  >;
  /** the count goes back down however a pipe ends: its client hanging up, the dial's end
   *  closing, an error, a dial that could not start (what dial() gives when the VM layer
   *  throws); and a client gone before it is carried is not counted. The control: a pipe
   *  that has not ended is still counted */
  export type Ends = Table<
    typeof pipeEnds,
    [
      [args: [carrying: typeof carrying, end: "client"], expected: { held: 1; after: 0 }],
      [args: [carrying: typeof carrying, end: "upstream"], expected: { held: 1; after: 0 }],
      [args: [carrying: typeof carrying, end: "error"], expected: { held: 1; after: 0 }],
      [args: [carrying: typeof carrying, end: "unstarted"], expected: { held: 1; after: 0 }],
      [args: [carrying: typeof carrying, end: "gone"], expected: { held: 0; after: 0 }],
      [args: [carrying: typeof carrying, end: "none"], expected: { held: 1; after: 1 }],
    ]
  >;
  /** an answer whose server has closed is read to its end by a reader far slower than it */
  export type Whole = Expect<
    Invoke<typeof readSlowly, [carrying: typeof carrying, bytes: 4000000]>,
    "=",
    4000000
  >;
}

/** What a Mac's connection to a box asks to be carried to, by its first line (`toBox`): the daemon
 *  of a workspace at work here, its editor's gate, or a port it said it listens on; or null. */
export const reachOf = <E extends Pick<Entry, "box" | "domain" | "workspace" | "listeners">>(
  entries: Iterable<E>,
  { domain, workspace, to }: Record<string, unknown>,
) => {
  const entry = [...entries].find(
    (e) => !e.box && e.domain === domain && e.workspace === workspace,
  );
  if (!entry) return null;
  if (to === "watch") return { entry, target: WSD_SOCKET };
  if (to === "editor") return { entry, target: EDITOR.gate };
  return typeof to === "number" && entry.listeners.has(to) ? { entry, target: to } : null;
};

declare namespace reachOf {
  type At = [
    Invoke<typeof boxed, [at: "acme/w1", listening: [5173]]>,
    Invoke<typeof boxed, [at: "beta/w1", listening: [8080]]>,
    Invoke<typeof boxed, [at: "gone/w1", listening: [5173], box: "den"]>,
  ];
  type Asked<Domain, To> = { domain: Domain; workspace: "w1"; to: To };
  type Reached<A extends Record<string, unknown>> = Invoke<
    typeof shown,
    [value: Invoke<typeof reachOf, [entries: At, asked: A]>]
  >;
  /** its daemon, its editor's gate, and a port it said it listens on */
  export type Reaches = [
    Expect<
      Reached<Asked<"acme", "watch">>,
      "=",
      { entry: "acme/w1"; target: "/run/desolate/wsd.sock" }
    >,
    Expect<Reached<Asked<"acme", "editor">>, "=", { entry: "acme/w1"; target: 31581 }>,
    Expect<Reached<Asked<"acme", 5173>>, "=", { entry: "acme/w1"; target: 5173 }>,
  ];
  /** nothing else: another's port, the gate by its number, a path, a port as text, a VM's name for
   *  a workspace's, a domain not here, one that is itself on a box, a line that names nothing */
  export type Nothing = [
    Expect<Reached<Asked<"acme", 8080>>, "=", null>,
    Expect<Reached<Asked<"acme", 31581>>, "=", null>,
    Expect<Reached<Asked<"acme", "/run/desolate/wsd.sock">>, "=", null>,
    Expect<Reached<Asked<"acme", "../editor">>, "=", null>,
    Expect<Reached<Asked<"acme", "5173">>, "=", null>,
    Expect<Reached<{ domain: "acme"; workspace: "dsl-main-ddb30a57cc"; to: "watch" }>, "=", null>,
    Expect<Reached<Asked<"nope", "watch">>, "=", null>,
    Expect<Reached<Asked<"gone", 5173>>, "=", null>,
    Expect<Reached<{}>, "=", null>,
  ];
}

/** What the judge carries to a service on the Mac (local-services.ts). */
type Local = Extract<Verdict, { to: "local" }>;

/** A connection on a workspace's link, either server's (openLink): counted before a byte of
 *  its head is read, since one that says nothing holds a socket of this daemon's as surely as
 *  one carried (past the bound it is answered why, as `carry` answers); then its whole head is
 *  read from what came with its handshake on (shared/connect.ts, readHead) and handed to
 *  `heard`, the client paused. A throw there ends this client, never the daemon. */
export const linkClient = (
  counted: Pick<ReturnType<typeof carrying>, "take" | "turnAway">,
  entry: Pick<Entry, "vm" | "carried" | "refused">,
  client: Socket,
  rest: Buffer,
  heard: (head: string) => void,
  ms: number = HEAD.ms,
) => {
  if (client.destroyed) return;
  const why = counted.take(entry, "out", client);
  if (why !== null) return counted.turnAway(client, busyAnswer(why));
  readHead(
    client,
    rest,
    (head) => {
      client.pause();
      try {
        heard(head);
      } catch {
        client.destroy();
      }
    },
    ms,
  );
};

declare namespace linkClient {
  /** a link whose head does not come within the bound is ended; the control: one that says
   *  its head in time is heard */
  export type Bounded = Table<
    typeof linkHeard,
    [
      [
        args: [carrying: typeof carrying, link: typeof linkClient, says: ""],
        expected: { heard: []; ended: true },
      ],
      [
        args: [
          carrying: typeof carrying,
          link: typeof linkClient,
          says: "CONNECT x:80 HTTP/1.1\r\n\r\n",
        ],
        expected: { heard: ["CONNECT x:80 HTTP/1.1\r\n\r\n"]; ended: false },
      ],
    ]
  >;
  /** heads not yet said are counted: with a workspace's `most` of them held silent, the next
   *  is answered at once that it is past the bound, and its head is never read; the control:
   *  one fewer held, and the next one's head is heard */
  export type CountedFirst = Table<
    typeof headsHeld,
    [
      [
        args: [carrying: typeof carrying, link: typeof linkClient, most: 3, silent: 3],
        expected: {
          heard: [];
          answered: "HTTP/1.1 503 Service Unavailable";
        },
      ],
      [
        args: [carrying: typeof carrying, link: typeof linkClient, most: 3, silent: 2],
        expected: { heard: ["CONNECT model.mac.internal:80 HTTP/1.1\r\n\r\n"]; answered: "" },
      ],
    ]
  >;
}

/** The daemon's op `local` (daemon-client.ts, setLocal): a domain's service on the Mac set,
 *  changed or taken away, or all of a removed domain's (name null), written here alone, never
 *  at a port of this stack's own (`ours`), and what was carried under a name whose port changed
 *  or went ended (`end`). Anything but null is a name and a port: writeRules refuses what is
 *  not one. */
export const localOp = (
  request: Record<string, unknown>,
  ours: ReadonlySet<number>,
  end: (domain: string, name: string) => void,
) =>
  writeRules(
    String(request.domain),
    request.name === null ? null : String(request.name),
    request.port === null ? null : (request.port as number),
    ours,
    end,
  );

declare namespace localOp {
  /** a new port ends what was carried to the name; the control: the same port again ends
   *  nothing */
  export type Ends = Table<
    typeof localOpEnds,
    [
      [args: [op: typeof localOp, port: 11435], expected: ["dev model"]],
      [args: [op: typeof localOp, port: 11434], expected: []],
    ]
  >;
}

/** A dial to a service on the Mac: the literal 127.0.0.1, never `localhost`, which would also
 *  try ::1, where another user's program can listen at a port that is free there. */
export const dialLocal = (port: number): Duplex => connect({ host: "127.0.0.1", port });

declare namespace dialLocal {
  /** a listener on ::1 alone is not reached; the control: one on 127.0.0.1 is */
  export type Literal = Table<
    typeof dialedAt,
    [
      [args: [dial: typeof dialLocal, address: "::1"], expected: "refused"],
      [args: [dial: typeof dialLocal, address: "127.0.0.1"], expected: "connected"],
    ]
  >;
}

/** Where a link's connection goes once judged (local-services.ts, judge): refused, answered as
 *  the root's proxy refuses; to a service on the Mac (`local`); else to the workspace's proxy
 *  in the root, every byte read with it, the ones after its head too (none when there is no
 *  proxy: closed). */
export const routeLink = (
  client: Duplex,
  head: string,
  verdict: Verdict,
  to: {
    proxy: () => Duplex | null;
    local: (to: Local) => Promise<void>;
    turnAway: (client: Duplex, answer: string) => void;
  },
) => {
  if (verdict.to === "refused") return to.turnAway(client, refusal("403 Forbidden", verdict.why));
  if (verdict.to === "local") return void to.local(verdict).catch(() => client.destroy());
  const proxy = to.proxy();
  if (proxy === null) return void client.destroy();
  pipe(client, proxy, Buffer.from(head, "latin1"));
};

declare namespace routeLink {
  /** an ordinary head reaches the proxy with every byte read, what came after it included;
   *  the controls: a refused one and one for the Mac send the proxy nothing */
  export type ToTheProxy = Table<
    typeof routedTo,
    [
      [
        args: [route: typeof routeLink, verdict: { to: "proxy" }],
        expected: {
          proxy: "CONNECT example.com:80 HTTP/1.1\r\nHost: example.com\r\n\r\nGET / HTTP/1.1\r\n";
          local: false;
        },
      ],
      [
        args: [route: typeof routeLink, verdict: { to: "refused"; why: "no" }],
        expected: { proxy: ""; local: false },
      ],
      [
        args: [route: typeof routeLink, verdict: { to: "local"; name: "model"; port: 11434 }],
        expected: { proxy: ""; local: true },
      ],
    ]
  >;
}

/** A connection from a workspace's link to the exec server of one it started (`desolate exec`
 *  between workspaces, shared/exec.ts): `refused` says why not (host/spawn.ts, execRefusal), asked
 *  for each connection; `childAt` is the entry of a workspace of the asking one's own domain.
 *  Counted into the child as any connection into it is. Answered 200 before the child has said
 *  anything: a child whose daemon is not up yet ends it, which the asking side says. */
export const childCarrier =
  <E extends Pick<Entry, "vm" | "domain" | "workspace" | "carried" | "refused">>(on: {
    refused: (domain: string, parent: string, child: string) => string | null;
    childAt: (domain: string, child: string) => E | undefined;
    dial: (vm: string, target: string) => Duplex;
    counted: Pick<ReturnType<typeof carrying>, "take" | "turnAway">;
  }) =>
  (
    asking: Pick<Entry, "domain" | "workspace">,
    client: Duplex,
    to: { child: string } | { refused: string },
    head: string,
  ) => {
    const no = (status: string, why: string) => on.counted.turnAway(client, refusal(status, why));
    if ("refused" in to) return no("403 Forbidden", to.refused);
    const why = on.refused(asking.domain, asking.workspace, to.child);
    if (why) return no("403 Forbidden", why);
    const child = on.childAt(asking.domain, to.child);
    if (!child)
      return no(
        "403 Forbidden",
        `${to.child} is not running (desolate domain stats; a person starts it: desolate start ${asking.domain}/${to.child})`,
      );
    const full = on.counted.take(child, "in", client, 1);
    if (full) return no("503 Service Unavailable", full);
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    const rest = Buffer.from(head.slice(head.indexOf("\r\n\r\n") + 4), "latin1");
    pipe(client, on.dial(child.vm, EXEC_SOCKET), rest);
  };

declare namespace childCarrier {
  type Ok = "HTTP/1.1 200 Connection established";
  type No = "HTTP/1.1 403 Forbidden";
  /** carried to the child's exec server and no other socket, with every byte that came after the
   *  head; the rest dial nothing: one the record refuses, a name that is no workspace's, one that
   *  does not run, and one of that name in another domain
   *  @principle P5 */
  export type Carries = Table<
    typeof childReached,
    [
      [
        args: [carrier: typeof childCarrier, domain: "acme", to: { child: "helper" }],
        expected: { dialed: ["vm-acme-helper /run/desolate/exec.sock"]; sent: "after"; answer: Ok },
      ],
      [
        args: [carrier: typeof childCarrier, domain: "acme", to: { child: "stranger" }],
        expected: { dialed: []; sent: ""; answer: No },
      ],
      [
        args: [carrier: typeof childCarrier, domain: "acme", to: { refused: "no" }],
        expected: { dialed: []; sent: ""; answer: No },
      ],
      [
        args: [carrier: typeof childCarrier, domain: "acme", to: { child: "stopped" }],
        expected: { dialed: []; sent: ""; answer: No },
      ],
      [
        args: [carrier: typeof childCarrier, domain: "beta", to: { child: "helper" }],
        expected: { dialed: []; sent: ""; answer: No },
      ],
    ]
  >;
}

/** The connections the judge carries to services on the Mac, for one daemon. Each is dialed
 *  only once lsof (`holder`) has said what listens on its port and holderRefusal, asked in the
 *  same tick as `dial`, finds nothing against it (the stack's own ports read again then:
 *  `ours`); it is answered as the root's proxy answers, 200 only once connected, and what came
 *  after its head goes to the service. lsof walks every process's files, so its answer for a
 *  port is used again for a second from when it was asked (an answer of no answer, never): a
 *  workspace opening its 256 connections at once starts one, not 256. `end` ends a domain's
 *  carried and waiting connections to one name: its rule changed or went. */
export const localCarrier = (on: {
  holder: (port: number) => Promise<{ found: string | null }>;
  ours: () => ReadonlySet<number>;
  dial: (port: number) => Duplex;
  turnAway: (client: Duplex, answer: string) => void;
  log: (line: string) => void;
}) => {
  const open = new Map<string, Set<Duplex>>();
  const said = new Set<string>();
  const asked = new Map<number, { at: number; answer: Promise<{ found: string | null }> }>();
  const lookup = (port: number) => {
    const last = asked.get(port);
    if (last && Date.now() - last.at < 1000) return last.answer;
    const now = { at: Date.now(), answer: on.holder(port) };
    void now.answer.then(({ found }) => found === null && asked.delete(port));
    asked.set(port, now);
    return now.answer;
  };
  const carry = async (
    entry: Pick<Entry, "vm" | "domain">,
    client: Duplex,
    to: Local,
    head: string,
  ) => {
    const key = `${entry.domain}\0${to.name}`;
    open.set(key, (open.get(key) ?? new Set()).add(client));
    client.once("close", () => open.get(key)?.delete(client));
    const no = (status: string, why: string) => on.turnAway(client, refusal(status, why));
    const { found } = await lookup(to.port);
    if (client.destroyed) return;
    const why = holderRefusal(found, to, entry.domain, process.pid, on.ours());
    if (why) return no("403 Forbidden", why);
    const service = on.dial(to.port);
    client.once("close", () => service.destroy());
    const failed = (error: Error) =>
      no("502 Bad Gateway", `could not connect to ${to.name}.mac.internal: ${error.message}`);
    service.once("error", failed);
    service.once("connect", () => {
      service.off("error", failed);
      if (!said.has(`${entry.vm}\0${to.name}`))
        on.log(`${entry.vm}: carried to ${to.name}.mac.internal (said once for each workspace)`);
      said.add(`${entry.vm}\0${to.name}`);
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      pipe(client, service, Buffer.from(head.slice(head.indexOf("\r\n\r\n") + 4), "latin1"));
    });
  };
  const end = (domain: string, name: string) => {
    for (const client of open.get(`${domain}\0${name}`) ?? []) client.destroy();
  };
  return { carry, end };
};

declare namespace localCarrier {
  /** dialed only after lsof names a program of this user's on 127.0.0.1 at the port, and 200
   *  only once connected (the control for the rest); nothing named, or the port become this
   *  stack's own while lsof ran (a workspace's forward), and it is refused, never dialed */
  export type Dialed = Table<
    typeof carriedTo,
    [
      [
        args: [
          carrier: typeof localCarrier,
          lsof: "p4242\nf3\nn127.0.0.1:11434\n",
          becomesOurs: false,
        ],
        expected: {
          dialed: [11434];
          beforeConnect: "";
          afterConnect: "HTTP/1.1 200 Connection established";
        },
      ],
      [
        args: [carrier: typeof localCarrier, lsof: "", becomesOurs: false],
        expected: {
          dialed: [];
          beforeConnect: "HTTP/1.1 403 Forbidden";
          afterConnect: "HTTP/1.1 403 Forbidden";
        },
      ],
      [
        args: [
          carrier: typeof localCarrier,
          lsof: "p4242\nf3\nn127.0.0.1:11434\n",
          becomesOurs: true,
        ],
        expected: {
          dialed: [];
          beforeConnect: "HTTP/1.1 403 Forbidden";
          afterConnect: "HTTP/1.1 403 Forbidden";
        },
      ],
    ]
  >;
  /** a change to a rule ends the domain's connections to that name, carried or still waiting
   *  on lsof; the control: another name's carried connection goes on */
  export type Ended = Expect<
    Invoke<typeof endedByChange, [carrier: typeof localCarrier]>,
    "=",
    { carried: true; waiting: true; otherName: false }
  >;
  /** an answer is used for a second from when lsof was asked, however long it took to answer:
   *  one past that asks again; the control: one within it does not. No answer (lsof timed
   *  out) is not used again at all */
  export type ASecond = Table<
    typeof lookupsAcross,
    [
      [args: [carrier: typeof localCarrier, gapMs: 999], expected: 1],
      [args: [carrier: typeof localCarrier, gapMs: 1000], expected: 2],
      [args: [carrier: typeof localCarrier, gapMs: 1000, answeredAfterMs: 900], expected: 2],
      [
        args: [carrier: typeof localCarrier, gapMs: 10, answeredAfterMs: 0, answered: false],
        expected: 2,
      ],
    ]
  >;
  /** connections to one port at once ask lsof once; the control: two ports, twice */
  export type OneLookup = Table<
    typeof lookupsFor,
    [
      [args: [carrier: typeof localCarrier, ports: [11434, 11434, 11434]], expected: 1],
      [args: [carrier: typeof localCarrier, ports: [11434, 11435]], expected: 2],
    ]
  >;
}

/** What the daemon keeps of the root's state it follows (followState): the issues waiting, for
 *  the approval page's list, and the offers, for who offered a push its card shows. */
type Followed = Answer<"stated.state">["state"];
const followed: {
  issues: NonNullable<Followed["issues"]>;
  offers: NonNullable<Followed["offers"]>;
} = { issues: [], offers: [] };
/** `desolate events` (events.ts): every event the daemon learns of, for whoever listens. */
const events = hub();
/** A listener on the hub; the pusher's log is followed while any listens (pusherFollower). */
const listen = (replay: number, heard: (line: string) => void) => {
  const stop = events.listen(replay, heard);
  pusherLog.listened();
  return () => {
    stop();
    pusherLog.listened();
  };
};
/** A push approved, on the approval page or (`more.via`) at a terminal. */
const approved = ({ repo, branch, commit, onto }: PushApproval, more: Record<string, unknown>) =>
  events.publish(events.host("approved", { repo, branch, commit, onto, ...more }));

/** What the approval page needs of the stack. The list of waiting pushes is the root's
 *  user's (only each one's message is used, parsed on the host); what a push would send is
 *  the reviewer's, asked as root; the signature is this host's. */
const approvalBackend = (): ApprovalBackend => {
  return {
    secrets: secretOps,
    editorDefaults: {
      get: async () => (await import("./editor-defaults.ts")).editorDefaults(),
      set: async (settings) =>
        (await import("./editor-defaults.ts")).setDefaults(
          (await import("./editor-defaults.ts")).checkDefaults(settings),
        ),
    },
    envImport: {
      plan: async (domain, text) => {
        const others = (await secretOps.list(domain)).map((s) => s.name);
        return decide(domain, text, [], others).rows;
      },
      apply: async (domain, text, choices) => importEnv(secretOps, domain, text, choices),
    },
    // Held by the root until its list changes, and ended with the page's request.
    pending: (since, signal) =>
      since === ""
        ? rootctlBrief("approvals.wait", { since }, { signal })
        : rootctl("approvals.wait", { since }, { quiet: true, signal }),
    summary: reviewerSummary,
    approve: async (signed) => {
      const push = parseSigned(signed);
      if (!push) throw new Error("not a push approval");
      await rootctlBrief("approvals.answer", {
        message: signed,
        signature: signClicked(signed),
      });
      approved(push, push.squashes ? { squashes: push.squashes } : {});
    },
    refuse: async (message) => {
      await rootctlBrief("approvals.refuse", { message });
      const push = parseApproval(message);
      if (push)
        events.publish(
          events.host("refused", { repo: push.repo, branch: push.branch, commit: push.commit }),
        );
    },
    issues: async () =>
      (await rootctlBrief("issue.list", { waiting: true })).kept.filter(
        (i) => i.state === "approving",
      ),
    issuesListed: () => followed.issues.filter((i) => i.state === "approving"),
    offersListed: () => followed.offers,
    publishIssue: async (issue) => {
      const url = await (await import("./issues.ts")).publish(issue);
      events.publish(events.host("issue-published", { repo: issue.repo, id: issue.id, url }));
      return url;
    },
    refuseIssue: async (issue) => (await import("./issues.ts")).refuseIssue(issue),
    pusherMark: () => pusherLog.mark(),
    pushes: (heard) =>
      listen(0, (line) => {
        const e = JSON.parse(line) as PusherSaid & { source: string };
        if (e.source === "pusher") heard(e);
      }),
    github: () => config()?.forge.kind === "github",
  };
};

/** The most of a dashboard action's lines the root keeps (root/stated.ts): its last 60.
 *  More in one post is sent for nothing. */
const ACTION_LINES = 60;

/** A dashboard action's lines waiting to be posted, as the root will keep them: the last
 *  ACTION_LINES, the first of them saying how many came before when some did (R1). A line
 *  that already says so is counted, not said twice. */
const lastLines = (lines: string[]) => {
  if (lines.length <= ACTION_LINES) return lines;
  const said = /^\((\d+) earlier lines not shown\)$/.exec(lines[0] ?? "");
  const before = (said ? Number(said[1]) - 1 : 0) + lines.length - (ACTION_LINES - 1);
  return [`(${before} earlier lines not shown)`, ...lines.slice(-(ACTION_LINES - 1))];
};

declare namespace lastLines {
  /** up to the root's 60, as they are */
  export type Few = Expect<Invoke<typeof lastLines, [lines: ["a", "b"]]>, "=", ["a", "b"]>;
  /** past them, the last 59 and how many came before, counted across posts */
  export type Many = [
    Expect<
      Invoke<
        typeof endsOf,
        [lines: Invoke<typeof lastLines, [lines: Invoke<typeof numbered, [count: 61]>]>]
      >,
      "=",
      { count: 60; first: "(2 earlier lines not shown)"; second: "3"; last: "61" }
    >,
    Expect<
      Invoke<
        typeof endsOf,
        [
          lines: Invoke<
            typeof lastLines,
            [lines: Invoke<typeof numbered, [count: 61, first: "(2 earlier lines not shown)"]>]
          >,
        ]
      >,
      "=",
      { count: 60; first: "(3 earlier lines not shown)"; second: "3"; last: "61" }
    >,
  ];
}

/** A workspace's agents as the dashboard is told of them: the running first, then the one
 *  that spoke last, a few, each command cut to a line, and how many there are. A VM may list
 *  a thousand (agent.ts), and the facts are one request, of which the state service takes
 *  256 KiB (root/stated.ts BODY_BYTES); `desolate agent list` has the rest. */
const AGENTS_SHOWN = 8;
/** Three quarters of what root/stated.ts takes of a request (BODY_BYTES, 256 KiB). */
const FACTS_MOST = 192 * 1024;
const COMMAND_SHOWN = 200;
const shownAgents = (agents: {
  items: {
    name: string;
    state: string;
    exit: number | null;
    started: string;
    lastOutput: string | null;
    command: string[];
  }[];
  total: number;
}) => ({
  items: [...agents.items]
    .sort(
      (a, b) =>
        Number(b.state === "running") - Number(a.state === "running") ||
        (b.lastOutput ?? b.started).localeCompare(a.lastOutput ?? a.started),
    )
    .slice(0, AGENTS_SHOWN)
    .map((a) => ({
      name: a.name,
      state: a.state,
      exit: a.exit,
      lastOutput: a.lastOutput,
      command: a.command.join(" ").slice(0, COMMAND_SHOWN),
    })),
  total: agents.total,
});

declare namespace shownAgents {
  type Agent<Name extends string, State extends string, Last extends string> = {
    name: Name;
    state: State;
    exit: null;
    started: "2026-11-21T20:00:00Z";
    lastOutput: Last;
    command: ["npx vitest"];
  };
  /** the running first, then the one that spoke last; the count is of all of them */
  export type Order = Expect<
    Invoke<
      typeof shownAgents,
      [
        agents: {
          items: [
            Agent<"old", "exited", "2026-11-21T20:01:00Z">,
            Agent<"new", "exited", "2026-11-21T20:09:00Z">,
            Agent<"tests", "running", "2026-11-21T20:05:00Z">,
          ];
          total: 3;
        },
      ]
    >,
    "matches",
    { items: [{ name: "tests" }, { name: "new" }, { name: "old" }]; total: 3 }
  >;
}

/** The memory given to running workspaces: each one's size, else the stack's. */
const memoryGiven = (
  domains: { workspaces: { vm: string; size?: Partial<Size> }[] }[],
  running: ReadonlySet<string>,
  defaultMiB: () => number,
) => {
  let given = 0;
  for (const d of domains)
    for (const w of d.workspaces)
      if (running.has(w.vm)) given += Number(w.size?.memoryMiB ?? defaultMiB()) || 0;
  return given;
};
/** How much of this Mac's memory running workspaces may be given, for a workspace's own
 *  request for another (a spawn). A person may knowingly give more than the Mac has. */
const SPAWN_ROOM = define({
  name: "spawn.memoryPercent",
  env: "DESOLATE_SPAWN_MEMORY_PERCENT",
  side: "host",
  default: 85,
  parse: whole(10, 400),
  why: "How much of this Mac's memory, in percent, the running workspaces may be given before a workspace's own request for another (a spawn) is refused; over 100 gives more than the Mac has, which macOS then pages to disk.",
});

/** Why one more workspace would not fit on this Mac, or null: what is given and coming within
 *  `percent` of the Mac's memory (the setting spawn.memoryPercent, 85 unless set). */
const roomVerdict = (
  given: number,
  coming: number,
  next: number,
  mac: number,
  percent = valueOf(SPAWN_ROOM),
) =>
  given + coming > (mac * percent) / 100
    ? `this Mac has no room for another workspace: ${Math.round(given / 1024)} GiB of its ${Math.round(mac / 1024)} GiB are given to running workspaces, and one more needs ${Math.round(next / 1024)} GiB (close one first, or ask the person)`
    : null;

declare namespace memoryGiven {
  /** running workspaces only, each at its own size, else the stack's */
  export type Running = Expect<
    Invoke<
      typeof memoryGiven,
      [
        domains: [
          {
            workspaces: [
              { vm: "a"; size: { memoryMiB: 8192 } },
              { vm: "b" },
              { vm: "c"; size: { memoryMiB: 4096 } },
            ];
          },
        ],
        running: Invoke<typeof setOf, [items: ["a", "b"]]>,
        defaultMiB: typeof sixGiB,
      ]
    >,
    "=",
    14336
  >;
}

declare namespace roomVerdict {
  /** what is given and coming, within 85% of the Mac's memory unless the person sets another share; past it, said in GiB */
  export type Room = Table<
    typeof roomVerdict,
    [
      [args: [given: 16384, coming: 8192, next: 8192, mac: 32768], expected: null],
      [args: [given: 34816, coming: 0, next: 8192, mac: 40960], expected: null],
      [
        args: [given: 28672, coming: 8192, next: 8192, mac: 40960],
        expected: "this Mac has no room for another workspace: 28 GiB of its 40 GiB are given to running workspaces, and one more needs 8 GiB (close one first, or ask the person)",
      ],
      /** a person who gives more than the Mac has, knowingly */
      [args: [given: 28672, coming: 8192, next: 8192, mac: 40960, percent: 150], expected: null],
    ]
  >;
}

/** The root's state service's own socket (root/stated.ts HOST_SOCKET): only the root's user,
 *  whom a dial reaches the VM as, can open it. */
const STATED_SOCKET = "/run/desolate/stated/host.sock";

/** Questions to the root's state service, all on one stream: dialed by the first, held, and
 *  dialed again by the next once it ends. A question is a line, `{n, op, args}`; a line back,
 *  `{n, reply}`, answers the question of that number, in rootctl's envelope, and the Mac takes
 *  of it what host/replies.ts takes for `stated.<op>`.
 *
 *  WHY ONE HELD STREAM. Two questions are held by the service until it has something to say
 *  (the state once it is not the one the Mac has; the dashboard's requests once there are
 *  some); the rest (facts, a nudge, a request's progress, a sign-in code) want their answer at
 *  once. rootctl's channel is one question to a connection, and its service is another
 *  process, without the state; HTTP was a client of its own, with a token, on a port every
 *  process in the root VM can open. So: one stream to the service's own socket, each question
 *  waiting on its number, as a workspace's watch is held (holdWatch).
 *
 *  A line that answers no question waiting, one past `most`, the stream's end, and a question
 *  not answered in its time each end the stream and refuse every question on it at once. An
 *  answer not in its form refuses its own question only. `ended`: told when a stream ends.
 *
 *  WHAT WAITS BEHIND THE STATE. Answers come in order, so every answer the service has
 *  ready while it sends the state (progress, facts, a nudge's, the requests) waits for that
 *  line. Measured in T2 09-ui (2026-11-23): the state was 5.7 KB, a workspace 1.2 KB of it,
 *  a listed branch 115 bytes. A domain lists 100 branches in the state (shared/listed.ts
 *  PAGE) and its checked-out ones, so 50 workspaces and 500 branches come to about
 *  60 + 17 KB: under 100 KB, milliseconds on the session. The state nears STATE_ANSWER_BYTES
 *  only by what domains write into it (issues waiting, of up to 64 KiB each, refusals); a
 *  line that size holds the answers behind it for as long as 16 MiB takes over ssh (not
 *  measured), and the callers' own times (15 s, 70 s) are far past that. Nothing is built
 *  for it. */
export const heldAsker = (open: () => Duplex, ended = () => {}, most = STATE_ANSWER_BYTES) => {
  type Waiting = {
    op: Stated;
    asked: Record<string, unknown>;
    timer: NodeJS.Timeout;
    resolve: (answer: unknown) => void;
    reject: (error: Error) => void;
  };
  const waiting = new Map<number, Waiting>();
  let stream: Duplex | null = null;
  let n = 0;
  let largest = 0;
  const end = (held: Duplex, why: Error) => {
    if (stream !== held) return;
    stream = null;
    held.destroy();
    for (const question of waiting.values()) {
      clearTimeout(question.timer);
      question.reject(why);
    }
    waiting.clear();
    ended();
  };
  const start = () => {
    const held = open();
    const read = lineReader(most, "the root's state service");
    held.on("data", (chunk: Buffer) => {
      const lines = read(chunk);
      if (lines instanceof Error) return end(held, lines);
      for (const line of lines) {
        largest = Math.max(largest, Buffer.byteLength(line));
        let answer: { n?: unknown; reply?: unknown } = {};
        try {
          answer = Object(JSON.parse(line));
        } catch {
          /* answers nothing: said below */
        }
        const question = typeof answer.n === "number" ? waiting.get(answer.n) : undefined;
        if (!question)
          return end(
            held,
            new Error(
              "the root's state service sent a line that answers no question of this Mac's (n)",
            ),
          );
        waiting.delete(answer.n as number);
        clearTimeout(question.timer);
        try {
          question.resolve(statedReply(`stated.${question.op}`, answer.reply, question.asked));
        } catch (error) {
          question.reject(error as Error);
        }
      }
    });
    held.on("error", (error) => end(held, error));
    // Its end, not only its close: a dial is a program (ssh, socat) whose output ends when the
    // service's side does, and a stream left open for writing is never closed. (A question
    // held while the service was started again waited out its whole time, 70 s, with nothing
    // said on the dashboard's clicks or `desolate events` meanwhile: T2 09-ui, 2026-11-23.)
    for (const event of ["end", "close"])
      held.on(event, () => end(held, new Error("the root's state service is not there")));
    return held;
  };
  return {
    ask: <O extends Stated>(
      op: O,
      asked: Record<string, unknown> = {},
      timeoutMs = 15_000,
    ): Promise<Answer<`stated.${O}`>> =>
      new Promise((resolve, reject) => {
        const held = (stream ??= start());
        const timer = setTimeout(
          () =>
            end(
              held,
              new Error(`the root's state service did not answer '${op}' in ${timeoutMs / 1000} s`),
            ),
          timeoutMs,
        );
        waiting.set(++n, {
          op,
          asked,
          timer,
          resolve: resolve as (answer: unknown) => void,
          reject,
        });
        held.write(`${JSON.stringify({ n, op, args: asked })}\n`);
      }),
    /** The longest line the service has sent, in bytes: for doctor, to say how near
     *  STATE_ANSWER_BYTES the state is. */
    largest: () => largest,
  };
};

declare namespace heldAsker {
  type State = '{"tag":"0123456789abcdef","state":{"lookAsked":2,"bounds":{"slug":40}}}';
  /** answers in another order than the questions: each question gets its own, as its table
   *  takes it (what the Mac does not read is dropped), on one stream */
  export type ByNumber = Expect<
    Invoke<
      typeof askedOver,
      [
        asker: typeof heldAsker,
        rounds: [[["state", { since: "" }], ["nudge", {}]]],
        streams: [
          {
            replies: [
              [],
              [
                '{"n":2,"reply":{"ok":true,"result":null}}\n',
                `{"n":1,"reply":{"ok":true,"result":${State}}}\n`,
              ],
            ];
          },
        ],
      ]
    >,
    "=",
    {
      answers: [{ tag: "0123456789abcdef"; state: { lookAsked: 2 } }, undefined];
      opened: 1;
      ended: 0;
    }
  >;
  /** an answer not in its form refuses its own question, in words that name the question and
   *  the field, never what it held; the stream stays (the control: the next question is
   *  answered on it) */
  export type NotInForm = Expect<
    Invoke<
      typeof askedOver,
      [
        asker: typeof heldAsker,
        rounds: [[["state", { since: "" }]], [["nudge", {}]]],
        streams: [
          {
            replies: [
              ['{"n":1,"reply":{"ok":true,"result":{"tag":"\\u001b[2J","state":{}}}}\n'],
              ['{"n":2,"reply":{"ok":true,"result":null}}\n'],
            ];
          },
        ],
      ]
    >,
    "=",
    {
      answers: [
        "the root's answer to 'stated.state' is not in the form this Mac takes (tag)",
        undefined,
      ];
      opened: 1;
      ended: 0;
    }
  >;
  /** a line that answers no question waiting, one that is not JSON, and the stream's end:
   *  each refuses every question waiting at once, and the next question dials again and is
   *  answered (the control) */
  export type Ends = Expect<
    Invoke<
      typeof askedOver,
      [
        asker: typeof heldAsker,
        rounds: [
          [["requests", {}], ["nudge", {}]],
          [["nudge", {}]],
          [["nudge", {}]],
          [["nudge", {}]],
        ],
        streams: [
          { replies: [[], ['{"n":9,"reply":{"ok":true,"result":null}}\n']] },
          { replies: [["not json\n"]] },
          { replies: [[]]; endAfter: 1 },
          { replies: [['{"n":5,"reply":{"ok":true,"result":null}}\n']] },
        ],
      ]
    >,
    "=",
    {
      answers: [
        "the root's state service sent a line that answers no question of this Mac's (n)",
        "the root's state service sent a line that answers no question of this Mac's (n)",
        "the root's state service sent a line that answers no question of this Mac's (n)",
        "the root's state service is not there",
        undefined,
      ];
      opened: 4;
      ended: 3;
    }
  >;
  /** a line past the bound, and a question not answered in its time, end the stream */
  export type Bounds = Expect<
    Invoke<
      typeof askedOver,
      [
        asker: typeof heldAsker,
        rounds: [[["nudge", {}]], [["nudge", {}]]],
        streams: [
          { replies: [[Invoke<typeof repeated, [text: "x", count: 65]>]] },
          { replies: [[]] },
        ],
        most: 64,
      ]
    >,
    "=",
    {
      answers: [
        "the root's state service sent a line of more than 64 bytes",
        "the root's state service did not answer 'nudge' in 0.3 s",
      ];
      opened: 2;
      ended: 2;
    }
  >;
}

/** A question asked again and again (the dashboard's requests, the pusher's log), as the log
 *  says its failures: the first of a kind with how long it had waited; the same again only
 *  counted, the count said once when another failure or an answer ends the run; and the
 *  first answer after failures, once, with how long they lasted. A question not answered ends
 *  the stream every other question waits on (heldAsker), so a failure's words may name another
 *  question than `what`. (Said each time, in words that named no question, one failure was
 *  half the daemon's log, 419 of 832 lines, and the log could not tell an outage of a second
 *  from one of an hour.) */
export const failuresSaid = (log: (line: string) => void, what: string) => {
  let kind = "";
  let again = 0;
  let failures = 0;
  let since = 0;
  const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const runEnds = () => {
    if (again > 0) log(`${what}: the same again ${again} more time${again === 1 ? "" : "s"}`);
    again = 0;
  };
  return {
    failed: (why: string, waitedMs: number, now = Date.now()) => {
      if (failures++ === 0) since = now - waitedMs;
      if (why === kind) return void again++;
      runEnds();
      kind = why;
      log(`${what}: ${why} (after ${s(waitedMs)})`);
    },
    answered: (now = Date.now()) => {
      if (failures === 0) return;
      runEnds();
      log(
        `${what}: answered again, ${s(now - since)} after the first of ${failures} failure${failures === 1 ? "" : "s"}`,
      );
      kind = "";
      failures = 0;
    },
  };
};

declare namespace failuresSaid {
  /** a run of one failure is said once, its count when it ends, and the answer after it
   *  once, with how long it lasted */
  export type Run = Expect<
    Invoke<
      typeof saidOf,
      [
        said: typeof failuresSaid,
        events: [
          [
            at: 15000,
            why: "the root's state service did not answer 'facts' in 15 s",
            waitedMs: 3000,
          ],
          [
            at: 30000,
            why: "the root's state service did not answer 'facts' in 15 s",
            waitedMs: 14500,
          ],
          [
            at: 45000,
            why: "the root's state service did not answer 'facts' in 15 s",
            waitedMs: 14500,
          ],
          [at: 47000],
          [at: 90000],
        ],
      ]
    >,
    "=",
    [
      "dashboard requests: the root's state service did not answer 'facts' in 15 s (after 3.0 s)",
      "dashboard requests: the same again 2 more times",
      "dashboard requests: answered again, 35.0 s after the first of 3 failures",
    ]
  >;
  /** another failure ends the run of the first, and is said itself (the control: a failure
   *  that came once is said, not held back) */
  export type Another = Expect<
    Invoke<
      typeof saidOf,
      [
        said: typeof failuresSaid,
        events: [
          [at: 1000, why: "the root's state service is not there", waitedMs: 1000],
          [at: 1500, why: "the root's state service is not there", waitedMs: 0],
          [
            at: 5000,
            why: "the root's state service did not answer 'nudge' in 15 s",
            waitedMs: 3500,
          ],
          [at: 6000],
        ],
      ]
    >,
    "=",
    [
      "dashboard requests: the root's state service is not there (after 1.0 s)",
      "dashboard requests: the same again 1 more time",
      "dashboard requests: the root's state service did not answer 'nudge' in 15 s (after 3.5 s)",
      "dashboard requests: answered again, 6.0 s after the first of 3 failures",
    ]
  >;
}

/** Which of the dashboard's requests the root handed over to run now, and the ids to remember
 *  for the next answer: this answer's. The root hands an action over in every answer until
 *  the host reports on it (root/stated.ts, queued), and never again once it has: it does not
 *  go back to "queued", and a new action has a new id. So an id is remembered only while the
 *  root still lists it, and what is remembered is bounded by one answer (REQUESTS_BYTES
 *  there). (Remembered for the daemon's life, each was a string kept for ever.) */
export const toRun = <A extends { id: string }>(
  taken: ReadonlySet<string>,
  listed: readonly A[],
) => {
  const now = new Set<string>();
  const run: A[] = [];
  for (const action of listed) {
    if (!taken.has(action.id) && !now.has(action.id)) run.push(action);
    now.add(action.id);
  }
  return { run, taken: now };
};

declare namespace toRun {
  /** each id once: one the last answer listed is not run again, nor one listed twice; and
   *  what is remembered is this answer's ids, so one the root no longer lists is forgotten */
  export type Once = Table<
    typeof toRun,
    [
      [
        args: [
          taken: Invoke<typeof setOf, [items: []]>,
          listed: [{ id: "a" }, { id: "b" }, { id: "a" }],
        ],
        expected: {
          run: [{ id: "a" }, { id: "b" }];
          taken: Invoke<typeof setOf, [items: ["a", "b"]]>;
        },
      ],
      [
        args: [
          taken: Invoke<typeof setOf, [items: ["a", "b"]]>,
          listed: [{ id: "b" }, { id: "c" }],
        ],
        expected: { run: [{ id: "c" }]; taken: Invoke<typeof setOf, [items: ["b", "c"]]> },
      ],
      [
        args: [taken: Invoke<typeof setOf, [items: ["b", "c"]]>, listed: []],
        expected: { run: []; taken: Invoke<typeof setOf, [items: []]> },
      ],
    ]
  >;
}

/** A workspace whose watch ended, and whether its VM still runs (daemon.ts, missed). One that
 *  no longer runs (shut down inside, crashed, or stopped) has its proxy on the root stopped,
 *  as `desolate stop` does, once: `proxy` is then null until the workspace is registered
 *  again. One whose VM runs (its daemon went away, a watch broke) keeps its proxy. (Nothing
 *  else stopped it: a proxy of 91 MB in the root VM outlived its workspace by five days.) */
export const proxyGone = (
  entry: { vm: string; proxy: string | null },
  running: boolean,
  stop: (vm: string, proxy: string) => void,
) => {
  if (running || entry.proxy === null) return;
  const proxy = entry.proxy;
  entry.proxy = null;
  stop(entry.vm, proxy);
};

declare namespace proxyGone {
  /** its VM gone: the proxy is stopped once, however many times its watch is missed after;
   *  its VM running (the control): never */
  export type Once = Table<
    typeof proxyStops,
    [
      [
        args: [gone: typeof proxyGone, running: [false, false, false]],
        expected: ["dsl-a-1 a.sock"],
      ],
      [args: [gone: typeof proxyGone, running: [true, true]], expected: []],
      [args: [gone: typeof proxyGone, running: [true, false, false]], expected: ["dsl-a-1 a.sock"]],
    ]
  >;
}

/** The pusher's log in the root VM: its output, which root/start.sh keeps there. */
const PUSHER_LOG = "/var/lib/desolate-root/pusher.log";
/** The longest line of the pusher's log that is read: a push's line is a few hundred bytes. A
 *  longer one is skipped to its end, once said (one once stopped every later event). */
const PUSHER_LINE_BYTES = 1024 * 1024;

/** Set by the daemon once it runs. `mark`: where the pusher's log ends now, read from the root
 *  as root, which the approval page marks before it signs (approve-web.ts, Backend.pusherMark).
 *  `listened`: told when a listener comes or goes (listen), so the log is followed while any
 *  listens. */
const pusherLog = {
  mark: async (): Promise<LogMark | null> => null,
  listened: () => {},
};

/** What the root's end of the pusher's log runs, as root, with node (pusherFollower), given the
 *  log, its rotated name and the longest line. Told where to start, `{"gen", "inode", "from"}`
 *  (a `from` of -1: where the log ends now, said as `{"gen", "inode", "end"}`), it says each
 *  whole line as it is written, `{"line", "gen", "inode", "end"}`: `end` is where the line ends
 *  in the file of that inode, the `gen`th the log has begun since it was told where to start.
 *  Asked for a mark, `{"mark": k}`, it reads what is there first, then says where it stands,
 *  `{"mark": k, "gen", "offset"}`: every line said after that is after it, by `gen` and then
 *  offset. Woken by its folder's changes (inotify, on the root's own disk), never by a clock;
 *  it ends when the Mac's end does. A log renamed aside (the root's log writer renames it to
 *  `.1` and begins another) is read to its end there first, a line it cut joined to the rest
 *  of it in the new file, then the new one from its start: no word lost or said twice. Each
 *  file is read through the descriptor it was looked at by (opened): opened by its name again,
 *  a rotation in between had the next file read at this one's offset, or none found. A log
 *  cut shorter, or one gone from both names and made again: the next `gen`, from its start (a
 *  log not there when it starts: from the start of the first one made). A line past the
 *  longest is skipped to its end, said once (`skipped`). */
export const PUSHER_WATCH = `const fs = require("fs"), path = require("path");
const [, file, rotated, most] = process.argv;
let gen = 0, inode = "", offset = 0, carry = Buffer.alloc(0), skipping = false;
const say = (said) => process.stdout.write(JSON.stringify(said) + "\\n");
const opened = (name) => { try { const fd = fs.openSync(name, "r"); return { fd, ...fs.fstatSync(fd) }; } catch { return null; } };
const shut = (opened) => opened && fs.closeSync(opened.fd);
const take = (bytes) => {
  let start = 0;
  for (let nl = bytes.indexOf(10); nl >= 0; start = nl + 1, nl = bytes.indexOf(10, start)) {
    const line = Buffer.concat([carry, bytes.subarray(start, nl)]);
    carry = Buffer.alloc(0);
    if (skipping) skipping = false;
    else if (line.length > Number(most)) say({ skipped: true });
    else say({ line: line.toString("utf8"), gen, inode, end: offset + nl + 1 });
  }
  if (!skipping) carry = Buffer.concat([carry, bytes.subarray(start)]);
  if (carry.length > Number(most)) { carry = Buffer.alloc(0); skipping = true; say({ skipped: true }); }
  offset += bytes.length;
};
const drain = ({ fd, size }) => {
  while (offset < size) {
    const bytes = Buffer.alloc(Math.min(size - offset, 1048576));
    const got = fs.readSync(fd, bytes, 0, bytes.length, offset);
    if (got === 0) break;
    take(bytes.subarray(0, got));
  }
};
const follow = () => {
  const now = opened(file);
  try {
    if (!inode) {
      if (!now) return void (inode = "-");
      return say({ gen, inode: (inode = String(now.ino)), end: (offset = now.size) });
    }
    if (!now || String(now.ino) !== inode) {
      const old = opened(rotated);
      if (old && String(old.ino) === inode && old.size > offset) drain(old);
      shut(old);
      if (!now) return;
      [gen, inode, offset] = [gen + 1, String(now.ino), 0];
    }
    if (now.size < offset) [gen, offset, carry, skipping] = [gen + 1, 0, Buffer.alloc(0), false];
    if (now.size > offset) drain(now);
  } finally { shut(now); }
};
fs.watch(path.dirname(file), (_, name) => (!name || name === path.basename(file) || name === path.basename(rotated)) && follow());
let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rest += chunk;
  for (let end = rest.indexOf("\\n"); end >= 0; end = rest.indexOf("\\n")) {
    const asked = JSON.parse(rest.slice(0, end));
    rest = rest.slice(end + 1);
    if ("mark" in asked) { follow(); say({ mark: asked.mark, gen, offset }); continue; }
    [gen, inode, offset, carry, skipping] = [asked.gen, asked.from < 0 ? "" : asked.inode, Math.max(asked.from, 0), Buffer.alloc(0), false];
    follow();
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
`;

declare namespace PUSHER_WATCH {
  /** run on a log here: where it ends at once; each whole line once, in order, with its file,
   *  its generation and where it ends; the log rotated while none runs, and the next told where
   *  the last left off (as the daemon opens a session again): a line cut by a rotation joined
   *  whole; a line written and the log rotated again before it was read, read from `.1` (the
   *  control: without `.1` to read, the cut part and that line are lost); and it ends with its
   *  input */
  export type Rotations = Expect<
    Invoke<typeof pusherLogRotated, [program: typeof PUSHER_WATCH]>,
    "=",
    {
      lines: [
        { gen: 0; inode: "A"; end: 4 },
        { line: "one"; gen: 0; inode: "A"; end: 8 },
        { line: "two"; gen: 1; inode: "B"; end: 2 },
        { line: "three"; gen: 1; inode: "B"; end: 8 },
        { line: "four"; gen: 2; inode: "C"; end: 5 },
      ];
      withoutRotated: ["one", "o", "four"];
      ended: 0;
    }
  >;
  /** the log rotated while the program reads `.1`, after it looked at the log and before it
   *  read it: the file it looked at is read to its end, then the next from its start (opened
   *  again by its name, the next file was read at the last one's offset: "old" lost, and
   *  "nextnext" said) */
  export type RotatedReading = Expect<
    Invoke<typeof pusherLogRotatedReading, [program: typeof PUSHER_WATCH, lines: 20000]>,
    "=",
    {
      read: 20000;
      then: [{ line: "old"; gen: 1; end: 4 }, { line: "next"; gen: 2; end: 5 }];
    }
  >;
  /** a log not there when it starts: a mark is still said, and the log made after it is read
   *  from its start, after the mark; a log cut shorter: the next generation, from its start */
  export type GoneAndCut = Expect<
    Invoke<typeof pusherLogCut, [program: typeof PUSHER_WATCH]>,
    "=",
    {
      mark: { mark: 1; gen: 0; offset: 0 };
      lines: [{ line: "a"; gen: 1; end: 2 }, { line: "b"; gen: 2; end: 2 }];
    }
  >;
  /** a line past the longest is skipped to its end, said once; the next is read */
  export type OverLong = Expect<
    Invoke<typeof pusherLogLong, [program: typeof PUSHER_WATCH, most: 8]>,
    "=",
    [{ skipped: true }, { line: "next"; end: 22 }]
  >;
}

/** How long the pusher's log is followed after the last listener went: far longer than the
 *  moment between two of a page's asks (each ends its listener), short enough that a `desolate
 *  events` started later hears little from before it started. */
const PUSHER_KEPT_MS = 60_000;

/** The pusher's word on each push (pusherEvent), from its log, a log only root writes, of what
 *  the forge answered: followed on one session held as root in the root VM (PUSHER_WATCH,
 *  made by `open`) while anything listens (`want`) and for `keptMs` after, its place then
 *  forgotten. Each word says where its line ends (LogEnd), and a mark (`mark`: asked of the
 *  same session before the approval page signs) where the log stands (LogMark), each named by
 *  this follower's `watcher` and the log's generation, which bind a word to an approval
 *  (approve-web.ts, endedBy): never the root's clock, nor an inode, which orders nothing. A
 *  session opened again after one failed starts where the last left off, generation and all,
 *  under the same watcher; once the place is forgotten, the next watcher (counted) starts where
 *  the log then ends, after every mark of the last: what was written between is not heard (the
 *  card says it heard no word). No session: no mark.
 *  (It was a command as root every 2 s while anyone listened: an ssh on the Mac and seven
 *  processes in the root VM each time.) */
export const pusherFollower = (
  open: () => Duplex & { said?: () => string },
  publish: (event: Event & { log: LogEnd }) => void,
  log: (line: string) => void,
  keptMs = PUSHER_KEPT_MS,
) => {
  let watcher = 1;
  let where: { gen: number; inode: string; offset: number } | null = null;
  let held: ReturnType<typeof holdWatch> | null = null;
  let leaving: NodeJS.Timeout | null = null;
  let openedAt = 0;
  let opened: ReturnType<typeof open> | null = null;
  let marks = 0;
  const marking = new Map<number, (mark: LogMark | null) => void>();
  const unmarked = () => {
    for (const answer of marking.values()) answer(null);
    marking.clear();
  };
  const said = failuresSaid(log, "the pusher's log");
  const whole = (value: unknown): value is number => Number.isSafeInteger(value);
  const follow = () =>
    holdWatch({
      who: "the root's end of the pusher's log",
      // A line, as JSON, which may write a byte as six.
      most: 6 * PUSHER_LINE_BYTES + 1024,
      open: () => ((openedAt = Date.now()), (opened = open())),
      first: () =>
        `${JSON.stringify({ gen: where?.gen ?? 0, inode: where?.inode ?? "", from: where?.offset ?? -1 })}\n`,
      line: async (reply) => {
        said.answered();
        const { mark, gen, inode, end, line } = reply;
        if (whole(mark)) {
          if (whole(gen) && whole(reply.offset))
            marking.get(mark)?.({ watcher, gen, offset: reply.offset });
          return void marking.delete(mark);
        }
        if (reply.skipped === true)
          return log(
            `the pusher's log has a line longer than ${formatBytes(PUSHER_LINE_BYTES)}: skipped to its end (if it was a push's, \`desolate events\` does not have it)`,
          );
        if (!whole(gen) || typeof inode !== "string" || !/^\d+$/.test(inode) || !whole(end)) return;
        where = { gen, inode, offset: end };
        const e = typeof line === "string" ? pusherEvent(line) : null;
        if (e) publish({ ...e, log: { watcher, gen, end } });
      },
      // Said in the daemon's log, with what the program said of itself (its stderr): a session
      // that cannot start, or ends, is never silent. (One that took a log made after it started
      // to begin at its end lost the first push's word, and said nothing.)
      missed: (error) => {
        unmarked();
        const words = opened?.said?.().trim();
        said.failed(
          `${error instanceof Error ? error.message : String(error)}${words ? ` (it said: ${printable(words, 300)})` : ""}`,
          Date.now() - openedAt,
        );
      },
      delay: (previous, livedMs) => reopenAfter(previous, livedMs, Infinity),
    });
  return {
    want: (yes: boolean) => {
      if (yes) {
        if (leaving) clearTimeout(leaving);
        leaving = null;
        held ??= follow();
      } else if (!leaving && (held || where))
        leaving = setTimeout(() => {
          leaving = null;
          held?.close();
          held = null;
          where = null;
          watcher += 1;
          unmarked();
        }, keptMs);
    },
    mark: () =>
      new Promise<LogMark | null>((resolve) => {
        if (!held) return resolve(null);
        marking.set(++marks, resolve);
        held.write(`${JSON.stringify({ mark: marks })}\n`);
      }),
  };
};

declare namespace pusherFollower {
  /** one session for as long as anything listens, however often the log changes, each word
   *  with where its line ends; closed once nobody has listened for its time, and the place
   *  forgotten (the next session starts at the log's end, the next watcher) */
  export type OneSession = Expect<
    Invoke<
      typeof pusherSessions,
      [
        follower: typeof pusherFollower,
        appends: [
          'EVENT {"type":"pushed","repo":"acme/widgets","branch":"issue/12","commit":"0123456789abcdef0123456789abcdef01234567","onto":null,"at":"2026-11-16T10:00:00.000Z"}\n',
          "a line of the pusher's own\n",
        ],
        wants: [true, false, true],
        pauseMs: 300,
      ]
    >,
    "=",
    {
      opened: 2;
      closed: 1;
      asked: ['{"gen":0,"inode":"","from":-1}', '{"gen":0,"inode":"","from":-1}'];
      heard: [{ type: "pushed"; log: { watcher: 1; gen: 0; end: 262 } }];
      watchers: 2;
    }
  >;
  /** nobody listening for less than its time (a page between two asks): the same session (the
   *  control: the time is what closes it) */
  export type Between = Expect<
    Invoke<
      typeof pusherSessions,
      [follower: typeof pusherFollower, appends: [], wants: [true, false, true], pauseMs: 20]
    >,
    "matches",
    { opened: 1; closed: 0 }
  >;
  /** a session that ends says so in the daemon's log, with what its program said, once for
   *  each kind however often it is opened again */
  export type Dies = Expect<
    Invoke<typeof pusherDies, [follower: typeof pusherFollower]>,
    "=",
    ["the pusher's log: its watch closed (it said: node: not found) (after …)"]
  >;
  /** with the real program and the approval page's rule (endedBy): a word written before a
   *  rotation and read late from `.1`, after a mark taken in the new file, ends nothing (the
   *  control: it ends one marked before it); a word after the mark in the same file ends it,
   *  and so does one in a file begun after the mark, and one under the next watcher (the
   *  place forgotten between mark and word); one under the last watcher ends nothing that the
   *  next one marked (the control: the order is not by generation and offset alone) */
  export type Ends = Expect<
    Invoke<
      typeof endedAcross,
      [follower: typeof pusherFollower, program: typeof PUSHER_WATCH, ended: typeof endedBy]
    >,
    "=",
    {
      lateFromRotated: [];
      lateFromRotatedMarkedBefore: [0];
      afterMark: [0];
      acrossRotation: [0];
      acrossWatchers: [0];
      lastWatcherMarkedSince: [];
    }
  >;
}

const serving = async () => {
  const b = backend();
  // The connections for channels a daemon before this one left (one that did not stop, but
  // ended), ended first, before this one dials anything or answers: so a daemon that answers
  // has, and what it makes from then on is its own (T1 daemon-single made a connection the
  // moment this one answered, and a busy Mac saw it ended by this, a moment late).
  b.release?.();
  const entries = new Map<string, Entry>();
  /** A host listener per forwarded port. */
  const forwards = new Map<number, Server>();
  /** The same ports on ::1: browsers resolve *.localhost to it as well, and on a Mac other
   *  people use, another user's program there would get a workspace's requests (audit). */
  const forwards6 = new Map<number, Server>();
  /** Ports a workspace listens on that a program on the host already holds: they cannot be
   *  published. Tried again now and then, in case the program has gone. */
  const hostHeld = new Map<number, number>();
  /** What holds such a port, as this user's lsof sees it: said to the person, who otherwise
   *  had to guess (dogfooding: 3000 was another macOS user's, which lsof cannot show). */
  const heldBy = new Map<number, string>();
  // Asked in the background (held-ports.ts): what holds it is "a program on this Mac" until
  // lsof has said.
  const holderOf = (port: number) => {
    if (!heldBy.has(port)) {
      heldBy.set(port, "a program on this Mac");
      void portHolder(port).then(({ by }) => {
        if (heldBy.has(port)) heldBy.set(port, by);
      });
    }
    return heldBy.get(port)!;
  };
  /** For a port spoken without a name: the one workspace it reaches. */
  const rawOwner = new Map<number, string>();
  // Ports whose protocol carries no name: the known ones and the person's (forward.ts).
  const knownRaw = rawPortsOf();
  /** Clients that have said nothing yet, on every forwarded port and the pages' (heard). */
  const silent = new Set<Socket>();
  // Read once, at the start: a value the setting does not take stops the daemon here, saying
  // so in its log, not at the first workspace.
  const linkMost = valueOf(LINK_CONNECTIONS);
  // A line that cannot be written (the disk full, no file descriptor left) is lost, not the
  // daemon: it is called from inside the handlers of every workspace's connections.
  const log = (line: string) => {
    try {
      fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // nothing to say it to
    }
  };

  const boxes = boxChannels();
  boxes.release();
  /** A connection to a workspace on a box. Its first line names it, by this Mac's own record, and
   *  what to reach; the box's daemon carries the rest (reachOf). */
  const toBox = (entry: Entry, target: number | string) => {
    const { domain, workspace, far } = entry;
    const to = target === WSD_SOCKET ? "watch" : target === EDITOR.gate ? "editor" : target;
    const stream = boxes.dial(entry.box, BOX_DAEMON);
    stream.write(`${JSON.stringify({ op: "reach", domain, workspace, to })}\n`);
    far.add(stream);
    stream.once("close", () => far.delete(stream));
    return stream;
  };

  // A connection into a VM that cannot be started (no descriptor left on this Mac: spawn
  // then gives no pipes, and reading them throws) is one that closes, never a throw out of a
  // socket's handler, which would end the daemon and every workspace's link with it.
  const dial = (vm: string, target: number | string): Duplex => {
    try {
      // Only a workspace this daemon carries: what a dial makes for one that has gone would
      // be nobody's to let go.
      const entry = entries.get(vm);
      if (vm !== ROOT_VM && !entry) throw new Error("it is not a workspace carried here");
      return entry?.box ? toBox(entry, target) : b.dial(vm, target);
    } catch (error) {
      log(`could not reach ${vm}: ${error instanceof Error ? error.message : String(error)}`);
      return new PassThrough().destroy();
    }
  };

  // Every pipe into or out of a workspace's VM goes through this, counted (carrying).
  const counting = carrying(linkMost, log);
  const { take, carry, turnAway } = counting;

  const redirectHttp = (client: Socket, to: string) =>
    client.end(
      httpAnswer("307 Temporary Redirect", `desolate: served at ${to}\n`, `Location: ${to}\r\n`),
    );

  const onInbound = async (port: number, client: Socket) => {
    client.on("error", () => client.destroy());
    // Routed by the name in the first bytes, and only by it. On a port not known to speak a
    // protocol with no name, a client that has said nothing yet (a browser's preconnected
    // socket, `nc -z`) is waited for (SILENT_MS), and closed if it stays silent: it is
    // never piped anywhere before it names a workspace. (It once was: first taken for a
    // nameless protocol, then, briefly, sent to the one workspace listening on the port,
    // where the browser's request, sent on that socket later, arrived whatever its Host,
    // with the cookies of the workspace it named: found by the audit of 2026-11-16.)
    const raw = knownRaw.has(port);
    const sniffedHead = await heard(silent, client, raw ? SERVER_FIRST_MS : SILENT_MS);
    const { head } = sniffedHead;
    // Where it goes is decided by inboundRoute, from what it said and nothing else.
    const owner = rawOwner.get(port);
    const route = inboundRoute(
      port,
      sniffedHead,
      raw,
      [...entries.values()],
      owner ? entries.get(owner) : undefined,
    );
    if (route.to === "close") return void client.destroy();
    if (route.to === "redirect") return redirectHttp(client, route.location);
    if (route.to === "refuse") return void client.end(httpAnswer(route.status, route.text));
    if (route.to === "pipe") {
      // Past its bound, a request is told why, anything else closed.
      const http = sniffedHead.sniffed.kind === "http" && sniffedHead.sniffed.name !== null;
      return carry(route.entry, "in", client, () => dial(route.entry.vm, port), head, http);
    }
    const entry = route.entry;
    // A client that already went gets no connection to the owner (final review: each one
    // held the owner's server until it hung up).
    if (client.destroyed) return;
    // Counted as any other: past its workspace's bound, closed (it named nothing to answer).
    if (take(entry, "in", client) !== null) return void client.destroy();
    // Silent so far, on a raw port: a server that speaks first gets its client, and its
    // greeting goes out now; but what the client says first is read before any of it goes on.
    // If it is HTTP or TLS (a browser's preconnected socket, used later for a request naming
    // another workspace, with its cookies: third review), both ends are closed.
    const upstream = dial(entry.vm, port);
    const close = () => (client.destroy(), upstream.destroy());
    upstream.on("error", close);
    upstream.on("close", close);
    // And the greeting is looked at before it goes: one that starts like an HTTP response
    // would be read as the answer to the request a browser later sends on its preconnected
    // socket, a page at another workspace's origin (final review; shared/sniff.ts,
    // greetingIs). Nothing of it goes on until it can no longer become one. No database's
    // greeting starts so.
    let greeting = Buffer.alloc(0);
    const onGreeting = (chunk: Buffer) => {
      greeting = Buffer.concat([greeting, chunk]);
      const goes = greetingGoes(greeting);
      if (goes === "close") return close();
      if (goes === "hold") return;
      upstream.off("data", onGreeting);
      client.write(greeting);
      upstream.pipe(client);
    };
    upstream.on("data", onGreeting);
    client.resume();
    // Among the silent, as every client is until it speaks: else each silent one held a
    // channel into the VM for ten minutes, past SILENT_MOST.
    const first = await heard(silent, client, 600_000);
    if (client.destroyed) return void upstream.destroy();
    if (spokeAsBrowser(first)) return close();
    client.on("error", close);
    client.on("close", close);
    // The client spoke, and not as a browser: a short greeting held back goes now.
    if (upstream.listeners("data").includes(onGreeting)) {
      upstream.off("data", onGreeting);
      if (greeting.length > 0) client.write(greeting);
      upstream.pipe(client);
    }
    if (first.head.length > 0) upstream.write(first.head);
    client.pipe(upstream);
    client.resume();
  };

  // Every workspace's editor, on one host port, by the editor's own hostname and no other.
  // What it reaches is the gate in that workspace's VM (workspace/editor-gate.ts), never
  // the editor's server itself.
  let editorError = "";
  // The approval page (approve-web.ts): served here, by the host, never by a VM.
  const approvals = createHttpServer(guarded(log, approvePage(approvalBackend(), log)));
  // The git terminal (git-web.ts): a shell in the git VM, and what the git VM hands over.
  const gitReady = new Set<string>();
  const gitTerminals = createHttpServer(
    guarded(
      log,
      gitPage(
        (argv) => b.spawn(GIT_VM, argv),
        log,
        async (repo, at) => {
          // A shell asked for from a link (the dashboard's "Open in git"): the VM and the clone
          // are made on the way, as `desolate git <repo>` would.
          if (!gitReady.has("")) {
            await ensureGitVm();
            gitReady.add("");
          }
          // (Again for a domain's branch: the clone gets a remote for a domain made since.)
          if (repo && (!gitReady.has(repo) || at)) {
            await ensureGitClone(parseRepo(repo)!);
            gitReady.add(repo);
          }
          // From a review: on the domain's branch, as its workspace has it (git-vm.ts).
          return repo && at ? checkoutOffered(parseRepo(repo)!, at.domain, at.branch) : "";
        },
      ),
    ),
  );
  watchGitOut(log, (fields) =>
    events.publish(events.host(fields.domain ? "git-delivery-handed" : "git-push-handed", fields)),
  );
  // Every connection to the three pages (approvals, the git terminal, the dashboard), so that
  // a bootstrap that makes their tokens new ends what a browser holds open (`signed-out`):
  // its event streams and the git terminal's, which were let in by the old ones.
  const pageClients = new Set<Socket>();
  const page = (client: Socket) => {
    pageClients.add(client);
    client.once("close", () => pageClients.delete(client));
  };
  const onPagesClient = (client: Socket) => {
    client.on("error", () => client.destroy());
    // Waited for as on any other port: no protocol here is one whose server speaks first, so
    // a browser's preconnected socket is held until it says which page it wants (it was
    // closed after 400 ms, and the page it was opened for then failed to load).
    void heard(silent, client, SILENT_MS).then(({ sniffed, head }) => {
      const route = pagesRoute(sniffed, entries.values());
      if (route.to === "git" || route.to === "approvals" || route.to === "dashboard") page(client);
      if (route.to === "git") {
        client.setTimeout(30 * 60_000, () => client.destroy());
        client.unshift(head);
        gitTerminals.emit("connection", client);
        client.resume();
        return;
      }
      if (route.to === "approvals") {
        // (Emitted, not listened: node's own slow-client timeouts are not set up, so this is.)
        client.setTimeout(120_000, () => client.destroy());
        client.unshift(head);
        approvals.emit("connection", client);
        client.resume();
        return;
      }
      if (route.to === "dashboard") return pipe(client, toStateService(), head);
      if (route.to === "refuse") return void client.end(httpAnswer(route.status, route.text));
      if (route.to === "close") return void client.destroy();
      carry(route.entry, "in", client, () => dial(route.entry.vm, EDITOR.gate), head, true);
    });
  };
  // On 127.0.0.1 and on ::1, or not at all: browsers try ::1 first for *.localhost (measured
  // on the M1, Chrome), so a program of another user's on [::1]:<port> would be sent the
  // dashboard's and the approval page's addresses, their tokens in them, and could approve a
  // push (audit of the audit's fixes, 2026-11-16). If ::1 is someone else's, nothing is
  // served, and doctor says so: every address this stack prints would open that program.
  const editors = createServer(onPagesClient);
  const editors6 = createServer(onPagesClient);
  editors.on("error", (error: NodeJS.ErrnoException) => {
    editorError =
      error.code === "EADDRINUSE"
        ? `a program on this machine holds port ${editorHostPort()}`
        : error.message;
    log(`editors on port ${editorHostPort()}: ${error.message}`);
    // As for [::1] below: a tab open on these pages, reloaded or polling while that program
    // holds the port, sends it its cookie, and that program is then the page's own origin,
    // which can read its key (audit, 2026-11-20).
    if (error.code === "EADDRINUSE") retire();
  });
  editors6.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") return; // no IPv6 here: nothing to look at there
    editorError =
      error.code === "EADDRINUSE"
        ? `a program on this machine holds [::1]:${editorHostPort()}, where browsers look first`
        : `[::1]: ${error.message}`;
    log(`editors on [::1]:${editorHostPort()}: ${error.message}`);
    editors.close();
    // A tab already open on these pages, reloaded, sends its cookie there, and that program is
    // then the page's own origin, which can read its key: the tokens are retired (retired.ts
    // says how each is made again).
    if (error.code === "EADDRINUSE") retire();
  });
  editors.on("listening", () =>
    editors6.listen({ port: editorHostPort(), host: "::1", exclusive: true, ipv6Only: true }),
  );
  editors.listen({ port: editorHostPort(), host: "127.0.0.1", exclusive: true });

  const reconcile = () => {
    const wanted = new Set<number>();
    for (const entry of entries.values()) for (const port of entry.listeners) wanted.add(port);
    for (const [port, server] of forwards)
      if (!wanted.has(port)) {
        server.close();
        forwards.delete(port);
        forwards6.get(port)?.close();
        forwards6.delete(port);
        rawOwner.delete(port);
      }
    for (const port of hostHeld.keys())
      if (!wanted.has(port)) (hostHeld.delete(port), heldBy.delete(port));
    for (const port of wanted) {
      const holders = [...entries.values()].filter((entry) => entry.listeners.has(port));
      const owner = rawOwner.get(port);
      const next = rawOwnerFor(owner, holders);
      if (next !== owner) rawOwner.set(port, next);
      if (forwards.has(port)) continue;
      if (Date.now() - (hostHeld.get(port) ?? 0) < 10_000) continue;
      const server = createServer((client) => void onInbound(port, client));
      server.on("error", (error: NodeJS.ErrnoException) => {
        // Something on the host has this port. It cannot be published, and is reported as not
        // forwarded (hostHeld).
        if (forwards.get(port) === server) forwards.delete(port);
        hostHeld.set(port, Date.now());
        if (error.code !== "EADDRINUSE") log(`port ${port}: ${error.message}`);
      });
      server.on("listening", () => {
        // Not held only once ::1 is this daemon's too (or there is no IPv6 here).
        const six = createServer((client) => void onInbound(port, client));
        six.on("listening", () => hostHeld.delete(port));
        six.on("error", (error: NodeJS.ErrnoException) => {
          if (forwards6.get(port) === six) forwards6.delete(port);
          if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT")
            return void hostHeld.delete(port);
          // Something else answers on [::1]:<port> (or it could not be held): a browser may go
          // there with a workspace's name and cookies. Not forwarded at all, then, and said so.
          if (forwards.get(port) === server) forwards.delete(port);
          server.close();
          hostHeld.set(port, Date.now());
        });
        forwards6.set(port, six);
        six.listen({ port, host: "::1", exclusive: true, ipv6Only: true });
      });
      forwards.set(port, server);
      // 127.0.0.1 only, never a wildcard: nothing on the LAN reaches a workspace.
      server.listen({ port, host: "127.0.0.1", exclusive: true });
    }
    for (const entry of entries.values()) {
      // (On a box its own daemon says what is kept taken there.)
      if (entry.box) continue;
      // (Nor is a port kept taken here for one there.)
      const kept = [...forwards.keys()].filter((port) => !entries.get(rawOwner.get(port)!)?.box);
      entry.reserved = reservedFor(entry, kept, knownRaw, rawOwner);
      // On its watch, when it changed: the VM holds them within the second.
      const sent = reserveLine(entry);
      if (sent !== entry.watchSent) {
        entry.watchSent = sent;
        entry.watch?.write(sent);
      }
    }
  };
  /** A watch's first line: what to hold, and the checkouts to look at. Sent again, it asks
   *  for a look now (the dashboard opened). */
  const watchLine = (entry: Entry) =>
    entry.box
      ? `{"op":"watch"}\n`
      : `${JSON.stringify({ op: "watch", reserve: [...entry.reserved].sort((x, y) => x - y), look: entry.paths })}\n`;
  /** What its daemon said of what a remove would lose and of its agents: read as data from a
   *  side not trusted, as the host's own look is (lostIn: a line naming a checkout this host
   *  did not ask about is not passed over; rowsOf: rows of the known shape). Not said (its
   *  daemon is from before, until it is replaced): not known, and Delete says so. */
  const toldOf = async (entry: Entry, reply: Record<string, unknown>) => {
    const { agentsFrom } = await import("./agent.ts");
    const lost = typeof reply.looked === "string" ? lostIn(reply.looked, entry.paths) : null;
    if (lost === null) entry.looked = null;
    else if (JSON.stringify(lost) !== JSON.stringify(entry.looked?.lost))
      entry.looked = { at: new Date().toISOString(), atStop: false, lost };
    entry.agents =
      reply.agents === undefined
        ? null
        : agentsFrom(reply.agents, `${entry.domain}/${entry.workspace}`);
  };
  const reserveLine = (entry: Entry) =>
    `${JSON.stringify({ op: "reserve", reserve: [...entry.reserved].sort((x, y) => x - y) })}\n`;

  type WsdSaid = {
    ok?: boolean;
    listeners?: number[];
    error?: unknown;
    editorToken?: unknown;
    editorTokenEpoch?: unknown;
    devcontainer?: unknown;
    folder?: unknown;
    unforwarded?: unknown;
  };
  /** What a workspace's daemon said on its watch, checked and kept; throws for an answer that
   *  does not say what listens. */
  const apply = (entry: Entry, reply: WsdSaid) => {
    // (The box's daemon answered, and it does not run there: nothing it said before still holds.)
    if (entry.box && !reply.ok) entry.answeredAt = 0;
    // For the dashboard. Shown as text and built into an address: a token is 48 hex, the
    // rest is cut to a line.
    entry.editorToken = editorTokenOf(reply.editorToken);
    entry.editorTokenEpoch = tokenEpochOf(reply.editorTokenEpoch);
    // Whole from the VM (it once cut it, and this cut it again): made safe here, bounded
    // against a flood only, and fitted to a line by what shows it (R1).
    // (Of a box no words are shown, here or below: only its ports, and its editor's address.)
    entry.devcontainer =
      typeof reply.devcontainer === "string" && !entry.box ? printable(reply.devcontainer) : "";
    entry.folder = folderFrom(entry.folder, reply.folder);
    if (!reply.ok || !Array.isArray(reply.listeners))
      throw new Error(
        typeof reply.error === "string"
          ? printable(reply.error, 200)
          : "the workspace's daemon did not say what listens",
      );
    // Fail closed on what the VM says (listenersFrom).
    const ours = b.hostPorts?.() ?? new Set<number>();
    const taken = listenersFrom(reply.listeners, ours);
    // What the VM itself left out, and what was cut here.
    const left = unforwardedOf(reply.unforwarded);
    // A port no longer listened on: its channel from the Mac goes too (dial adds one at a
    // port's first connection, and it would otherwise last as long as the VM's connection).
    for (const port of entry.listeners) if (!taken.listeners.has(port)) b.release?.(entry.vm, port);
    entry.listeners = taken.listeners;
    entry.low = [...new Set([...left.low, ...taken.low])].sort((x, y) => x - y);
    entry.more = left.more;
    entry.past = taken.past;
    entry.answeredAt = Date.now();
    entry.missSaid = "";
  };

  /** A workspace that could not be asked: its stream ended or failed, its ask was not
   *  answered. That is not "stopped listening": what it said last is kept while its VM runs,
   *  for a while (forward.ts, unasked). (Dropped at once, a port with no name in its protocol
   *  passed for good to another workspace that claimed it meanwhile.) Said once in the log. */
  const missed = async (entry: Entry, error: unknown) => {
    let why = printable(error instanceof Error ? error.message : String(error), 200);
    // (A line that was cut ends it so too: only when it is opened again is it known which.)
    if (entry.box && why === WATCH_CLOSED && (runsThere(entry) || entry.missSaid === NOT_THERE))
      why = "its watch ended";
    if (why !== entry.missSaid) {
      entry.missSaid = why;
      log(`${entry.vm}: its workspace daemon could not be asked: ${why}`);
    }
    const running =
      entry.box !== "" ||
      (await b.info(entry.vm).then(
        (info) => info.status === "running",
        () => false,
      ));
    if (entries.get(entry.vm) !== entry) return;
    Object.assign(entry, unasked(entry, Date.now(), running));
    // Nor its link's connections: whoever proved a token of a VM that has stopped keeps no
    // path to its proxy until (and past) its next start.
    if (!running) entry.dropLinks?.();
    // Its VM is no longer running, and nothing else would stop its proxy (proxyGone).
    proxyGone(entry, running, (vm, proxy) => {
      log(`${vm} is no longer running: its proxy on the root is stopped`);
      b.release?.(ROOT_VM, proxy);
      void rootctl("proxy.stop", { vm }, { quiet: true }).catch((error: Error) =>
        log(`${vm}: its proxy on the root could not be stopped: ${error.message}`),
      );
    });
  };

  /** A workspace's watch: one dial to its daemon's socket, held (no program started in the VM
   *  for it: a node there was 50 ms of CPU and 64 MB at its peak, every second; ticket #250),
   *  on which the daemon says what `ports` would each time that changes (workspace/wsd.ts,
   *  portsService). Each line is checked and kept, then the forwards and the root are brought
   *  up to date. One that ends or fails is a miss, and is opened again (reopenAfter). */
  const watchOf = (entry: Entry) =>
    holdWatch({
      open: () => dial(entry.vm, WSD_SOCKET),
      first: () => {
        entry.watchSent = reserveLine(entry);
        return watchLine(entry);
      },
      line: async (reply) => {
        apply(entry, reply);
        if (!entry.box) await toldOf(entry, reply);
        reconcile();
        tellRoot().catch(() => {});
      },
      missed: (error) =>
        void missed(entry, error).then(() => {
          reconcile();
          tellRoot().catch(() => {});
        }),
      delay: (previous, livedMs) => reopenAfter(previous, livedMs, Date.now() - entry.registeredAt),
      paceMs: entry.box ? 1000 : 0,
    });
  /** Whether a workspace on a box runs there, as far as the last that was heard says. */
  const runsThere = (entry: Entry) => entry.answeredAt > 0 && entry.missSaid === "";
  const thereOf = (entry: Entry) => whereabouts(runsThere(entry), entry.missSaid);
  const editorOf = (entry: Entry) =>
    entry.box && !runsThere(entry)
      ? undefined
      : editorAddress(entry, editorHostPort(), editorError);

  /** This stack's own ports now, which no service on the Mac may be (local-services.ts). */
  const stackPorts = () =>
    ownPorts(editorHostPort(), forwards.keys(), forwards6.keys(), b.hostPorts?.() ?? []);
  const local = localCarrier({
    holder: portHolder,
    ours: stackPorts,
    dial: dialLocal,
    turnAway,
    log,
  });

  const toChild = childCarrier({
    refused: execRefusal,
    childAt: (domain, child) =>
      [...entries.values()].find((e) => !e.box && e.domain === domain && e.workspace === child),
    dial,
    counted: counting,
  });

  const openLink = (entry: Entry) => {
    const dir = paths.link(entry.vm);
    fs.mkdirSync(dir, { recursive: true });
    const socket = path.join(dir, "proxy.sock");
    fs.rmSync(socket, { force: true });
    // Judged on its whole head (local-services.ts): a name under mac.internal is this daemon's
    // to answer; anything else goes to this workspace's proxy in the root, and nowhere else,
    // byte for byte as it came. Past linkMost refused at once, saying so (carrying). (It was
    // refused at 64 with no word anywhere, and a parallel install saw resets.)
    const onLink = (client: Socket, rest: Buffer) =>
      linkClient(counting, entry, client, rest, (head) => {
        const child = childOf(head);
        if (child) return toChild(entry, client, child, head);
        routeLink(client, head, judge(head, entry.domain, readRules, stackPorts), {
          proxy: () => (entry.proxy === null ? null : dial(ROOT_VM, entry.proxy)),
          local: (to) => local.carry(entry, client, to, head),
          turnAway,
        });
      });
    // Every connection the link took, so that its workspace's going ends them: closing a
    // server only stops it taking more, and a stopped workspace's downloads went on. One
    // taken after (a listener not yet closed) is ended at once.
    const clients = new Set<Socket>();
    let gone = false;
    const took = (client: Socket) => {
      client.on("error", () => client.destroy());
      if (gone) return false;
      clients.add(client);
      client.once("close", () => clients.delete(client));
      return true;
    };
    const server = createServer((client) => {
      if (!took(client) || entry.proxy === null) return client.destroy();
      onLink(client, Buffer.alloc(0));
    });
    server.on("error", (error) => log(`link ${entry.vm}: ${error.message}`));
    server.listen(socket, () => fs.chmodSync(socket, 0o666));
    entry.link = () => {
      gone = true;
      server.close();
      for (const client of clients) client.destroy();
    };
    // vz: the guest reaches its link through one loopback port on the host, the only one
    // its confinement allows it. Its token is read at each connection, and again as its proof
    // arrives: each start of the VM makes it new (lima.ts), and this entry may outlive a run.
    const { hostPort } = b.link(entry.vm);
    const port = linkOnPort(
      () => {
        try {
          return entry.proxy === null ? undefined : b.link(entry.vm).token;
        } catch {
          return undefined;
        }
      },
      (client, rest) => {
        if (!took(client) || entry.proxy === null) return client.destroy();
        onLink(client, rest);
      },
    );
    entry.dropLinks = () => {
      port.drop();
      for (const client of clients) client.destroy();
    };
    const link = entry.link;
    entry.link = () => {
      link?.();
      port.drop();
    };
    if (hostPort) {
      const tcp = port.server;
      // If something else holds the port (it was free a moment, and another program took
      // it), keep trying while the workspace is ours: the guest will not talk to what does
      // not prove it knows the token (shared/link.ts), but it needs its own host to talk to.
      let closed = false;
      tcp.on("error", (error: NodeJS.ErrnoException) => {
        log(`link ${entry.vm} on port ${hostPort}: ${error.message}`);
        if (error.code === "EADDRINUSE" && !closed)
          setTimeout(
            () => !closed && tcp.listen({ port: hostPort, host: "127.0.0.1", exclusive: true }),
            2000,
          );
      });
      tcp.listen({ port: hostPort, host: "127.0.0.1", exclusive: true });
      server.on("close", () => {
        closed = true;
        tcp.close();
      });
    }
  };

  const entryOf = (r: Registered, box = ""): Entry => ({
    vm: r.vm,
    domain: r.domain,
    workspace: r.workspace,
    proxy: r.proxy,
    box,
    far: new Set(),
    listeners: new Set(),
    reserved: new Set(),
    link: null,
    answeredAt: 0,
    registeredAt: Date.now(),
    watch: null,
    watchSent: "",
    paths: [],
    looked: null,
    agents: null,
    missSaid: "",
    editorToken: "",
    editorTokenEpoch: 0,
    devcontainer: "",
    folder: "",
    watchers: [],
    low: [],
    more: 0,
    past: 0,
    carried: { in: 0, out: 0 },
    refused: {
      in: { count: 0, at: "", why: "", logged: 0 },
      out: { count: 0, at: "", why: "", logged: 0 },
    },
  });
  const register = (r: Registered) => {
    // (Started here, it is on no box, whatever was last seen of its domain.)
    if (entries.get(r.vm)?.box) unregister(r.vm);
    const existing = entries.get(r.vm);
    if (existing) {
      existing.proxy = r.proxy;
      // Registered again (started again, or a bootstrap, which may start its daemon again):
      // its watch is opened again every second for a minute.
      existing.registeredAt = Date.now();
      return;
    }
    const entry = entryOf(r);
    entries.set(r.vm, entry);
    // A status set in the workspace is a file changing in a share. A VM gets no events for
    // a share, so the host watches (the directory, for a change: it reads nothing) and
    // tells the root's state service to look.
    const checkouts = (r as Registered & { checkouts?: Checkouts }).checkouts ?? [];
    // The folder the editor opens: the first checkout (as `desolate editor` prints it).
    // More than one checkout: the workspace file with all of them (workspace/init.ts).
    entry.folder = folderFor(checkouts, r.workspace);

    const base = paths.domainRepos(r.domain);
    const domainDir = paths.domain(r.domain);
    /** A watch of `dir`, calling `then` with each event's file name; null when `dir` is not
     *  a real directory inside the domain's tree (not there yet, a link, or elsewhere). */
    const watch = (dir: string, then: (file: string | null) => void) => {
      try {
        // The domain's own tree: a directory there may be a link anywhere on the Mac, which
        // a watch would follow. Nothing is read through one, but only a real directory inside
        // the domain's tree is watched.
        if (
          !fs.lstatSync(dir).isDirectory() ||
          fs.realpathSync(dir) !==
            path.join(fs.realpathSync(domainDir), path.relative(domainDir, dir))
        )
          return null;
        const watcher = fs.watch(dir, (_event, file) => then(file === null ? null : String(file)));
        // The directory is the workspace's: it can vanish or be replaced at any moment. A
        // watcher that fails is closed; it must never be an error nobody listens to,
        // which would end this daemon and with it every workspace's link.
        watcher.on("error", () => watcher.close());
        entry.watchers.push(watcher);
        return watcher;
      } catch {
        return null;
      }
    };
    /** Each directory nudged for, and which of its events are (null: any). */
    const targets = new Map<string, ((file: string | null) => boolean) | null>();
    const repos = new Set<string>();
    for (const c of checkouts) {
      // Its status or note, or what it has checked out (HEAD: a `git switch`, a commit on a
      // detached HEAD, a rebase starting or ending).
      targets.set(
        statusDir(base, c),
        (file) => file === null || file.startsWith("desolate-") || file === "HEAD",
      );
      repos.add(c.repo);
    }
    // Each repository's list of branches, which the dashboard lists: the outbox's
    // sync/<owner>/<repo>/, where the workspace's daemon writes refs.json when a branch moves
    // (workspace/wsd.ts). The root cannot watch it (a VM sees no events for a share); a VM's
    // write there is the Mac's file event. A checkout's HEAD commit, which the state reads
    // from its refs, is shown then too: the recursive watch of each refs/heads (macOS only)
    // that did it some 0.5 s sooner is gone, and a commit made on the Mac itself waits for
    // the state service's slow look. Not a tree: the outbox is the workspace's to fill, and
    // on Linux a recursive watch is one per directory there, however many it makes. So these
    // directories only, by the names of the repositories this host knows the workspace has,
    // each by itself. Nothing in them is read or listed, and no file name is looked at: any
    // event is a nudge, which the host paces.
    for (const repo of repos)
      if (typeof repo === "string" && parseRepo(repo))
        targets.set(path.join(paths.outbox(r.domain), "sync", repo), null);
    // A directory not made yet (a checkout's clone as the workspace starts, sync/ before its
    // first sync) is watched once it is: until then its nearest parent in the domain's tree
    // that is, whose every event tries again, and the first look at it is a nudge. (Tried
    // once, at registering, a checkout's .git was not there yet and its status never an
    // event, in T2: the dashboard's budget of a second for a status was met only by the
    // state service's look every 10 s, by chance. The look every second had hidden it.)
    const held = new Set<string>();
    const waiting = new Map<string, fs.FSWatcher>();
    const hold = (first = false) => {
      for (const [dir, wanted] of targets)
        if (!held.has(dir) && watch(dir, (file) => (wanted === null || wanted(file)) && nudge())) {
          held.add(dir);
          if (!first) nudge();
        }
      const parents = new Set<string>();
      for (const dir of targets.keys()) {
        if (held.has(dir)) continue;
        let at = path.dirname(dir);
        while (at.startsWith(`${domainDir}${path.sep}`) && !fs.existsSync(at))
          at = path.dirname(at);
        if (at.startsWith(`${domainDir}${path.sep}`)) parents.add(at);
      }
      for (const [at, watcher] of waiting)
        if (!parents.has(at)) {
          watcher.close();
          waiting.delete(at);
        }
      for (const at of parents)
        if (!waiting.has(at)) {
          const watcher = watch(at, () => hold());
          if (watcher) waiting.set(at, watcher);
        }
    };
    hold(true);
    openLink(entry);
    // The checkouts its daemon is asked about, and the only ones its answer may name: the
    // Mac's own set (workspaces.ts lookedCheckouts: what it recorded making the workspace, or
    // every checkout in the domain's folder, never fewer for what the root says), as a remove
    // looks at. Its watch is opened once that is known.
    void import("./workspaces.ts").then(
      (ws) => {
        if (entries.get(r.vm) !== entry) return;
        entry.paths = ws.lookedCheckouts({ vm: r.vm, domain: r.domain, checkouts });
        entry.watch = watchOf(entry);
      },
      (error: unknown) => {
        // (Its ports are on the same watch: opened, asking about no checkout.)
        log(`${r.vm}: its checkouts could not be worked out: ${String(error)}`);
        if (entries.get(r.vm) === entry) entry.watch = watchOf(entry);
      },
    );
    events.publish(
      events.host("workspace-up", { domain: r.domain, workspace: r.workspace, vm: r.vm }),
    );
  };
  const unregister = (vm: string) => {
    const entry = entries.get(vm);
    if (!entry) return;
    if (!entry.box)
      events.publish(
        events.host("workspace-down", { domain: entry.domain, workspace: entry.workspace, vm }),
      );
    entry.link?.();
    entry.watch?.close();
    for (const watcher of entry.watchers) watcher.close();
    // Its channels: every one into its VM, with the connection they ride, and the one to its
    // proxy on the root's.
    b.release?.(vm);
    if (entry.proxy) b.release?.(ROOT_VM, entry.proxy);
    entries.delete(vm);
    for (const stream of entry.far) stream.destroy();
    if (entry.box && ![...entries.values()].some((e) => e.box === entry.box))
      boxes.release(entry.box);
    reconcile();
  };

  /** Every domain that is on a box, by the Mac's own note of it (move.ts). */
  const onBoxes = () => {
    const { boxes: known = [], domains = [] } = moveFacts() ?? {};
    return new Map(
      domains.filter((d) => !d.stage && known.includes(d.box!)).map((d) => [d.domain, d]),
    );
  };
  let followedBoxes = "[]";
  /** Their workspaces, by the Mac's own record, carried as those here are, but dialed at the box
   *  and with no link: nothing there gets a way to this Mac or its root. One whose domain has left
   *  its box goes at once. As a move ends, those not heard from yet are asked again. */
  const followBoxes = async () => {
    const was = onBoxes();
    for (const entry of [...entries.values()])
      if (entry.box && was.get(entry.domain)?.box !== entry.box) unregister(entry.vm);
    const now = JSON.stringify([...was.values()].map((d) => [d.domain, d.box, d.at, d.moving > 0]));
    if (now === followedBoxes || !rootUp) return;
    const { domains } = was.size ? await rootctlBrief("domain.list") : { domains: [] };
    // (As it is now: one may have come home meanwhile.)
    const on = onBoxes();
    for (const w of domains.flatMap((d) => d.workspaces)) {
      const [box, had] = [on.get(w.domain)?.box, entries.get(w.vm)];
      if (!box || (had && (!had.box || runsThere(had)))) continue;
      unregister(w.vm);
      const entry = entryOf({ ...w, proxy: null }, box);
      entry.folder = folderFor(w.checkouts, w.workspace);
      entries.set(w.vm, entry);
      entry.watch = watchOf(entry);
    }
    followedBoxes = now;
  };
  // Told by the notes' own folder, whoever moves a domain; and in the loop below, for a root that
  // was not up.
  fs.mkdirSync(MOVES, { recursive: true });
  fs.watch(MOVES, () => void followBoxes().catch(() => {})).on("error", () => {});

  const view = (): PortView[] =>
    portsView(
      [...entries.values()].map((entry) => {
        const there = saidThere(thereOf(entry), entry.box, `${entry.domain}/${entry.workspace}`);
        return { ...entry, notes: [...(entry.box ? [there] : []), ...notesOf(entry)] };
      }),
      hostHeld,
      rawOwner,
      holderOf,
    );

  // ---------------------------------------------------------------- the root UI's host side
  // The root's state service cannot see the host, and cannot ask: no VM can open a
  // connection to the host. So this dials in: it tells the service what only the host
  // knows, nudges it when a share changed, and collects the dashboard's requests, which it
  // runs as desolate's own CLI, from the fixed list in shared/actions.ts.
  let rootUp = false;
  // Dialed when asked: a channel into the root VM opens in a few milliseconds (3 ms, on the
  // M1, 2026-11-24), against the dashboard's 300 ms for showing state.
  const toStateService = () => dial(ROOT_VM, ROOT_UI.port);
  // The service's own questions, on one stream (heldAsker). A new stream is told the facts
  // at the next pass of the loop below (a second at most): a service started again has none.
  let sentFacts = "";
  const toState = heldAsker(
    () => dial(ROOT_VM, STATED_SOCKET),
    () => void (sentFacts = ""),
  );

  let nudging: NodeJS.Timeout | null = null;
  // At most one a second: a workspace touching its refs in a loop costs the state service
  // one look a second, not one per touch (found by the audit of #92). The first change after
  // a quiet second is passed on at once (60 ms, for the rest of its burst of events). This is
  // the only pace between a workspace's write and the dashboard: the state service looks at
  // once on a nudge. So a change waits at most a second after the nudge before it, and a
  // change after a quiet second about 100 ms. (Paced at both ends, 0.5 s here and 1 s there,
  // a change could wait 1.5 s: T2 09-ui's budget of a second was missed at 1.1 s.)
  let nudgedAt = 0;
  const nudge = () => {
    if (nudging) return;
    nudging = setTimeout(
      () => {
        nudging = null;
        nudgedAt = Date.now();
        toState.ask("nudge").catch(() => {});
      },
      Math.max(60, 1000 - (Date.now() - nudgedAt)),
    );
  };

  const tellRoot = async () => {
    const vms = await b.list();
    rootUp = vms.find((vm) => vm.name === ROOT_VM)?.status === "running";
    pusherLog.listened();
    if (!rootUp) return;
    const port = editorHostPort();
    const workspaces: Record<string, unknown> = {};
    for (const vm of vms) {
      if (vm.name === ROOT_VM) continue;
      const entry = entries.get(vm.name);
      // What a remove would lose, for Delete: as its daemon says while it runs, else as the
      // host looked as it stopped (workspaces.ts look).
      const looked = entry?.looked ?? (await import("./workspaces.ts")).lookedAt(vm.name);
      workspaces[vm.name] = {
        status: vm.status,
        ...(looked ? { looked } : {}),
        ...(entry
          ? {
              devcontainer: entry.devcontainer || undefined,
              ...(entry.box ? { there: thereOf(entry) } : {}),
              editor: editorOf(entry),
              ports: [...entry.listeners]
                .sort((x, y) => x - y)
                .filter((p) => !hostHeld.has(p))
                .map((p) => ({
                  port: p,
                  url: `http://${devHostname(INSTANCE, entry.domain, entry.workspace)}:${p}`,
                })),
              // Listening in the workspace, held on the Mac: not forwarded, and the workspace's
              // address on that port reaches the Mac's program (the dashboard says so).
              heldOnMac: [...entry.listeners]
                .sort((x, y) => x - y)
                .filter((p) => hostHeld.has(p))
                .map((p) => ({ port: p, by: holderOf(p) })),
              ...(vm.status === "running" && entry.agents
                ? { agents: shownAgents(entry.agents) }
                : {}),
              // What only the host knows of it, in sentences: listeners cut here, connections
              // refused. (What the VM left out is in its devcontainer line already.)
              ...((notes) => (notes.length > 0 ? { notes } : {}))(notesOf({ ...entry, more: 0 })),
            }
          : {}),
      };
    }
    // This Mac's size, for a domain's workspaces to know where they run (desolate domain stats).
    // (Not its free memory: macOS counts its caches as used, and it changes every second.)
    const mac = { cpus: os.cpus().length, memoryMiB: Math.floor(os.totalmem() / 1048576) };
    const facts = {
      stack: {
        instance: INSTANCE,
        backend: b.kind,
        isolated: b.isolated,
        editorPort: port,
        rootHostname: ROOT_HOSTNAME,
        gitHostname: GIT_HOSTNAME,
        approveHostname: APPROVE_HOSTNAME,
        mac,
      },
      workspaces,
      moves: moveFacts(),
    };
    // Agents are what a VM may make many of (a domain's agent spawns workspaces): left out
    // when the facts would come near what the state service takes, so nothing else freezes. So
    // are the lists of what goes along with a move, which a person may make as long as they like.
    if (JSON.stringify(facts).length > FACTS_MOST) {
      for (const w of Object.values(workspaces) as { agents?: unknown }[]) delete w.agents;
      for (const d of facts.moves?.domains ?? []) d.carry &&= null;
    }
    const text = JSON.stringify(facts);
    // Said when it changes. (The service knows the host is there by its held questions, asked
    // again at least every 50 s.)
    if (text === sentFacts) return;
    await toState.ask("facts", facts);
    sentFacts = text;
  };

  /** The VM each spawn under way makes and its memory (MiB), by the request's id. */
  const coming = new Map<string, { vm: string; memoryMiB: number }>();
  /** Why a workspace's spawn would not fit on this Mac now, or null: the memory given to the
   *  running workspaces, with the new one's (the size it asks for, else its domain's, else the stack's), within
   *  most of this Mac's (spawn.memoryPercent) (no fixed number of workspaces, but not past what the Mac has). */
  const roomFor = async (id: string, { domain, name, size }: Spawn): Promise<string | null> => {
    try {
      const { stackDefaults } = await import("./workspaces.ts");
      const all = (await rootctlBrief("domain.list")).domains;
      const up = new Set(
        (await b.list()).filter((vm) => vm.status === "running").map((vm) => vm.name),
      );
      // (One booted whose devcontainer is still being built is counted there, not here too.)
      for (const { vm } of coming.values()) up.delete(vm);
      const given = memoryGiven(all, up, () => stackDefaults().memoryMiB);
      const itsDomains = all.find((d) => d.slug === domain)?.size;
      const next = merge(size, itsDomains, stackDefaults()).memoryMiB;
      const mac = Math.floor(os.totalmem() / 1048576);
      // Every spawn under way counts, at its own size: they are not running yet, and a burst of
      // them all found the same room (review of the fixes). Counted in the step that judges it.
      coming.set(id, { vm: workspaceVmName(INSTANCE, domain, name), memoryMiB: next });
      const onTheirWay = [...coming.values()].reduce((sum, c) => sum + c.memoryMiB, 0);
      return roomVerdict(given, onTheirWay, next, mac);
    } catch (error) {
      // Not known is not room (P6).
      return `the room on this Mac could not be worked out: ${printable((error as Error).message, 200)}`;
    }
  };
  const runAction = async (action: { id: string; kind: unknown; args: unknown }) => {
    let spawning: Spawn | null = null;
    const ended = () => {
      // (Taken before it is cleared: the import resolves later. Reading it there ended
      // nothing, and after three spawns a domain could start no more: third review.)
      const it = spawning;
      spawning = null;
      coming.delete(action.id);
      if (it) void import("./spawn.ts").then((m) => m.end(it.domain));
    };
    // Built here, from the kind and its arguments: never a command line the root wrote.
    const argv = hostArgv(action.kind, action.args);
    // One report at a time, what came meanwhile in the next, and the end carrying what is
    // left: a line landing after the end would mark the action running again. An end the
    // root did not answer is sent again, a few times: one lost left the action running on
    // the page for ever (T2 19).
    let lines: string[] = [];
    let end: number | undefined;
    let due = false;
    let posting: Promise<void> | null = null;
    const post = async () => {
      for (let missed = 0; due;) {
        due = false;
        const body = {
          id: action.id,
          lines: lines.splice(0),
          ...(end === undefined ? {} : { done: true, code: end }),
        };
        const heard = await toState.ask("progress", body).then(
          () => true,
          () => false,
        );
        if (heard || !("done" in body)) continue;
        if (++missed === 10) return log(`the end of ${action.id} did not reach the root`);
        lines = lastLines([...body.lines, ...lines]);
        due = true;
        await sleep(2000);
      }
    };
    const report = (more: string[], done?: number) => {
      lines = lastLines([...lines, ...more]);
      if (done !== undefined) end = done;
      due = true;
      return (posting ??= post().finally(() => {
        posting = null;
        if (due) void report([]);
      }));
    };
    if (!argv) return void report(["the host does not do that"], 64);
    // A workspace's own request (spawn, close): run only if the workspace it names signed it,
    // with the key only it and this host have (shared/spawn.ts says why not the root's word).
    if (SIGNED_KINDS.has(String(action.kind))) {
      const signed = signedOf(
        action.kind === "workspace.spawn" ? "spawn" : "close",
        action.args as Record<string, string>,
      );
      const { admit } = await import("./spawn.ts");
      const why = await admit(signed, async () => (await b.list()).map((vm) => vm.name));
      if (why) {
        log(`refused a workspace's request (${String(action.kind)}): ${why}`);
        return void report([`refused: ${why}`], 77);
      }
      if (signed?.op === "spawn") {
        // Counted as under way by check(); ended however this ends. Room on this Mac: the
        // memory given to running workspaces and to those under way, within most of the Mac's
        // (no fixed number of workspaces; but not past what it has).
        spawning = signed;
        const room = await roomFor(action.id, signed);
        if (room) {
          ended();
          return void report([`refused: ${room}`], 75);
        }
      }
    }
    log(`dashboard: desolate ${argv.join(" ")}`);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          path.join(RELEASE_DIR, "host", "cli.ts"),
          ...argv,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, DESOLATE_PROGRESS: "dashboard", NO_COLOR: "1" },
        },
      );
    } catch (error) {
      ended();
      return void report([`could not run: ${printable((error as Error).message, 200)}`], 1);
    }
    child.on("error", (error) => {
      ended();
      void report([`could not run: ${printable(error.message, 200)}`], 1);
    });
    let pending: string[] = [];
    let flushing: NodeJS.Timeout | null = null;
    const take = (chunk: Buffer) => {
      pending = lastLines([
        ...pending,
        ...chunk
          .toString()
          .split("\n")
          .filter((line) => line.trim() !== ""),
      ]);
      flushing ??= setTimeout(() => {
        flushing = null;
        void report(pending.splice(0));
      }, 150);
    };
    child.stdout!.on("data", take);
    child.stderr!.on("data", take);
    void report([]);
    child.on("close", (code) => {
      ended();
      if (flushing) clearTimeout(flushing);
      void report(pending.splice(0), code ?? 1).then(() => tellRoot().catch(() => {}));
    });
  };
  /** Each request is run once, however many times the root hands it over (toRun). */
  let taken = new Set<string>();
  /** Until the root has answered once: what it has as running, a daemon before this one ran. */
  let first = true;
  const requestsSaid = failuresSaid(log, "dashboard requests");
  /** How long to wait before asking the root again after a failure: half a second for the
   *  first 3 s (the service started again is back within a second or two: its keeper starts
   *  it after 1 s), then 3 s (the root is down). (Once at half a second and then 3 s, a click
   *  waited 3.3 s after the service was back: T2 09-ui.) */
  const again = (failures: number) => sleep(failures <= 6 ? 500 : 3000);
  const collect = async () => {
    for (let failures = 0; ;) {
      const asked = Date.now();
      try {
        // (Held by the service until there are some, and answered within 50 s regardless.)
        const requests = await toState.ask("requests", { first }, 70_000);
        first = false;
        const next = toRun(taken, requests.kept);
        taken = next.taken;
        for (const action of next.run)
          void runAction(action).catch((error: Error) => log(`a request failed: ${error.message}`));
        requestsSaid.answered();
        failures = 0;
      } catch (error) {
        // The root is not up, or its service is not: try again in a while.
        requestsSaid.failed((error as Error).message, Date.now() - asked);
        await again(++failures);
      }
    }
  };
  void collect();

  // The monitor page's rounds (host/monitor.ts), taken only while the root's state says a
  // monitor page is open, so they start and stop with the next state below.
  const monitoring = monitor({
    running: async () =>
      (await b.list())
        .filter((vm) => vm.status === "running")
        .map((vm) => {
          const entry = entries.get(vm.name);
          return {
            vm: vm.name,
            domain: entry?.domain ?? null,
            workspace: entry?.workspace ?? null,
            asks: entry !== undefined,
          };
        }),
    ask: (vm) => askOnce(() => dial(vm, WSD_SOCKET), "processes", WSD_MOST),
    mac: macUse(),
    send: (round) => toState.ask("monitor", round),
    log,
  });
  // `desolate events`: the root's state, as it changes (its word: events.ts).
  const followState = async () => {
    let tag = "";
    let before: Answer<"stated.state">["state"] | null = null;
    for (let failures = 0; ;) {
      try {
        const { tag: next, state } = await toState.ask("state", { since: tag }, 70_000);
        monitoring.want((state.monitors ?? 0) > 0);
        // The first state is where things stand, not news.
        if (before) for (const e of stateEvents(before, state)) events.publish(e);
        // A dashboard opened: each workspace's daemon is asked to look now (its watch line
        // again), so Delete shows what is there and not what was at its last event.
        if (before && state.lookAsked !== before.lookAsked)
          for (const entry of entries.values()) entry.watch?.write(watchLine(entry));
        before = state;
        followed.issues = state.issues ?? [];
        followed.offers = state.offers ?? [];
        tag = next;
        // At most four looks a second, whatever the root's user's service answers.
        await sleep(250);
        failures = 0;
      } catch {
        // A root not answering has no monitor page open on it.
        monitoring.want(false);
        await again(++failures);
      }
    }
  };
  void followState();
  // The pusher's word on each push, while anything listens: one session as root in the root
  // VM, through the host's own way in (pusherFollower).
  const pusher = pusherFollower(
    () => {
      const child = b.spawn(
        ROOT_VM,
        ["node", "-e", PUSHER_WATCH, PUSHER_LOG, `${PUSHER_LOG}.1`, String(PUSHER_LINE_BYTES)],
        { root: true },
      );
      // The end of what it says of itself, for the log if it ends.
      let words = "";
      child.stderr?.on("data", (chunk: Buffer) => (words = `${words}${chunk}`.slice(-2000)));
      return Object.assign(duplexOf(child), { said: () => words });
    },
    (e) => events.publish(e),
    log,
  );
  pusherLog.listened = () => pusher.want(rootUp && events.listening());
  pusherLog.mark = () => pusher.mark();

  fs.mkdirSync(paths.state, { recursive: true });
  fs.rmSync(SOCKET, { force: true });
  createServer((connection) => {
    let buffer = Buffer.alloc(0);
    connection.on("error", () => connection.destroy());
    connection.on("data", async (chunk) => {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      const end = buffer.indexOf(10);
      if (end < 0) return;
      let reply: unknown = { ok: false, error: "unknown request" };
      try {
        const line = buffer.toString("utf8", 0, end);
        const request = JSON.parse(line) as { op: string; to?: unknown } & Partial<Registered>;
        if (request.op === "register") {
          register(request as Registered);
          const entry = entries.get(request.vm!)!;
          // Started (again): its agents as they are now, not as before it stopped (they were
          // shown running for a look's while after a restart: dogfooding, 2026-11-22). Its
          // daemon says them on its watch.
          entry.agents = null;
          entry.looked = null;
          reconcile();
          tellRoot().catch(() => {});
          reply = { ok: true };
        } else if (request.op === "unregister") {
          unregister(request.vm!);
          // (A send's last word on a workspace here: its domain may be on a box already.)
          followedBoxes = "";
          tellRoot().catch(() => {});
          reply = { ok: true };
        } else if (request.op === "reach") {
          // On a box: a connection of its Mac's (toBox), counted as any into a workspace.
          connection.removeAllListeners("data");
          const found = reachOf(entries.values(), request);
          if (found) {
            const open = () => dial(found.entry.vm, found.target);
            return carry(found.entry, "in", connection, open, buffer.subarray(end + 1), false);
          }
          if (request.to !== "watch") return void connection.destroy();
          reply = { ok: false, error: NOT_THERE };
        } else if (request.op === "box") {
          // Whether a box's daemon answers over its connection (`box add` asks).
          const { box } = request as { box?: unknown };
          const said = await askOnce(
            () => boxes.dial(String(box), BOX_DAEMON),
            "code",
            WSD_MOST,
            30_000,
          );
          if (![...entries.values()].some((e) => e.box === box)) boxes.release(String(box));
          // (Something was just started there: those not heard from are asked again now.)
          followedBoxes = "[]";
          void followBoxes().catch(() => {});
          reply = { ok: said !== null };
        } else if (request.op === "editor") {
          // Whether this daemon holds its port, on both loopback addresses: cheap, for the
          // check before an address with a token in it is printed.
          reply = {
            ok: true,
            editor: { port: editorHostPort(), error: editorError },
            address: ((e) => e?.box && editorOf(e))(entries.get(request.vm!)),
            state: { largest: toState.largest(), most: STATE_ANSWER_BYTES },
          };
        } else if (request.op === "ports") {
          // As the watches last said. A listen that fails says so a moment later: one more
          // round, and the reservations decided are on their way to the VMs.
          reconcile();
          await sleep(50);
          reconcile();
          reply = {
            ok: true,
            ports: view(),
            editor: { port: editorHostPort(), error: editorError },
          };
        } else if (request.op === "approved") {
          // An approval given at a terminal (desolate approve, desolate push): the same event
          // the approval page's gives, from the text that was signed (parsed here).
          const message = (request as { message?: unknown }).message;
          const push = typeof message === "string" ? parseApproval(message) : null;
          if (push) approved(push, { via: "terminal" });
          reply = { ok: push !== null };
        } else if (request.op === "events") {
          // A stream, not an answer: the last ones asked for, then each as it comes.
          // Once: nothing more the client sends is read. A listener that does not read is
          // told it fell behind and let go (its lines would otherwise pile up here, beside
          // the approval page and every forward).
          connection.removeAllListeners("data");
          const replay = Number((request as { replay?: unknown }).replay) || 0;
          const stop = listen(replay, (line) => {
            if (connection.writableLength > 1024 * 1024) {
              stop();
              connection.end(
                `${JSON.stringify({ v: 1, at: new Date().toISOString(), type: "lagged", source: "host" })}\n`,
              );
              return;
            }
            connection.write(`${line}\n`);
          });
          connection.on("close", stop);
          connection.on("error", stop);
          return;
        } else if (request.op === "signin") {
          reply = await signinReply(
            request as { to?: unknown; repo?: unknown },
            (digest) => toState.ask("signin", { digest }),
            editorHostPort(),
          );
        } else if (request.op === "signed-out") {
          // Bootstrap made the pages' tokens new (retired.ts): what was open on them ends.
          for (const client of pageClients) client.destroy();
          reply = { ok: true };
        } else if (request.op === "local") {
          localOp(request, stackPorts(), local.end);
          reply = { ok: true };
        } else if (request.op === "code") {
          reply = { ok: true, code: CODE };
        } else if (request.op === "stop") {
          connection.end(JSON.stringify({ ok: true }) + "\n");
          editors.close();
          editors6.close();
          for (const server of [...forwards.values(), ...forwards6.values()]) server.close();
          for (const entry of entries.values()) entry.link?.();
          b.release?.();
          boxes.release();
          fs.rmSync(SOCKET, { force: true });
          fs.rmSync(PIDFILE, { force: true });
          // Its lock (serve) stays, naming this process: once it has exited that holder is
          // gone, and a lock whose holder is gone is nobody's (shared/lock.ts), so the next
          // daemon takes it and stopForwarder's wait ends.
          process.exit(0);
        }
      } catch (error) {
        reply = { ok: false, error: String(error) };
      }
      connection.end(JSON.stringify(reply) + "\n");
    });
  }).listen(SOCKET, () => fs.chmodSync(SOCKET, 0o600));
  fs.writeFileSync(PIDFILE, String(process.pid));
  log(`daemon up, pid ${process.pid}`);

  // After a restart of the host: take up every workspace whose VM is running.
  try {
    const domains = (await rootctlBrief("domain.list")).domains;
    const running = new Set(
      (await b.list()).filter((vm) => vm.status === "running").map((vm) => vm.name),
    );
    for (const d of domains)
      for (const w of d.workspaces)
        // (A record naming another domain's VM is not in the list, replies.ts: it would give
        // that VM this domain's names and rules: review of the fixes.)
        if (running.has(w.vm)) {
          const proxy = await rootctlBrief("proxy.start", {
            vm: w.vm,
            domain: w.domain,
            workspace: w.workspace,
          });
          register({
            vm: w.vm,
            domain: w.domain,
            workspace: w.workspace,
            proxy: proxy.socket,
          });
        }
  } catch (error) {
    log(`could not list workspaces at start: ${String(error)}`);
  }
  // Each workspace says what changes on its watch: the loop asks none of them.
  for (;;) {
    const started = Date.now();
    reconcile();
    await tellRoot().catch(() => {});
    await followBoxes().catch(() => {});
    // The pause is never shorter than a second, and never so short that the loop is all the
    // Mac does (the root's facts are a VM listing each pass).
    await sleep(Math.max(1000, 3 * (Date.now() - started)));
  }
};

/** The daemon, one a home: a lock held for its life, taken before it does anything (two
 *  started at once, by two commands each finding none, or one started while another is still
 *  stopping). The second ends at once, saying which holds it, and so never ends the first's
 *  connections (backend.release, at a start) nor takes its ports. A lock whose holder is gone
 *  is nobody's (shared/lock.ts): a daemon that died leaves its place to the next. */
const serve = () =>
  withLock(DAEMON_LOCK, serving, {
    wait: false,
    busy: (holder) =>
      `the host daemon for ${paths.home} is already running (pid ${holder.pid}, since ${holder.since}): this one ends`,
  });

if (
  process.argv[2] === "serve" &&
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
)
  serve().catch((error: unknown) => {
    console.error(`desolate: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
