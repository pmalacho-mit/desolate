// Harness for in-source tests of host/replies.ts: what the Mac takes of an answer of the root's,
// or what it says when it takes none of it, as one value a table can hold.
import { replyOf } from "../host/replies.ts";
import { stateEvents } from "../shared/events.ts";
import type { Op } from "../host/replies.ts";

/** The answer to `op`, asked with `asked`, as the Mac takes it; or the refusal's message. */
export const answered = (op: Op, value: unknown, asked: Record<string, unknown>): unknown => {
  try {
    return replyOf(op, value, asked);
  } catch (error) {
    return (error as Error).message;
  }
};

/** `value` with some fields given other values: an answer that differs from an honest one in
 *  those alone. */
export const changed = (value: object, changes: object): object => ({ ...value, ...changes });

/** What text of `length` characters or more is shown as when its bound is `length`: cut, the
 *  last of them the mark (shared/text.ts). */
export const cutOf = (length: number): string => `${"t".repeat(length - 1)}…`;

/** `desolate events` (shared/events.ts stateEvents) between two states as the Mac takes them
 *  (replyOf "stated.state"): `aaa` has offered `before` branches, then `after`; `zed` has one
 *  offer in the second, and in the first too unless `zedNew`. Each event as "<type> <domain>
 *  <branch>". */
export const offerEvents = (before: number, after: number, zedNew: boolean): string[] => {
  const C = (i: number) => i.toString(16).padStart(40, "0");
  const offer = (domain: string, branch: string, i: number) => ({
    ...{ domain, workspace: "w1", repo: "acme/app", branch, commit: C(i), now: C(i) },
  });
  const aaa = (n: number) => Array.from({ length: n }, (_, i) => offer("aaa", `b${i}`, i));
  const zed = offer("zed", "fix", 99999);
  const state = (offers: unknown[]) =>
    (
      replyOf("stated.state", { tag: "0123456789abcdef", state: { offers } }, {}) as {
        state: Parameters<typeof stateEvents>[1];
      }
    ).state;
  return stateEvents(
    state(zedNew ? aaa(before) : [...aaa(before), zed]),
    state([...aaa(after), zed]),
  ).map(
    (e) => `${e.type} ${(e as { domain?: string }).domain} ${(e as { branch?: string }).branch}`,
  );
};
