// Exit codes a harness can rely on (section 9.1). v2's, kept.
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Construct,
  Expect,
  Invoke,
  Table,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";

export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 64,
  /** Something else holds what this needs; trying again later can succeed. */
  busy: 75,
  /** The root could not fetch a repository from its remote (offline, out of reach, or the key
   *  refused): what it already has is still there. Apart from 1, so a caller can tell it from
   *  a root that did not answer. */
  unfetched: 69,
  /** A workspace's spawn or close the host refused: no command's exit code, but how that
   *  request ends (the dashboard's "failed (exit 77)"). */
  refused: 77,
  /** A push with no person's confirmation (P2). Not retryable by a script. */
  unconfirmed: 78,
  /** --expect did not match what would be pushed. */
  expectMismatch: 79,
} as const;

/** An error whose message is for the person, and whose `fix` names the command or flag that
 *  resolves it (P6: every refusal names what to do). */
export class Refusal extends Error {
  code: number;
  fix: string;
  constructor(message: string, fix: string, code: number = EXIT.failed) {
    super(message);
    this.code = code;
    this.fix = fix;
  }
}

declare namespace Refusal {
  type Busy = Construct<
    typeof Refusal,
    [message: "another push holds acme/app", fix: "wait, then run `desolate push` again", code: 75]
  >;
  type Plain = Construct<
    typeof Refusal,
    [message: "no such domain: dev", fix: "desolate domain create dev"]
  >;
  /** what went wrong, for the person; what to run; the exit code a script reads
   *  @principle P6 */
  export type Says = [
    Expect<Busy["message"], "=", "another push holds acme/app">,
    Expect<Busy["fix"], "=", "wait, then run `desolate push` again">,
    Expect<Busy["code"], "=", 75>,
  ];
  /** without a code, an ordinary failure */
  export type Failed = Expect<Plain["code"], "=", 1>;
}
// A function declaration, so that TypeScript narrows after `if (!ok) refuse(...)`.
export function refuse(message: string, fix: string, code?: number): never {
  throw new Refusal(message, fix, code);
}

declare namespace refuse {
  /** it never returns: it throws a Refusal, which the CLI prints with its fix */
  export type ThrowsARefusal = Throws<
    Invoke<
      typeof refuse,
      [message: "no such domain: dev", fix: "desolate domain create dev", code: 64]
    >,
    { instanceOf: Refusal; message: "no such domain: dev" }
  >;
}

/** What a mistyped `name` was most likely meant to be, as the end of a refusal's message
 *  (": did you mean list?"), or nothing: the names in `known` one letter off, or two off and
 *  starting as it does (when it has four letters or more, or the two are added: `ls`, `list`;
 *  two off would match most short names). For the person to read; none is acted on. */
export const meant = (name: string, known: Iterable<string>): string => {
  // Letters apart (Levenshtein), a row at a time; names are short.
  const apart = (a: string, b: string) => {
    let row = [...Array(b.length + 1).keys()];
    for (const [i, x] of [...a].entries()) {
      const next = [i + 1];
      for (const [j, y] of [...b].entries())
        next[j + 1] = Math.min(row[j + 1]! + 1, next[j]! + 1, row[j]! + Number(x !== y));
      row = next;
    }
    return row[b.length]!;
  };
  const near = [...new Set(known)].filter((k) => {
    const d = apart(name, k);
    return (
      d === 1 || (k[0] === name[0] && d === 2 && (name.length > 3 || k.length - name.length === 2))
    );
  });
  return near.length ? `: did you mean ${near.slice(0, 3).join(" or ")}?` : "";
};

declare namespace meant {
  /** a typo of a verb or a domain finds what was meant; a name near nothing finds nothing */
  export type Finds = Table<
    typeof meant,
    [
      [
        args: [name: "ls", known: ["list", "rm", "up", "ui", "start"]],
        expected: ": did you mean list?",
      ],
      [args: [name: "lsit", known: ["list", "git", "rm"]], expected: ": did you mean list?"],
      [
        args: [name: "stauts", known: ["status", "start", "stop"]],
        expected: ": did you mean status or start?",
      ],
      [args: [name: "nod", known: ["node", "docs", "scratch"]], expected: ": did you mean node?"],
      [
        args: [name: "node/w9", known: ["node/w1", "node/w4", "docs/w1"]],
        expected: ": did you mean node/w1 or node/w4?",
      ],
      [args: [name: "acm", known: ["acme", "acme/w1"]], expected: ": did you mean acme?"],
      [args: [name: "frobnicate", known: ["list", "status", "domain"]], expected: ""],
    ]
  >;
}
