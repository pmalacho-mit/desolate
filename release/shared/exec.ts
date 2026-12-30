// A command run in a workspace by the workspace that started it (`desolate exec <child> -- ...`,
// inside one): what the two sides, and the host between them, agree on.
//
// THE WAY THERE. The child is a name, <child>.workspace.internal, asked for as any web address
// is: on port 80, through this workspace's relay (net/egress.ts) and its link. The host answers
// a CONNECT to such a name itself (host/daemon.ts, childCarrier) and it never reaches the root.
// Which link a connection came in on says which workspace asks, so nothing is signed: the host
// carries it only to a child its own record says that workspace started, and only to the
// child's exec server (workspace/exec-server.ts). No other port of a child is reached.
//
// ON IT, an HTTP upgrade no browser can make (`Upgrade: desolate-exec`: a page in this workspace
// must not be able to run a command in another), and once the child has taken it, frames both ways: a byte
// saying what it is, its length in four bytes, and its body.
import { destinationOf } from "./connect.ts";
import { isRecord } from "./json.ts";
import { isSlug } from "./names.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table, Throws } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { framesHeard, hearsLength } from "../.harness/shared-exec.ts";

/** The exec server's socket in a workspace VM: its user's alone. The host dials it. */
export const EXEC_SOCKET = "/run/desolate/exec.sock";
/** Asked by what runs in the VM or its devcontainer, as any user: files other VMs of the domain
 *  changed are seen from then on (workspace/exec-server.ts, refresh). It runs nothing. */
export const FRESH_SOCKET = "/run/desolate/fresh.sock";
const ZONE = "workspace.internal";
export const childHost = (child: string) => `${child}.${ZONE}`;

/** The workspace a link's CONNECT asks to reach: null when it asks for something else, which goes
 *  where it always did; `refused` for a name of this zone that is no workspace's. */
export const childOf = (head: string): { child: string } | { refused: string } | null => {
  const { host, port } = destinationOf(head);
  if (host !== ZONE && !host?.endsWith(`.${ZONE}`)) return null;
  const child = host.slice(0, -ZONE.length - 1);
  return port === 80 && isSlug(child)
    ? { child }
    : { refused: `${ZONE} is for desolate exec <workspace> -- <command...>, and nothing else` };
};

declare namespace childOf {
  /** a workspace by its name, in every spelling the root's proxy would read as that name: none
   *  of them goes to the proxy; the control: any other name does
   *  @principle P5 */
  export type Named = Table<
    typeof childOf,
    [
      [
        args: [head: "CONNECT w2.workspace.internal:80 HTTP/1.1\r\n\r\n"],
        expected: { child: "w2" },
      ],
      [
        args: [head: "CONNECT W2.Workspace.Internal.:80 HTTP/1.1\r\n\r\n"],
        expected: { child: "w2" },
      ],
      [args: [head: "CONNECT example.com:80 HTTP/1.1\r\n\r\n"], expected: null],
      [
        args: [head: "CONNECT w2.workspace.internal.example.com:80 HTTP/1.1\r\n\r\n"],
        expected: null,
      ],
      [args: [head: "CONNECT notworkspace.internal:80 HTTP/1.1\r\n\r\n"], expected: null],
    ]
  >;
  /** what is of the zone and no workspace's name on port 80 is refused, never passed on */
  export type Refuses = Table<
    typeof childOf,
    [
      [
        args: [head: "CONNECT w2.workspace.internal:443 HTTP/1.1\r\n\r\n"],
        expected: {
          refused: "workspace.internal is for desolate exec <workspace> -- <command...>, and nothing else";
        },
      ],
      [
        args: [head: "CONNECT a.b.workspace.internal:80 HTTP/1.1\r\n\r\n"],
        expected: {
          refused: "workspace.internal is for desolate exec <workspace> -- <command...>, and nothing else";
        },
      ],
      [
        args: [head: "CONNECT workspace.internal:80 HTTP/1.1\r\n\r\n"],
        expected: {
          refused: "workspace.internal is for desolate exec <workspace> -- <command...>, and nothing else";
        },
      ],
    ]
  >;
}

/** What a frame is. To the child: what to run (the first, once), its stdin (an empty one: its
 *  end), and files the asking side changed. Back: the folder it runs in, its stdout and stderr,
 *  how many bytes of stdin it has taken, and how it ended (the last). */
export const FRAME = {
  run: 1,
  stdin: 2,
  touched: 3,
  stdout: 4,
  stderr: 5,
  taken: 6,
  ended: 7,
  folder: 8,
};
/** The most a frame's body holds: a command's words (Linux takes 2 MiB of them in all) are the
 *  largest thing one carries. */
export const FRAME_MOST = 2 * 1024 * 1024;
/** How much stdin may be on its way, not yet taken by the command: past it the asking side
 *  waits. The child never stops reading, so it always sees the other side go. */
export const STDIN_WINDOW = 256 * 1024;

export const frame = (what: number, body: Buffer | string = ""): Buffer => {
  const bytes = Buffer.from(body as string);
  const head = Buffer.alloc(5);
  head.writeUInt8(what);
  head.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([head, bytes]);
};

/** Takes the bytes as they come and hands on each whole frame; throws at one past FRAME_MOST. */
export const unframe = (heard: (what: number, body: Buffer) => void) => {
  let held: Buffer[] = [];
  let have = 0;
  let need = 5;
  return (chunk: Buffer) => {
    held.push(chunk);
    have += chunk.length;
    if (have < need) return;
    let all = held.length === 1 ? held[0]! : Buffer.concat(held);
    for (;;) {
      need = 5;
      if (all.length < need) break;
      const length = all.readUInt32BE(1);
      if (length > FRAME_MOST) throw new Error("a frame past the most one holds");
      need += length;
      if (all.length < need) break;
      heard(all.readUInt8(), all.subarray(5, need));
      all = all.subarray(need);
    }
    held = [all];
    have = all.length;
  };
};

declare namespace unframe {
  /** each frame whole, however its bytes were cut on the way: one at a time, or all at once */
  export type Whole = Table<
    typeof framesHeard,
    [
      [args: [cut: 1], expected: [[4, "one"], [5, ""], [4, "three"]]],
      [args: [cut: 7], expected: [[4, "one"], [5, ""], [4, "three"]]],
      [args: [cut: 1000], expected: [[4, "one"], [5, ""], [4, "three"]]],
    ]
  >;
  /** a length no frame has is refused as soon as it is read, before anything is kept for it */
  export type TooMuch = Throws<
    Invoke<typeof hearsLength, [length: 2097153]>,
    "a frame past the most one holds"
  >;
}

/** What the asking side wants run: the words, where (`cwd`: its own directory, used if it is in
 *  one of the child's checkouts; `checkout`: a repository named), and whether in the VM itself. */
export type Run = { command: string[]; cwd: string; checkout: string | null; vm: boolean };

/** The first frame, read; null when it is not one. */
export const runOf = (text: string): Run | null => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { command, cwd, checkout, vm } = value;
  return Array.isArray(command) &&
    command.length > 0 &&
    command.every((word) => typeof word === "string" && !word.includes("\0")) &&
    typeof cwd === "string" &&
    (checkout === null || typeof checkout === "string") &&
    typeof vm === "boolean"
    ? { command, cwd, checkout, vm }
    : null;
};

declare namespace runOf {
  /** words as they are: nothing in one is special */
  export type Reads = Expect<
    Invoke<
      typeof runOf,
      [text: '{"command":["sh","-c","echo $(id)"],"cwd":"/tmp","checkout":null,"vm":false}']
    >,
    "=",
    { command: ["sh", "-c", "echo $(id)"]; cwd: "/tmp"; checkout: null; vm: false }
  >;
  /** no command, a word that is not text or holds a NUL, or no such request at all */
  export type Refuses = Table<
    typeof runOf,
    [
      [args: [text: '{"command":[],"cwd":"/","checkout":null,"vm":false}'], expected: null],
      [args: [text: '{"command":["a",1],"cwd":"/","checkout":null,"vm":false}'], expected: null],
      [
        args: [text: '{"command":["a\\u0000b"],"cwd":"/","checkout":null,"vm":false}'],
        expected: null,
      ],
      [args: [text: '{"command":["a"]}'], expected: null],
      [args: [text: "[]"], expected: null],
      [args: [text: "{half"], expected: null],
    ]
  >;
}
