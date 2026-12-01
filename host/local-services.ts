// Services on the Mac a domain's workspaces may reach, by the owner's choice: a name under
// mac.internal for one port of the Mac's 127.0.0.1 (`desolate domain <d> net local`). The Mac
// daemon answers such a CONNECT itself (daemon.ts, openLink): it never reaches the root's
// proxy, and nothing in any VM holds a rule. Here are the parts that need no socket: the rules
// file, read and written, the one judge of a link's CONNECT, and the holder check's reading.
import * as fs from "node:fs";
import * as path from "node:path";
import { destinationOf } from "../shared/connect.ts";
import { openPlain } from "../shared/copy.ts";
import { isRecord } from "../shared/json.ts";
import { isSlug } from "../shared/names.ts";
import { printable } from "../shared/text.ts";
import { paths } from "./paths.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Given,
  Invoke,
  Table,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  emptyScratch,
  fifoScratch,
  linkScratch,
  readScratch,
  scratch,
  writeScratch,
} from "../.harness/shared-files.ts";
import type {
  listOf,
  portsOf,
  rulesIn,
  rulesMap,
  rulesOf,
  recordEnd,
  endsRecorded,
  setOfPorts,
} from "../.harness/host-local-services.ts";

/** Every domain's rules, in one file in the state folder, which no VM is shown: the root VM
 *  may write `domains/` (host/stack.ts), so a rule kept there would be the root's to give.
 *  Keyed by the domain's slug: no name a domain has makes a path. */
export const RULES = path.join(paths.state, "local-services.json");
/** The most of it read: a rule is some 20 bytes, so thousands of them. */
const RULES_BYTES = 64 * 1024;
const NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** Why `name` and `port` cannot be a rule, or null. */
export const ruleProblem = (name: unknown, port: unknown): string | null =>
  typeof name !== "string" || !NAME.test(name)
    ? `'${printable(name, 40)}' is not a service's name: a lowercase letter, then up to 30 of a-z, 0-9 and -`
    : typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
      ? `'${printable(port, 40)}' is not a port: a whole number from 1 to 65535`
      : null;

declare namespace ruleProblem {
  /** a name and a port of the Mac's; the rest refused, each saying what it takes */
  export type Cases = Table<
    typeof ruleProblem,
    [
      [args: [name: "model", port: 11434], expected: null],
      [args: [name: "llama-3", port: 1], expected: null],
      [
        args: [name: "Model", port: 11434],
        expected: "'Model' is not a service's name: a lowercase letter, then up to 30 of a-z, 0-9 and -",
      ],
      [
        args: [name: "a.b", port: 11434],
        expected: "'a.b' is not a service's name: a lowercase letter, then up to 30 of a-z, 0-9 and -",
      ],
      [
        args: [name: "model", port: 0],
        expected: "'0' is not a port: a whole number from 1 to 65535",
      ],
      [
        args: [name: "model", port: 70000],
        expected: "'70000' is not a port: a whole number from 1 to 65535",
      ],
      [
        args: [name: "model", port: "11434"],
        expected: "'11434' is not a port: a whole number from 1 to 65535",
      ],
    ]
  >;
}

/** Every domain's rules (domain, then name, to port), and why the file could not be read. */
export type Rules = { all: Map<string, Map<string, number>>; error: string | null };

/** The rules as the file says them now. Only entries of a domain's slug, a service's name and
 *  a whole port are kept, in Maps: a lookup is never an object's own (`constructor`). No file
 *  is no rules; one that cannot be read (a link, not a plain file, over 64 KiB, not JSON) is no
 *  rules either, and `error` says why, for the refusal and `net show`. */
export const readRules = (file = RULES): Rules => {
  const all = new Map<string, Map<string, number>>();
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return { all, error: null };
  const opened = openPlain(file, RULES_BYTES);
  const shown = `state/${path.basename(file)}`;
  if (!opened) return { all, error: `${shown} is not a plain file of at most 64 KiB` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(opened.fd, "utf8"));
  } catch {
    return { all, error: `${shown} is not JSON` };
  } finally {
    fs.closeSync(opened.fd);
  }
  for (const [domain, names] of Object.entries(isRecord(parsed) ? parsed : {}))
    for (const [name, port] of Object.entries(isSlug(domain) && isRecord(names) ? names : {}))
      if (ruleProblem(name, port) === null)
        all.set(domain, (all.get(domain) ?? new Map()).set(name, port as number));
  return { all, error: null };
};

declare namespace readRules {
  /** a plain file's rules (the control for the cases below) */
  export type Reads = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "rules.json", text: '{"dev":{"model":11434}}']>,
    ],
    Expect<
      Invoke<typeof rulesIn, [read: typeof readRules, name: "rules.json"]>,
      "=",
      { rules: { dev: { model: 11434 } }; error: null }
    >
  >;
  /** no file is no rules, and nothing wrong */
  export type NoFile = Given<
    Invoke<typeof emptyScratch>,
    Expect<
      Invoke<typeof rulesIn, [read: typeof readRules, name: "rules.json"]>,
      "=",
      { rules: {}; error: null }
    >
  >;
  /** what is not a plain file of JSON is no rules, said: a link to a good file, a FIFO, a
   *  file cut short
   *  @principle P6 */
  export type Unreadable = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "good.json", text: '{"dev":{"model":11434}}']>,
      Invoke<typeof linkScratch, [name: "link.json", target: "good.json"]>,
      Invoke<typeof fifoScratch, [name: "fifo.json"]>,
      Invoke<typeof writeScratch, [name: "cut.json", text: '{"dev":{"model":114']>,
    ],
    [
      Expect<
        Invoke<typeof rulesIn, [read: typeof readRules, name: "link.json"]>,
        "=",
        { rules: {}; error: "state/link.json is not a plain file of at most 64 KiB" }
      >,
      Expect<
        Invoke<typeof rulesIn, [read: typeof readRules, name: "fifo.json"]>,
        "=",
        { rules: {}; error: "state/fifo.json is not a plain file of at most 64 KiB" }
      >,
      Expect<
        Invoke<typeof rulesIn, [read: typeof readRules, name: "cut.json"]>,
        "=",
        { rules: {}; error: "state/cut.json is not JSON" }
      >,
    ]
  >;
  /** an entry that is not a rule is left out, its neighbours kept: a port of 0, past 65535, as
   *  text or with a fraction; a name that is not one; a domain that is not a slug */
  export type Entries = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<
        typeof writeScratch,
        [
          name: "rules.json",
          text: '{"dev":{"a":0,"b":70000,"c":"11434","d":1.5,"__proto__":1,"Model":2,"model":11434},"../x":{"y":1},"two":[1]}',
        ]
      >,
    ],
    Expect<
      Invoke<typeof rulesIn, [read: typeof readRules, name: "rules.json"]>,
      "=",
      { rules: { dev: { model: 11434 } }; error: null }
    >
  >;
}

/** The rules with `domain`'s service `name` at `port`, or taken away (port null), or every
 *  one of the domain's taken away (name null), written whole and at once: a temporary file,
 *  synced, renamed over the old. Only the daemon writes it (its op `local`), so two changes
 *  never interleave. Refused: a port of this stack's own now (`ours`), and any change while
 *  the file cannot be read, which would drop every other domain's rules with it: the person
 *  decides what becomes of it. Then `end` is called for each of the domain's names whose port
 *  changed or went: what was carried under it outlives no rule, and a rule written again as it
 *  was ends nothing. (`flush`: the data is synced before the rename, so a crash leaves the
 *  old file or the new.) */
export const writeRules = (
  domain: string,
  name: string | null,
  port: number | null,
  ours: ReadonlySet<number>,
  end: (domain: string, name: string) => void,
  file = RULES,
): void => {
  const { all, error } = readRules(file);
  const named = name === null ? null : ruleProblem(name, port === null ? 80 : port);
  const problem = !isSlug(domain)
    ? `'${printable(domain, 40)}' is not a domain`
    : (named ??
      (port !== null && ours.has(port)
        ? `port ${port} is desolate's own on this Mac (its pages, a workspace's forwarded port, a VM's ssh or link)`
        : error && `${error}, so no rule is changed`));
  if (problem) throw new Error(problem);
  const before = new Map(all.get(domain));
  const mine = all.get(domain) ?? new Map<string, number>();
  if (name === null) mine.clear();
  else if (port === null) mine.delete(name);
  else mine.set(name, port);
  if (mine.size) all.set(domain, mine);
  else all.delete(domain);
  const text = JSON.stringify(
    Object.fromEntries([...all].map(([d, names]) => [d, Object.fromEntries(names)])),
  );
  const temp = `${file}.${process.pid}.new`;
  fs.writeFileSync(temp, `${text}\n`, { mode: 0o600, flush: true });
  fs.renameSync(temp, file);
  for (const [old, at] of before) if (mine.get(old) !== at) end(domain, old);
};

declare namespace writeRules {
  /** what is not a rule is never written: a name that is not one, a port that is not one,
   *  or a domain that is not a slug */
  export type Refuses = [
    Throws<
      Invoke<
        typeof writeRules,
        [
          domain: "dev",
          name: "Model",
          port: 11434,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
          end: typeof recordEnd,
        ]
      >,
      "'Model' is not a service's name: a lowercase letter, then up to 30 of a-z, 0-9 and -"
    >,
    Throws<
      Invoke<
        typeof writeRules,
        [
          domain: "dev",
          name: "model",
          port: 0,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
          end: typeof recordEnd,
        ]
      >,
      "'0' is not a port: a whole number from 1 to 65535"
    >,
    Throws<
      Invoke<
        typeof writeRules,
        [
          domain: "../x",
          name: "model",
          port: 11434,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
          end: typeof recordEnd,
        ]
      >,
      "'../x' is not a domain"
    >,
  ];
  /** a rule set beside another domain's, then taken away; a domain's every rule taken away
   *  at once, the other domain's kept */
  export type Changes = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "rules.json", text: '{"two":{"model":11434}}']>,
      Invoke<
        typeof writeRules,
        [
          domain: "dev",
          name: "model",
          port: 11434,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
          end: typeof recordEnd,
          file: Invoke<typeof scratch, [name: "rules.json"]>,
        ]
      >,
      Invoke<
        typeof writeRules,
        [
          domain: "dev",
          name: "web",
          port: 8080,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
          end: typeof recordEnd,
          file: Invoke<typeof scratch, [name: "rules.json"]>,
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof readScratch, [name: "rules.json"]>,
        "=",
        '{"two":{"model":11434},"dev":{"model":11434,"web":8080}}\n'
      >,
      Given<
        Invoke<
          typeof writeRules,
          [
            domain: "dev",
            name: "model",
            port: null,
            ours: Invoke<typeof setOfPorts, [ports: []]>,
            end: typeof recordEnd,
            file: Invoke<typeof scratch, [name: "rules.json"]>,
          ]
        >,
        Expect<
          Invoke<typeof readScratch, [name: "rules.json"]>,
          "=",
          '{"two":{"model":11434},"dev":{"web":8080}}\n'
        >
      >,
      Given<
        Invoke<
          typeof writeRules,
          [
            domain: "dev",
            name: null,
            port: null,
            ours: Invoke<typeof setOfPorts, [ports: []]>,
            end: typeof recordEnd,
            file: Invoke<typeof scratch, [name: "rules.json"]>,
          ]
        >,
        Expect<Invoke<typeof readScratch, [name: "rules.json"]>, "=", '{"two":{"model":11434}}\n'>
      >,
    ]
  >;
  /** a port of this stack's own now is refused, the file left as it was; and a file that
   *  cannot be read is not written over, which would drop the other domains' rules (the
   *  control: Changes, the same changes written) */
  export type Kept = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "rules.json", text: '{"two":{"model":11434}}']>,
      Invoke<typeof writeScratch, [name: "cut.json", text: '{"two":{"model":114']>,
    ],
    [
      Throws<
        Invoke<
          typeof writeRules,
          [
            domain: "dev",
            name: "web",
            port: 5173,
            ours: Invoke<typeof setOfPorts, [ports: [31581, 5173]]>,
            end: typeof recordEnd,
            file: Invoke<typeof scratch, [name: "rules.json"]>,
          ]
        >,
        "port 5173 is desolate's own on this Mac (its pages, a workspace's forwarded port, a VM's ssh or link)"
      >,
      Expect<Invoke<typeof readScratch, [name: "rules.json"]>, "=", '{"two":{"model":11434}}'>,
      Throws<
        Invoke<
          typeof writeRules,
          [
            domain: "dev",
            name: "web",
            port: 8080,
            ours: Invoke<typeof setOfPorts, [ports: []]>,
            end: typeof recordEnd,
            file: Invoke<typeof scratch, [name: "cut.json"]>,
          ]
        >,
        "state/cut.json is not JSON, so no rule is changed"
      >,
      Expect<Invoke<typeof readScratch, [name: "cut.json"]>, "=", '{"two":{"model":114'>,
    ]
  >;
  /** what was carried under a name ends only when its port changed or its rule went: the same
   *  port written again ends nothing (the control), a new port ends that name alone, and the
   *  domain's every rule taken away ends each of its names */
  export type Ends = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<
        typeof writeScratch,
        [name: "rules.json", text: '{"dev":{"model":11434,"web":8080},"two":{"llm":11434}}']
      >,
      Invoke<
        typeof writeRules,
        [
          domain: "dev",
          name: "model",
          port: 11434,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
          end: typeof recordEnd,
          file: Invoke<typeof scratch, [name: "rules.json"]>,
        ]
      >,
    ],
    [
      Expect<Invoke<typeof endsRecorded>, "=", []>,
      Given<
        Invoke<
          typeof writeRules,
          [
            domain: "dev",
            name: "model",
            port: 11435,
            ours: Invoke<typeof setOfPorts, [ports: []]>,
            end: typeof recordEnd,
            file: Invoke<typeof scratch, [name: "rules.json"]>,
          ]
        >,
        Expect<Invoke<typeof endsRecorded>, "=", ["dev model"]>
      >,
      Given<
        Invoke<
          typeof writeRules,
          [
            domain: "dev",
            name: null,
            port: null,
            ours: Invoke<typeof setOfPorts, [ports: []]>,
            end: typeof recordEnd,
            file: Invoke<typeof scratch, [name: "rules.json"]>,
          ]
        >,
        Expect<Invoke<typeof endsRecorded>, "=", ["dev model", "dev model", "dev web"]>
      >,
    ]
  >;
}

/** A rule at a port of this stack's own, refused. */
const ownPort = (name: string, at: number, domain: string) =>
  `${name}.mac.internal names port ${at}, which is desolate's own on the Mac (its pages, a workspace's forwarded port, a VM's ssh or link), so it is not carried there (on the Mac: desolate domain ${domain} net local ${name} <port>)`;

/** What the daemon does with a link's CONNECT. */
export type Verdict =
  { to: "proxy" } | { to: "refused"; why: string } | { to: "local"; name: string; port: number };

/** What the daemon does with the whole `head` of a CONNECT from a workspace of `domain`, read
 *  as the root's proxy reads it (shared/connect.ts). A name that is or ends in mac.internal is
 *  the daemon's, and never goes to the proxy, whatever the answer: carried to 127.0.0.1 at the
 *  rule's port when it asks port 80 of a name `rules()` gives the domain, at a port that is
 *  not this stack's own (`ours()`); else refused, saying why. Anything else goes to the proxy
 *  as it came. (The two are asked only of a name under mac.internal: every link connection is
 *  judged, the downloads of an install too.) */
export const judge = (
  head: string,
  domain: string,
  rules: () => Rules,
  ours: () => ReadonlySet<number>,
): Verdict => {
  const { host, port } = destinationOf(head);
  if (host !== "mac.internal" && !host?.endsWith(".mac.internal")) return { to: "proxy" };
  const name = host.slice(0, -".mac.internal".length);
  const allow = `on the Mac: desolate domain ${domain} net local ${NAME.test(name) ? name : "<name>"} <port>`;
  const read = port === 80 ? rules() : null;
  const at = read?.all.get(domain)?.get(name);
  const why = !read
    ? `a service on the Mac is reached at http://${name || "<name>"}.mac.internal/, on port 80 only`
    : read.error
      ? `the Mac's rules for its services cannot be read (${read.error}), so none is reached`
      : at === undefined
        ? `${host} is not a service on the Mac that the domain ${domain} may reach (${allow})`
        : ours().has(at)
          ? ownPort(name, at, domain)
          : null;
  return why ? { to: "refused", why } : { to: "local", name, port: at! };
};

declare namespace judge {
  /** a rule of the domain's is reached, on the Mac's 127.0.0.1 at its port */
  export type Reached = Expect<
    Invoke<
      typeof judge,
      [
        head: "CONNECT model.mac.internal:80 HTTP/1.1\r\nHost: model.mac.internal:80\r\n\r\n",
        domain: "dev",
        rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
        ours: Invoke<typeof portsOf, [ports: [31581]]>,
      ]
    >,
    "=",
    { to: "local"; name: "model"; port: 11434 }
  >;
  /** every spelling the root's proxy would read as a name under mac.internal is the daemon's
   *  (another case, a trailing dot, a port written twice), and never goes to the proxy; the
   *  control: any other name does, and so does what the proxy refuses to read at all
   *  @principle P5 */
  export type Captured = Table<
    typeof judge,
    [
      [
        args: [
          head: "CONNECT MODEL.Mac.Internal.:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: { to: "local"; name: "model"; port: 11434 },
      ],
      [
        args: [
          head: "CONNECT model.mac.internal:80:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: { to: "local"; name: "model"; port: 11434 },
      ],
      [
        args: [
          head: "CONNECT mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: {
          to: "refused";
          why: "mac.internal is not a service on the Mac that the domain dev may reach (on the Mac: desolate domain dev net local <name> <port>)";
        },
      ],
      [
        args: [
          head: "CONNECT example.com:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: { to: "proxy" },
      ],
      [
        args: [
          head: "CONNECT model.mac.internal.evil.example:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: { to: "proxy" },
      ],
      [
        args: [
          head: "connect model.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: { to: "proxy" },
      ],
    ]
  >;
  /** another port of the name is refused, never the proxy's: 443 would otherwise go on to
   *  the root's lookup of the name */
  export type OtherPort = Table<
    typeof judge,
    [
      [
        args: [
          head: "CONNECT model.mac.internal:443 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: {
          to: "refused";
          why: "a service on the Mac is reached at http://model.mac.internal/, on port 80 only";
        },
      ],
      [
        args: [
          head: "CONNECT model.mac.internal:11434 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: {
          to: "refused";
          why: "a service on the Mac is reached at http://model.mac.internal/, on port 80 only";
        },
      ],
    ]
  >;
  /** a name only the domain's own rules hold: not an object's own name (`constructor`), not
   *  another domain's, and said the same whatever other domains hold; the control: the
   *  domain's own name maps
   *  @principle P5 */
  export type OnlyItsRules = Table<
    typeof judge,
    [
      [
        args: [
          head: "CONNECT constructor.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: {
          to: "refused";
          why: "constructor.mac.internal is not a service on the Mac that the domain dev may reach (on the Mac: desolate domain dev net local constructor <port>)";
        },
      ],
      [
        args: [
          head: "CONNECT web.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 }; two: { web: 8080 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: {
          to: "refused";
          why: "web.mac.internal is not a service on the Mac that the domain dev may reach (on the Mac: desolate domain dev net local web <port>)";
        },
      ],
      [
        args: [
          head: "CONNECT web.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: {
          to: "refused";
          why: "web.mac.internal is not a service on the Mac that the domain dev may reach (on the Mac: desolate domain dev net local web <port>)";
        },
      ],
      [
        args: [
          head: "CONNECT web.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "two",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 11434 }; two: { web: 8080 } }]>,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: { to: "local"; name: "web"; port: 8080 },
      ],
    ]
  >;
  /** a rule at a port of this stack's own is refused at each connection (its pages, a forward
   *  made after the rule, a VM's); the control: the same rule, the port not among them, maps;
   *  and rules that could not be read are none */
  export type NotOurs = Table<
    typeof judge,
    [
      [
        args: [
          head: "CONNECT model.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 5173 } }]>,
          ours: Invoke<typeof portsOf, [ports: [31581, 5173, 60022]]>,
        ],
        expected: {
          to: "refused";
          why: "model.mac.internal names port 5173, which is desolate's own on the Mac (its pages, a workspace's forwarded port, a VM's ssh or link), so it is not carried there (on the Mac: desolate domain dev net local model <port>)";
        },
      ],
      [
        args: [
          head: "CONNECT model.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<typeof rulesOf, [rules: { dev: { model: 5173 } }]>,
          ours: Invoke<typeof portsOf, [ports: [31581, 60022]]>,
        ],
        expected: { to: "local"; name: "model"; port: 5173 },
      ],
      [
        args: [
          head: "CONNECT model.mac.internal:80 HTTP/1.1\r\n\r\n",
          domain: "dev",
          rules: Invoke<
            typeof rulesOf,
            [rules: { dev: { model: 11434 } }, error: "state/local-services.json is not JSON"]
          >,
          ours: Invoke<typeof portsOf, [ports: []]>,
        ],
        expected: {
          to: "refused";
          why: "the Mac's rules for its services cannot be read (state/local-services.json is not JSON), so none is reached";
        },
      ],
    ]
  >;
}

/** The ports of this stack's own on the Mac, which no rule may name: its pages', each
 *  forwarded port (on 127.0.0.1 and on ::1, kept from before its listen ends), and every VM's
 *  ssh and link port (vm/lima.ts, hostPorts). */
export const ownPorts = (
  pages: number,
  forwards: Iterable<number>,
  forwards6: Iterable<number>,
  vms: Iterable<number>,
): Set<number> => new Set([pages, ...forwards, ...forwards6, ...vms]);

declare namespace ownPorts {
  /** each of the four is in, and nothing else */
  export type Each = Expect<
    Invoke<
      typeof listOf,
      [
        ports: Invoke<
          typeof ownPorts,
          [pages: 31581, forwards: [5173], forwards6: [3000], vms: [60022]]
        >,
      ]
    >,
    "=",
    [3000, 5173, 31581, 60022]
  >;
}

/** Why a connection to the service `to` of `domain` is refused now that lsof has answered
 *  (`lsof`: its -Fpn lines of what listens on the port; null when lsof gave no answer, which
 *  is not an answer of nothing), or null: it is dialed. Asked in the
 *  same tick as the dial, so a port that became one of this stack's own (`ours`) while lsof
 *  ran, a workspace's forward say, is never dialed. Else only a program of this Mac user's
 *  other than `daemon` (this one), listening on 127.0.0.1 itself: on every address (`*`),
 *  another program of the same user can still bind 127.0.0.1 at that port and take the
 *  connections (measured on this Mac), and one listening on IPv6 alone is shown the same way.
 *  lsof never names another user's program, which can take a port that is free. */
export const holderRefusal = (
  lsof: string | null,
  to: { name: string; port: number },
  domain: string,
  daemon: number,
  ours: ReadonlySet<number>,
): string | null => {
  if (ours.has(to.port)) return ownPort(to.name, to.port, domain);
  if (lsof === null)
    return `the Mac could not be asked what listens on 127.0.0.1:${to.port} (lsof gave no answer), so ${to.name}.mac.internal is not carried: try again`;
  let pid = "";
  let everywhere = false;
  for (const line of lsof.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (!/^\d+$/.test(pid) || pid === String(daemon)) continue;
    else if (line === `n127.0.0.1:${to.port}`) return null;
    else if (line === `n*:${to.port}`) everywhere = true;
  }
  return everywhere
    ? `a program of yours listens on every address at port ${to.port}, where ${to.name}.mac.internal goes, and only one listening on 127.0.0.1 itself is reached (on the Mac: have it listen on 127.0.0.1:${to.port})`
    : `nothing of yours listens on the Mac's 127.0.0.1:${to.port}, where ${to.name}.mac.internal goes (on the Mac: lsof -nP -iTCP:${to.port} -sTCP:LISTEN)`;
};

declare namespace holderRefusal {
  /** a program of this user's on 127.0.0.1 itself, the port none of this stack's: dialed (the
   *  control for the cases below) */
  export type Served = Expect<
    Invoke<
      typeof holderRefusal,
      [
        lsof: "p4242\ncollama\nf3\nn127.0.0.1:11434\n",
        to: { name: "model"; port: 11434 },
        domain: "dev",
        daemon: 77,
        ours: Invoke<typeof setOfPorts, [ports: [31581]]>,
      ]
    >,
    "=",
    null
  >;
  /** nothing named (none, or another user's); only on ::1, another address or another port;
   *  only the daemon itself: nothing of yours listens */
  export type Unnamed = Table<
    typeof holderRefusal,
    [
      [
        args: [
          lsof: "",
          to: { name: "model"; port: 11434 },
          domain: "dev",
          daemon: 77,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
        ],
        expected: "nothing of yours listens on the Mac's 127.0.0.1:11434, where model.mac.internal goes (on the Mac: lsof -nP -iTCP:11434 -sTCP:LISTEN)",
      ],
      [
        args: [
          lsof: "p4242\ncollama\nf3\nn[::1]:11434\nf4\nn10.0.0.2:11434\n",
          to: { name: "model"; port: 11434 },
          domain: "dev",
          daemon: 77,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
        ],
        expected: "nothing of yours listens on the Mac's 127.0.0.1:11434, where model.mac.internal goes (on the Mac: lsof -nP -iTCP:11434 -sTCP:LISTEN)",
      ],
      [
        args: [
          lsof: "p4242\ncollama\nf3\nn127.0.0.1:114340\n",
          to: { name: "model"; port: 11434 },
          domain: "dev",
          daemon: 77,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
        ],
        expected: "nothing of yours listens on the Mac's 127.0.0.1:11434, where model.mac.internal goes (on the Mac: lsof -nP -iTCP:11434 -sTCP:LISTEN)",
      ],
      [
        args: [
          lsof: "p77\ncnode\nf9\nn127.0.0.1:11434\n",
          to: { name: "model"; port: 11434 },
          domain: "dev",
          daemon: 77,
          ours: Invoke<typeof setOfPorts, [ports: []]>,
        ],
        expected: "nothing of yours listens on the Mac's 127.0.0.1:11434, where model.mac.internal goes (on the Mac: lsof -nP -iTCP:11434 -sTCP:LISTEN)",
      ],
    ]
  >;
  /** lsof gave no answer (timed out, failed to run): said so, not taken for nothing listening */
  export type NotAsked = Expect<
    Invoke<
      typeof holderRefusal,
      [
        lsof: null,
        to: { name: "model"; port: 11434 },
        domain: "dev",
        daemon: 77,
        ours: Invoke<typeof setOfPorts, [ports: []]>,
      ]
    >,
    "=",
    "the Mac could not be asked what listens on 127.0.0.1:11434 (lsof gave no answer), so model.mac.internal is not carried: try again"
  >;
  /** on every address, IPv4 or IPv6 alone (lsof shows both as `*`): refused, saying to listen
   *  on 127.0.0.1 */
  export type Everywhere = Expect<
    Invoke<
      typeof holderRefusal,
      [
        lsof: "p4242\ncollama\nf3\nn*:11434\n",
        to: { name: "model"; port: 11434 },
        domain: "dev",
        daemon: 77,
        ours: Invoke<typeof setOfPorts, [ports: []]>,
      ]
    >,
    "=",
    "a program of yours listens on every address at port 11434, where model.mac.internal goes, and only one listening on 127.0.0.1 itself is reached (on the Mac: have it listen on 127.0.0.1:11434)"
  >;
  /** a port that became this stack's own while lsof ran: refused, whatever lsof said */
  export type BecameOurs = Expect<
    Invoke<
      typeof holderRefusal,
      [
        lsof: "p4242\ncollama\nf3\nn127.0.0.1:11434\n",
        to: { name: "model"; port: 11434 },
        domain: "dev",
        daemon: 77,
        ours: Invoke<typeof setOfPorts, [ports: [11434]]>,
      ]
    >,
    "=",
    "model.mac.internal names port 11434, which is desolate's own on the Mac (its pages, a workspace's forwarded port, a VM's ssh or link), so it is not carried there (on the Mac: desolate domain dev net local model <port>)"
  >;
}

/** The other domains with a rule at `port`: through that one service, they and `domain` can
 *  reach each other. */
export const sharers = (all: Rules["all"], domain: string, port: number): string[] =>
  [...all]
    .filter(([other, names]) => other !== domain && [...names.values()].includes(port))
    .map(([other]) => other);

declare namespace sharers {
  /** another domain at the same port, not at another, and not the domain itself */
  export type Others = Expect<
    Invoke<
      typeof sharers,
      [
        all: Invoke<
          typeof rulesMap,
          [rules: { dev: { model: 11434 }; two: { llm: 11434 }; web: { site: 8080 } }]
        >,
        domain: "dev",
        port: 11434,
      ]
    >,
    "=",
    ["two"]
  >;
}
