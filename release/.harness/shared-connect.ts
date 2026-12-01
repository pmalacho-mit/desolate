// Harness for the in-source tests of shared/connect.ts's readHead: a client on the other end of
// a real connection (shared-socket.ts) that writes its head in pieces.
import type { Socket } from "node:net";
import { clientSending } from "./shared-socket.ts";

/** A client whose connection already gave `first` (what came with a link's handshake) and
 *  then writes `chunks`, and `pad` bytes more of "x" if asked, read by `read` (readHead) with
 *  a quiet time of `ms`: every head it was given, and whether the client was destroyed, once
 *  a little more than `ms` has gone by (or 200 ms). */
export const headsRead = async (
  read: (client: Socket, first: Buffer, done: (head: string) => void, ms?: number) => void,
  first: string,
  chunks: string[],
  pad = 0,
  ms?: number,
) => {
  const client = await clientSending([...chunks, ...(pad ? ["x".repeat(pad)] : [])]);
  const heads: string[] = [];
  read(client, Buffer.from(first, "latin1"), (head) => heads.push(head), ms);
  await new Promise((resolve) => setTimeout(resolve, (ms ?? 150) + 50));
  return { heads, destroyed: client.destroyed };
};
