// A repository's keys renewed: `node keyring-renew.ts <make|switch|done> <owner/repo> <roles>`,
// run by the host (host/repos.ts renewKeys) as root in the root VM, which hands it to the
// keyring's user. The steps are keyring.ts's (renew, and what its comment says of them). This
// is a file of its own because keyring.ts, run with any arguments, is the keyring itself: a
// second one, started as the keyring's user, would take the running keyring's sockets.
// Importing keyring.ts does not start it: it starts only when it is the file node was given.
import * as fs from "node:fs";
import { parseRepo } from "../shared/names.ts";
import { keysDirRefusal, renew } from "./keyring.ts";
import type { Role } from "./keyring.ts";
import { KEYRING } from "./layout.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

/** The roles the host names: `read`, `write` or `read,write`, exactly; anything else is null. */
export const rolesOf = (text: string | undefined): Role[] | null =>
  text === "read"
    ? ["read"]
    : text === "write"
      ? ["write"]
      : text === "read,write"
        ? ["read", "write"]
        : null;

declare namespace rolesOf {
  /** one role or both, in that order and that spelling; nothing else is a list of roles */
  export type Named = Table<
    typeof rolesOf,
    [
      [args: [text: "read"], expected: ["read"]],
      [args: [text: "write"], expected: ["write"]],
      [args: [text: "read,write"], expected: ["read", "write"]],
      [args: [text: "write,read"], expected: null],
      [args: [text: "read,read"], expected: null],
      [args: [text: "read, write"], expected: null],
      [args: [text: ""], expected: null],
      [args: [text: undefined], expected: null],
    ]
  >;
}

const main = (args: string[]) => {
  const [step, name, named] = args;
  const repo = parseRepo(name);
  const roles = rolesOf(named);
  if (!repo || !roles || args.length !== 3 || !["make", "switch", "done"].includes(step ?? "")) {
    console.error(
      "usage: keyring-renew.ts <make|switch|done> <owner/repo> <read|write|read,write>",
    );
    process.exit(64);
  }
  try {
    // Where the keys are is held to what the keyring holds it to when it starts, with this
    // process's own user as the one they must belong to.
    const unsafe = keysDirRefusal(KEYRING.keys, process.getuid!());
    if (unsafe) throw new Error(unsafe);
    console.log(JSON.stringify(renew(step!, repo!, roles!)));
  } catch (error) {
    console.error(`keyring: ${(error as Error).message}`);
    process.exit(1);
  }
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname)
  main(process.argv.slice(2));
