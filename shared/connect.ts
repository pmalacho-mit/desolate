// The CONNECT a workspace's relay asks (workspace/net/egress.ts), read as both of its carriers
// read it: the root's proxy (root/proxy/proxy.ts), and the Mac daemon, which answers a name
// under mac.internal itself (host/local-services.ts) and passes the rest to that proxy. One
// reader and one parser, so that the two never read the same bytes as two destinations.
import { isIP } from "node:net";
import type { Socket } from "node:net";
import { normalizeName } from "./sniff.ts";
import { printable } from "./text.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { headsRead } from "../.harness/shared-connect.ts";

/** Bounds on a CONNECT's head, which a workspace writes (R7), each the size of what holds it: */
export const HEAD = {
  /** Its line and headers, in bytes. The longest name DNS has is 253, and a client adds a few
   *  headers; 8 KiB is what most servers take for a request's head. */
  bytes: 8192,
  /** How long a workspace may take to finish asking, in ms: a client that has not sent its
   *  request in ten seconds holds nothing open. */
  ms: 10_000,
  /** A reason, in characters, in the X-Desolate-Reason header of a refusal: reasons carry a
   *  name the workspace chose. The longest of ours is under 400 with a name of 253 in it;
   *  512 leaves room for a connection's error after it, inside the head a client reads. */
  reasonChars: 512,
} as const;

/** A CONNECT's head, read from `first` (what was read of the connection already) on: `done`
 *  is given every byte read, as latin1 (one character a byte), once they hold the head's end,
 *  and the client is read no further. One past HEAD.bytes first, or quiet for `ms`, is
 *  destroyed. */
export const readHead = (
  client: Socket,
  first: Buffer,
  done: (head: string) => void,
  ms: number = HEAD.ms,
) => {
  let head = "";
  const take = (chunk: Buffer) => {
    head += chunk.toString("latin1");
    if (head.length > HEAD.bytes) return void client.destroy();
    if (!head.includes("\r\n\r\n")) return false;
    client.off("data", take);
    client.setTimeout(0);
    done(head);
  };
  if (take(first) !== false) return;
  client.setTimeout(ms, () => client.destroy());
  client.on("data", take);
  client.resume();
};

declare namespace readHead {
  /** what came with the link's handshake starts the head, and a head split over that and two
   *  more reads is judged once, whole, with what came after it */
  export type Split = Expect<
    Invoke<
      typeof headsRead,
      [
        read: typeof readHead,
        first: "CONNECT model.mac",
        chunks: [".internal:80 HTTP/1.1\r\nHo", "st: model.mac.internal\r\n\r\nGET /"],
      ]
    >,
    "=",
    {
      heads: ["CONNECT model.mac.internal:80 HTTP/1.1\r\nHost: model.mac.internal\r\n\r\nGET /"];
      destroyed: false;
    }
  >;
  /** a head past 8192 bytes, or one that stops coming, holds nothing open; the control: the
   *  same client, its head whole in time, is read */
  export type Bounded = Table<
    typeof headsRead,
    [
      [
        args: [read: typeof readHead, first: "", chunks: ["CONNECT x:80 HTTP/1.1\r\n"], pad: 8200],
        expected: { heads: []; destroyed: true },
      ],
      [
        args: [
          read: typeof readHead,
          first: "CONNECT x:80 HTTP/1.1\r\n",
          chunks: [],
          pad: 0,
          ms: 50,
        ],
        expected: { heads: []; destroyed: true },
      ],
      [
        args: [
          read: typeof readHead,
          first: "CONNECT x:80 HTTP/1.1\r\n\r\n",
          chunks: [],
          pad: 0,
          ms: 50,
        ],
        expected: { heads: ["CONNECT x:80 HTTP/1.1\r\n\r\n"]; destroyed: false },
      ],
    ]
  >;
}

/** A carrier's refusal of a CONNECT, as the relay reads it (egress.ts, proxyAnswer) and shows
 *  a plain-HTTP program: the status, and the reason on one bounded line. */
export const refusal = (status: string, reason: string) =>
  `HTTP/1.1 ${status}\r\nX-Desolate-Reason: ${printable(reason.replace(/[\r\n]/g, " "), HEAD.reasonChars)}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;

declare namespace refusal {
  /** a reason that would end the header line stays on it */
  export type OneLine = Expect<
    Invoke<typeof refusal, [status: "403 Forbidden", reason: "no\r\nX-Other: 1"]>,
    "=",
    "HTTP/1.1 403 Forbidden\r\nX-Desolate-Reason: no  X-Other: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
  >;
}

/** What a workspace asked to reach, from the first line it sent: a hostname (never an address
 *  alone) and port 80 or 443; else why it is refused. (`host` and `port` as read, for the
 *  audit, either way.) */
export const destinationOf = (
  head: string,
): { host: string | null; target: string; port: number; refused: string | null } => {
  const match = /^CONNECT (\S+) HTTP\/1\.[01]\r\n/.exec(head);
  const target = match?.[1] ?? "";
  const colon = target.lastIndexOf(":");
  const host = normalizeName(target.slice(0, colon));
  const port = Number(target.slice(colon + 1));
  const refused =
    !match || !host || isIP(host) !== 0
      ? "a destination is a hostname: an address alone is not carried"
      : port !== 80 && port !== 443
        ? "only ports 80 and 443 leave a workspace"
        : null;
  return { host, target, port, refused };
};

declare namespace destinationOf {
  /** a hostname, lowercased, to 443 or 80
   *  @principle P5 */
  export type Carried = Table<
    typeof destinationOf,
    [
      [
        args: [head: "CONNECT API.Example.com:443 HTTP/1.1\r\nHost: x\r\n\r\n"],
        expected: {
          host: "api.example.com";
          target: "API.Example.com:443";
          port: 443;
          refused: null;
        },
      ],
      [
        args: [head: "CONNECT example.com:80 HTTP/1.0\r\n\r\n"],
        expected: { host: "example.com"; target: "example.com:80"; port: 80; refused: null },
      ],
    ]
  >;
  /** an address alone (it would skip the domain's rules), another port, or not a CONNECT
   *  @principle P5
   *  @realIn T2 05-egress, "the relay inside the workspace is not the boundary: without it, the proxy still decides" */
  export type Refused = Table<
    typeof destinationOf,
    [
      [
        args: [head: "CONNECT 1.2.3.4:443 HTTP/1.1\r\n\r\n"],
        cond: "matches",
        expected: { refused: "a destination is a hostname: an address alone is not carried" },
      ],
      [
        args: [head: "CONNECT [::1]:443 HTTP/1.1\r\n\r\n"],
        cond: "matches",
        expected: { refused: "a destination is a hostname: an address alone is not carried" },
      ],
      [
        args: [head: "CONNECT example.com:22 HTTP/1.1\r\n\r\n"],
        cond: "matches",
        expected: {
          host: "example.com";
          port: 22;
          refused: "only ports 80 and 443 leave a workspace";
        },
      ],
      [
        args: [head: "GET http://example.com/ HTTP/1.1\r\n\r\n"],
        cond: "matches",
        expected: { refused: "a destination is a hostname: an address alone is not carried" },
      ],
      [
        args: [head: "CONNECT exa mple.com:443 HTTP/1.1\r\n\r\n"],
        cond: "matches",
        expected: { refused: "a destination is a hostname: an address alone is not carried" },
      ],
    ]
  >;
}
