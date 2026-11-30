// Starting and stopping each workspace's proxy, and a domain's network rules.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { connect } from "node:net";
import * as path from "node:path";
import { refuse } from "../../shared/exit.ts";
import { readJson, writeJson } from "../../shared/json.ts";
import { listed, PAGE } from "../../shared/listed.ts";
import { withLock } from "../../shared/lock.ts";
import { valueOf } from "../../shared/settings.ts";
import type { Listed } from "../../shared/listed.ts";
import { isSlug } from "../../shared/names.ts";
import { normalizeName } from "../../shared/sniff.ts";
import { printable } from "../../shared/text.ts";
import { ROOT } from "../layout.ts";
import {
  alive,
  hasProxyUser,
  MITMDUMP,
  PROXY_CODE,
  proxyDomainDir,
  proxyOutDir,
  proxyUid,
  spawnAsProxy,
  stopProxy,
  VM_NAME,
} from "./as-proxy.ts";
import { AUDIT_MIB, auditDir, auditDomains, auditLines } from "./audit.ts";
import { hostAllowed } from "./proxy.ts";
import { HELD_MIB } from "./secrets.ts";
import type { Policy } from "./proxy.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Given,
  Invoke,
  Table,
  Throws,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { refusalOf } from "../../.harness/refusal.ts";
import type { emptyRoot, makeDirIn, readJsonIn, writeIn } from "../../.harness/root-state.ts";

const DIR = `${ROOT.state}/proxy`;
type Running = { socket: string; pid: number; domain: string; workspace: string };
const notMade = (domain: string) =>
  refuse(
    `the domain ${domain} has no proxies' user yet`,
    "desolate bootstrap (the host makes it: root/proxy-user.sh)",
  );
const file = (vm: string) => path.join(DIR, "running", `${vm}.json`);

/** Can the root's user connect to it yet? (It is the proxy's socket only once it answers.) */
const answers = (socket: string) =>
  new Promise<boolean>((resolve) => {
    const probe = connect(socket);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });

/** A workspace's proxy, started once: the record (`running/<vm>.json`) is the truth of what
 *  runs. Starts are one at a time, under a lock every process of the root's user takes (the
 *  daemon's start-up and bootstrap's reconnect both start each running workspace's, and two
 *  at once each spawned one: the record named the second, and the first ran on, 91 MB, for
 *  a workspace stopped five days before). The record is written as the proxy is spawned, not
 *  once it answers, so a stop in that wait finds it. Each start also drops a record whose
 *  proxy has ended and stops a proxy of the domain's user that no record names. */
export const start = async (
  vm: string,
  domain: string,
  workspace: string,
): Promise<{ socket: string }> => {
  if (!VM_NAME.test(vm)) throw new Error("not a VM name");
  if (!hasProxyUser(domain)) notMade(domain);
  return withLock(path.join(DIR, "start.lock"), async () => {
    const existing = readJson<Running | null>(file(vm), null);
    if (existing && alive(existing.pid) && typeof existing.socket === "string")
      return { socket: existing.socket };
    fs.mkdirSync(path.join(DIR, "running"), { recursive: true });
    const recorded: number[] = [];
    for (const name of fs
      .readdirSync(path.join(DIR, "running"))
      .filter((n) => n.endsWith(".json"))) {
      const record = readJson<Running | null>(path.join(DIR, "running", name), null);
      if (record && alive(record.pid)) recorded.push(record.pid);
      else fs.rmSync(path.join(DIR, "running", name), { force: true });
    }
    const listing = spawnSync("ps", ["-e", "-ww", "-o", "uid=,ppid=,args="], { encoding: "utf8" });
    for (const pid of new Set(strays(listing.stdout ?? "", proxyUid(domain), recorded)))
      stopProxy(domain, pid === 1 ? "orphans" : pid);
    const socket = path.join(proxyOutDir(domain), `${vm}.sock`);
    const words = [vm, workspace, String(valueOf(AUDIT_MIB))];
    const child = spawnAsProxy(domain, "proxy", words, path.join(DIR, "proxy.log"));
    writeJson(file(vm), { socket, pid: child.pid, domain, workspace });
    for (let waited = 0; !(await answers(socket)) && waited < 5000; waited += 50)
      await new Promise((resolve) => setTimeout(resolve, 50));
    return { socket };
  });
};

declare namespace start {
  /** a VM's name becomes the proxy's socket's: nothing else is one */
  export type NotAVm = [
    Throws<
      Invoke<typeof start, [vm: "../../etc", domain: "acme", workspace: "w1"]>,
      "not a VM name"
    >,
    Throws<Invoke<typeof start, [vm: "dsl-T-1", domain: "acme", workspace: "w1"]>, "not a VM name">,
  ];
  /** a VM's name passes, and the next check is the one that refuses: no proxies' user for
   *  the domain yet (none in a test)
   *  @control */
  export type AVm = Throws<
    Invoke<typeof start, [vm: "dsl-t-1", domain: "acme", workspace: "w1"]>,
    "the domain acme has no proxies' user yet"
  >;
}

/** The workspace proxies run as `uid` in `listing` (`ps -e -o uid=,ppid=,args=`) that no
 *  record names, each by its parent: the sudo that started it, which the record names and the
 *  launcher's stop takes (as-proxy.ts). Parent 1 is a proxy whose sudo has gone (the launcher's
 *  `stop <domain> orphans`, never a pid): a workspace's, or the domain's secrets proxy
 *  (mitmdump), which is a stray only then (its record is secrets.ts's). */
export const strays = (listing: string, uid: number | null, recorded: number[]): number[] =>
  listing.split("\n").flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    const proxy = path.join(PROXY_CODE, "root", "proxy", "proxy.ts");
    const words = row && Number(row[1]) === uid ? row[3]!.split(" ") : [];
    if (row?.[2] === "1" && words.includes(MITMDUMP)) return [1];
    if (!words.includes(proxy)) return [];
    return recorded.includes(Number(row![2])) ? [] : [Number(row![2])];
  });

declare namespace strays {
  type Proxy =
    "/usr/local/bin/node --disable-warning=ExperimentalWarning /opt/desolate/proxy-code/root/proxy/proxy.ts /var/lib/desolate-proxies/out/acme/dsl-a-1.sock acme w1";
  export type Found = Table<
    typeof strays,
    [
      /** a proxy of the domain's user whose sudo no record names: stopped, by that sudo */
      [args: [listing: ` 1001  4242 ${Proxy}\n`, uid: 1001, recorded: []], expected: [4242]],
      /** one a record names is left alone
       *  @control */
      [args: [listing: ` 1001  4242 ${Proxy}\n`, uid: 1001, recorded: [4242]], expected: []],
      /** another domain's user's is never this domain's to stop, recorded or not */
      [args: [listing: ` 1002  4242 ${Proxy}\n`, uid: 1001, recorded: []], expected: []],
      /** a proxy whose sudo has gone (parent 1), and the domain's secrets proxy whose has: the
       *  launcher's orphans, never pid 1 */
      [
        args: [
          listing: ` 1001  1 ${Proxy}\n 1001  1 /opt/desolate/proxy-venv/bin/python3 /opt/desolate/proxy-venv/bin/mitmdump --mode=regular\n`,
          uid: 1001,
          recorded: [],
        ],
        expected: [1, 1],
      ],
      /** another domain's user's orphans are not this domain's */
      [
        args: [
          listing: ` 1002  1 ${Proxy}\n 1002  1 /opt/desolate/proxy-venv/bin/python3 /opt/desolate/proxy-venv/bin/mitmdump --mode=regular\n`,
          uid: 1001,
          recorded: [],
        ],
        expected: [],
      ],
      /** the domain's secrets proxy with its sudo (secrets.ts's record names it), and a process
       *  that only names proxy.ts in a longer word */
      [
        args: [
          listing: " 1001  77 /opt/desolate/proxy-venv/bin/mitmdump --mode=regular\n 1001  78 node /opt/desolate/proxy-code/root/proxy/proxy.tsx\n",
          uid: 1001,
          recorded: [],
        ],
        expected: [],
      ],
      /** no proxies' user: nothing is anyone's */
      [args: [listing: ` 1001  4242 ${Proxy}\n`, uid: null, recorded: []], expected: []],
    ]
  >;
}

export const stop = (vm: string) => {
  const existing = readJson<Running | null>(file(vm), null);
  if (existing && alive(existing.pid)) stopProxy(existing.domain, existing.pid);
  fs.rmSync(file(vm), { force: true });
};

const policyFile = (domain: string) => path.join(proxyDomainDir(domain), "policy.json");
export const policy = (domain: string): Policy => ({
  mode: "open",
  hosts: [],
  internal: [],
  ...readJson<Partial<Policy>>(policyFile(domain), {}),
});

export const setPolicy = (
  domain: string,
  change: {
    mode?: unknown;
    allow?: unknown;
    deny?: unknown;
    internal?: unknown;
    held?: unknown;
  },
): Policy => {
  const next = policy(domain);
  if (change.mode !== undefined) {
    if (change.mode !== "open" && change.mode !== "enforce")
      refuse(
        "a domain's network is 'open' or 'enforce'",
        `desolate domain ${domain} net enforce | open`,
      );
    next.mode = change.mode;
  }
  const hosts = (value: unknown) =>
    (Array.isArray(value) ? value : []).map((host) => {
      const text = String(host);
      const name = normalizeName(text.startsWith("*.") ? text.slice(2) : text);
      if (!name || text.includes(":"))
        refuse(
          `'${text}' is not a hostname or a *.wildcard`,
          "for example: api.example.com or *.example.com",
        );
      return text.startsWith("*.") ? `*.${name}` : name!;
    });
  next.hosts = [...new Set([...next.hosts, ...hosts(change.allow)])]
    .filter((host) => !hosts(change.deny).includes(host))
    .sort();
  for (const address of Array.isArray(change.internal) ? change.internal : []) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(address)))
      refuse(
        `'${String(address)}' is not an IPv4 address`,
        "name the one internal address this domain may reach",
      );
    if (!next.internal.includes(String(address))) next.internal.push(String(address));
  }
  if (change.held === "default") delete next.heldMiB;
  else if (change.held !== undefined) {
    const held = HELD_MIB.parse(String(change.held));
    if (held === null)
      refuse(
        `'${printable(change.held, 80)}' is not ${HELD_MIB.parse.takes}`,
        `desolate domain ${domain} net hold 512m | default`,
      );
    next.heldMiB = held!;
  }
  // Readable by the proxies' user, through the directory's group (root/start.sh).
  writeJson(policyFile(domain), next, 0o640);
  return next;
};

declare namespace setPolicy {
  type Fresh = Invoke<typeof emptyRoot>;
  // The domain's directory, as root/proxy-user.sh makes it.
  type Dir = Invoke<typeof makeDirIn, [where: "proxies", name: "domains/acme"]>;
  /** open until enforced; then the hosts allowed (lowercased, without a trailing dot, sorted),
   *  less those denied; an internal address the person names; kept where the proxies read it */
  export type Rules = Given<
    [Fresh, Dir],
    [
      Expect<
        Invoke<typeof policy, [domain: "acme"]>,
        "=",
        { mode: "open"; hosts: []; internal: [] }
      >,
      Expect<
        Invoke<
          typeof setPolicy,
          [
            domain: "acme",
            change: { mode: "enforce"; allow: ["Registry.npmjs.org.", "*.GitHub.com", "pypi.org"] },
          ]
        >,
        "=",
        { mode: "enforce"; hosts: ["*.github.com", "pypi.org", "registry.npmjs.org"]; internal: [] }
      >,
      Expect<
        Invoke<
          typeof setPolicy,
          [domain: "acme", change: { deny: ["pypi.org"]; internal: ["10.0.0.5"] }]
        >,
        "=",
        { mode: "enforce"; hosts: ["*.github.com", "registry.npmjs.org"]; internal: ["10.0.0.5"] }
      >,
      Expect<
        Invoke<typeof readJsonIn, [where: "proxies", name: "domains/acme/policy.json"]>,
        "matches",
        { mode: "enforce"; internal: ["10.0.0.5"] }
      >,
    ]
  >;
  /** the domain's own bound on a body its secrets proxy holds whole, as a size; and back to
   *  the stack's */
  export type Held = Given<
    [Fresh, Dir],
    [
      Expect<
        Invoke<typeof setPolicy, [domain: "acme", change: { held: "1g" }]>,
        "matches",
        { heldMiB: 1024 }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof setPolicy, args: [domain: "acme", change: { held: "lots" }]]
        >,
        "=",
        {
          message: "'lots' is not a size from 1 to 1024 MiB (as 4096, 4096m or 4g)";
          fix: "desolate domain acme net hold 512m | default";
          code: 1;
        }
      >,
      Expect<
        Invoke<typeof setPolicy, [domain: "acme", change: { held: "default" }]>,
        "=",
        { mode: "open"; hosts: []; internal: [] }
      >,
    ]
  >;
  /** a mode that is not one, a host with a port, a name that is not one, an internal address
   *  that is not one IPv4 address: refused, and nothing is written */
  export type Refuses = Given<
    [Fresh, Dir],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof setPolicy, args: [domain: "acme", change: { mode: "closed" }]]
        >,
        "=",
        {
          message: "a domain's network is 'open' or 'enforce'";
          fix: "desolate domain acme net enforce | open";
          code: 1;
        }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof setPolicy, args: [domain: "acme", change: { allow: ["api.example.com:8443"] }]]
        >,
        "=",
        {
          message: "'api.example.com:8443' is not a hostname or a *.wildcard";
          fix: "for example: api.example.com or *.example.com";
          code: 1;
        }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof setPolicy, args: [domain: "acme", change: { allow: ["*"] }]]
        >,
        "matches",
        { message: "'*' is not a hostname or a *.wildcard" }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof setPolicy, args: [domain: "acme", change: { internal: ["10.0.0.0/8"] }]]
        >,
        "=",
        {
          message: "'10.0.0.0/8' is not an IPv4 address";
          fix: "name the one internal address this domain may reach";
          code: 1;
        }
      >,
      Expect<
        Invoke<typeof readJsonIn, [where: "proxies", name: "domains/acme/policy.json"]>,
        "=",
        null
      >,
    ]
  >;
}

/** What the domain has been reaching, against its allowlist: v2's `proxy recommend`. With
 *  the network open, this is the list to allow before enforcing; enforced, it is what was
 *  refused for not being on the list. Only names: nothing here is acted on. Every line the
 *  domain's log keeps is counted, read as a stream; each list is whole, with its count, and
 *  the host shows a page of it (R2). */
export const recommend = async (domain: string) => {
  const rules = policy(domain);
  const reached = new Map<string, number>();
  const refused = new Map<string, number>();
  for await (const entry of auditLines(auditDir(domainOf(domain)))) {
    if (entry.domain !== domain) continue;
    const host = typeof entry.host === "string" ? normalizeName(entry.host) : null;
    if (!host || hostAllowed(host, rules.hosts)) continue;
    if (entry.verdict === "allowed") reached.set(host, (reached.get(host) ?? 0) + 1);
    else if (entry.verdict === "refused" && /allowlist/.test(String(entry.reason ?? "")))
      refused.set(host, (refused.get(host) ?? 0) + 1);
  }
  const rank = (map: Map<string, number>): Listed<{ host: string; count: number }> => {
    const all = [...map]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([host, count]) => ({ host, count }));
    return listed(all, 0, all.length);
  };
  return { mode: rules.mode, listed: rules.hosts, reached: rank(reached), refused: rank(refused) };
};

/** A domain the host named: a slug, or nothing is read (it becomes a path). */
const domainOf = (domain: string) => {
  if (!isSlug(domain))
    refuse(`'${printable(domain, 80)}' is not a domain's name`, "desolate domain list");
  return domain;
};

/** What a domain's proxies audited (each domain's log is its proxies' own, in
 *  proxy-out/<domain>): every domain's, or one's, the last `last` of them (oldest first),
 *  and how many the log keeps. Read as a stream: what is held is the `last` asked for. A
 *  line that is not JSON, or names another domain than the log it is in, is not believed. */
export const auditLog = async (filter: {
  domain?: string;
  last?: number;
}): Promise<Listed<Record<string, unknown>>> => {
  const last = Math.max(0, Math.floor(Number(filter.last ?? PAGE) || 0));
  const domains = filter.domain === undefined ? auditDomains() : [domainOf(filter.domain)];
  let total = 0;
  let kept: Record<string, unknown>[] = [];
  for (const domain of domains) {
    // The last `last` of the domain's, in a ring: the oldest kept is at `seen % last`.
    const ring: Record<string, unknown>[] = [];
    let seen = 0;
    for await (const entry of auditLines(auditDir(domain))) {
      if (entry.domain !== domain) continue;
      total++;
      if (last > 0) ring[seen++ % last] = entry;
    }
    const mine = seen > last ? [...ring.slice(seen % last), ...ring.slice(0, seen % last)] : ring;
    kept = [...kept, ...mine]
      .sort((a, b) => String(a.time).localeCompare(String(b.time)))
      .slice(Math.max(0, kept.length + mine.length - last));
  }
  return { items: kept, total, from: total - kept.length };
};

declare namespace auditLog {
  type Fresh = Invoke<typeof emptyRoot>;
  /** a domain's proxies' own log, oldest first: a line that is not JSON, or that names another
   *  domain than the log it is in (a domain's proxies write their own log), is not believed */
  export type Believed = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "out/acme/audit.log",
          text: '{"time":"2026-11-16T12:00:02Z","domain":"acme","host":"b.example","verdict":"allowed"}\nnot json\n{"time":"2026-11-16T12:00:01Z","domain":"beta","host":"forged.example","verdict":"allowed"}\n{"time":"2026-11-16T12:00:00Z","domain":"acme","host":"a.example","verdict":"refused"}\n',
        ]
      >,
    ],
    Expect<
      Invoke<typeof auditLog, [filter: { domain: "acme" }]>,
      "matches",
      { items: [{ host: "a.example" }, { host: "b.example" }]; total: 2; from: 0 }
    >
  >;
  /** the last of them, from every file the log keeps (the ones from before the series
   *  first), and how many it keeps: the count is of every line, not of the page */
  export type Last = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "out/acme/audit.log.1",
          text: '{"time":"1","domain":"acme","host":"a.example"}\n{"time":"2","domain":"acme","host":"b.example"}\n',
        ]
      >,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "out/acme/audit-1.log",
          text: '{"time":"3","domain":"acme","host":"c.example"}\n{"time":"4","domain":"acme","host":"d.example"}',
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof auditLog, [filter: { domain: "acme"; last: 3 }]>,
        "matches",
        {
          items: [{ host: "b.example" }, { host: "c.example" }, { host: "d.example" }];
          total: 4;
          from: 1;
        }
      >,
      Expect<
        Invoke<typeof auditLog, [filter: { last: 1 }]>,
        "matches",
        { items: [{ host: "d.example" }]; total: 4; from: 3 }
      >,
    ]
  >;
  /** a domain that is not a name is not a path either */
  export type NotADomain = Given<
    Fresh,
    Expect<
      Invoke<typeof refusalOf, [f: typeof auditLog, args: [filter: { domain: "../acme" }]]>,
      "matches",
      { message: "'../acme' is not a domain's name" }
    >
  >;
}

declare namespace recommend {
  type Fresh = Invoke<typeof emptyRoot>;
  /** what the domain reached that its allowlist does not name, most first, and what was
   *  refused for not being on it: the list to read before enforcing */
  export type Reached = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "domains/acme/policy.json",
          text: '{"mode":"enforce","hosts":["*.npmjs.org"]}',
        ]
      >,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "out/acme/audit.log",
          text: '{"time":"1","domain":"acme","host":"pypi.org","verdict":"allowed"}\n{"time":"2","domain":"acme","host":"pypi.org","verdict":"allowed"}\n{"time":"3","domain":"acme","host":"github.com","verdict":"allowed"}\n{"time":"4","domain":"acme","host":"registry.npmjs.org","verdict":"allowed"}\n{"time":"5","domain":"acme","host":"evil.example","verdict":"refused","reason":"evil.example is not on the domain acme\'s allowlist"}\n{"time":"6","domain":"acme","host":"1.2.3.4","verdict":"refused","reason":"a destination is a hostname"}\n',
        ]
      >,
    ],
    Expect<
      Invoke<typeof recommend, [domain: "acme"]>,
      "=",
      {
        mode: "enforce";
        listed: ["*.npmjs.org"];
        reached: {
          items: [{ host: "pypi.org"; count: 2 }, { host: "github.com"; count: 1 }];
          total: 2;
          from: 0;
        };
        refused: { items: [{ host: "evil.example"; count: 1 }]; total: 1; from: 0 };
      }
    >
  >;
}
