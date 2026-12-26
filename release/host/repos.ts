// clone, fetch, repos, keys: the host's part. The root makes keys and fetches; the host only
// registers the public halves with the forge, using the person's own credentials there.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EXIT, refuse } from "../shared/exit.ts";
import {
  cloneCommand,
  domainNameFor,
  isSlug,
  KEYRING_USER,
  parseRepo,
  publicKey,
  repoId,
} from "../shared/names.ts";
import { run } from "../shared/run.ts";
import { refuseAway } from "./move.ts";
import { INSTANCE } from "./paths.ts";
import { backend, config, ensureProxyUser, ROOT_VM, rootctl } from "./stack.ts";
import type {
  Expect,
  Given,
  Invoke,
  Mock,
  Table,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { collect, fakeStack, rootAnswers, rootAsked, said } from "../.harness/host-stack.ts";
import type {
  forgeAdmin,
  forgeGot,
  ghAdded,
  ghHoldsElsewhere,
  ghInUse,
  ghNoKeys,
  ghRefusesAdd,
  githubStack,
  keyringAsked,
  keyringHolds,
  keyringRenews,
  standInStack,
} from "../.harness/host-repos.ts";
import type { refusalOf } from "../.harness/refusal.ts";

type Out = (line: string) => void;
type Role = "read" | "write";
type Key = { role: Role; pubkey: string };

/** A key's public half, read by the Mac itself, as root in the root VM, from the keyring's own
 *  file (root/keyring.ts's keyFile, under root/layout.ts's KEYRING.keys). The root's ordinary
 *  user, which parses what domains send, answers rootctl: what it says a key is, is never what
 *  a forge is given or a person is shown. */
const keyringKey = async (repo: string, role: Role) =>
  (await heldKey(repo, role)) ?? notAKey(repo, role);

const notAKey = (repo: string, role: Role) =>
  refuse(
    `the root VM's keyring gave something that is not a public key for ${repo}'s ${role} key`,
    "desolate doctor",
  );

/** keyringKey, or null when the keyring has no file for that key: the root holds none. */
const heldKey = async (repo: string, role: Role) => {
  const file = `/var/lib/desolate-root/keyring/${repo}/${role}.pub`;
  const read = await backend().exec(ROOT_VM, ["cat", "--", file], {
    root: true,
    maxBytes: 4096,
    timeoutMs: 20_000,
  });
  if (read.code !== 0 && /No such file or directory/.test(read.stderr)) return null;
  return (read.code === 0 ? publicKey(read.stdout) : null) ?? notAKey(repo, role);
};

const repoArg = (value: string | undefined) =>
  parseRepo(value) ??
  refuse(`'${value ?? ""}' is not a repository`, "name it as <owner>/<repo>", EXIT.usage);

/** Register one deploy key. GitHub: the person's `gh`. Stand-in: the command in
 *  DESOLATE_FORGE_ADMIN (tests). Read keys are read-only; write keys read-write. `refused` is
 *  what to do when GitHub refuses it, for a caller whose way on is not a clone's. "elsewhere"
 *  is a key GitHub holds for another repository, so not registered. */
const register = async (repo: string, key: Key, refused?: string) => {
  const forge = config()!.forge;
  if (forge.kind === "stand-in") {
    const admin = process.env.DESOLATE_FORGE_ADMIN;
    if (!admin)
      refuse(
        "the stand-in forge needs its admin command to register a key",
        "set DESOLATE_FORGE_ADMIN to the forge's admin script",
      );
    const result = await run(admin!, ["add-key", repo, key.role, key.pubkey]);
    if (result.code !== 0)
      refuse(
        `the stand-in forge refused the ${key.role} key: ${result.stderr.trim() || `exit ${result.code}`}`,
        refused ?? "check the stand-in forge's admin command (DESOLATE_FORGE_ADMIN)",
      );
    return "registered";
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-key-"));
  const file = path.join(dir, "key.pub");
  fs.writeFileSync(file, key.pubkey + "\n", { mode: 0o600 });
  try {
    // The title is seen by everyone who administers the repository. A Mac's hostname is
    // often its owner's name ("Someones-MacBook-Pro"), so the host is named by a hash of it:
    // enough to tell two machines' keys apart, nothing about who owns them.
    const host = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 8);
    const args = [
      "repo",
      "deploy-key",
      "add",
      file,
      "--repo",
      repo,
      "--title",
      `desolate ${key.role} (host ${host}, ${INSTANCE})`,
    ];
    if (key.role === "write") args.push("--allow-write");
    const result = await run("gh", args);
    if (result.code === 0) return "registered";
    // GitHub says "in use" for a key on any repository: it counts only when it is on this
    // one, and a write key only with write access (compareKeys). A key it holds for another
    // repository (or an account) it never takes for this one: the caller's to replace.
    if (/already in use|already exists/i.test(result.stderr)) {
      const listed = await forgeKeys(repo);
      if (!listed.some((there) => sameKey(there.key, key.pubkey))) return "elsewhere";
      const [checked] = compareKeys(repo, [key], listed).lines;
      if (checked!.fix) refuse(checked!.text, checked!.fix);
      return "already registered";
    }
    if (result.code === 127)
      refuse(
        "registering a deploy key needs GitHub's CLI",
        "install gh and run `gh auth login`, or add this key to the repository's deploy keys by hand:\n" +
          key.pubkey,
      );
    refuse(
      `GitHub refused the ${key.role} deploy key for ${repo}: ${result.stderr.trim().split("\n").pop()}`,
      refused ??
        `if someone else administers ${repo}, they can add the keys: desolate clone ${repo} --keys-by-hand prints them. Otherwise: ${key.role === "write" ? "--no-push (no write key), or " : ""}--anonymous (no key, a public repository)`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return "registered";
};

/** The domain a clone lands in: the one named (made if it is new), or `owner--repo`, made
 *  for it. A domain that already holds the repository is reused, so a
 *  second clone changes nothing. */
const domainFor = async (
  repo: string,
  named: string | undefined,
): Promise<{ slug: string; made: boolean; added: boolean } | { taken: string[] }> => {
  const existing = (await rootctl("domain.list", {}, { quiet: true })).domains;
  const holding = (slug: string) => existing.find((d) => d.slug === slug);
  const join = async (slug: string) => {
    const there = holding(slug);
    if (there?.repos.includes(repo)) return { slug, made: false, added: false };
    refuseAway(slug);
    if (!there) {
      await rootctl("domain.create", { slug, title: repo }, { quiet: true });
      await ensureProxyUser(slug);
    }
    await rootctl("domain.add-repo", { slug, repo }, { quiet: true });
    return { slug, made: !there, added: true };
  };
  if (named !== undefined) return join(named);
  const slug = domainNameFor(repoArg(repo));
  if (!holding(slug) || holding(slug)!.repos.includes(repo)) return join(slug);
  return { taken: [slug] };
};

export const clone = async (
  name: string | undefined,
  options: { push: boolean; anonymous: boolean; domain?: string | false; byHand?: boolean },
  out: Out,
  json: boolean,
) => {
  const repo = repoId(repoArg(name));
  if (backend().places)
    refuse(
      "this machine holds no key and asks no forge: nothing is cloned on it",
      "clone it on your Mac: a repository comes here with its domain",
    );
  if (typeof options.domain === "string" && !isSlug(options.domain))
    refuse(
      `'${options.domain}' is not a domain name`,
      "a domain name is a slug: lowercase letters, digits and single dashes, at most 40",
      EXIT.usage,
    );
  // The keys are the ones asked for, as root/repos.ts's prepare makes them: a read key unless
  // anonymous, a write key only to push.
  const roles: Role[] = [
    ...(options.anonymous ? [] : (["read"] as const)),
    ...(options.push ? (["write"] as const) : []),
  ];
  // It makes the keys: the ones asked for, or a refusal (replies.ts). What it says they are is
  // not used (keyringKey).
  const prepared = await rootctl("repo.prepare", {
    repo,
    push: options.push,
    anonymous: options.anonymous,
  });
  const made: Key[] = [];
  for (const role of roles) made.push({ role, pubkey: (await keyringKey(repo, role)).key });
  if (options.byHand) {
    // Keys added by whoever administers the repository (GitHub: Settings, Deploy keys). The
    // root made them and keeps them; only their public halves are shown. The fetch says
    // whether the read key is in place yet; the write key is first used by a push you approve.
    const tried = await rootctl("repo.fetch", { repo }, { quiet: true }).catch(() => null);
    if (!tried) {
      out(
        `Add ${made.length === 1 ? "this deploy key" : "these deploy keys"} to ${repo}${config()?.forge.kind === "github" ? ` (https://github.com/${repo}/settings/keys/new)` : ""}, then run this command again:`,
      );
      for (const key of made)
        out(
          `\n  ${key.role === "write" ? 'desolate write: tick "Allow write access"' : "desolate read: read-only"}\n  ${key.pubkey}`,
        );
      return out(
        "\nOnly public halves are shown: the private ones never leave the root's keyring.",
      );
    }
    if (!json)
      out(
        `  keys: added by hand; the read key works${prepared.pushable ? " (the write key is first used by a push you approve)" : ""}`,
      );
  } else {
    // A key GitHub holds for another repository can never be this one's, and GitHub does not
    // say which repository that is: a new pair takes its place, as a renewal makes one. The
    // roles are the ones this command was asked for.
    const elsewhere: Role[] = [];
    for (const key of made) {
      const how = await register(repo, key);
      if (how === "elsewhere") elsewhere.push(key.role);
      if (!json)
        out(
          how === "elsewhere"
            ? `  ${key.role} key: GitHub holds it for another repository or account, so ${repo} cannot take it: a new one takes its place`
            : `  ${key.role} key: ${how}${key.role === "write" ? " (it asks you before every push)" : ""}`,
        );
    }
    // The command that finishes a replacement that stopped is this one, with what it asked.
    const again = `desolate clone ${repo}${options.push ? "" : " --no-push"}${options.domain === false ? " --no-domain" : typeof options.domain === "string" ? ` --domain ${options.domain}` : ""}`;
    if (elsewhere.length > 0) await replaceKeys(repo, elsewhere, json ? () => {} : out, again);
  }
  const fetched = await rootctl("repo.fetch", { repo });
  const placed = options.domain === false ? null : await domainFor(repo, options.domain);
  const domain = placed && "slug" in placed ? placed : null;
  if (json)
    return out(
      JSON.stringify({
        ...prepared,
        keys: roles,
        ...fetched,
        domain: domain?.slug ?? null,
      }),
    );
  out(
    `cloned ${repo}: ${fetched.branches} branch(es), default ${fetched.defaultBranch ?? "none"}, ${fetched.lfsObjects} LFS object(s); ${prepared.pushable ? "pushable" : prepared.anonymous ? "read-only, fetched anonymously" : "read-only (no write key)"}.`,
  );
  if (domain) {
    out(
      domain.made
        ? `domain ${domain.slug}: made for ${repo}.`
        : domain.added
          ? `domain ${domain.slug}: ${repo} added.`
          : `domain ${domain.slug}: already holds ${repo}.`,
    );
    return out(
      `next: desolate up ${domain.slug}   (a workspace: a VM with its checkout, its devcontainer and an editor)`,
    );
  }
  if (placed && "taken" in placed)
    out(
      `no domain was made: ${placed.taken.join(" and ")} is a domain already, holding other repositories.`,
    );
  out(
    `next: desolate domain create <slug> --repo ${repo}   (or, to a domain you have: desolate domain <slug> add --repo ${repo}; or clone again with --domain <slug>)`,
  );
};

declare namespace clone {
  type Anonymous = { push: false; anonymous: true };
  type Fetched = {
    repo: "acme/web";
    branches: 3;
    defaultBranch: "main";
    lfsObjects: 0;
    rootClone: "created";
  };
  /** names that become paths and VM labels are checked before the root is asked anything */
  export type Refuses = Given<
    [Mock<"./stack.ts", typeof fakeStack>, Invoke<typeof rootAnswers, [answers: {}]>],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof clone,
            args: [name: "acme", options: Anonymous, out: typeof collect, json: false],
          ]
        >,
        "=",
        { message: "'acme' is not a repository"; fix: "name it as <owner>/<repo>"; code: 64 }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof clone,
            args: [
              name: "acme/web",
              options: { push: false; anonymous: true; domain: "../acme" },
              out: typeof collect,
              json: false,
            ],
          ]
        >,
        "matches",
        { message: "'../acme' is not a domain name"; code: 64 }
      >,
      Expect<Invoke<typeof rootAsked>, "=", []>,
    ]
  >;
  /** a repository gets a domain of its own, owner--repo, made for it */
  export type MakesItsDomain = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "repo.prepare": { repo: "acme/web"; pushable: false; anonymous: true; keys: [] };
            "repo.fetch": Fetched;
            "domain.list": [];
            "domain.create": {
              slug: "acme--web";
              title: "acme/web";
              repos: [];
              createdAt: "2026-11-16T09:00:00Z";
            };
            "domain.add-repo": { domain: "acme--web"; repo: "acme/web"; added: true; note: "" };
          },
        ]
      >,
      Invoke<
        typeof clone,
        [name: "acme/web", options: Anonymous, out: typeof collect, json: false]
      >,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "cloned acme/web: 3 branch(es), default main, 0 LFS object(s); read-only, fetched anonymously.",
        "domain acme--web: made for acme/web.",
        "next: desolate up acme--web   (a workspace: a VM with its checkout, its devcontainer and an editor)",
      ]
    >
  >;
  /** a domain of that name that holds other repositories is not joined: it is another's */
  export type NameTaken = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "repo.prepare": { repo: "acme/web"; pushable: false; anonymous: true; keys: [] };
            "repo.fetch": Fetched;
            "domain.list": [
              {
                slug: "acme--web";
                title: "acme--web";
                repos: ["acme/other"];
                createdAt: "2026-11-16T09:00:00Z";
                workspaces: [];
              },
            ];
          },
        ]
      >,
      Invoke<
        typeof clone,
        [name: "acme/web", options: Anonymous, out: typeof collect, json: false]
      >,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "cloned acme/web: 3 branch(es), default main, 0 LFS object(s); read-only, fetched anonymously.",
        "no domain was made: acme--web is a domain already, holding other repositories.",
        "next: desolate domain create <slug> --repo acme/web   (or, to a domain you have: desolate domain <slug> add --repo acme/web; or clone again with --domain <slug>)",
      ]
    >
  >;
  /** keys someone else adds: their public halves as the keyring holds them, until the root can
   *  fetch with the read key */
  export type KeysByHand = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "repo.prepare": {
              repo: "acme/web";
              pushable: true;
              anonymous: false;
              keys: [
                { role: "read"; pubkey: "ssh-ed25519 AAAAroots" },
                { role: "write"; pubkey: "ssh-ed25519 AAAAroots" },
              ];
            };
          },
        ]
      >,
      Invoke<typeof keyringHolds, [files: Keyring]>,
      Invoke<
        typeof clone,
        [
          name: "acme/web",
          options: { push: true; anonymous: false; byHand: true },
          out: typeof collect,
          json: false,
        ]
      >,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "Add these deploy keys to acme/web, then run this command again:",
        "",
        "  desolate read: read-only",
        "  ssh-ed25519 AAAAread",
        "",
        '  desolate write: tick "Allow write access"',
        "  ssh-ed25519 AAAAwrite",
        "",
        "Only public halves are shown: the private ones never leave the root's keyring.",
      ]
    >
  >;
  type Keyring = {
    "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAread desolate-read:acme/web\n";
    "/var/lib/desolate-root/keyring/acme/web/write.pub": "ssh-ed25519 AAAAwrite desolate-write:acme/web\n";
  };
  type ReadOnly = { push: false; anonymous: false; domain: false };
  type Prepared<K> = {
    "repo.prepare": { repo: "acme/web"; pushable: false; anonymous: false; keys: K };
    "repo.fetch": Fetched;
  };
  /** the forge is given the keyring's read key, without its comment, and nothing else */
  export type Registers = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: Prepared<
            [{ role: "read"; pubkey: "ssh-ed25519 AAAAread desolate-read:acme/web" }]
          >,
        ]
      >,
      Invoke<typeof keyringHolds, [files: Keyring]>,
      Invoke<typeof forgeAdmin>,
      Invoke<typeof clone, [name: "acme/web", options: ReadOnly, out: typeof collect, json: false]>,
    ],
    [
      Expect<Invoke<typeof forgeGot>, "=", ["add-key acme/web read ssh-ed25519 AAAAread"]>,
      Expect<
        Invoke<typeof said>,
        "=",
        [
          "  read key: registered",
          "cloned acme/web: 3 branch(es), default main, 0 LFS object(s); read-only (no write key).",
          "next: desolate domain create <slug> --repo acme/web   (or, to a domain you have: desolate domain <slug> add --repo acme/web; or clone again with --domain <slug>)",
        ]
      >,
    ]
  >;
  /** a key the root's answer makes up is not what the forge is given: the keyring's is */
  export type NotTheAnswersKey = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [answers: Prepared<[{ role: "read"; pubkey: "ssh-ed25519 AAAAroots" }]>]
      >,
      Invoke<typeof keyringHolds, [files: Keyring]>,
      Invoke<typeof forgeAdmin>,
      Invoke<typeof clone, [name: "acme/web", options: ReadOnly, out: typeof collect, json: false]>,
    ],
    Expect<Invoke<typeof forgeGot>, "=", ["add-key acme/web read ssh-ed25519 AAAAread"]>
  >;
  /** a write key the --no-push clone did not ask for is refused, and the forge is given nothing */
  export type WriteNotAsked = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: Prepared<
            [
              { role: "read"; pubkey: "ssh-ed25519 AAAAroots" },
              { role: "write"; pubkey: "ssh-ed25519 AAAAroots" },
            ]
          >,
        ]
      >,
      Invoke<typeof keyringHolds, [files: Keyring]>,
      Invoke<typeof forgeAdmin>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof clone,
            args: [name: "acme/web", options: ReadOnly, out: typeof collect, json: false],
          ]
        >,
        "=",
        {
          message: "the root answered for other keys than the ones asked for acme/web, so none was registered";
          fix: "desolate doctor";
          code: 1;
        }
      >,
      Expect<Invoke<typeof forgeGot>, "=", []>,
    ]
  >;
  /** GitHub's "already in use" counts as registered only when the key is on this repository */
  export type InUseHere = Given<
    [
      Mock<"./stack.ts", typeof githubStack>,
      Invoke<
        typeof rootAnswers,
        [answers: Prepared<[{ role: "read"; pubkey: "ssh-ed25519 AAAAread" }]>]
      >,
      Invoke<typeof keyringHolds, [files: Keyring]>,
      Invoke<
        typeof ghInUse,
        [
          listed: [
            {
              key: "ssh-ed25519 AAAAread";
              title: "desolate read (host 0a1b2c3d, desolate)";
              readOnly: true;
            },
          ],
        ]
      >,
      Invoke<typeof clone, [name: "acme/web", options: ReadOnly, out: typeof collect, json: false]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "  read key: already registered",
        "cloned acme/web: 3 branch(es), default main, 0 LFS object(s); read-only (no write key).",
        "next: desolate domain create <slug> --repo acme/web   (or, to a domain you have: desolate domain <slug> add --repo acme/web; or clone again with --domain <slug>)",
      ]
    >
  >;
  /** in use, but not on this repository: GitHub holds it for another one and will not take it
   *  here, so the keyring's user makes a new read key, which is registered in its place. Only
   *  the role asked for: this clone asked for no write key. */
  export type InUseElsewhere = Given<
    [
      Mock<"./stack.ts", typeof githubStack>,
      Invoke<
        typeof rootAnswers,
        [answers: Prepared<[{ role: "read"; pubkey: "ssh-ed25519 AAAAread" }]>]
      >,
      Invoke<typeof keyringHolds, [files: Keyring]>,
      Invoke<
        typeof keyringRenews,
        [
          steps: {
            make: {
              code: 0;
              stdout: '[{"role":"read","next":"ssh-ed25519 AAAAnewread desolate-read:acme/web","old":null}]';
            };
            switch: {
              code: 0;
              stdout: '[{"role":"read","next":null,"old":"ssh-ed25519 AAAAread desolate-read:acme/web"}]';
            };
            done: { code: 0; stdout: '[{"role":"read","next":null,"old":null}]' };
          },
        ]
      >,
      Invoke<typeof ghHoldsElsewhere, [taken: "AAAAread"]>,
      Invoke<typeof clone, [name: "acme/web", options: ReadOnly, out: typeof collect, json: false]>,
    ],
    [
      Expect<
        Invoke<typeof said>,
        "=",
        [
          "  read key: GitHub holds it for another repository or account, so acme/web cannot take it: a new one takes its place",
          "  new read key: registered",
          "  the keyring holds the new keys, and no longer the old",
          "  old read key: not on acme/web",
          "cloned acme/web: 3 branch(es), default main, 0 LFS object(s); read-only (no write key).",
          "next: desolate domain create <slug> --repo acme/web   (or, to a domain you have: desolate domain <slug> add --repo acme/web; or clone again with --domain <slug>)",
        ]
      >,
      Expect<
        Invoke<typeof keyringAsked>,
        "=",
        ["make acme/web read", "switch acme/web read", "done acme/web read"]
      >,
      Expect<Invoke<typeof ghAdded>, "=", ["acme/web ssh-ed25519 AAAAnewread read-only"]>,
    ]
  >;
  /** a replacement that stops at the switch is finished by the same clone, with what it was
   *  asked: not by a renewal, which replaces only keys that are on the repository */
  export type ReplacementStopped = Given<
    [
      Mock<"./stack.ts", typeof githubStack>,
      Invoke<
        typeof rootAnswers,
        [answers: Prepared<[{ role: "read"; pubkey: "ssh-ed25519 AAAAread" }]>]
      >,
      Invoke<typeof keyringHolds, [files: Keyring]>,
      Invoke<
        typeof keyringRenews,
        [
          steps: {
            make: {
              code: 0;
              stdout: '[{"role":"read","next":"ssh-ed25519 AAAAnewread desolate-read:acme/web","old":null}]';
            };
            switch: { code: 1; stdout: ""; stderr: "keyring: its agent did not take the key" };
          },
        ]
      >,
      Invoke<typeof ghHoldsElsewhere, [taken: "AAAAread"]>,
    ],
    Expect<
      Invoke<
        typeof refusalOf,
        [
          run: typeof clone,
          args: [name: "acme/web", options: ReadOnly, out: typeof collect, json: false],
        ]
      >,
      "=",
      {
        message: "the root VM's keyring did not switch to the new keys for acme/web: keyring: its agent did not take the key";
        fix: "desolate clone acme/web --no-push --no-domain (it finishes from where it stopped); if it says the same: desolate doctor";
        code: 1;
      }
    >
  >;
  /** a keyring file of two lines is not a key: refused, and the forge is given nothing */
  export type NotAKey = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [answers: Prepared<[{ role: "read"; pubkey: "ssh-ed25519 AAAAread" }]>]
      >,
      Invoke<
        typeof keyringHolds,
        [
          files: {
            "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAread a\nssh-ed25519 AAAAother b\n";
          },
        ]
      >,
      Invoke<typeof forgeAdmin>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof clone,
            args: [name: "acme/web", options: ReadOnly, out: typeof collect, json: false],
          ]
        >,
        "=",
        {
          message: "the root VM's keyring gave something that is not a public key for acme/web's read key";
          fix: "desolate doctor";
          code: 1;
        }
      >,
      Expect<Invoke<typeof forgeGot>, "=", []>,
    ]
  >;
}

export const fetch = async (name: string | undefined, out: Out, json: boolean) => {
  const repo = repoId(repoArg(name));
  const fetched = await rootctl("repo.fetch", { repo });
  out(
    json
      ? JSON.stringify(fetched)
      : `fetched ${repo}: ${fetched.branches} branch(es), ${fetched.lfsObjects} LFS object(s) in the mirror.`,
  );
};

export const repos = async (out: Out, json: boolean) => {
  const list = await rootctl("repo.list", {}, { quiet: true });
  if (json) return out(JSON.stringify(list));
  if (list.length === 0)
    return out("no repositories yet. Start with: desolate clone <owner>/<repo>");
  for (const r of list)
    out(
      // (A repository is cloned once fetched: root/repos.ts, cloned.)
      r.fetchedAt
        ? `${r.repo}  ${r.pushable ? "pushable" : r.anonymous ? "read-only (anonymous)" : "read-only"}  default ${r.defaultBranch ?? "?"}  fetched ${r.fetchedAt}`
        : `${r.repo}  not cloned yet: its clone has not finished. To finish it: ${cloneCommand(r.repo, r)}`,
    );
};

declare namespace repos {
  /** each repository the root holds; one whose clone has not finished says so, and how to
   *  finish it: the clone it was (here --no-push) again */
  export type Lists = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "repo.list": [
              {
                repo: "acme/api";
                pushable: true;
                anonymous: false;
                defaultBranch: "main";
                fetchedAt: "2026-11-16T12:00:00.000Z";
              },
              {
                repo: "acme/web";
                pushable: false;
                anonymous: false;
                defaultBranch: null;
                fetchedAt: null;
              },
            ];
          },
        ]
      >,
      Invoke<typeof repos, [out: typeof collect, json: false]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "acme/api  pushable  default main  fetched 2026-11-16T12:00:00.000Z",
        "acme/web  not cloned yet: its clone has not finished. To finish it: desolate clone acme/web --no-push",
      ]
    >
  >;
}

/** The keys the root holds, and a key's public half, for adding it to a forge by hand. */
export const keys = async (name: string | undefined, out: Out, json: boolean) => {
  const held = await rootctl("keys.list", {}, { quiet: true });
  if (!name) {
    if (json) return out(JSON.stringify(held));
    if (held.length === 0)
      return out(
        "the root holds no keys yet. `desolate clone <owner>/<repo>` makes a repository's.",
      );
    for (const key of held)
      out(
        `${key.repo}  ${key.role}${key.role === "write" ? "  (asks you before every push)" : ""}`,
      );
    return out("a key's public half: desolate keys <owner>/<repo>");
  }
  const repo = repoId(repoArg(name));
  const mine = held.filter((key) => key.repo === repo);
  if (mine.length === 0) refuse(`the root holds no key for ${repo}`, `desolate clone ${repo}`);
  const shown: { role: string; pubkey: string }[] = [];
  // Read from the keyring itself, as clone's are; shown whole, comment and all, which names
  // the repository it is for. (A role is read or write, or the list is refused: replies.ts.)
  for (const key of mine)
    shown.push({ role: key.role, pubkey: (await keyringKey(repo, key.role)).line });
  if (json) return out(JSON.stringify(shown));
  for (const key of shown)
    out(
      `${repo}  ${key.role} key (a deploy key${key.role === "write" ? " with write access" : ", read-only"}):\n  ${key.pubkey}`,
    );
  out("Only public halves are ever shown: the private halves do not leave the root's keyring.");
};

declare namespace keys {
  /** a key's public half, only for a repository the root holds a key for */
  export type NoneHeld = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<typeof rootAnswers, [answers: { "keys.list": [{ repo: "acme/api"; role: "read" }] }]>,
    ],
    Expect<
      Invoke<
        typeof refusalOf,
        [run: typeof keys, args: [name: "acme/web", out: typeof collect, json: false]]
      >,
      "=",
      { message: "the root holds no key for acme/web"; fix: "desolate clone acme/web"; code: 1 }
    >
  >;
  /** a key's public half is the keyring's own, whatever else the root's user would say */
  export type Shows = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "keys.list": [{ repo: "acme/web"; role: "read" }];
            "keys.pubkey": { pubkey: "ssh-ed25519 AAAAroots" };
          },
        ]
      >,
      Invoke<
        typeof keyringHolds,
        [
          files: {
            "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAread desolate-read:acme/web\n";
          },
        ]
      >,
      Invoke<typeof keys, [name: "acme/web", out: typeof collect, json: false]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "acme/web  read key (a deploy key, read-only):",
        "  ssh-ed25519 AAAAread desolate-read:acme/web",
        "Only public halves are ever shown: the private halves do not leave the root's keyring.",
      ]
    >
  >;
  /** a role that is neither read nor write names no file of the keyring's: refused */
  export type OtherRole = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [answers: { "keys.list": [{ repo: "acme/web"; role: "../read" }] }]
      >,
    ],
    Expect<
      Invoke<
        typeof refusalOf,
        [run: typeof keys, args: [name: "acme/web", out: typeof collect, json: false]]
      >,
      "matches",
      { message: "the root's answer to 'keys.list' is not in the form this Mac takes ([0].role)" }
    >
  >;
  /** which keys the root holds; a write key asks before every push */
  export type Lists = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "keys.list": [{ repo: "acme/web"; role: "read" }, { repo: "acme/web"; role: "write" }];
          },
        ]
      >,
      Invoke<typeof keys, [name: undefined, out: typeof collect, json: false]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "acme/web  read",
        "acme/web  write  (asks you before every push)",
        "a key's public half: desolate keys <owner>/<repo>",
      ]
    >
  >;
}

/** A deploy key as the forge lists it: its key (type and base64), its title, and whether it
 *  is read-only. */
type Listed = { id?: number; key: string; title: string; readOnly: boolean };

/** Two public keys are the same key when their base64 is: a forge drops the comment. */
const sameKey = (a: string, b: string) => a.split(" ")[1] === b.split(" ")[1];

/** The title clone gives a key (register), so a key desolate registered once can be told. */
const OURS = /^desolate (read|write) \(/;

/** What the forge has of the keys the root holds for a repository, one entry for each: a
 *  key is usable when it is on the repository, and a write key when it has write access.
 *  Then each key on the repository titled as desolate's that the root does not hold. */
export const compareKeys = (
  repo: string,
  held: Key[],
  listed: Listed[],
): { usable: boolean; lines: { text: string; fix?: string }[] } => {
  const page = `the repository's Settings > Deploy keys page (https://github.com/${repo}/settings/keys)`;
  const again = `desolate clone ${repo} --no-domain`;
  const lines: { text: string; fix?: string }[] = [];
  let usable = true;
  for (const key of held) {
    const there = listed.find((entry) => sameKey(entry.key, key.pubkey));
    if (!there) {
      usable = false;
      lines.push({
        text: `${key.role} key: not on ${repo}`,
        fix: `${again} registers it again (or a new one, if GitHub holds this one for another repository)`,
      });
    } else if (key.role === "write" && there.readOnly) {
      usable = false;
      lines.push({
        text: `write key: on ${repo} read-only, so GitHub refuses its pushes`,
        fix: `desolate keys ${repo} --renew replaces it with a new pair, registered with write access (or remove it on ${page}, then: ${again})`,
      });
    } else
      lines.push({
        text: `${key.role} key: registered on ${repo}${key.role === "write" ? ", with write access" : ""}`,
      });
  }
  for (const entry of listed)
    if (OURS.test(entry.title) && !held.some((key) => sameKey(key.pubkey, entry.key)))
      lines.push({
        text: `an old key is on ${repo}, titled '${entry.title.replace(/[^\x20-\x7e]/g, "?")}': the root does not hold it`,
        fix: `remove it on ${page}`,
      });
  return { usable, lines };
};

declare namespace compareKeys {
  type Read = { role: "read"; pubkey: "ssh-ed25519 AAAAread" };
  type Write = { role: "write"; pubkey: "ssh-ed25519 AAAAwrite" };
  type OnForge<K extends string, RO extends boolean> = {
    key: K;
    title: "desolate read (host 0a1b2c3d, desolate)";
    readOnly: RO;
  };
  /** both keys on the repository, the write key with write access: usable */
  export type InPlace = Table<
    typeof compareKeys,
    [
      [
        args: [
          repo: "acme/web",
          held: [Read, Write],
          listed: [
            OnForge<"ssh-ed25519 AAAAread", true>,
            {
              key: "ssh-ed25519 AAAAwrite";
              title: "desolate write (host 0a1b2c3d, desolate)";
              readOnly: false;
            },
            { key: "ssh-ed25519 AAAAsomeone"; title: "ci"; readOnly: true },
          ],
        ],
        expected: {
          usable: true;
          lines: [
            { text: "read key: registered on acme/web" },
            { text: "write key: registered on acme/web, with write access" },
          ];
        },
      ],
      [
        args: [repo: "acme/web", held: [Write], listed: [OnForge<"ssh-ed25519 AAAAwrite", true>]],
        expected: {
          usable: false;
          lines: [
            {
              text: "write key: on acme/web read-only, so GitHub refuses its pushes";
              fix: "desolate keys acme/web --renew replaces it with a new pair, registered with write access (or remove it on the repository's Settings > Deploy keys page (https://github.com/acme/web/settings/keys), then: desolate clone acme/web --no-domain)";
            },
          ];
        },
      ],
      [
        args: [repo: "acme/web", held: [Read], listed: [OnForge<"ssh-ed25519 AAAAold", true>]],
        expected: {
          usable: false;
          lines: [
            {
              text: "read key: not on acme/web";
              fix: "desolate clone acme/web --no-domain registers it again (or a new one, if GitHub holds this one for another repository)";
            },
            {
              text: "an old key is on acme/web, titled 'desolate read (host 0a1b2c3d, desolate)': the root does not hold it";
              fix: "remove it on the repository's Settings > Deploy keys page (https://github.com/acme/web/settings/keys)";
            },
          ];
        },
      ],
      [
        args: [
          repo: "acme/web",
          held: [Read],
          listed: [
            {
              key: "ssh-ed25519 AAAAread";
              title: "desolate read (host 0a1b2c3d, desolate)";
              readOnly: false;
            },
            { key: "ssh-ed25519 AAAAold"; title: "desolate write (\u001b[2J"; readOnly: false },
          ],
        ],
        expected: {
          usable: true;
          lines: [
            { text: "read key: registered on acme/web" },
            {
              text: "an old key is on acme/web, titled 'desolate write (?[2J': the root does not hold it";
              fix: "remove it on the repository's Settings > Deploy keys page (https://github.com/acme/web/settings/keys)";
            },
          ];
        },
      ],
    ]
  >;
}

/** The repository's deploy keys as the forge lists them. GitHub: the person's `gh`, which
 *  needs admin rights on the repository to see them. Stand-in: its admin's list-keys. */
const forgeKeys = async (repo: string): Promise<Listed[]> => {
  const standIn = config()!.forge.kind === "stand-in";
  const result = standIn
    ? await run(process.env.DESOLATE_FORGE_ADMIN ?? "false", ["list-keys", repo])
    : await run("gh", [
        "repo",
        "deploy-key",
        "list",
        "--repo",
        repo,
        "--json",
        "id,key,title,readOnly",
      ]);
  const why = result.stderr.trim().split("\n").pop() ?? "";
  if (result.code === 127 && !standIn)
    refuse(
      "listing a repository's deploy keys needs GitHub's CLI",
      `install gh and run \`gh auth login\`, then: desolate keys ${repo} --check`,
    );
  if (result.code !== 0 && /auth login|not logged in/i.test(why + result.stderr))
    refuse(
      `your gh is not logged in to GitHub, so ${repo}'s deploy keys cannot be listed. Nothing is wrong with the stack`,
      `gh auth login, then: desolate keys ${repo} --check`,
    );
  if (result.code !== 0 && /HTTP 40[34]|Not Found|admin/i.test(result.stderr))
    refuse(
      `GitHub does not show ${repo}'s deploy keys to your gh login: that needs admin rights on ${repo}. Nothing is wrong with the stack`,
      `someone who administers ${repo} can compare its Settings > Deploy keys page (https://github.com/${repo}/settings/keys) with: desolate keys ${repo}`,
    );
  if (result.code !== 0)
    refuse(`${repo}'s deploy keys could not be listed: ${why}`, `desolate keys ${repo} --check`);
  // For a repository with no deploy keys gh prints nothing at all, even with --json (2.93.0).
  let listed: unknown;
  try {
    listed = !standIn && result.stdout.trim() === "" ? [] : JSON.parse(result.stdout);
  } catch {}
  // gh names the field readOnly in its help and writes read_only (2.93.0): either is read.
  const keys = (Array.isArray(listed) ? listed : [null]).map((entry) => ({
    id: entry?.id,
    key: entry?.key,
    title: entry?.title,
    readOnly: entry?.readOnly ?? entry?.read_only,
  }));
  if (
    !Array.isArray(listed) ||
    !keys.every(
      (entry) =>
        (entry.id === undefined || typeof entry.id === "number") &&
        typeof entry.key === "string" &&
        typeof entry.title === "string" &&
        typeof entry.readOnly === "boolean",
    )
  )
    refuse(`the list of ${repo}'s deploy keys is not in the form gh gives`, "desolate doctor");
  return keys as Listed[];
};

/** Whether the keys the root holds for a repository are in place on the forge: each one, and
 *  any old desolate key still there. False when a key the root holds is not usable. */
export const checkKeys = async (name: string | undefined, out: Out, json: boolean) => {
  const repo = repoId(repoArg(name));
  const mine = (await rootctl("keys.list", {}, { quiet: true })).filter((key) => key.repo === repo);
  if (mine.length === 0) refuse(`the root holds no key for ${repo}`, `desolate clone ${repo}`);
  const held: Key[] = [];
  for (const key of mine)
    held.push({ role: key.role, pubkey: (await keyringKey(repo, key.role)).key });
  const checked = compareKeys(repo, held, await forgeKeys(repo));
  if (json) out(JSON.stringify({ repo, ...checked }));
  else
    for (const line of checked.lines) out(`${line.text}${line.fix ? `\n  next: ${line.fix}` : ""}`);
  return checked.usable;
};

declare namespace checkKeys {
  /** the keyring's keys, compared with what the forge lists for the repository: a write key
   *  that is read-only there is not usable, and the answer is false */
  export type ReadOnlyWrite = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "keys.list": [{ repo: "acme/web"; role: "read" }, { repo: "acme/web"; role: "write" }];
          },
        ]
      >,
      Invoke<
        typeof keyringHolds,
        [
          files: {
            "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAread desolate-read:acme/web\n";
            "/var/lib/desolate-root/keyring/acme/web/write.pub": "ssh-ed25519 AAAAwrite desolate-write:acme/web\n";
          },
        ]
      >,
      Invoke<
        typeof forgeAdmin,
        [
          listed: [
            { key: "ssh-ed25519 AAAAread"; title: "desolate read (stand-in)"; readOnly: true },
            { key: "ssh-ed25519 AAAAwrite"; title: "desolate write (stand-in)"; readOnly: true },
          ],
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof checkKeys, [name: "acme/web", out: typeof collect, json: false]>,
        "=",
        false
      >,
      Expect<
        Invoke<typeof said>,
        "=",
        [
          "read key: registered on acme/web",
          "write key: on acme/web read-only, so GitHub refuses its pushes",
          "  next: desolate keys acme/web --renew replaces it with a new pair, registered with write access (or remove it on the repository's Settings > Deploy keys page (https://github.com/acme/web/settings/keys), then: desolate clone acme/web --no-domain)",
        ]
      >,
      Expect<Invoke<typeof forgeGot>, "=", ["list-keys acme/web"]>,
    ]
  >;
  /** a forge that cannot list the keys is not a key that is missing: refused, saying why */
  export type CannotList = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<typeof rootAnswers, [answers: { "keys.list": [{ repo: "acme/web"; role: "read" }] }]>,
      Invoke<
        typeof keyringHolds,
        [
          files: {
            "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAread desolate-read:acme/web\n";
          },
        ]
      >,
      Invoke<typeof forgeAdmin, [listed: [{ key: "ssh-ed25519 AAAAread" }]]>,
    ],
    Expect<
      Invoke<
        typeof refusalOf,
        [run: typeof checkKeys, args: [name: "acme/web", out: typeof collect, json: false]]
      >,
      "=",
      {
        message: "the list of acme/web's deploy keys is not in the form gh gives";
        fix: "desolate doctor";
        code: 1;
      }
    >
  >;
  /** a repository on GitHub with no deploy keys at all, for which gh prints nothing: each key
   *  the root holds is not on it, and the answer says how to register it again */
  export type NoneOnGitHub = Given<
    [
      Mock<"./stack.ts", typeof githubStack>,
      Invoke<typeof rootAnswers, [answers: { "keys.list": [{ repo: "acme/web"; role: "read" }] }]>,
      Invoke<
        typeof keyringHolds,
        [
          files: {
            "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAread desolate-read:acme/web\n";
          },
        ]
      >,
      Invoke<typeof ghNoKeys>,
    ],
    [
      Expect<
        Invoke<typeof checkKeys, [name: "acme/web", out: typeof collect, json: false]>,
        "=",
        false
      >,
      Expect<
        Invoke<typeof said>,
        "=",
        [
          "read key: not on acme/web",
          "  next: desolate clone acme/web --no-domain registers it again (or a new one, if GitHub holds this one for another repository)",
        ]
      >,
    ]
  >;
}

/** One step of a renewal (root/keyring-renew.ts) for the roles named, through the host's own
 *  way in as root in the root VM, which hands it to the keyring's user; never through the
 *  root's ordinary user. The keyring's own files decide what is left. For each role, the new
 *  public half not yet switched to and the old one not yet removed from the forge. `again` is
 *  the command that finishes a step that stopped. */
const renewStep = async (
  repo: string,
  step: "make" | "switch" | "done",
  asked: Role[],
  again: string,
) => {
  const result = await backend().exec(
    ROOT_VM,
    [
      // As root hands work to the pusher and the reviewer (root/start.sh, root/review-ask.ts):
      // nothing of root's environment goes, and the code is root's own copy, since the
      // keyring's user, in its own group here, does not enter the folder the shares are in.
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
      step,
      repo,
      asked.join(","),
    ],
    { root: true, maxBytes: 16_384, timeoutMs: 60_000 },
  );
  let said: unknown;
  try {
    said = JSON.parse(result.stdout);
  } catch {}
  const half = (value: unknown) =>
    value === null ? null : typeof value === "string" ? (publicKey(value) ?? false) : false;
  const roles = Array.isArray(said)
    ? said.map((entry) => ({
        role: entry?.role as Role,
        next: half(entry?.next),
        old: half(entry?.old),
      }))
    : [];
  if (
    result.code !== 0 ||
    roles.length !== asked.length ||
    roles.some(
      (entry, at) => entry.role !== asked[at] || entry.next === false || entry.old === false,
    )
  )
    refuse(
      `the root VM's keyring did not ${step === "make" ? "make the new keys" : step === "switch" ? "switch to the new keys" : "finish the renewal"} for ${repo}: ${result.stderr.trim().split("\n").pop() ?? ""}`,
      `${again} (it finishes from where it stopped); if it says the same: desolate doctor`,
    );
  return roles as { role: Role; next: { key: string } | null; old: { key: string } | null }[];
};

/** Remove one deploy key from the repository, by the forge's id for it. */
const unregister = async (repo: string, role: Role, id: number, again: string) => {
  const result =
    config()!.forge.kind === "stand-in"
      ? await run(process.env.DESOLATE_FORGE_ADMIN ?? "false", ["delete-key", repo, String(id)])
      : await run("gh", ["repo", "deploy-key", "delete", String(id), "--repo", repo]);
  if (result.code !== 0)
    refuse(
      `GitHub did not remove the old ${role} key from ${repo}: ${result.stderr.trim().split("\n").pop() ?? ""}`,
      `${again} (it finishes from here), or remove it on ${repo}'s Settings > Deploy keys page (https://github.com/${repo}/settings/keys)`,
    );
};

/** A new key pair in place of each of the repository's keys the root holds: the new public
 *  halves registered on the forge, the keyring switched to the new keys, then the old ones
 *  removed from the forge (only a key whose text is the old public half, as the keyring's
 *  user printed it). Each step is done before the next begins, so the repository always has a
 *  working key, and a run that stopped anywhere is finished by the next. Keys are the
 *  repository's, not a domain's: every domain with it uses the new ones. */
export const renewKeys = async (name: string | undefined, out: Out) => {
  const repo = repoId(repoArg(name));
  // A role is renewed only when its present key is on the repository, as the Mac itself reads
  // both: the keyring's file as root, and the forge's list with the person's own gh. A key
  // the root holds for a role the repository never had (a write key of a --no-push clone) is
  // never registered by a renewal.
  const held: { role: Role; key: string }[] = [];
  for (const role of ["read", "write"] as const) {
    const key = await heldKey(repo, role);
    if (key) held.push({ role, key: key.key });
  }
  if (held.length === 0) refuse(`the root holds no key for ${repo}`, `desolate clone ${repo}`);
  const listed = await forgeKeys(repo);
  const roles = held
    .filter((key) => listed.some((there) => sameKey(there.key, key.key)))
    .map((key) => key.role);
  if (roles.length === 0)
    refuse(
      `none of the keys the root holds for ${repo} is on ${repo}, so there is nothing to replace`,
      `desolate keys ${repo} --check   (it says what to do)`,
    );
  for (const key of held)
    if (!roles.includes(key.role))
      out(`  ${key.role} key: not on ${repo}, so not renewed (desolate keys ${repo} --check)`);
  await replaceKeys(
    repo,
    roles,
    out,
    `desolate keys ${repo} --renew`,
    `renewing needs a gh login that administers ${repo} (gh auth login), then: desolate keys ${repo} --renew. Nothing was switched: the present keys still work`,
  );
  const domains = (await rootctl("domain.list", {}, { quiet: true })).domains
    .filter((domain) => domain.repos.includes(repo))
    .map((domain) => domain.slug);
  out(
    `renewed the keys of ${repo}. Keys are the repository's, so every domain with it uses the new ones${domains.length > 0 ? `: ${domains.join(", ")}` : ""}.`,
  );
};

/** A new key pair in place of the one the root holds, for each role named: the new public
 *  half registered on the forge, the keyring switched to the new keys, then the old ones
 *  removed from the forge where they are on it. `again` is the command that finishes a run
 *  that stopped; `refused` is register's. */
const replaceKeys = async (
  repo: string,
  roles: Role[],
  out: Out,
  again: string,
  refused?: string,
) => {
  for (const made of await renewStep(repo, "make", roles, again))
    if (made.next) {
      const how = await register(repo, { role: made.role, pubkey: made.next.key }, refused);
      if (how === "elsewhere")
        refuse(
          `GitHub holds the new ${made.role} key for another repository or account, so ${repo} cannot take it`,
          `remove it where it is (GitHub does not say where), then: ${again}`,
        );
      out(`  new ${made.role} key: ${how}`);
    }
  const switched = await renewStep(repo, "switch", roles, again);
  out("  the keyring holds the new keys, and no longer the old");
  const old = switched.filter((entry) => entry.old);
  const now = old.length > 0 ? await forgeKeys(repo) : [];
  for (const entry of old) {
    const there = now.filter((key) => sameKey(key.key, entry.old!.key));
    for (const key of there) {
      if (typeof key.id !== "number")
        refuse(
          `GitHub's list of ${repo}'s deploy keys gave no id for the old ${entry.role} key`,
          "desolate doctor",
        );
      await unregister(repo, entry.role, key.id!, again);
    }
    out(`  old ${entry.role} key: ${there.length > 0 ? `removed from ${repo}` : `not on ${repo}`}`);
  }
  await renewStep(repo, "done", roles, again);
};

declare namespace renewKeys {
  type Domains = {
    "domain.list": [
      {
        slug: "acme--web";
        title: "acme/web";
        repos: ["acme/web"];
        createdAt: "2026-11-16T09:00:00.000Z";
        workspaces: [];
      },
      {
        slug: "work";
        title: "work";
        repos: ["acme/web", "acme/api"];
        createdAt: "2026-11-16T09:00:00.000Z";
        workspaces: [];
      },
      {
        slug: "other";
        title: "other";
        repos: ["acme/api"];
        createdAt: "2026-11-16T09:00:00.000Z";
        workspaces: [];
      },
    ];
  };
  /** The keyring's present public halves, as root reads them. */
  type Halves = {
    "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAoldread desolate-read:acme/web\n";
    "/var/lib/desolate-root/keyring/acme/web/write.pub": "ssh-ed25519 AAAAoldwrite desolate-write:acme/web\n";
  };
  type Made = {
    code: 0;
    stdout: '[{"role":"read","next":"ssh-ed25519 AAAAnewread desolate-read:acme/web","old":null},{"role":"write","next":"ssh-ed25519 AAAAnewwrite desolate-write:acme/web","old":null}]';
  };
  type Switched = {
    code: 0;
    stdout: '[{"role":"read","next":null,"old":"ssh-ed25519 AAAAoldread desolate-read:acme/web"},{"role":"write","next":null,"old":"ssh-ed25519 AAAAoldwrite desolate-write:acme/web"}]';
  };
  type Done = {
    code: 0;
    stdout: '[{"role":"read","next":null,"old":null},{"role":"write","next":null,"old":null}]';
  };
  type OldRead = {
    id: 11;
    key: "ssh-ed25519 AAAAoldread";
    title: "desolate read (stand-in)";
    readOnly: true;
  };
  type SomeoneElse = {
    id: 13;
    key: "ssh-ed25519 AAAAsomeoneelse";
    title: "desolate read (host 0a1b2c3d, desolate)";
    readOnly: true;
  };
  type OnForge = [
    OldRead,
    {
      id: 12;
      key: "ssh-ed25519 AAAAoldwrite";
      title: "desolate write (stand-in)";
      readOnly: false;
    },
    SomeoneElse,
  ];
  /** the new keys are registered first, then the keyring switches, then the forge loses only
   *  the keys whose text is the old public halves the keyring's user printed: a key merely
   *  titled as desolate's stays. Every domain with the repository is named. */
  export type Renews = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<typeof rootAnswers, [answers: Domains]>,
      Invoke<typeof keyringHolds, [files: Halves]>,
      Invoke<typeof keyringRenews, [steps: { make: Made; switch: Switched; done: Done }]>,
      Invoke<typeof forgeAdmin, [listed: OnForge]>,
      Invoke<typeof renewKeys, [name: "acme/web", out: typeof collect]>,
    ],
    [
      Expect<
        Invoke<typeof keyringAsked>,
        "=",
        ["make acme/web read,write", "switch acme/web read,write", "done acme/web read,write"]
      >,
      Expect<
        Invoke<typeof forgeGot>,
        "=",
        [
          "list-keys acme/web",
          "add-key acme/web read ssh-ed25519 AAAAnewread",
          "add-key acme/web write ssh-ed25519 AAAAnewwrite",
          "list-keys acme/web",
          "delete-key acme/web 11",
          "delete-key acme/web 12",
        ]
      >,
      Expect<
        Invoke<typeof said>,
        "=",
        [
          "  new read key: registered",
          "  new write key: registered",
          "  the keyring holds the new keys, and no longer the old",
          "  old read key: removed from acme/web",
          "  old write key: removed from acme/web",
          "renewed the keys of acme/web. Keys are the repository's, so every domain with it uses the new ones: acme--web, work.",
        ]
      >,
    ]
  >;
  /** only a role whose present key is on the repository is renewed: a write key the root holds
   *  that the repository does not have is not asked of the keyring, and nothing with write
   *  access is registered. It is said, with where to look. */
  export type OnlyWhatIsThere = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<typeof rootAnswers, [answers: Domains]>,
      Invoke<typeof keyringHolds, [files: Halves]>,
      Invoke<
        typeof keyringRenews,
        [
          steps: {
            make: {
              code: 0;
              stdout: '[{"role":"read","next":"ssh-ed25519 AAAAnewread desolate-read:acme/web","old":null}]';
            };
            switch: {
              code: 0;
              stdout: '[{"role":"read","next":null,"old":"ssh-ed25519 AAAAoldread desolate-read:acme/web"}]';
            };
            done: { code: 0; stdout: '[{"role":"read","next":null,"old":null}]' };
          },
        ]
      >,
      Invoke<typeof forgeAdmin, [listed: [OldRead, SomeoneElse]]>,
      Invoke<typeof renewKeys, [name: "acme/web", out: typeof collect]>,
    ],
    [
      Expect<
        Invoke<typeof keyringAsked>,
        "=",
        ["make acme/web read", "switch acme/web read", "done acme/web read"]
      >,
      Expect<
        Invoke<typeof forgeGot>,
        "=",
        [
          "list-keys acme/web",
          "add-key acme/web read ssh-ed25519 AAAAnewread",
          "list-keys acme/web",
          "delete-key acme/web 11",
        ]
      >,
      Expect<
        Invoke<typeof said>,
        "=",
        [
          "  write key: not on acme/web, so not renewed (desolate keys acme/web --check)",
          "  new read key: registered",
          "  the keyring holds the new keys, and no longer the old",
          "  old read key: removed from acme/web",
          "renewed the keys of acme/web. Keys are the repository's, so every domain with it uses the new ones: acme--web, work.",
        ]
      >,
    ]
  >;
  /** keys the root holds, none of them on the repository: nothing to replace, refused, and the
   *  forge is asked nothing but its list */
  export type NoneThere = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<typeof rootAnswers, [answers: Domains]>,
      Invoke<typeof keyringHolds, [files: Halves]>,
      Invoke<typeof keyringRenews, [steps: { make: Made; switch: Switched; done: Done }]>,
      Invoke<typeof forgeAdmin, [listed: [SomeoneElse]]>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [run: typeof renewKeys, args: [name: "acme/web", out: typeof collect]]
        >,
        "=",
        {
          message: "none of the keys the root holds for acme/web is on acme/web, so there is nothing to replace";
          fix: "desolate keys acme/web --check   (it says what to do)";
          code: 1;
        }
      >,
      Expect<Invoke<typeof forgeGot>, "=", ["list-keys acme/web"]>,
      Expect<Invoke<typeof keyringAsked>, "=", []>,
    ]
  >;
  /** what the keyring printed is a public key or nothing: anything else stops the renewal
   *  before the forge is given it */
  export type NotAKey = Given<
    [
      Mock<"./stack.ts", typeof standInStack>,
      Invoke<typeof rootAnswers, [answers: Domains]>,
      Invoke<
        typeof keyringHolds,
        [
          files: {
            "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAoldread desolate-read:acme/web\n";
          },
        ]
      >,
      Invoke<
        typeof keyringRenews,
        [
          steps: {
            make: {
              code: 0;
              stdout: '[{"role":"read","next":"ssh-ed25519 AAAAa x\\nssh-ed25519 AAAAb y","old":null}]';
            };
          },
        ]
      >,
      Invoke<typeof forgeAdmin, [listed: [OldRead]]>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [run: typeof renewKeys, args: [name: "acme/web", out: typeof collect]]
        >,
        "matches",
        { message: "the root VM's keyring did not make the new keys for acme/web: " }
      >,
      Expect<Invoke<typeof forgeGot>, "=", ["list-keys acme/web"]>,
    ]
  >;
  /** a new key GitHub will not take (the gh login does not administer the repository) stops
   *  the renewal before anything is switched, saying so: not a clone's way of adding keys */
  export type NotTaken = Given<
    [
      Mock<"./stack.ts", typeof githubStack>,
      Invoke<typeof rootAnswers, [answers: Domains]>,
      Invoke<
        typeof keyringHolds,
        [
          files: {
            "/var/lib/desolate-root/keyring/acme/web/read.pub": "ssh-ed25519 AAAAoldread desolate-read:acme/web\n";
          },
        ]
      >,
      Invoke<
        typeof keyringRenews,
        [
          steps: {
            make: {
              code: 0;
              stdout: '[{"role":"read","next":"ssh-ed25519 AAAAnewread desolate-read:acme/web","old":null}]';
            };
          },
        ]
      >,
      Invoke<typeof ghRefusesAdd, [listed: [OldRead]]>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [run: typeof renewKeys, args: [name: "acme/web", out: typeof collect]]
        >,
        "=",
        {
          message: "GitHub refused the read deploy key for acme/web: HTTP 403: Resource not accessible by integration";
          fix: "renewing needs a gh login that administers acme/web (gh auth login), then: desolate keys acme/web --renew. Nothing was switched: the present keys still work";
          code: 1;
        }
      >,
      Expect<Invoke<typeof keyringAsked>, "=", ["make acme/web read"]>,
    ]
  >;
}
