// The forge's address and host key, in root's own directory, for the pusher and the reviewer.
//
//   node forge-pin.ts        (as root, by the host, at every bootstrap; the forge on stdin)
//
// The root's user keeps a copy of its own for fetching (ops.ts, `forge.set`), and could
// rewrite it: the pusher, which holds the write key's agent, and the reviewer read this one
// instead (forgeAddress), so the root's user cannot aim a push, or the reviewer's look at the
// remote, at a host of its choosing. Written by root, 0644, by rename.
import * as fs from "node:fs";
import { PINNED_FORGE } from "./layout.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Given,
  Invoke,
  Table,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { emptyRoot, writeJsonIn } from "../.harness/root-state.ts";

type Address = { user: string; host: string; port: number };

/** A forge's ssh address as three checked words, or null: a user and a host that ssh reads as
 *  one word each and never as an option (they go into `user@host` and an ssh:// URL), and a
 *  port. The one rule for what is pinned (pinnedOf) and for what is read back (forgeAddress).
 *  {@link addressOf.Words} */
export const addressOf = (ssh: unknown): Address | null => {
  const { user, host, port } = (ssh ?? {}) as Record<string, unknown>;
  return typeof user === "string" &&
    /^[a-z_][a-z0-9_-]*$/.test(user) &&
    typeof host === "string" &&
    /^[A-Za-z0-9.-]+$/.test(host) &&
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
    ? { user, host, port }
    : null;
};

declare namespace addressOf {
  // The pusher's reader and the reviewer's copy of it ran the same three patterns, and
  // differed only where the copy threw a TypeError (no `ssh`). Both took a port out of range,
  // which the writer refused, and a user or host that was not text but read as text (`123`,
  // `["github.com"]`): refused here, by all three.
  /** a user, a host and a port that ssh reads as exactly those, or null */
  export type Words = Table<
    typeof addressOf,
    [
      [
        args: [ssh: { user: "git"; host: "github.com"; port: 22 }],
        expected: { user: "git"; host: "github.com"; port: 22 },
      ],
      /** case is the resolver's: a host in capitals is the same host */
      [
        args: [ssh: { user: "git"; host: "GitHub.COM"; port: 22 }],
        expected: { user: "git"; host: "GitHub.COM"; port: 22 },
      ],
      [
        args: [ssh: { user: "git"; host: "192.0.2.1"; port: 2222 }],
        expected: { user: "git"; host: "192.0.2.1"; port: 2222 },
      ],
      /** an address written as git writes one is not three words: scp-like, a port or a user
       *  in the host, a URL, an IPv6 literal */
      [args: [ssh: { user: "git"; host: "github.com:acme/app.git"; port: 22 }], expected: null],
      [args: [ssh: { user: "git"; host: "github.com:22"; port: 22 }], expected: null],
      [args: [ssh: { user: "git"; host: "git@github.com"; port: 22 }], expected: null],
      [args: [ssh: { user: "git@github.com"; host: "github.com"; port: 22 }], expected: null],
      [args: [ssh: { user: "git"; host: "ssh://github.com"; port: 22 }], expected: null],
      [args: [ssh: { user: "git"; host: "[::1]"; port: 22 }], expected: null],
      /** read as an ssh option, or as two words */
      [args: [ssh: { user: "-oProxyCommand=sh"; host: "github.com"; port: 22 }], expected: null],
      [args: [ssh: { user: "git"; host: "github.com evil.example"; port: 22 }], expected: null],
      [args: [ssh: { user: "Git"; host: "github.com"; port: 22 }], expected: null],
      /** a port that is not one */
      [args: [ssh: { user: "git"; host: "github.com"; port: "22" }], expected: null],
      [args: [ssh: { user: "git"; host: "github.com"; port: 22.5 }], expected: null],
      [args: [ssh: { user: "git"; host: "github.com"; port: 0 }], expected: null],
      [args: [ssh: { user: "git"; host: "github.com"; port: 65536 }], expected: null],
      /** text only: the readers took these, as "123" and "github.com" */
      [args: [ssh: { user: "git"; host: 123; port: 22 }], expected: null],
      [args: [ssh: { user: "git"; host: ["github.com"]; port: 22 }], expected: null],
      [args: [ssh: { user: ["git"]; host: "github.com"; port: 22 }], expected: null],
      /** no address at all: the reviewer's copy threw a TypeError here */
      [args: [ssh: undefined], expected: null],
      [args: [ssh: null], expected: null],
    ]
  >;
}

/** The forge's address, from root's own copy (the host writes it, as root, above): the root's
 *  user cannot aim a push, or the reviewer, elsewhere. {@link forgeAddress.Reads}
 *  {@link forgeAddress.Refuses} */
export const forgeAddress = (): Address => {
  const pinned = JSON.parse(fs.readFileSync(PINNED_FORGE.config, "utf8")) as { ssh?: unknown };
  const address = addressOf(pinned?.ssh);
  if (!address) throw new Error("the forge's address is not well formed");
  return address;
};

declare namespace forgeAddress {
  type Fresh = Invoke<typeof emptyRoot>;
  /** where a push goes is root's copy of the forge, read as three checked words
   *  @incident 2026-11-12-pusher-parsed-nothing */
  export type Reads = Given<
    [
      Fresh,
      Invoke<
        typeof writeJsonIn,
        [
          where: "sys",
          name: "forge.json",
          value: { kind: "github"; ssh: { user: "git"; host: "github.com"; port: 22 } },
        ]
      >,
    ],
    Expect<Invoke<typeof forgeAddress>, "=", { user: "git"; host: "github.com"; port: 22 }>
  >;
  /** a file with no address in it is refused, as is one whose words are not (addressOf) */
  export type Refuses = [
    Given<
      [
        Fresh,
        Invoke<typeof writeJsonIn, [where: "sys", name: "forge.json", value: { kind: "github" }]>,
      ],
      Throws<Invoke<typeof forgeAddress>, "the forge's address is not well formed">
    >,
    Given<
      [
        Fresh,
        Invoke<
          typeof writeJsonIn,
          [
            where: "sys",
            name: "forge.json",
            value: { ssh: { user: "-oProxyCommand=sh"; host: "github.com"; port: 22 } },
          ]
        >,
      ],
      Throws<Invoke<typeof forgeAddress>, "the forge's address is not well formed">
    >,
  ];
}

/** What root pins, from the forge the host gave (JSON): the address, as three checked words
 *  (addressOf), and its host keys, as known_hosts lines. Anything else is refused, said why. */
export const pinnedOf = (text: string): { config: string; knownHosts: string } => {
  const forge = JSON.parse(text) as { kind?: string; ssh?: unknown; knownHosts?: string };
  const ssh = addressOf(forge.ssh);
  if ((forge.kind !== "github" && forge.kind !== "stand-in") || !ssh)
    throw new Error("the forge is {kind, ssh:{user,host,port}, knownHosts}");
  const known = String(forge.knownHosts ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (
    known.length === 0 ||
    known.some((line) => /[^\x20-\x7e]/.test(line) || line.split(/\s+/).length < 3)
  )
    throw new Error("the forge's host keys are known_hosts lines");
  return {
    config: JSON.stringify({ kind: forge.kind, ssh }, null, 2) + "\n",
    knownHosts: known.join("\n") + "\n",
  };
};

declare namespace pinnedOf {
  /** the address alone (nothing else the host sent), and the host keys without comments or blanks */
  export type Pins = Expect<
    Invoke<
      typeof pinnedOf,
      [
        text: '{"kind":"github","ssh":{"user":"git","host":"github.com","port":22,"extra":"x"},"knownHosts":"# GitHub\\n\\ngithub.com ssh-ed25519 AAAA\\n","token":"t"}',
      ]
    >,
    "=",
    {
      config: '{\n  "kind": "github",\n  "ssh": {\n    "user": "git",\n    "host": "github.com",\n    "port": 22\n  }\n}\n';
      knownHosts: "github.com ssh-ed25519 AAAA\n";
    }
  >;
  /** an address that is not three words (addressOf has them all), another kind of forge: not
   *  pinned */
  export type BadAddress = [
    Throws<
      Invoke<
        typeof pinnedOf,
        [
          text: '{"kind":"github","ssh":{"user":"-oProxyCommand=sh","host":"github.com","port":22},"knownHosts":"github.com ssh-ed25519 AAAA"}',
        ]
      >,
      "the forge is {kind, ssh:{user,host,port}, knownHosts}"
    >,
    Throws<
      Invoke<
        typeof pinnedOf,
        [
          text: '{"kind":"gitlab","ssh":{"user":"git","host":"gitlab.com","port":22},"knownHosts":"gitlab.com ssh-ed25519 AAAA"}',
        ]
      >,
      "the forge is {kind, ssh:{user,host,port}, knownHosts}"
    >,
  ];
  /** no host key (nothing is learned on first use), or a line that is not one */
  export type BadKeys = [
    Throws<
      Invoke<
        typeof pinnedOf,
        [
          text: '{"kind":"github","ssh":{"user":"git","host":"github.com","port":22},"knownHosts":"# none\\n"}',
        ]
      >,
      "the forge's host keys are known_hosts lines"
    >,
    Throws<
      Invoke<
        typeof pinnedOf,
        [
          text: '{"kind":"github","ssh":{"user":"git","host":"github.com","port":22},"knownHosts":"github.com AAAA"}',
        ]
      >,
      "the forge's host keys are known_hosts lines"
    >,
    Throws<
      Invoke<
        typeof pinnedOf,
        [
          text: '{"kind":"github","ssh":{"user":"git","host":"github.com","port":22},"knownHosts":"github.com ssh-ed25519 AAAA\\u001b[2J"}',
        ]
      >,
      "the forge's host keys are known_hosts lines"
    >,
  ];
}

const main = async () => {
  if (process.getuid!() !== 0)
    throw new Error("forge-pin.ts runs as root, from the host's own way in");
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const pinned = pinnedOf(text);
  const put = (file: string, content: string) => {
    const temp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(temp, content, { mode: 0o644 });
    fs.chownSync(temp, 0, 0);
    fs.chmodSync(temp, 0o644);
    fs.renameSync(temp, file);
  };
  put(PINNED_FORGE.config, pinned.config);
  put(PINNED_FORGE.knownHosts, pinned.knownHosts);
  process.stdout.write(JSON.stringify({ ok: true }) + "\n");
};

// Run by the host as root, at every bootstrap (host/stack.ts: node with this file's path, the
// forge on stdin); imported, it does nothing.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname)
  main().catch((error: Error) => {
    process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + "\n");
    process.exit(1);
  });
