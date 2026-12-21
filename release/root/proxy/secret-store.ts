// A domain's secret values, kept by root and read only by that domain's proxies.
//
//   node secret-store.ts <domain> set|switch|remove|copy (as root; the request on stdin)
//   node secret-store.ts <domain> forget                 (as root: the domain was removed)
//
// The host runs this as root in the root VM, through its own way in (never the root's
// ordinary user), with a secret's value on stdin. It writes two files, both root's:
//
//   /var/lib/desolate-proxies/secrets/<domain>.json        the values. Group: the domain's
//                                                           proxies (root/proxy-user.sh), 0640
//   /var/lib/desolate-proxies/secrets/<domain>.index.json  names, hosts, headers, switches:
//                                                           no value. Group: the root's user's,
//                                                           0640
//
// Not the root's ordinary user's: it runs everything in the root VM that parses what a domain
// sends (git on agent-written packs, outbox files, the dashboard), so it holds names. The
// values are root's to write and the domain's proxies' to read; the root's user starts those
// proxies only through as-proxy.ts, which runs nothing it names. It cannot read a value, but
// it can still use a domain's secrets as that domain's workspaces can (as-proxy.ts says how
// far). No domain's proxies read another domain's index.
//
// What it prints is the index (as `list` in secrets.ts would): never a value.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Refusal, refuse } from "../../shared/exit.ts";
import { isSlug } from "../../shared/names.ts";
import { normalizeName } from "../../shared/sniff.ts";
import { ROOT } from "../layout.ts";
import { proxyDomainDir, proxyOutDir, proxyUserOf } from "./as-proxy.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Given, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { refusalOf } from "../../.harness/refusal.ts";
import type { emptyRoot, namesIn, writeIn } from "../../.harness/root-state.ts";

/** `off`: switched off until switched on. `until` (seconds since the epoch): on until then. */
export type Secret = {
  value: string;
  hosts: string[];
  headers?: string[];
  off?: boolean;
  until?: number;
};
export type Store = { domain: string; secrets: Record<string, Secret> };
export type Indexed = Omit<Secret, "value"> & { name: string };

export const SECRETS_DIR = `${ROOT.proxies}/secrets`;
export const storeFile = (domain: string) => path.join(SECRETS_DIR, `${domain}.json`);
export const indexFile = (domain: string) => path.join(SECRETS_DIR, `${domain}.index.json`);

/** A secret's placeholder name: what a workspace sends in the value's place, and what the
 *  secrets proxy looks for in its requests. A hard bound against nothing but ordinary text:
 *  a name under 8 characters would match words a request carries by chance, and 64 is room
 *  for a prefix, a service and a purpose (MYAPP-OPENAI-KEY). secrets_addon.py repeats it, and
 *  T1 checks that it does (tests/v3/t1/proxy.test.ts). */
export const PLACEHOLDER = /^[A-Z][A-Z0-9_-]{7,63}$/;
const HEADER = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

const hostPattern = (text: string): string => {
  const wildcard = text.startsWith("*.");
  const name = normalizeName(wildcard ? text.slice(2) : text);
  // `*.name.tld` and deeper only: `*.com` is a whole TLD, and `*foo.com` also matches evilfoo.com.
  if (
    !name ||
    text.includes(":") ||
    /[*?[\]]/.test(wildcard ? text.slice(2) : text) ||
    (wildcard && name.split(".").length < 2)
  )
    refuse(
      `'${text}' does not pin a destination`,
      "name the hosts the secret may be sent to: api.example.com, or *.example.com",
    );
  return wildcard ? `*.${name}` : name!;
};

/** The change a request asks for, applied to a store; refuses what v2 and v3 always did. */
export const change = (
  store: Store,
  domain: string,
  op: string,
  input: Record<string, unknown>,
): Store => {
  const next: Store = { domain, secrets: { ...store.secrets } };
  const name = String(input.name ?? "");
  if (op === "set") {
    const usage = `desolate domain ${domain} secret set <NAME> --hosts <host>[,<host>...] [--headers <header>[,...]]   (the value on stdin)`;
    if (!PLACEHOLDER.test(name))
      refuse(
        `'${name}' is not a placeholder name`,
        "8 to 64 of A-Z, 0-9, _ and -, starting with a letter: for example MYAPP-OPENAI-KEY. It is what workspaces send in place of the value",
      );
    const value = typeof input.value === "string" ? input.value.replace(/\r?\n$/, "") : "";
    if (!value || /[\r\n]/.test(value))
      refuse("a secret's value is one line, and not empty", usage);
    if (value.includes(name) || name.includes(value))
      refuse("the value and its placeholder overlap", "choose another name");
    const hosts = (Array.isArray(input.hosts) ? input.hosts : []).map((host) =>
      hostPattern(String(host)),
    );
    if (hosts.length === 0)
      refuse(
        "a secret names the hosts it may be sent to: with none it would have no allowlist",
        usage,
      );
    const headers =
      Array.isArray(input.headers) && input.headers.length > 0
        ? input.headers.map((header) => String(header).toLowerCase())
        : undefined;
    for (const header of headers ?? [])
      if (!HEADER.test(header)) refuse(`'${header}' is not a header name`, usage);
    for (const other of Object.keys(next.secrets))
      if (other !== name && (other.includes(name) || name.includes(other)))
        refuse(
          `${name} and ${other} overlap (one contains the other), so neither could be substituted unambiguously`,
          "choose a name that does not contain, and is not contained in, another secret's",
        );
    next.secrets[name] = {
      value,
      hosts: [...new Set(hosts)].sort(),
      ...(headers ? { headers: [...new Set(headers)].sort() } : {}),
    };
  } else if (op === "switch") {
    const secret = next.secrets[name] ? { ...next.secrets[name]! } : null;
    if (!secret)
      refuse(
        `the domain ${domain} has no secret named ${name}`,
        `desolate domain ${domain} secret list`,
      );
    delete secret!.off;
    delete secret!.until;
    if (input.on !== true) secret!.off = true;
    else if (input.ttlSeconds !== undefined) {
      const ttl = Number(input.ttlSeconds);
      if (!Number.isFinite(ttl) || ttl < 1 || ttl > 366 * 86400)
        refuse(
          "a time to live is between a second and a year",
          `desolate domain ${domain} secret on ${name} --ttl 30m`,
        );
      secret!.until = Math.floor(Date.now() / 1000 + ttl);
    }
    next.secrets[name] = secret!;
  } else if (op === "remove") {
    delete next.secrets[name];
  } else refuse(`'${op}' is not a change to a domain's secrets`, "set, switch, remove");
  return next;
};

declare namespace change {
  type Empty = { domain: "acme"; secrets: {} };
  type Usage =
    "desolate domain acme secret set <NAME> --hosts <host>[,<host>...] [--headers <header>[,...]]   (the value on stdin)";
  /** a secret: its value (one line, the trailing newline of a pipe dropped), the hosts it may
   *  be sent to and, if named, the only headers it is substituted in: each lowercased, sorted,
   *  once */
  export type Sets = Expect<
    Invoke<
      typeof change,
      [
        store: Empty,
        domain: "acme",
        op: "set",
        input: {
          name: "MYAPP-OPENAI-KEY";
          value: "sk-live-123\n";
          hosts: ["API.openai.com", "*.Example.com", "api.openai.com"];
          headers: ["Authorization", "x-api-key"];
        },
      ]
    >,
    "=",
    {
      domain: "acme";
      secrets: {
        "MYAPP-OPENAI-KEY": {
          value: "sk-live-123";
          hosts: ["*.example.com", "api.openai.com"];
          headers: ["authorization", "x-api-key"];
        };
      };
    }
  >;
  /** a placeholder is a name a workspace can send and the proxy can find: not one that is
   *  short, lowercase, or could be part of ordinary text */
  export type BadName = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof change,
        args: [
          store: Empty,
          domain: "acme",
          op: "set",
          input: { name: "key"; value: "v"; hosts: ["api.example.com"] },
        ],
      ]
    >,
    "=",
    {
      message: "'key' is not a placeholder name";
      fix: "8 to 64 of A-Z, 0-9, _ and -, starting with a letter: for example MYAPP-OPENAI-KEY. It is what workspaces send in place of the value";
      code: 1;
    }
  >;
  /** a value that is empty, more than one line, or that contains its name or is in it (the
   *  swap could not be undone, or would swap itself) */
  export type BadValue = [
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: ""; hosts: ["api.example.com"] },
          ],
        ]
      >,
      "=",
      { message: "a secret's value is one line, and not empty"; fix: Usage; code: 1 }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: "a\nb"; hosts: ["api.example.com"] },
          ],
        ]
      >,
      "=",
      { message: "a secret's value is one line, and not empty"; fix: Usage; code: 1 }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: {
              name: "MYAPP-OPENAI-KEY";
              value: "x-MYAPP-OPENAI-KEY-x";
              hosts: ["api.example.com"];
            },
          ],
        ]
      >,
      "=",
      { message: "the value and its placeholder overlap"; fix: "choose another name"; code: 1 }
    >,
  ];
  /** the hosts pin a destination: none at all, a whole top-level domain, a pattern that
   *  matches more than it says, a port, an address that is not a name */
  export type BadHosts = [
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: "v"; hosts: [] },
          ],
        ]
      >,
      "=",
      {
        message: "a secret names the hosts it may be sent to: with none it would have no allowlist";
        fix: Usage;
        code: 1;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: "v"; hosts: ["*.com"] },
          ],
        ]
      >,
      "matches",
      { message: "'*.com' does not pin a destination" }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: "v"; hosts: ["*foo.com"] },
          ],
        ]
      >,
      "matches",
      { message: "'*foo.com' does not pin a destination" }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: "v"; hosts: ["*"] },
          ],
        ]
      >,
      "matches",
      { message: "'*' does not pin a destination" }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: "v"; hosts: ["api.example.com:8443"] },
          ],
        ]
      >,
      "=",
      {
        message: "'api.example.com:8443' does not pin a destination";
        fix: "name the hosts the secret may be sent to: api.example.com, or *.example.com";
        code: 1;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: Empty,
            domain: "acme",
            op: "set",
            input: { name: "MYAPP-OPENAI-KEY"; value: "v"; hosts: ["api.[a-z].com"] },
          ],
        ]
      >,
      "matches",
      { message: "'api.[a-z].com' does not pin a destination" }
    >,
  ];
  /** a header is a header's name */
  export type BadHeader = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof change,
        args: [
          store: Empty,
          domain: "acme",
          op: "set",
          input: {
            name: "MYAPP-OPENAI-KEY";
            value: "v";
            hosts: ["api.example.com"];
            headers: ["x-key: other"];
          },
        ],
      ]
    >,
    "matches",
    { message: "'x-key: other' is not a header name" }
  >;
  /** two names one of which contains the other could not be told apart in what is sent */
  export type Overlap = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof change,
        args: [
          store: {
            domain: "acme";
            secrets: { "MYAPP-OPENAI-KEY": { value: "a"; hosts: ["api.openai.com"] } };
          },
          domain: "acme",
          op: "set",
          input: { name: "MYAPP-OPENAI-KEY-2"; value: "b"; hosts: ["api.openai.com"] },
        ],
      ]
    >,
    "=",
    {
      message: "MYAPP-OPENAI-KEY-2 and MYAPP-OPENAI-KEY overlap (one contains the other), so neither could be substituted unambiguously";
      fix: "choose a name that does not contain, and is not contained in, another secret's";
      code: 1;
    }
  >;
  // One secret, switched on.
  type One = {
    domain: "acme";
    secrets: { "MYAPP-OPENAI-KEY": { value: "a"; hosts: ["api.openai.com"]; until: 1 } };
  };
  /** switched off until switched on; on again (and any time to live it had is gone); removed */
  export type Switches = [
    Expect<
      Invoke<
        typeof change,
        [store: One, domain: "acme", op: "switch", input: { name: "MYAPP-OPENAI-KEY"; on: false }]
      >,
      "=",
      {
        domain: "acme";
        secrets: { "MYAPP-OPENAI-KEY": { value: "a"; hosts: ["api.openai.com"]; off: true } };
      }
    >,
    Expect<
      Invoke<
        typeof change,
        [store: One, domain: "acme", op: "switch", input: { name: "MYAPP-OPENAI-KEY"; on: true }]
      >,
      "=",
      { domain: "acme"; secrets: { "MYAPP-OPENAI-KEY": { value: "a"; hosts: ["api.openai.com"] } } }
    >,
    Expect<
      Invoke<
        typeof change,
        [store: One, domain: "acme", op: "remove", input: { name: "MYAPP-OPENAI-KEY" }]
      >,
      "=",
      { domain: "acme"; secrets: {} }
    >,
  ];
  /** a switch of a secret the domain does not have, a time to live past a year, a change
   *  that is not one of these */
  export type BadChange = [
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: One,
            domain: "acme",
            op: "switch",
            input: { name: "OTHER-SECRET"; on: true },
          ],
        ]
      >,
      "=",
      {
        message: "the domain acme has no secret named OTHER-SECRET";
        fix: "desolate domain acme secret list";
        code: 1;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof change,
          args: [
            store: One,
            domain: "acme",
            op: "switch",
            input: { name: "MYAPP-OPENAI-KEY"; on: true; ttlSeconds: 40000000 },
          ],
        ]
      >,
      "=",
      {
        message: "a time to live is between a second and a year";
        fix: "desolate domain acme secret on MYAPP-OPENAI-KEY --ttl 30m";
        code: 1;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [f: typeof change, args: [store: One, domain: "acme", op: "show", input: {}]]
      >,
      "=",
      {
        message: "'show' is not a change to a domain's secrets";
        fix: "set, switch, remove";
        code: 1;
      }
    >,
  ];
}

/** Every secret of another domain (`source`, `from`'s store) into this one, but the names
 *  `exclude` names: values and all, as `change` sets each, with each one's on, off and time
 *  left as it is there, so the copy is configured as the original is. Applied whole or
 *  refused whole: a name this domain holds already is refused, never replaced, and so is an
 *  excluded name `from` does not have (it was meant to be another). */
export const copyAll = (
  store: Store,
  domain: string,
  from: string,
  source: Store | null,
  exclude: string[],
): { next: Store; copied: string[] } => {
  const usage = `desolate domain ${domain} secret copy --all --from <domain> [--exclude <NAME>]...`;
  if (!isSlug(from) || from === domain) refuse(`'${from}' is not another domain`, usage);
  const names = Object.keys(source?.secrets ?? {});
  const unknown = [...new Set(exclude)].filter((name) => !names.includes(name)).sort();
  if (unknown.length > 0)
    refuse(
      `the domain ${from} has no secret named ${unknown.join(", ")}, so nothing was copied`,
      `desolate domain ${from} secret list`,
    );
  const copied = names.filter((name) => !exclude.includes(name)).sort();
  if (copied.length === 0)
    refuse(
      `the domain ${from} has no secret to copy${exclude.length > 0 ? " but those excluded" : ""}`,
      `desolate domain ${from} secret list`,
    );
  const held = copied.filter((name) => name in store.secrets);
  if (held.length > 0)
    refuse(
      `the domain ${domain} has a secret named ${held.join(", ")} already, so nothing was copied`,
      `${held.map((name) => `--exclude ${name}`).join(" ")} to keep ${held.length > 1 ? "them" : "it"} as ${held.length > 1 ? "they are" : "it is"}, or remove ${held.length > 1 ? "them" : "it"} first: desolate domain ${domain} secret rm <NAME>`,
    );
  let next = store;
  for (const name of copied) {
    const secret = source!.secrets[name]!;
    next = change(next, domain, "set", {
      name,
      value: secret.value,
      hosts: secret.hosts,
      headers: secret.headers,
    });
    next.secrets[name] = {
      ...next.secrets[name]!,
      ...(secret.off ? { off: true } : {}),
      ...(secret.until !== undefined ? { until: secret.until } : {}),
    };
  }
  return { next, copied };
};

declare namespace copyAll {
  type Beta = {
    domain: "beta";
    secrets: {
      "APP-OPENAI-KEY": { value: "sk-one"; hosts: ["api.openai.com"]; headers: ["authorization"] };
      "APP-MAPS-KEY": { value: "maps-two"; hosts: ["maps.example.com"]; off: true };
      "APP-SLACK-TOKEN": { value: "xoxb-three"; hosts: ["slack.com"]; until: 1900000000 };
    };
  };
  type Empty = { domain: "acme"; secrets: {} };
  /** every secret but the one excluded, with its value, hosts and headers, and whether it is
   *  off or on for a time, as it is in the other domain */
  export type Copies = Expect<
    Invoke<
      typeof copyAll,
      [store: Empty, domain: "acme", from: "beta", source: Beta, exclude: ["APP-OPENAI-KEY"]]
    >,
    "=",
    {
      next: {
        domain: "acme";
        secrets: {
          "APP-MAPS-KEY": { value: "maps-two"; hosts: ["maps.example.com"]; off: true };
          "APP-SLACK-TOKEN": { value: "xoxb-three"; hosts: ["slack.com"]; until: 1900000000 };
        };
      };
      copied: ["APP-MAPS-KEY", "APP-SLACK-TOKEN"];
    }
  >;
  /** a name the domain holds already is refused, never replaced, and every such name is said */
  export type Held = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof copyAll,
        args: [
          store: {
            domain: "acme";
            secrets: {
              "APP-MAPS-KEY": { value: "mine"; hosts: ["maps.example.com"] };
              "APP-SLACK-TOKEN": { value: "mine-too"; hosts: ["slack.com"] };
            };
          },
          domain: "acme",
          from: "beta",
          source: Beta,
          exclude: [],
        ],
      ]
    >,
    "=",
    {
      message: "the domain acme has a secret named APP-MAPS-KEY, APP-SLACK-TOKEN already, so nothing was copied";
      fix: "--exclude APP-MAPS-KEY --exclude APP-SLACK-TOKEN to keep them as they are, or remove them first: desolate domain acme secret rm <NAME>";
      code: 1;
    }
  >;
  /** a name that overlaps one the domain holds (one contains the other) is refused, as a set is */
  export type Overlaps = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof copyAll,
        args: [
          store: {
            domain: "acme";
            secrets: { "APP-OPENAI-KEY-2": { value: "v"; hosts: ["a.com"] } };
          },
          domain: "acme",
          from: "beta",
          source: Beta,
          exclude: [],
        ],
      ]
    >,
    "=",
    {
      message: "APP-OPENAI-KEY and APP-OPENAI-KEY-2 overlap (one contains the other), so neither could be substituted unambiguously";
      fix: "choose a name that does not contain, and is not contained in, another secret's";
      code: 1;
    }
  >;
  /** an excluded name the other domain does not have is a mistake: refused, before anything */
  export type UnknownExclude = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof copyAll,
        args: [
          store: Empty,
          domain: "acme",
          from: "beta",
          source: Beta,
          exclude: ["APP-OPENAI-KY"],
        ],
      ]
    >,
    "=",
    {
      message: "the domain beta has no secret named APP-OPENAI-KY, so nothing was copied";
      fix: "desolate domain beta secret list";
      code: 1;
    }
  >;
  /** the same domain, or a domain with nothing left to copy, is refused */
  export type Nothing = [
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof copyAll,
          args: [store: Empty, domain: "acme", from: "acme", source: Empty, exclude: []],
        ]
      >,
      "=",
      {
        message: "'acme' is not another domain";
        fix: "desolate domain acme secret copy --all --from <domain> [--exclude <NAME>]...";
        code: 1;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof copyAll,
          args: [store: Empty, domain: "acme", from: "beta", source: null, exclude: []],
        ]
      >,
      "=",
      {
        message: "the domain beta has no secret to copy";
        fix: "desolate domain beta secret list";
        code: 1;
      }
    >,
  ];
}

export const indexOf = (store: Store): Indexed[] =>
  Object.entries(store.secrets)
    .map(([name, { value: _value, ...rest }]) => ({ name, ...rest }))
    .sort((a, b) => a.name.localeCompare(b.name));

declare namespace indexOf {
  /** what the root's user may read of a domain's secrets: everything but the value
   *  @principle P3 */
  export type NoValue = Expect<
    Invoke<
      typeof indexOf,
      [
        store: {
          domain: "acme";
          secrets: {
            "ZETA-SECRET": { value: "z"; hosts: ["z.example.com"]; off: true };
            "ALPHA-SECRET": { value: "a"; hosts: ["a.example.com"]; headers: ["authorization"] };
          };
        },
      ]
    >,
    "=",
    [
      { name: "ALPHA-SECRET"; hosts: ["a.example.com"]; headers: ["authorization"] },
      { name: "ZETA-SECRET"; hosts: ["z.example.com"]; off: true },
    ]
  >;
}

/** Write a root-owned file atomically, with this group and mode. */
/** A removed domain's values and their index, root's own files: deleted once the root's user
 *  has stopped its secrets proxy and deleted what it wrote (secrets.ts retire, from
 *  domains.ts remove), so a domain made later with its name starts with none of them. Its
 *  proxies' two directories belong to less trusted users, so root removes each only when it is
 *  empty and never looks inside: what is left in one (the proxy's own log) stays with its
 *  owner. Its proxies' user stays. */
export const forget = (domain: string) => {
  for (const name of [storeFile(domain), indexFile(domain)]) fs.rmSync(name, { force: true });
  for (const dir of [proxyDomainDir(domain), proxyOutDir(domain)])
    try {
      fs.rmdirSync(dir);
    } catch {
      /* not there, or not empty: its owner's */
    }
};

declare namespace forget {
  /** the domain's values and index go, and its policy directory once its owner emptied it; its
   *  output, not empty, is left to its owner; the control: another domain's stay */
  export type Forgets = Given<
    [
      Invoke<typeof emptyRoot>,
      Invoke<typeof writeIn, [where: "proxies", name: "secrets/acme.json", text: "{}"]>,
      Invoke<typeof writeIn, [where: "proxies", name: "secrets/acme.index.json", text: "[]"]>,
      Invoke<typeof writeIn, [where: "proxies", name: "secrets/beta.json", text: "{}"]>,
      Invoke<typeof writeIn, [where: "proxies", name: "domains/acme/policy.json", text: "{}"]>,
      Invoke<typeof writeIn, [where: "proxies", name: "domains/gone/x", text: ""]>,
      Invoke<typeof writeIn, [where: "proxies", name: "out/acme/audit.log", text: ""]>,
      Invoke<typeof writeIn, [where: "proxies", name: "out/beta/audit.log", text: ""]>,
      Invoke<typeof forget, [domain: "acme"]>,
    ],
    [
      Expect<Invoke<typeof namesIn, [where: "proxies", dir: "secrets"]>, "=", ["beta.json"]>,
      Expect<Invoke<typeof namesIn, [where: "proxies", dir: "domains"]>, "=", ["acme", "gone"]>,
      Expect<Invoke<typeof namesIn, [where: "proxies", dir: "out"]>, "=", ["acme", "beta"]>,
    ]
  >;
}

/** A domain's store as root keeps it, or null when it has none (or none that reads). */
const storeOf = (domain: string): Store | null => {
  try {
    return JSON.parse(fs.readFileSync(storeFile(domain), "utf8")) as Store;
  } catch {
    return null;
  }
};

const writeRoot = (file: string, text: string, gid: number, mode: number) => {
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text, { mode });
  fs.chownSync(temp, 0, gid);
  fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
};

const main = async () => {
  const [domain, op] = process.argv.slice(2);
  if (process.getuid!() !== 0)
    refuse(
      "secret-store.ts runs as root, from the host's own way in",
      "desolate domain <d> secret ...",
    );
  if (!domain || !isSlug(domain))
    refuse(`'${domain ?? ""}' is not a domain`, "desolate domain <d> secret ...");
  // `forget`: the domain was removed (host/workspaces.ts remove). It needs no proxies' user:
  // a domain whose proxies were never wanted has nothing here, and that is no failure.
  if (op === "forget") {
    forget(domain!);
    process.stdout.write(JSON.stringify({ ok: true }) + "\n");
    return;
  }
  const group = spawnSync("id", ["-g", proxyUserOf(domain!)], { encoding: "utf8" });
  if (group.status !== 0)
    refuse(`the domain ${domain} has no proxies' user yet`, "desolate bootstrap");
  const gid = Number(group.stdout.trim());
  // /desolate is root's, its group the root's user's (root/start.sh).
  const userGid = fs.statSync(path.dirname(ROOT.clones)).gid;
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const input = JSON.parse(text || "{}") as Record<string, unknown>;
  fs.mkdirSync(SECRETS_DIR, { recursive: true, mode: 0o755 });
  fs.chownSync(SECRETS_DIR, 0, 0);
  fs.chmodSync(SECRETS_DIR, 0o755);
  const current: Store = storeOf(domain!) ?? { domain: domain!, secrets: {} };
  // `reveal`: one value, to the person on the Mac (`desolate domain <d> secret show <NAME>`).
  // Only the host's own way in runs this file, as root: the root's ordinary user, the
  // dashboard it serves, and every workspace cannot; and the Mac's user, who can, already
  // controls this VM. Nothing is changed.
  if (op === "reveal") {
    const secret = current.secrets[String(input.name ?? "")];
    if (!secret)
      refuse(
        `the domain ${domain} has no secret named ${String(input.name ?? "")}`,
        `desolate domain ${domain} secret list`,
      );
    process.stdout.write(JSON.stringify({ ok: true, value: secret!.value }) + "\n");
    return;
  }
  // `copy`: another domain's secret, value and all, without the value leaving root (one
  // subscription token for every domain, set once). Then checked like any set.
  if (op === "copy") {
    const from = String(input.from ?? "");
    if (!isSlug(from) || from === domain)
      refuse(
        `'${from}' is not another domain`,
        `desolate domain ${domain} secret copy <NAME> --from <domain>`,
      );
    const secret = storeOf(from)?.secrets[String(input.name ?? "")];
    if (!secret)
      refuse(
        `the domain ${from} has no secret named ${String(input.name ?? "")}`,
        `desolate domain ${from} secret list`,
      );
    const copied = change(current, domain!, "set", {
      name: input.name,
      value: secret!.value,
      hosts: secret!.hosts,
      headers: secret!.headers,
    });
    writeRoot(storeFile(domain!), JSON.stringify(copied, null, 2) + "\n", gid, 0o640);
    writeRoot(indexFile(domain!), JSON.stringify(indexOf(copied), null, 2) + "\n", userGid, 0o640);
    process.stdout.write(JSON.stringify({ ok: true, result: indexOf(copied) }) + "\n");
    return;
  }
  // `copy-all`: every secret of another domain but those excluded, in one write (copyAll).
  if (op === "copy-all") {
    const from = String(input.from ?? "");
    const exclude = Array.isArray(input.exclude) ? input.exclude.map(String) : [];
    const { next, copied } = copyAll(
      current,
      domain!,
      from,
      isSlug(from) ? storeOf(from) : null,
      exclude,
    );
    writeRoot(storeFile(domain!), JSON.stringify(next, null, 2) + "\n", gid, 0o640);
    writeRoot(indexFile(domain!), JSON.stringify(indexOf(next), null, 2) + "\n", userGid, 0o640);
    process.stdout.write(JSON.stringify({ ok: true, result: indexOf(next), copied }) + "\n");
    return;
  }
  const next = change(current, domain!, op!, input);
  writeRoot(storeFile(domain!), JSON.stringify(next, null, 2) + "\n", gid, 0o640);
  writeRoot(indexFile(domain!), JSON.stringify(indexOf(next), null, 2) + "\n", userGid, 0o640);
  process.stdout.write(JSON.stringify({ ok: true, result: indexOf(next) }) + "\n");
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname)
  main().catch((error) => {
    const refusal = error instanceof Refusal ? error : null;
    process.stdout.write(
      JSON.stringify({
        ok: false,
        error: refusal ? refusal.message : (error as Error).message,
        fix: refusal?.fix ?? "",
      }) + "\n",
    );
    process.exit(1);
  });
