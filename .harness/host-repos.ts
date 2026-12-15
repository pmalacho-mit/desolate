// Harness for in-source tests of clone and keys (host/repos.ts). Besides the root (host-stack.ts)
// it stands in for two things:
//
//   - the root VM's keyring, read as root: `standInStack`'s backend runs only `cat -- <file>`,
//     as root, in the root VM, and prints what `keyringHolds` left for that file. Anything
//     else (another command, another VM, not as root, another file) fails as cat would. It
//     also runs a renewal's step (root/keyring-renew.ts), only as the host's whole command
//     hands it to the keyring's user, answering as `keyringRenews` says and writing it down
//     for `keyringAsked`.
//   - the stand-in forge's admin command (DESOLATE_FORGE_ADMIN): `forgeAdmin` puts a script
//     under the test file's home that writes down each call, and `forgeGot` reads them.
import * as fs from "node:fs";
import * as path from "node:path";
import { KEYRING_USER } from "../shared/names.ts";
import { fakeStack } from "./host-stack.ts";
import { onTestFinished } from "./vitest.ts";

const file = (name: string) => path.join(process.env.DESOLATE_HOME!, `nests-repos-${name}`);

/** What the keyring's files hold, by their path in the root VM, from now on in this test.
 *  @standsIn release/root/keyring.ts (its files, read as root reads them)
 *  @realIn T2 01-root, "keys: which the root holds, and public halves only" */
export const keyringHolds = (files: Record<string, string>) =>
  fs.writeFileSync(file("keyring.json"), JSON.stringify(files));

/** What `node keyring-renew.ts <step> <repo> <roles>`, handed by root in the root VM to the
 *  keyring's user, answers for each step from now on in this test (its exit code and what it
 *  prints). Whatever the roles named: what was asked is `keyringAsked`'s.
 *  @standsIn release/root/keyring-renew.ts
 *  @realIn T2 01-root, "keys --renew: a new pair in place of the old, on the forge too" */
export const keyringRenews = (
  steps: Record<string, { code: number; stdout: string; stderr?: string }>,
) => {
  fs.writeFileSync(file("renewal.json"), JSON.stringify(steps));
  fs.writeFileSync(file("renewal-calls"), "");
};

/** Each renewal step the keyring's user was given, as `<step> <owner/repo> <roles>`. */
export const keyringAsked = (): string[] => {
  try {
    return fs.readFileSync(file("renewal-calls"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

/** The host's whole command for a renewal step, before its step, repository and roles. */
const RENEWAL = [
  "runuser",
  "-u",
  KEYRING_USER,
  "--",
  "env",
  "-i",
  "PATH=/usr/local/bin:/usr/bin:/bin",
  "LANG=C.UTF-8",
  "node",
  "--disable-warning=ExperimentalWarning",
  "/opt/desolate/proxy-code/root/keyring-renew.ts",
];

/** host/stack.ts for a stack on the stand-in forge, whose root VM has only the keyring above.
 *  @standsIn release/host/stack.ts
 *  It also answers keyring-renew.ts's steps, as `keyringRenews` left them.
 *  @realIn T2 01-root, "clone: a read key, a write key, the mirror with its LFS object, the root clone" */
export const standInStack = {
  ...fakeStack,
  config: () => ({ backend: "fake", forge: { kind: "stand-in" } }),
  backend: () => ({
    exec: async (vm: string, argv: string[], options: { root?: boolean } = {}) => {
      let files: Record<string, string> = {};
      try {
        files = JSON.parse(fs.readFileSync(file("keyring.json"), "utf8"));
      } catch {}
      if (argv.some((word) => word.endsWith("/keyring-renew.ts"))) {
        let steps: Record<string, { code: number; stdout: string; stderr?: string }> = {};
        try {
          steps = JSON.parse(fs.readFileSync(file("renewal.json"), "utf8"));
        } catch {}
        const [step, repo, roles, ...more] = argv.slice(RENEWAL.length);
        const asKeyring =
          vm === fakeStack.ROOT_VM &&
          options.root &&
          RENEWAL.every((word, at) => argv[at] === word) &&
          roles !== undefined &&
          more.length === 0;
        if (asKeyring) fs.appendFileSync(file("renewal-calls"), `${step} ${repo} ${roles}\n`);
        const said = asKeyring ? steps[step!] : undefined;
        return said
          ? { stderr: "", ...said }
          : { code: 1, stdout: "", stderr: "keyring: the renewal runs as the keyring's user" };
      }
      const [command, dashes, at, ...more] = argv;
      if (
        vm !== fakeStack.ROOT_VM ||
        !options.root ||
        command !== "cat" ||
        dashes !== "--" ||
        more.length > 0 ||
        !(at! in files)
      )
        return { code: 1, stdout: "", stderr: `cat: ${at}: No such file or directory` };
      return { code: 0, stdout: files[at!], stderr: "" };
    },
  }),
};

/** The stand-in forge's admin, for this test: it takes every call and writes it down, and
 *  answers `list-keys` with `listed` (the repository's deploy keys, as gh lists them).
 *  @standsIn the forge's admin (deploy keys, through gh)
 *  @realIn by hand against github.com (`desolate clone --keys-by-hand`, AGENTS.md "What has been tested") */
export const forgeAdmin = (listed: unknown[] = []) => {
  fs.writeFileSync(file("forge-calls"), "");
  fs.writeFileSync(file("forge-listed"), JSON.stringify(listed));
  fs.writeFileSync(
    file("forge"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >>'${file("forge-calls")}'\n[ "$1" != list-keys ] || cat '${file("forge-listed")}'\n`,
    { mode: 0o755 },
  );
  const before = process.env.DESOLATE_FORGE_ADMIN;
  process.env.DESOLATE_FORGE_ADMIN = file("forge");
  onTestFinished(() => {
    if (before === undefined) delete process.env.DESOLATE_FORGE_ADMIN;
    else process.env.DESOLATE_FORGE_ADMIN = before;
  });
};

/** Each call the forge's admin was given, its arguments joined by spaces. */
export const forgeGot = (): string[] =>
  fs.readFileSync(file("forge-calls"), "utf8").split("\n").filter(Boolean);

/** host/stack.ts for a stack on GitHub, whose root VM has only the keyring above.
 *  @standsIn release/host/stack.ts
 *  @realIn by hand against github.com */
export const githubStack = {
  ...standInStack,
  config: () => ({ backend: "fake", forge: { kind: "github" } }),
};

/** The person's gh, for this test, first on PATH: `repo deploy-key add` answers as GitHub does
 *  for a key already in use, and `repo deploy-key list` with `listed`.
 *  @standsIn gh (the Mac user's GitHub CLI)
 *  @realIn by hand against github.com */
export const ghInUse = (listed: unknown[]) => gh(listed, "HTTP 422: key is already in use");

/** The person's gh, for this test, first on PATH: `repo deploy-key add` refused as GitHub
 *  refuses a login that may not change the repository's deploy keys, and `repo deploy-key
 *  list` answered with `listed`.
 *  @standsIn gh (the Mac user's GitHub CLI)
 *  @realIn not tried: GitHub's exact words for it were not seen */
export const ghRefusesAdd = (listed: unknown[]) =>
  gh(listed, "HTTP 403: Resource not accessible by integration");

/** The person's gh, for this test, first on PATH: `repo deploy-key list` answers as gh does
 *  for a repository with no deploy keys, which is nothing on its output and exit 0.
 *  @standsIn gh (the Mac user's GitHub CLI)
 *  @realIn by hand against github.com (gh 2.93.0, a repository whose deploy keys were removed) */
export const ghNoKeys = () => gh(null, "HTTP 422: key is already in use");

/** The person's gh, for this test, first on PATH: `repo deploy-key add` answers as GitHub does
 *  for a key it holds for another repository when the key is `taken`, and takes any other
 *  (`ghAdded` says which); `repo deploy-key list` answers as for a repository with none.
 *  @standsIn gh (the Mac user's GitHub CLI)
 *  @realIn by hand against github.com (gh 2.93.0, a repository's keys moved to another one) */
export const ghHoldsElsewhere = (taken: string) => {
  fs.writeFileSync(file("gh-added"), "");
  gh(
    null,
    "HTTP 422: key is already in use",
    `grep -qF '${taken}' "$4" || { printf '%s %s %s\\n' "$6" "$(cat "$4")" "\${9:-read-only}" >>'${file("gh-added")}'; exit 0; }; `,
  );
};

/** Each key gh was given and took: `<owner/repo> <key> <--allow-write or read-only>`. */
export const ghAdded = (): string[] =>
  fs.readFileSync(file("gh-added"), "utf8").split("\n").filter(Boolean);

const gh = (listed: unknown[] | null, added: string, taken = "") => {
  const bin = file("bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(file("gh-listed"), listed === null ? "" : JSON.stringify(listed));
  fs.writeFileSync(
    path.join(bin, "gh"),
    `#!/bin/sh\ncase "$3" in\n  add) ${taken}echo "${added}" >&2; exit 1 ;;\n  list) cat '${file("gh-listed")}' ;;\n  *) exit 1 ;;\nesac\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  onTestFinished(() => {
    process.env.PATH = before;
  });
};
