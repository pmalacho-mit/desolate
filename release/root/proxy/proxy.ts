// A workspace's proxy (section 4.3). One instance per running workspace, in the root VM,
// reached only over that workspace's link. Which instance a connection arrives at is what
// attributes it: `domain=<d> workspace=<w>` comes from this process's arguments, never from
// anything the workspace says.
//
//   node proxy.ts <port> <domain> <workspace>
//
// It speaks one thing: `CONNECT <name>:<80|443>`. For each it
//   - refuses a destination that is not a hostname, or a port other than 80 and 443;
//   - applies the DOMAIN's network rules (open, or enforce an allowlist of hosts);
//   - resolves the name itself, outside the workspace, and refuses an internal address
//     (loopback, private, link-local, CGNAT, metadata) unless its rules name that very
//     address; then connects to the address it checked, not to the name again;
//   - audits the verdict.
//
// SECRETS (Phase 4): this process never sees one. A connection to port 443 of a host that
// one of the domain's secrets names is handed, after every check above, to the domain's
// secrets proxy (secrets.ts, secrets_addon.py), with the name and the ADDRESS checked here:
// that proxy terminates TLS for that name only, substitutes placeholders, and connects to
// that address, never resolving again. Every other connection stays end-to-end TLS between
// the workspace and the real server, and so does one the workspace asks to that may (routeOf).
import { lookup } from "node:dns/promises";
import * as fs from "node:fs";
import { connect, createServer, isIP } from "node:net";
import { destinationOf, readHead, refusal } from "../../shared/connect.ts";
import type { Socket } from "node:net";
import { isSlug } from "../../shared/names.ts";
import { valueOf } from "../../shared/settings.ts";
import { sniffSocket } from "../../shared/sniff.ts";
import { printable } from "../../shared/text.ts";
import type { Sniffed } from "../../shared/sniff.ts";
import { ROOT } from "../layout.ts";
import type { Running } from "./secrets.ts";
import {
  linkTokenFile,
  listenerUid,
  proxyOutDir,
  readLinkToken,
  readPlainJson,
  VM_NAME,
} from "./as-proxy.ts";
import { AUDIT_MIB, auditWriter } from "./audit.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

const [, , socketArg, domain, workspace] = process.argv;
/** Run as a proxy (manage.ts starts one: node with this file's path), not imported. */
const running = Boolean(
  process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname,
);
// The domain names this proxy's directories: a slug, or nothing at all. Its socket is in
// its domain's out/ (root/proxy-user.sh): there and nowhere else.
if (
  running &&
  process.argv[1]?.endsWith("proxy.ts") &&
  (!isSlug(domain) ||
    !(socketArg ?? "").startsWith(`${ROOT.proxies}/out/${domain}/`) ||
    !(socketArg ?? "").endsWith(".sock") ||
    !VM_NAME.test((socketArg ?? "").slice(`${ROOT.proxies}/out/${domain}/`.length, -5)))
) {
  console.error(
    "proxy.ts: usage: proxy.ts <its socket, in its domain's out/> <domain> <workspace>",
  );
  process.exit(2);
}
// What it reads is its domain's directory, and what it writes is its domain's proxies' own
// (as-proxy.ts; it runs as that domain's proxies' user).
const DOMAIN_DIR = `${ROOT.proxies}/domains/${domain}`;
/** A domain's network rules. `heldMiB`: its own bound on a body its secrets proxy holds
 *  whole (secrets.ts's HELD_MIB when not set). `internal`: internal addresses it may reach.
 *  No command writes them; the tests' harness does, as root, for the stand-in forge's private
 *  address. Outside a test run the root's wall rejects private ranges anyway (root/wall.sh). */
export type Policy = {
  mode: "open" | "enforce";
  hosts: string[];
  internal?: unknown;
  heldMiB?: number;
};
const policy = (): Policy => ({
  mode: "open",
  hosts: [],
  ...readPlainJson<Partial<Policy>>(`${DOMAIN_DIR}/policy.json`, {}),
});

// Its lines go to the domain's log, which every proxy of the domain writes (audit.ts): kept
// to the budget the root started it with.
const write = running
  ? auditWriter(proxyOutDir(domain!), valueOf(AUDIT_MIB) * 1024 * 1024)
  : () => {};
const audit = (entry: Record<string, unknown>) =>
  write({ time: new Date().toISOString(), domain, workspace, ...entry });

/** Bounds on what a workspace says, which reaches the audit log, past its CONNECT's head
 *  (shared/connect.ts, HEAD). A workspace is not trusted (R7), and each is the size of what
 *  holds it: */
export const ASKED = {
  /** How long its first bytes may take, under an allowlist, in ms: the TLS hello or the HTTP
   *  request a client sends as soon as its tunnel is up. Until they come the connection is
   *  held, unchecked and carrying nothing. */
  firstBytesMs: 10_000,
  /** A name or a target as the workspace sent it, in characters, in a reason or the log: a
   *  hostname is 253 at most, and 100 is more than one a person reads as a name. */
  nameChars: 100,
} as const;

/** Addresses a workspace must never be carried to: this machine, the LAN, link-local,
 *  carrier NAT, cloud metadata, multicast, and anything that is not a public unicast IPv4. */
export const isInternal = (address: string): boolean => {
  if (isIP(address) !== 4) return true;
  const [a, b] = address.split(".").map(Number) as [number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
};

/** `*.example.com` matches any depth below example.com, never example.com itself. */
export const hostAllowed = (host: string, patterns: string[]): boolean =>
  patterns.some((pattern) =>
    pattern.startsWith("*.")
      ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1
      : host === pattern,
  );

declare namespace isInternal {
  /** a public address is carried to */
  export type Public = Table<
    typeof isInternal,
    [
      [args: [address: "140.82.112.3"], expected: false],
      [args: [address: "8.8.8.8"], expected: false],
      [args: [address: "172.32.0.1"], expected: false],
    ]
  >;
  /** this machine, the LAN, link-local and cloud metadata, carrier NAT, the proxies' own
   *  placeholder range, multicast, and anything that is not IPv4
   *  @principle P5 */
  export type Internal = Table<
    typeof isInternal,
    [
      [args: [address: "127.0.0.1"], expected: true],
      [args: [address: "10.0.0.5"], expected: true],
      [args: [address: "172.16.0.1"], expected: true],
      [args: [address: "192.168.1.1"], expected: true],
      [args: [address: "169.254.169.254"], expected: true],
      [args: [address: "100.64.0.1"], expected: true],
      [args: [address: "198.18.0.1"], expected: true],
      [args: [address: "0.0.0.0"], expected: true],
      [args: [address: "224.0.0.1"], expected: true],
      [args: [address: "::1"], expected: true],
      [args: [address: "example.com"], expected: true],
    ]
  >;
}

declare namespace hostAllowed {
  /** a name, or `*.name` for any depth below it */
  export type Allowed = Table<
    typeof hostAllowed,
    [
      [args: [host: "api.example.com", patterns: ["api.example.com"]], expected: true],
      [args: [host: "a.b.example.com", patterns: ["*.example.com"]], expected: true],
    ]
  >;
  /** never the name itself for a wildcard, never a name that only ends the same way */
  export type NotAllowed = Table<
    typeof hostAllowed,
    [
      [args: [host: "example.com", patterns: ["*.example.com"]], expected: false],
      [args: [host: "evilexample.com", patterns: ["*.example.com"]], expected: false],
      [args: [host: "api.example.com.evil.net", patterns: ["api.example.com"]], expected: false],
      [args: [host: "api.example.com", patterns: []], expected: false],
    ]
  >;
}

/** The domain's network rules for a host: open, or on its allowlist when enforced. */
export const allowlistRefusal = (
  rules: Policy,
  host: string,
  domain: string | undefined,
): string | null =>
  rules.mode === "enforce" && !hostAllowed(host, rules.hosts)
    ? `${host} is not on the domain ${domain}'s allowlist`
    : null;

/** Where the name resolved, outside the workspace: never an internal address, unless the
 *  rules name that one. `internal` is written by hand, so it is read only as a list of
 *  strings: anything else names no address (a string would match by its substrings). */
export const addressRefusal = (rules: Policy, host: string, address: string): string | null =>
  isInternal(address) &&
  !(
    Array.isArray(rules.internal) &&
    rules.internal.every((named) => typeof named === "string") &&
    rules.internal.includes(address)
  )
    ? `${host} resolves to an internal address (${address}), which a workspace is not carried to`
    : null;

/** Whether the connection goes through the domain's secrets proxy: port 443 to a host one of
 *  its secrets names, when one is running. (`secrets`: what secrets.ts says is running.) */
export const viaSecretsProxy = (port: number, host: string, secrets: Running | null): boolean =>
  secrets !== null && port === 443 && hostAllowed(host, secrets.hosts);

/** Whether the workspace asked for this connection end to end, a secret's host too: its relay
 *  asks while the VM builds an image (workspace/net/egress.ts). Anything in the VM may ask
 *  (routeOf says what is granted). */
export const endToEndAsked = (head: string): boolean =>
  /\r\nX-Desolate-End-To-End: yes\r\n/i.test(head.slice(0, head.indexOf("\r\n\r\n") + 2));

declare namespace endToEndAsked {
  /** asked by the header the relay writes; not with another answer, nor by the words only
   *  after the head (the workspace's own bytes) */
  export type Cases = Table<
    typeof endToEndAsked,
    [
      [
        args: [head: "CONNECT a.io:443 HTTP/1.1\r\nX-Desolate-End-To-End: yes\r\n\r\n"],
        expected: true,
      ],
      [
        args: [head: "CONNECT a.io:443 HTTP/1.1\r\nX-Desolate-End-To-End: no\r\n\r\n"],
        expected: false,
      ],
      [
        args: [head: "CONNECT a.io:443 HTTP/1.1\r\n\r\nX-Desolate-End-To-End: yes\r\n\r\n"],
        expected: false,
      ],
    ]
  >;
}

/** How a connection goes: through the secrets proxy to a host a secret names (viaSecretsProxy),
 *  or end to end when the workspace asked (endToEndAsked) and every secret of that host is
 *  put in only in its headers. End to end, nothing is put in and nothing taken out of what
 *  comes back (SCRUB): a value a secret put anywhere in a request was stored by the host (a
 *  gist) and could be read back whole, so such a host is never end to end. A host that keeps
 *  a request's headers and shows them later hands a header-confined value back the same way,
 *  in the window: that is what an ask costs, beside the substitution. */
export const routeOf = (
  port: number,
  host: string,
  secrets: Running | null,
  head: string,
): { via?: "secrets" | "end-to-end"; reason?: string } => {
  if (!viaSecretsProxy(port, host, secrets)) return {};
  if (!endToEndAsked(head)) return { via: "secrets" };
  // A record without the list (written before it was kept) is read as the worst case.
  const anywhere = (secrets!.anywhere ?? [{ name: "(unknown)", hosts: [host] }]).find((s) =>
    hostAllowed(host, s.hosts),
  );
  return anywhere
    ? {
        via: "secrets",
        reason: `end to end was asked, and ${anywhere.name} is put in anywhere in a request to ${host}: only through the secrets proxy is its value taken out of what comes back`,
      }
    : { via: "end-to-end" };
};

declare namespace routeOf {
  type Running = {
    port: 22000;
    pid: 4242;
    hosts: ["api.example.test", "gist.example.test"];
    anywhere: [{ name: "MYAPP-GIST-KEY"; hosts: ["gist.example.test"] }];
  };
  type Asked = "CONNECT x:443 HTTP/1.1\r\nX-Desolate-End-To-End: yes\r\n\r\n";
  /** asked, a host whose secrets are all header-confined goes end to end; one a secret is put
   *  in anywhere for stays through the secrets proxy, and says why; not asked, through it */
  export type Routes = Table<
    typeof routeOf,
    [
      [
        args: [port: 443, host: "api.example.test", secrets: Running, head: Asked],
        expected: { via: "end-to-end" },
      ],
      [
        args: [port: 443, host: "gist.example.test", secrets: Running, head: Asked],
        expected: {
          via: "secrets";
          reason: "end to end was asked, and MYAPP-GIST-KEY is put in anywhere in a request to gist.example.test: only through the secrets proxy is its value taken out of what comes back";
        },
      ],
      [
        args: [
          port: 443,
          host: "api.example.test",
          secrets: Running,
          head: "CONNECT x:443 HTTP/1.1\r\n\r\n",
        ],
        expected: { via: "secrets" },
      ],
      [args: [port: 443, host: "other.example", secrets: Running, head: Asked], expected: {}],
    ]
  >;
}

/** What the secrets proxy is told, before the workspace's own bytes: the ADDRESS checked
 *  here (it connects there and never resolves again), and in headers the workspace cannot
 *  set, which workspace it is, the name it asked for, and the domain's token. */
export const handoff = (
  address: string,
  workspace: string | undefined,
  host: string,
  token: string,
) =>
  `CONNECT ${address}:443 HTTP/1.1\r\nHost: ${address}:443\r\nX-Desolate-Workspace: ${workspace}\r\nX-Desolate-Host: ${host}\r\nX-Desolate-Token: ${token}\r\n\r\n`;

declare namespace allowlistRefusal {
  /** an open network carries any name; an enforced one only what it lists
   *  @principle P5 */
  export type Rules = Table<
    typeof allowlistRefusal,
    [
      [
        args: [rules: { mode: "open"; hosts: [] }, host: "anything.example", domain: "acme"],
        expected: null,
      ],
      [
        args: [
          rules: { mode: "enforce"; hosts: ["*.npmjs.org"] },
          host: "registry.npmjs.org",
          domain: "acme",
        ],
        expected: null,
      ],
      [
        args: [
          rules: { mode: "enforce"; hosts: ["*.npmjs.org"] },
          host: "evil.example",
          domain: "acme",
        ],
        expected: "evil.example is not on the domain acme's allowlist",
      ],
    ]
  >;
}

declare namespace addressRefusal {
  /** a public address; an internal one only when the rules' list names that very one, and
   *  none when they name none or give a string, which contains it */
  export type Addresses = Table<
    typeof addressRefusal,
    [
      [
        args: [rules: { mode: "open"; hosts: [] }, host: "example.com", address: "93.184.216.34"],
        expected: null,
      ],
      [
        args: [
          rules: { mode: "open"; hosts: []; internal: ["10.0.0.5"] },
          host: "db.lan",
          address: "10.0.0.5",
        ],
        expected: null,
      ],
      [
        args: [
          rules: { mode: "open"; hosts: []; internal: ["10.0.0.5"] },
          host: "rebind.example",
          address: "10.0.0.6",
        ],
        expected: "rebind.example resolves to an internal address (10.0.0.6), which a workspace is not carried to",
      ],
      [
        args: [
          rules: { mode: "open"; hosts: []; internal: "10.0.0.50" },
          host: "db.lan",
          address: "10.0.0.5",
        ],
        expected: "db.lan resolves to an internal address (10.0.0.5), which a workspace is not carried to",
      ],
      [
        args: [
          rules: { mode: "open"; hosts: [] },
          host: "meta.example",
          address: "169.254.169.254",
        ],
        expected: "meta.example resolves to an internal address (169.254.169.254), which a workspace is not carried to",
      ],
    ]
  >;
}

declare namespace viaSecretsProxy {
  // The domain's secrets proxy, running, for the hosts its secrets name.
  type Running = {
    port: 22000;
    pid: 4242;
    hosts: ["api.openai.com", "*.anthropic.com"];
    anywhere: [];
  };
  /** to 443 of a host a secret names: through the secrets proxy, where the name is swapped
   *  for the value
   *  @principle P3
   *  @realIn T2 07-secrets, "the name becomes the value on the way to the secret's host, in its headers, and nowhere else"
   *  @realIn T4, tests/v3/t3/01-boundaries.test.ts, "T3 a secret is substituted on the way out of a real VM, and its value stays in the root" */
  export type Through = Table<
    typeof viaSecretsProxy,
    [
      [args: [port: 443, host: "api.openai.com", secrets: Running], expected: true],
      [args: [port: 443, host: "api.anthropic.com", secrets: Running], expected: true],
    ]
  >;
  /** anything else stays end to end, and a placeholder sent there arrives as a name: another
   *  host, port 80 (no TLS to terminate), or no secrets proxy at all
   *  @principle P3 */
  export type EndToEnd = Table<
    typeof viaSecretsProxy,
    [
      [args: [port: 443, host: "api.openai.com.evil.net", secrets: Running], expected: false],
      [args: [port: 443, host: "anthropic.com", secrets: Running], expected: false],
      [args: [port: 80, host: "api.openai.com", secrets: Running], expected: false],
      [args: [port: 443, host: "api.openai.com", secrets: null], expected: false],
    ]
  >;
}

declare namespace handoff {
  /** the secrets proxy connects to the address checked here, for the name asked, and believes
   *  the connection is this domain's only with its token */
  export type Says = Expect<
    Invoke<
      typeof handoff,
      [address: "162.159.140.245", workspace: "w1", host: "api.openai.com", token: "t0k"]
    >,
    "=",
    "CONNECT 162.159.140.245:443 HTTP/1.1\r\nHost: 162.159.140.245:443\r\nX-Desolate-Workspace: w1\r\nX-Desolate-Host: api.openai.com\r\nX-Desolate-Token: t0k\r\n\r\n"
  >;
}

/** Under an allowlist (enforce), what a connection's first bytes name must be the host that
 *  was checked: the server name of its TLS hello, or the Host of its first HTTP request. Else
 *  one allowed name (a CDN's) carries a connection to any site the same CDN serves, the name
 *  the workspace sends after the CONNECT being the one the CDN goes by (audit, 2026-11-20).
 *  (A Host inside TLS that differs from its server name is the CDN's to refuse: end-to-end
 *  TLS is not read here.) Null if it may go on; else why not. */
export const namedOtherwise = (sniffed: Sniffed, host: string): string | null => {
  if (sniffed.kind !== "tls" && sniffed.kind !== "http")
    return `${host} is allowed for TLS or HTTP that names it, and this was neither`;
  if (sniffed.name === null)
    return `a connection to ${host} must name it (TLS server name or Host)`;
  return sniffed.name === host.toLowerCase()
    ? null
    : `a connection checked for ${host} named ${printable(sniffed.name, ASKED.nameChars)}`;
};

declare namespace namedOtherwise {
  export type Cases = Table<
    typeof namedOtherwise,
    [
      [
        args: [sniffed: { kind: "tls"; name: "registry.npmjs.org" }, host: "registry.npmjs.org"],
        expected: null,
      ],
      [
        args: [sniffed: { kind: "http"; name: "registry.npmjs.org" }, host: "Registry.npmjs.org"],
        expected: null,
      ],
      [
        args: [
          sniffed: { kind: "tls"; name: "exfil.attacker.example" },
          host: "registry.npmjs.org",
        ],
        expected: "a connection checked for registry.npmjs.org named exfil.attacker.example",
      ],
      [
        args: [sniffed: { kind: "tls"; name: null }, host: "registry.npmjs.org"],
        expected: "a connection to registry.npmjs.org must name it (TLS server name or Host)",
      ],
      [
        args: [sniffed: { kind: "raw" }, host: "registry.npmjs.org"],
        expected: "registry.npmjs.org is allowed for TLS or HTTP that names it, and this was neither",
      ],
    ]
  >;
}

const handle = async (client: Socket, head: string) => {
  const { host, target, port, refused } = destinationOf(head);
  const refuse = (reason: string) => {
    audit({ host: host ?? printable(target, ASKED.nameChars), port, verdict: "refused", reason });
    client.end(refusal("403 Forbidden", reason));
  };
  if (refused || !host)
    return refuse(refused ?? "a destination is a hostname: an address alone is not carried");
  const rules = policy();
  const notListed = allowlistRefusal(rules, host, domain);
  if (notListed) return refuse(notListed);
  let address: string;
  try {
    address = (await lookup(host, { family: 4 })).address;
  } catch {
    return refuse(`${host} does not resolve`);
  }
  const internal = addressRefusal(rules, host, address);
  if (internal) return refuse(internal);
  // A host one of the domain's secrets names goes through the domain's secrets proxy. If
  // that proxy is not running the connection is refused, not passed around it: a
  // placeholder must never reach such a host as if it were the value (P6).
  const secrets =
    port === 443 ? readPlainJson<Running | null>(`${DOMAIN_DIR}/secrets-proxy.json`, null) : null;
  const route = routeOf(port, host, secrets, head);
  const viaSecrets = route.via === "secrets";
  // And only to a secrets proxy that is this domain's: the same user as this process is what
  // listens on that port (a port is anyone's to take first).
  const notOurs = viaSecrets
    ? secretsProxyRefusal(host, listenerUid(secrets!.port), process.getuid!())
    : null;
  if (notOurs) return refuse(notOurs);
  // To the address that was checked: a second lookup could answer differently.
  const upstream = viaSecrets
    ? connect({ host: "127.0.0.1", port: secrets!.port })
    : connect({ host: address, port });
  let open = false;
  upstream.setTimeout(30_000, () => upstream.destroy(new Error("timed out")));
  const established = async () => {
    open = true;
    upstream.setTimeout(0);
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    // Under an allowlist, the name in its first bytes too (namedOtherwise). (The secrets
    // proxy checks its own: the server name must be the host, there.)
    if (rules.mode === "enforce" && !viaSecrets) {
      const { sniffed, head: first } = await sniffSocket(client, ASKED.firstBytesMs);
      const why = namedOtherwise(sniffed, host);
      if (why) {
        audit({ host, port, address, verdict: "refused", reason: why });
        client.destroy();
        return void upstream.destroy();
      }
      upstream.write(first);
      client.resume();
    }
    audit({ host, port, address, verdict: "allowed", ...route });
    client.pipe(upstream);
    upstream.pipe(client);
  };
  upstream.on("connect", () => {
    if (!viaSecrets) return established();
    // The tunnel into the secrets proxy: the checked address as the destination, and what
    // this process knows about the connection in headers the workspace cannot set (its own
    // bytes begin after this exchange).
    // And the domain's token: the secrets proxy listens on the root VM's loopback, where any
    // user of the VM can connect, and substitutes only for a connection that shows it.
    // (Read as as-proxy.ts says: the directory is the root's user's.)
    const token = readLinkToken(linkTokenFile(domain!));
    if (!token)
      return refuse(
        `${host} is a host of one of this domain's secrets, and its handoff token cannot be read`,
      );
    upstream.write(handoff(address, workspace, host, token));
    let reply = "";
    const onReply = (chunk: Buffer) => {
      reply += chunk.toString("latin1");
      if (!reply.includes("\r\n\r\n") && reply.length < 8192) return;
      upstream.off("data", onReply);
      if (!/^HTTP\/1\.[01] 200/.test(reply))
        return refuse(`the domain's secrets proxy refused the connection to ${host}`);
      established();
    };
    upstream.on("data", onReply);
  });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  upstream.on("error", (error) =>
    open
      ? close()
      : refuse(
          viaSecrets
            ? `${host} is a host of one of this domain's secrets, and the domain's secrets proxy is not running (${error.message})`
            : `could not connect to ${host}: ${error.message}`,
        ),
  );
  upstream.on("close", close);
  client.on("close", close);
};

/** Whether the connection to a secret's host may go to the domain's secrets proxy: only when
 *  what listens on its port is this domain's proxies' user (`mine`). Nothing listening and
 *  something else listening are both refused, each said as it is: the first is mended by
 *  starting a workspace of the domain, the second is a program to look for. */
export const secretsProxyRefusal = (
  host: string,
  listener: number | null,
  mine: number,
): string | null =>
  listener === null
    ? `${host} is a host of one of this domain's secrets, and the domain's secrets proxy is not running (starting a workspace of the domain starts it)`
    : listener !== mine
      ? `${host} is a host of one of this domain's secrets, and what listens where its secrets proxy should is not this domain's`
      : null;

declare namespace secretsProxyRefusal {
  /** the domain's own proxy listens: the connection goes to it */
  export type Ours = Expect<
    Invoke<typeof secretsProxyRefusal, [host: "api.example.test", listener: 1001, mine: 1001]>,
    "=",
    null
  >;
  /** nothing listens (it was ended), or another user does (the port taken first): refused, each said as it is */
  export type Refused = Table<
    typeof secretsProxyRefusal,
    [
      [
        args: [host: "api.example.test", listener: null, mine: 1001],
        expected: "api.example.test is a host of one of this domain's secrets, and the domain's secrets proxy is not running (starting a workspace of the domain starts it)",
      ],
      [
        args: [host: "api.example.test", listener: 1002, mine: 1001],
        expected: "api.example.test is a host of one of this domain's secrets, and what listens where its secrets proxy should is not this domain's",
      ],
    ]
  >;
}

if (running && socketArg) {
  // A unix socket, not a loopback port: a port in the root VM is any of its users' to
  // connect to, and the proxies of another domain would have been one of them, asking this
  // workspace's proxy for this domain's secret hosts (it adds the domain's handoff token to
  // what it is asked): found by an audit on the M1. The socket is in the domain's out/,
  // which its proxies own and the root's user's group reads (root/proxy-user.sh): the host
  // daemon reaches it as that user, and no other domain's proxies can.
  try {
    fs.unlinkSync(socketArg);
  } catch {
    /* none left over */
  }
  createServer((client) => {
    client.on("error", () => client.destroy());
    readHead(client, Buffer.alloc(0), (head) => void handle(client, head));
  }).listen(socketArg, () => fs.chmodSync(socketArg, 0o660));
}
