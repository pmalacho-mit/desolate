// A domain's secrets (section 4.3, Phase 4): where they are kept, and the one process that
// can use them.
//
// A secret's VALUE lives here, in the root, in a file root writes and only the domain's
// proxies read (secret-store.ts). The root's user, which relays every workspace's traffic,
// cannot read it either, but can use it as the domain's workspaces can (as-proxy.ts). A
// workspace holds the secret's NAME, a placeholder it sends
// in place of the value. The domain's secrets proxy (mitmproxy with secrets_addon.py, one
// per domain that has any) swaps name for value on the way out, for the hosts the secret
// names and no others.
// Workspaces reach it only through their own proxy (proxy.ts), and only for those hosts;
// everything else they send stays end-to-end TLS.
//
// What a workspace is given, in its inbox (which it cannot write): the names, hosts and
// headers of its domain's secrets (never a value), and the CA its secrets proxy signs with,
// which it must trust for those hosts to work.
import * as fs from "node:fs";
import { createServer } from "node:net";
import * as path from "node:path";
import { refuse } from "../../shared/exit.ts";
import { readJson, writeJson } from "../../shared/json.ts";
import { define, mebibytes, valueOf } from "../../shared/settings.ts";
import { ROOT } from "../layout.ts";
import { inbox } from "../outbox.ts";
import { AUDIT_MIB } from "./audit.ts";
import { indexFile } from "./secret-store.ts";
import type { Indexed } from "./secret-store.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Given, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  aDomain,
  emptyRoot,
  jsonListIn,
  linkIn,
  namesIn,
  pathIn,
  readIn,
  writeIn,
  writeJsonIn,
} from "../../.harness/root-state.ts";
import {
  alive,
  confdir,
  ensureLinkToken,
  hasProxyUser,
  listenerUid,
  MITMDUMP,
  proxyDomainDir,
  proxyUid,
  spawnAsProxy,
  stopProxy,
} from "./as-proxy.ts";

const DIR = `${ROOT.state}/proxy`;

/** The most of one request or response the add-on holds whole, to put a secret in it or take
 *  one out: past it a body streams (secrets_addon.py), and a request body past it that names
 *  a secret is refused. A body held is in the root VM's memory, and a workspace chooses its
 *  size: the bound is on what one request may make the root hold, and is at most half the
 *  root VM's 2 GiB (a held body is in memory two or three times while it is changed). It is
 *  per request: several at once each hold their own. A domain may set its own (`desolate
 *  domain <d> net hold <size>`, in its policy). */
export const HELD_MIB = define({
  name: "secrets.heldMiB",
  env: "DESOLATE_SECRETS_HELD_MIB",
  side: "root",
  default: 256,
  parse: mebibytes(1, 1024),
  why: "How much of one request or response a domain's secrets proxy holds in the root VM's memory to put a secret in or take one out; past it a body streams, and a request past it that names a secret is refused. A domain may set its own: desolate domain <d> net hold <size>.",
});
type Store = { domain: string; secrets: Record<string, Omit<Indexed, "name">> };
export type Running = { port: number; pid: number } & ReturnType<typeof routed>;

/** What proxy.ts routes a domain's connections by: every secret's hosts, and the secrets put
 *  in anywhere in a request (no `headers`), whose hosts stay through the secrets proxy even
 *  when a workspace asks for end to end (proxy.ts, routeOf). */
export const routed = (secrets: Store["secrets"]) => ({
  hosts: [...new Set(Object.values(secrets).flatMap((s) => s.hosts))].sort(),
  anywhere: Object.entries(secrets)
    .filter(([, s]) => !s.headers)
    .map(([name, s]) => ({ name, hosts: s.hosts })),
});

declare namespace routed {
  /** each host once; only the secret without headers works anywhere */
  export type Hosts = Expect<
    Invoke<
      typeof routed,
      [
        secrets: {
          "MYAPP-API-KEY": { hosts: ["b.example", "a.example"]; headers: ["authorization"] };
          "MYAPP-GIST-KEY": { hosts: ["a.example"] };
        },
      ]
    >,
    "=",
    {
      hosts: ["a.example", "b.example"];
      anywhere: [{ name: "MYAPP-GIST-KEY"; hosts: ["a.example"] }];
    }
  >;
}

// The values are root's (secret-store.ts); this user reads the index: names, hosts,
// headers, switches.
/** Where its secrets proxy listens, for its workspaces' proxies. */
export const runningFile = (domain: string) =>
  path.join(proxyDomainDir(domain), "secrets-proxy.json");
const store = (domain: string): Store => ({
  domain,
  secrets: Object.fromEntries(
    readJson<Indexed[]>(indexFile(domain), [])
      .filter((s) => s && typeof s.name === "string")
      .map(({ name, ...rest }) => [name, rest]),
  ),
});

const free = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

/** What the domain's workspaces may know: names, hosts, headers. Never a value. */
export const list = (domain: string) =>
  Object.entries(store(domain).secrets)
    .map(([name, s]) => {
      const now = Date.now() / 1000;
      const on = s.off !== true && (s.until === undefined || now < s.until);
      return {
        name,
        hosts: s.hosts,
        headers: s.headers ?? null,
        on,
        ...(on && s.until !== undefined
          ? { secondsLeft: Math.max(0, Math.round(s.until - now)) }
          : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

declare namespace list {
  type Fresh = Invoke<typeof emptyRoot>;
  /** what workspaces may know of a secret, from root's index (there is no value in it to
   *  leak): its name, its hosts, its headers, and whether it is on now
   *  @principle P3 */
  export type Names = Given<
    [
      Fresh,
      Invoke<
        typeof writeJsonIn,
        [
          where: "proxies",
          name: "secrets/acme.index.json",
          value: [
            { name: "MYAPP-OPENAI-KEY"; hosts: ["api.openai.com"]; headers: ["authorization"] },
            { name: "MYAPP-OFF-SECRET"; hosts: ["x.example.com"]; off: true },
            { name: "MYAPP-EXPIRED-KEY"; hosts: ["x.example.com"]; until: 1577836800 },
            { name: "MYAPP-TIMED-KEY"; hosts: ["x.example.com"]; until: 4102444800 },
          ],
        ]
      >,
    ],
    Expect<
      Invoke<typeof list, [domain: "acme"]>,
      "matches",
      [
        { name: "MYAPP-EXPIRED-KEY"; on: false },
        { name: "MYAPP-OFF-SECRET"; headers: null; on: false },
        {
          name: "MYAPP-OPENAI-KEY";
          hosts: ["api.openai.com"];
          headers: ["authorization"];
          on: true;
        },
        { name: "MYAPP-TIMED-KEY"; on: true },
      ]
    >
  >;
  /** none, or no index yet: none */
  export type None = Given<Fresh, Expect<Invoke<typeof list, [domain: "acme"]>, "=", []>>;
}

declare namespace publish {
  type Fresh = Invoke<typeof emptyRoot>;
  type Acme = Invoke<typeof aDomain, [slug: "acme", repos: []]>;
  type Index = Invoke<
    typeof writeJsonIn,
    [
      where: "proxies",
      name: "secrets/acme.index.json",
      value: [{ name: "MYAPP-OPENAI-KEY"; hosts: ["api.openai.com"]; off: true }],
    ]
  >;
  /** into the domain's inbox: its secrets' names and switches as stored, and the CA its
   *  workspaces must trust for those hosts */
  export type Inbox = Given<
    [
      Fresh,
      Acme,
      Index,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "out/acme/ca/mitmproxy-ca-cert.pem",
          text: "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfZXhhbXBsZQ==\n-----END CERTIFICATE-----\n",
        ]
      >,
      Invoke<typeof publish, [domain: "acme"]>,
    ],
    [
      Expect<
        Invoke<typeof jsonListIn, [where: "domains", name: "acme/inbox/secrets.json"]>,
        "=",
        [{ name: "MYAPP-OPENAI-KEY"; hosts: ["api.openai.com"]; headers: null; off: true }]
      >,
      Expect<
        Invoke<typeof readIn, [where: "domains", name: "acme/inbox/ca.pem"]>,
        "=",
        "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfZXhhbXBsZQ==\n-----END CERTIFICATE-----\n"
      >,
    ]
  >;
  /** the CA is the proxies' user's file: one that is a link (to a file of the root's, say), or
   *  is not a certificate, is not handed to the workspaces */
  export type NotACertificate = [
    Given<
      [
        Fresh,
        Acme,
        Index,
        Invoke<
          typeof writeIn,
          [
            where: "state",
            name: "registry.json",
            text: "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ0FfZXhhbXBsZQ==\n-----END CERTIFICATE-----\n",
          ]
        >,
        Invoke<
          typeof linkIn,
          [
            where: "proxies",
            name: "out/acme/ca/mitmproxy-ca-cert.pem",
            target: Invoke<typeof pathIn, [where: "state", name: "registry.json"]>,
          ]
        >,
        Invoke<typeof publish, [domain: "acme"]>,
      ],
      Expect<Invoke<typeof readIn, [where: "domains", name: "acme/inbox/ca.pem"]>, "=", null>
    >,
    Given<
      [
        Fresh,
        Acme,
        Index,
        Invoke<
          typeof writeIn,
          [
            where: "proxies",
            name: "out/acme/ca/mitmproxy-ca-cert.pem",
            text: "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n",
          ]
        >,
        Invoke<typeof publish, [domain: "acme"]>,
      ],
      Expect<Invoke<typeof readIn, [where: "domains", name: "acme/inbox/ca.pem"]>, "=", null>
    >,
  ];
}

const publish = (domain: string) => {
  // For the workspaces: the switch as stored (`off`, `until`), not "on right now", which
  // would go stale in a file when a time to live ran out.
  writeJson(
    path.join(inbox(domain), "secrets.json"),
    Object.entries(store(domain).secrets)
      .map(([name, s]) => ({
        name,
        hosts: s.hosts,
        headers: s.headers ?? null,
        ...(s.off ? { off: true } : {}),
        ...(s.until !== undefined ? { until: s.until } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  // The certificate is the proxies' user's file, put where every workspace of the domain
  // reads it: taken only if it is a plain, small file (not a link that user planted to a
  // file of the root's).
  const ca = path.join(confdir(domain), "mitmproxy-ca-cert.pem");
  try {
    const fd = fs.openSync(ca, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.size < 64 * 1024) {
        const pem = fs.readFileSync(fd, "utf8");
        if (
          /^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/.test(pem)
        )
          writeText(path.join(inbox(domain), "ca.pem"), pem);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* no CA yet */
  }
};
const writeText = (file: string, text: string) => {
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text, { mode: 0o644 });
  fs.renameSync(temp, file);
};

/** The domain's secrets proxy: running if the domain has a secret, stopped if it has none. */
export const ensure = async (domain: string): Promise<Running | null> => {
  const route = routed(store(domain).secrets);
  const existing = readJson<Running | null>(runningFile(domain), null);
  if (route.hosts.length === 0) {
    if (existing && alive(existing.pid) && !(await free(existing.port)))
      stopProxy(domain, existing.pid);
    fs.rmSync(runningFile(domain), { force: true });
    publish(domain);
    return null;
  }
  // Alive means listening: a process that was killed can linger as a pid (unreaped) and
  // answer nothing.
  if (
    existing &&
    alive(existing.pid) &&
    !(await free(existing.port)) &&
    listenerUid(existing.port) === proxyUid(domain)
  ) {
    // The addon reloads the store by itself; the hosts are what proxy.ts routes by.
    const running = { port: existing.port, pid: existing.pid, ...route };
    if (JSON.stringify(running) !== JSON.stringify(existing))
      writeJson(runningFile(domain), running, 0o640);
    publish(domain);
    return running;
  }
  if (!fs.existsSync(MITMDUMP))
    refuse(
      "this image has no mitmproxy, so secrets cannot be substituted",
      "rebuild the base image (release/image/build.sh)",
    );
  if (!hasProxyUser(domain))
    refuse(
      `the domain ${domain} has no proxies' user yet`,
      "desolate bootstrap (the host makes it: root/proxy-user.sh)",
    );
  ensureLinkToken(domain);
  let port = 0;
  for (let candidate = 22000; candidate < 23000 && port === 0; candidate++)
    if (await free(candidate)) port = candidate;
  if (port === 0) throw new Error("no free port for a secrets proxy in the root");
  // Its output, as the root's user saw it start (its audit log is its own, in out/<domain>).
  fs.mkdirSync(path.join(DIR, "logs"), { recursive: true, mode: 0o700 });
  const child = spawnAsProxy(
    domain,
    "secrets",
    [String(port), String(valueOf(AUDIT_MIB)), String(valueOf(HELD_MIB))],
    path.join(DIR, "logs", `secrets-${domain}.log`),
  );
  const ca = path.join(confdir(domain), "mitmproxy-ca-cert.pem");
  for (
    let waited = 0;
    waited < 180_000 && ((await free(port)) || !fs.existsSync(ca));
    waited += 100
  )
    await new Promise((resolve) => setTimeout(resolve, 100));
  if ((await free(port)) || !fs.existsSync(ca))
    throw new Error(
      `the secrets proxy for ${domain} did not start; see ${DIR}/logs/secrets-${domain}.log`,
    );
  // What listens there must be what was started: the domain's proxies' user.
  if (listenerUid(port) !== proxyUid(domain)) {
    stopProxy(domain, child.pid!);
    throw new Error(
      `the port chosen for ${domain}'s secrets proxy (${port}) was taken by another user first; nothing was recorded. Try again`,
    );
  }
  const running = { port, pid: child.pid!, ...route };
  writeJson(runningFile(domain), running, 0o640);
  publish(domain);
  return running;
};

declare namespace ensure {
  type Fresh = Invoke<typeof emptyRoot>;
  /** a domain with no secret has no secrets proxy: what was recorded as running is gone, and
   *  its workspaces are told there are none. (One with secrets starts mitmproxy as the
   *  domain's proxies' user: T2's 07-secrets.) */
  export type NoneNoProxy = Given<
    [
      Fresh,
      Invoke<typeof aDomain, [slug: "acme", repos: []]>,
      Invoke<
        typeof writeJsonIn,
        [
          where: "proxies",
          name: "domains/acme/secrets-proxy.json",
          value: { port: 1; pid: 999999; hosts: [] },
        ]
      >,
    ],
    [
      Expect<Invoke<typeof ensure, [domain: "acme"]>, "=", null>,
      Expect<
        Invoke<typeof readIn, [where: "proxies", name: "domains/acme/secrets-proxy.json"]>,
        "=",
        null
      >,
      Expect<
        Invoke<typeof jsonListIn, [where: "domains", name: "acme/inbox/secrets.json"]>,
        "=",
        []
      >,
    ]
  >;
}

/** A domain being removed (domains.ts remove): its secrets proxy stopped, and what this user
 *  wrote for its proxies (the network policy, the handoff token, the secrets proxy's record)
 *  deleted, so a domain made later with its name starts with the default policy. Throws if
 *  any of it cannot be deleted, and the domain is then not removed. The values, the index and
 *  the two directories are root's: the host has root delete them next (secret-store.ts
 *  forget). */
export const retire = (domain: string) => {
  const existing = readJson<Running | null>(runningFile(domain), null);
  if (existing && alive(existing.pid)) stopProxy(domain, existing.pid);
  const dir = proxyDomainDir(domain);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
};

declare namespace retire {
  /** its policy, token and secrets proxy's record go (a pid no longer alive is not signalled);
   *  the control: another domain's stay */
  export type Retired = Given<
    [
      Invoke<typeof emptyRoot>,
      Invoke<
        typeof writeJsonIn,
        [where: "proxies", name: "domains/acme/policy.json", value: { mode: "closed" }]
      >,
      Invoke<
        typeof writeJsonIn,
        [
          where: "proxies",
          name: "domains/acme/secrets-proxy.json",
          value: { port: 1; pid: 999999; hosts: [] },
        ]
      >,
      Invoke<typeof writeIn, [where: "proxies", name: "domains/acme/token", text: "t"]>,
      Invoke<
        typeof writeJsonIn,
        [where: "proxies", name: "domains/beta/policy.json", value: { mode: "closed" }]
      >,
      Invoke<typeof retire, [domain: "acme"]>,
    ],
    [
      Expect<Invoke<typeof namesIn, [where: "proxies", dir: "domains/acme"]>, "=", []>,
      Expect<Invoke<typeof namesIn, [where: "proxies", dir: "domains/beta"]>, "=", ["policy.json"]>,
    ]
  >;
  /** a domain whose proxies were never wanted has nothing to delete */
  export type NeverMade = Given<
    [Invoke<typeof emptyRoot>, Invoke<typeof retire, [domain: "acme"]>],
    Expect<Invoke<typeof namesIn, [where: "proxies", dir: "domains"]>, "=", []>
  >;
}

/** After root changed the domain's secrets (proxy/secret-store.ts, by the host): its
 *  secrets proxy running if it has any, its workspaces told the names. Values are not this
 *  user's to see, and are not seen here. */
export const apply = async (domain: string) => {
  await ensure(domain);
  return list(domain);
};
