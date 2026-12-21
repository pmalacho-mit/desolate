// A project's .env into a domain's secrets, on the Mac (host/envfile.ts judges each entry):
// `desolate domain <d> secret import <file>`, and the secrets page's Import (approve-web.ts).
// The values are read here, on the host, and go to the root's secret store as `secret set`'s
// do (domains.ts secretOps); none is ever printed or sent to a page. What the person decides
// about a key is remembered for the domain (~/.desolate/state/env-import/<domain>.json: keys
// and where they go, never a value), so the next import asks nothing it asked before.
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, refuse } from "../shared/exit.ts";
import { readJson } from "../shared/json.ts";
import {
  ANYWHERE_COST,
  ASKED_KINDS,
  keepApart,
  parseEnv,
  planEnv,
  rewriteEnv,
  secretName,
} from "./envfile.ts";
import type { Decision, EnvLine, PlanRow } from "./envfile.ts";
import { paths } from "./paths.ts";
import type { SecretListed, SecretOps } from "./domains.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Caught,
  Expect,
  Given,
  Invoke,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { Refusal } from "../shared/exit.ts";
import type { emptyHome, readState, writeState } from "../.harness/home.ts";
import type { quietOps } from "../.harness/host-env-import.ts";
import type { refusalOf } from "../.harness/refusal.ts";

/** A .env's size, at most: one a person writes by hand. */
export const ENV_MAX = 64 * 1024;

const choicesFile = (domain: string) => path.join(paths.state, "env-import", `${domain}.json`);
/** What the person chose before for the domain, each checked as a choice is now
 *  (checkChoice): anything else in the file (no object, a secret with no hosts, a word no one
 *  knows) is as if never chosen. */
export const rememberedOf = (domain: string): Record<string, Decision> => {
  const all: unknown = readJson<unknown>(choicesFile(domain), {});
  if (typeof all !== "object" || all === null) return {};
  return Object.fromEntries(
    Object.entries(all).flatMap(([key, d]) => {
      try {
        return [[key, checkChoice({ ...(d as object), key } as Choice)]];
      } catch {
        return [];
      }
    }),
  );
};
const remember = (domain: string, decided: Record<string, Decision>) => {
  if (Object.keys(decided).length === 0) return;
  fs.mkdirSync(path.dirname(choicesFile(domain)), { recursive: true, mode: 0o700 });
  const merged = { ...rememberedOf(domain), ...decided };
  fs.writeFileSync(choicesFile(domain), `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
};

/** What `secret copy --all --from <from>` brings of the domain `from`'s remembered choices:
 *  the hosts chosen for a key whose secret is among those copied (`names`), which this domain
 *  has not decided. Only those: a choice to keep a key's value in the workspace's .env is the
 *  domain's own to make, at its own import. A key this domain remembers otherwise is refused,
 *  before anything is copied: a copy adds, it never replaces. Nothing is written here;
 *  `rememberCopied` writes what this answers. */
export const choicesToCopy = (
  from: string,
  domain: string,
  names: string[],
): Record<string, Decision> => {
  const mine = rememberedOf(domain);
  const theirs = Object.entries(rememberedOf(from)).filter(
    ([key, decision]) => decision.kind === "secret" && names.includes(secretName(key)),
  );
  const differ = theirs
    .filter(
      ([key, decision]) => key in mine && JSON.stringify(mine[key]) !== JSON.stringify(decision),
    )
    .map(([key]) => key)
    .sort();
  if (differ.length > 0)
    refuse(
      `the domain ${domain} remembers other .env import choices than ${from} for ${differ.join(", ")}, so nothing was copied`,
      `desolate domain ${domain} secret copy --all --from ${from} --exclude ${differ.map(secretName).join(" --exclude ")}, or forget ${domain}'s remembered choices, so its next import asks again: rm ${choicesFile(domain)}`,
    );
  return Object.fromEntries(theirs.filter(([key]) => !(key in mine)));
};

/** Writes what choicesToCopy answered, once the secrets are copied. */
export const rememberCopied = (domain: string, decided: Record<string, Decision>) =>
  remember(domain, decided);

declare namespace choicesToCopy {
  type Remembered = Invoke<
    typeof writeState,
    [
      name: "env-import/beta.json",
      text: '{"OPENAI_API_KEY":{"kind":"secret","hosts":["api.openai.com"],"headers":["authorization"]},"MAPS_KEY":{"kind":"secret","hosts":["maps.example.com"],"headers":null},"PORT":{"kind":"local"}}',
    ]
  >;
  /** the hosts of each copied secret's key the domain has not decided: not a key whose secret
   *  is not copied (MAPS_KEY), nor a choice to keep a value (PORT); one decided the same way
   *  is no conflict */
  export type Adds = Given<
    [
      Invoke<typeof emptyHome>,
      Remembered,
      Invoke<
        typeof writeState,
        [
          name: "env-import/acme.json",
          text: '{"OPENAI_API_KEY":{"kind":"secret","hosts":["api.openai.com"],"headers":["authorization"]}}',
        ]
      >,
    ],
    Expect<
      Invoke<
        typeof choicesToCopy,
        [from: "beta", domain: "acme", names: ["OPENAI-API-KEY", "PORT"]]
      >,
      "=",
      {}
    >
  >;
  /** the hosts of a copied secret's key the domain has not decided */
  export type AddsNew = Given<
    [Invoke<typeof emptyHome>, Remembered],
    Expect<
      Invoke<typeof choicesToCopy, [from: "beta", domain: "acme", names: ["OPENAI-API-KEY"]]>,
      "=",
      {
        OPENAI_API_KEY: { kind: "secret"; hosts: ["api.openai.com"]; headers: ["authorization"] };
      }
    >
  >;
  /** a key the domain decided otherwise is refused, and nothing is written */
  export type Differs = Given<
    [
      Invoke<typeof emptyHome>,
      Remembered,
      Invoke<
        typeof writeState,
        [
          name: "env-import/acme.json",
          text: '{"OPENAI_API_KEY":{"kind":"secret","hosts":["llm.example.com"],"headers":null}}',
        ]
      >,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof choicesToCopy, args: [from: "beta", domain: "acme", names: ["OPENAI-API-KEY"]]]
        >,
        "matches",
        {
          message: "the domain acme remembers other .env import choices than beta for OPENAI_API_KEY, so nothing was copied";
          code: 1;
        }
      >,
      Expect<
        Invoke<typeof readState, [name: "env-import/acme.json"]>,
        "=",
        '{"OPENAI_API_KEY":{"kind":"secret","hosts":["llm.example.com"],"headers":null}}'
      >,
    ]
  >;
}

/** What the person decides about one key: on the page, or with `--choose`. */
export type Choice = {
  key: string;
  kind: "secret" | "value" | "local" | "out" | "clear";
  hosts?: string[];
  headers?: string[] | null;
};

const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const HEADER = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A choice, checked: a secret names one host or more (a name, or `*.` and a name), and its
 *  headers, if any, are header names. The decision it stands for. */
export const checkChoice = (choice: Choice): Decision => {
  if (["value", "local", "out", "clear"].includes(choice.kind))
    return { kind: choice.kind as "value" | "local" | "out" | "clear" };
  if (choice.kind !== "secret")
    refuse(
      `${choice.key}: not a choice desolate knows`,
      "secret, clear or out (and for a key desolate placed itself, value or local)",
      EXIT.usage,
    );
  const hosts = (choice.hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (hosts.length === 0 || !hosts.every((h) => HOST.test(h)))
    refuse(
      `${choice.key}: a secret names the hosts it may go to (a name, or *. and a name), not '${hosts.join(",").slice(0, 80)}'`,
      `--choose ${choice.key}=secret:api.example.com[@authorization]`,
      EXIT.usage,
    );
  const headers =
    choice.headers === null || choice.headers === undefined || choice.headers.length === 0
      ? null
      : choice.headers.map((h) => h.trim().toLowerCase());
  if (headers && !headers.every((h) => HEADER.test(h)))
    refuse(
      `${choice.key}: '${headers.join(",").slice(0, 80)}' is not a list of header names`,
      `--choose ${choice.key}=secret:api.example.com@authorization`,
      EXIT.usage,
    );
  return { kind: "secret", hosts, headers };
};

declare namespace checkChoice {
  export type Secret = Expect<
    Invoke<
      typeof checkChoice,
      [
        choice: {
          key: "K";
          kind: "secret";
          hosts: ["API.example.com", "*.example.com"];
          headers: ["Authorization"];
        },
      ]
    >,
    "=",
    { kind: "secret"; hosts: ["api.example.com", "*.example.com"]; headers: ["authorization"] }
  >;
  /** no headers: anywhere in the request */
  export type Anywhere = Expect<
    Invoke<
      typeof checkChoice,
      [choice: { key: "K"; kind: "secret"; hosts: ["api.example.com"]; headers: [] }]
    >,
    "=",
    { kind: "secret"; hosts: ["api.example.com"]; headers: null }
  >;
  /** a secret with nowhere to go, or a host that is a whole domain's suffix, is refused as a
   *  usage error, with the flag written as it should be */
  export type NoHosts = Expect<
    Caught<Invoke<typeof checkChoice, [choice: { key: "K"; kind: "secret"; hosts: [] }]>, Refusal>,
    "matches",
    {
      message: "K: a secret names the hosts it may go to (a name, or *. and a name), not ''";
      fix: "--choose K=secret:api.example.com[@authorization]";
      code: 64;
    }
  >;
  export type BareSuffix = Expect<
    Caught<
      Invoke<typeof checkChoice, [choice: { key: "K"; kind: "secret"; hosts: ["*"] }]>,
      Refusal
    >,
    "matches",
    {
      message: "K: a secret names the hosts it may go to (a name, or *. and a name), not '*'";
      fix: "--choose K=secret:api.example.com[@authorization]";
      code: 64;
    }
  >;
}

/** `--choose KEY=secret:host[,host][@header[,header]]`, `KEY=clear` (kept in clear text),
 *  `KEY=out` (left out of the workspace's .env), `KEY=value`, `KEY=local`. */
export const parseChoose = (spec: string): Choice => {
  const match = /^([A-Za-z_][A-Za-z0-9_.]*)=(secret:([^@]*)(@(.*))?|value|local|out|clear)$/.exec(
    spec.trim(),
  );
  if (!match)
    refuse(
      `--choose '${spec.slice(0, 80)}' is not understood`,
      "--choose KEY=secret:host[,host][@header[,header]]   or   --choose KEY=clear   or   --choose KEY=out   or   --choose KEY=value",
      EXIT.usage,
    );
  const [, key, what, hosts, , headers] = match;
  if (what !== undefined && !what.startsWith("secret:"))
    return { key: key!, kind: what as Choice["kind"] };
  return {
    key: key!,
    kind: "secret",
    hosts: hosts!.split(","),
    headers: headers === undefined ? null : headers.split(",").filter(Boolean),
  };
};

declare namespace parseChoose {
  export type Secret = Expect<
    Invoke<typeof parseChoose, [spec: "MYSTERY_TOKEN=secret:api.mystery.example@authorization"]>,
    "=",
    {
      key: "MYSTERY_TOKEN";
      kind: "secret";
      hosts: ["api.mystery.example"];
      headers: ["authorization"];
    }
  >;
  export type Value = Expect<
    Invoke<typeof parseChoose, [spec: "DESMOS_API_KEY=value"]>,
    "=",
    { key: "DESMOS_API_KEY"; kind: "value" }
  >;
  export type Clear = Expect<
    Invoke<typeof parseChoose, [spec: "GITHUB_TOKEN=clear"]>,
    "=",
    { key: "GITHUB_TOKEN"; kind: "clear" }
  >;
  export type Out = Expect<
    Invoke<typeof parseChoose, [spec: "GITHUB_TOKEN=out"]>,
    "=",
    { key: "GITHUB_TOKEN"; kind: "out" }
  >;
}

/** The plan for a .env, as this domain's earlier choices and these ones decide. A key
 *  desolate could not place (`asked`) takes secret, clear or out: value or local, the words
 *  that once kept it in clear text by default, are refused. Unknown keys, and a key chosen
 *  twice, are refused. A key still undecided ("ask") is left out of the workspace's .env, and
 *  out chosen for it (the page's default) is no choice to remember. On a key desolate placed
 *  itself, clear is value. */
export const decide = (
  domain: string,
  text: string,
  choices: Choice[] = [],
  others: string[] = [],
  inPlace = false,
): { rows: PlanRow[]; decided: Record<string, Decision>; lines: EnvLine[]; env: string } => {
  if (text.length > ENV_MAX)
    refuse(`a .env of at most 64 KiB, not ${text.length} bytes`, "split it", EXIT.usage);
  const lines = parseEnv(text);
  const rows = planEnv(lines, rememberedOf(domain));
  // A key already a secret whose earlier line holds another value (a new key pasted above
  // the name): writing the name for both would lose that value, stored nowhere.
  const where = new Map<string, { n: number; value: string }[]>();
  for (let n = 1, i = 0; i < lines.length; n += lines[i]!.raw.split("\n").length, i++) {
    const l = lines[i]!;
    if (l.kind === "entry") where.set(l.key, [...(where.get(l.key) ?? []), { n, value: l.value }]);
  }
  for (const r of rows.filter((r) => r.kind === "named")) {
    const all = where.get(r.key)!;
    const other = all.find((e) => e.value !== r.name);
    if (other)
      refuse(
        `${r.key} is set on line ${other.n} to a value, and on line ${all.at(-1)!.n} to the name of its secret (${r.name}): written back, that value would be in no file and no store`,
        `keep one of the two lines: line ${other.n} to import its value as the new secret, or line ${all.at(-1)!.n} to leave the secret as it is`,
        EXIT.usage,
      );
  }
  const decided = new Map<string, Decision>();
  const seen = new Set<string>();
  for (const choice of choices) {
    const at = rows.findIndex((r) => r.key === choice.key);
    if (at < 0)
      refuse(`${choice.key} is not in that .env`, "choose only keys the file sets", EXIT.usage);
    if (seen.has(choice.key))
      refuse(`${choice.key} is chosen twice`, "choose each key once", EXIT.usage);
    seen.add(choice.key);
    const row = rows[at]!;
    if (row.kind === "named")
      refuse(
        `${choice.key} is already a secret (${row.name}): there is nothing to choose for it`,
        `leave --choose ${choice.key}=... out`,
        EXIT.usage,
      );
    const decision = checkChoice(choice);
    // An asked key takes secret (unless its value is more than one line), clear or out; a
    // placed one, anything but clear, whose word for "as written" is value.
    const asked = (row.long ? ["clear", "out"] : ASKED_KINDS) as readonly string[];
    if (row.asked && !asked.includes(decision.kind))
      refuse(
        `${choice.key}: ${decision.kind} is not a choice for a key desolate leaves out unless you choose (${row.why}): choose ${row.long ? "clear or out" : "secret, clear or out"}`,
        `${row.long ? "" : `--choose ${choice.key}=secret:<host>[@<header>], `}--choose ${choice.key}=clear (kept in clear text in the workspace), or --choose ${choice.key}=out`,
        EXIT.usage,
      );
    if (!row.asked && decision.kind === "clear")
      refuse(
        `${choice.key}: clear is for a key desolate leaves out unless you choose, and ${choice.key} is not one (${row.why})`,
        `--choose ${choice.key}=value keeps it as it is written`,
        EXIT.usage,
      );
    const same =
      decision.kind === row.kind &&
      (decision.kind !== "secret" ||
        (JSON.stringify(decision.hosts) === JSON.stringify(row.hosts) &&
          JSON.stringify(decision.headers) === JSON.stringify(row.headers ?? null)));
    if (same) continue;
    // Clear and out are said at each import, never remembered.
    if (decision.kind !== "clear" && decision.kind !== "out") decided.set(choice.key, decision);
    rows[at] =
      decision.kind === "secret"
        ? {
            key: row.key,
            kind: "secret",
            name: secretName(row.key),
            hosts: decision.hosts,
            headers: decision.headers,
            by: "chosen",
            why: "as you chose",
            warnings: row.warnings,
            ...(row.asked ? { asked: true } : {}),
          }
        : {
            key: row.key,
            kind: decision.kind,
            by: "chosen",
            why: "as you chose",
            warnings: row.warnings.filter((w) => !/^(only if|its value)/.test(w)),
            ...(row.asked ? { asked: true } : {}),
            ...(row.long ? { long: true } : {}),
          };
  }
  // Names apart from each other and from the domain's other secrets (host/envfile.ts).
  const apart = keepApart(rows, others);
  const names = apart.filter((r) => r.kind === "secret").map((r) => r.name!);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice)
    refuse(`two keys would be the secret ${twice}`, "rename one of them in the .env", EXIT.usage);
  // What the root's store refuses (root/proxy/secret-store.ts), refused here, before anything
  // is set: an import is applied whole or refused whole.
  const values = new Map(lines.flatMap((l) => (l.kind === "entry" ? [[l.key, l.value]] : [])));
  for (const r of apart.filter((r) => r.kind === "secret")) {
    const value = values.get(r.key) ?? "";
    const why = !value
      ? "its value is empty"
      : /[\r\n]/.test(value)
        ? "its value is more than one line"
        : value.includes(r.name!) || r.name!.includes(value)
          ? `its value and the name ${r.name} overlap`
          : null;
    if (why)
      refuse(
        `${r.key} cannot be a secret: ${why}`,
        `--choose ${r.key}=${r.asked ? "clear" : "value"}${inPlace ? "" : ` or --choose ${r.key}=out`}`,
        EXIT.usage,
      );
  }
  // --in-place overwrites the person's own file: it never removes a value it does not store.
  // Every key must end a secret (stored) or kept as written; a comment stays as it was.
  const gone = apart.filter(
    (r) => !["secret", "value", "local", "clear", "named"].includes(r.kind),
  );
  if (inPlace && gone.length)
    refuse(
      `--in-place would leave ${gone.map((r) => r.key).join(", ")} out of the .env, and ${gone.length === 1 ? "its value" : "their values"} would then be in no file and no store`,
      `${gone.map((r) => `for ${r.key}, ${r.long ? "" : `--choose ${r.key}=secret:<host> or `}--choose ${r.key}=${r.asked ? "clear" : "value"}`).join("; ")}; or take ${gone.length === 1 ? "its line" : "those lines"} out of the file yourself; or use --print-env instead of --in-place`,
      EXIT.usage,
    );
  // Every line left out is in the plan, beside the keys.
  const { env, left } = rewriteEnv(lines, apart, inPlace);
  const plan = [...apart, ...left];
  return { rows: plan, decided: Object.fromEntries(decided), lines, env };
};

declare namespace decide {
  type Fresh = Invoke<typeof emptyHome>;
  /** a choice that differs from the plan is taken, and remembered (keys and hosts, no value) */
  export type Chosen = Given<
    [Fresh],
    [
      Expect<
        Invoke<
          typeof decide,
          [
            domain: "acme",
            text: "MYSTERY_TOKEN=zzz\nPORT=3000\n",
            choices: [{ key: "MYSTERY_TOKEN"; kind: "secret"; hosts: ["api.mystery.example"] }],
          ]
        >,
        "matches",
        {
          rows: [
            {
              key: "MYSTERY_TOKEN";
              kind: "secret";
              name: "MYSTERY-TOKEN";
              hosts: ["api.mystery.example"];
              headers: null;
            },
            { key: "PORT"; kind: "value" },
          ];
          decided: {
            MYSTERY_TOKEN: { kind: "secret"; hosts: ["api.mystery.example"]; headers: null };
          };
        }
      >,
    ]
  >;
  /** a key the file does not set cannot be chosen: a usage error */
  export type NotThere = Given<
    [Fresh],
    Expect<
      Caught<
        Invoke<
          typeof decide,
          [domain: "acme", text: "PORT=3000\n", choices: [{ key: "NOPE"; kind: "value" }]]
        >,
        Refusal
      >,
      "matches",
      { message: "NOPE is not in that .env"; fix: "choose only keys the file sets"; code: 64 }
    >
  >;
  /** a key desolate could not place is kept in clear text only by clear: value is refused,
   *  with the three choices (the page's old default sent it for every such key) */
  export type ValueRefused = Given<
    [Fresh],
    Expect<
      Caught<
        Invoke<
          typeof decide,
          [
            domain: "acme",
            text: "GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
            choices: [{ key: "GITHUB_TOKEN"; kind: "value" }],
          ]
        >,
        Refusal
      >,
      "matches",
      {
        message: "GITHUB_TOKEN: value is not a choice for a key desolate leaves out unless you choose (a GitHub token, which lets its holder write as you): choose secret, clear or out";
        fix: "--choose GITHUB_TOKEN=secret:<host>[@<header>], --choose GITHUB_TOKEN=clear (kept in clear text in the workspace), or --choose GITHUB_TOKEN=out";
        code: 64;
      }
    >
  >;
  /** value remembered for such a key no longer answers: it is undecided again; nor does an
   *  out remembered (never stored now); PORT's remembered local, a choice for a key desolate
   *  placed, is taken (the control) */
  export type OldValue = Given<
    [
      Fresh,
      Invoke<
        typeof writeState,
        [
          name: "env-import/acme.json",
          text: '{"GITHUB_TOKEN":{"kind":"value"},"PORT":{"kind":"local"},"toString":{"kind":"out"}}',
        ]
      >,
    ],
    Expect<
      Invoke<
        typeof decide,
        [
          domain: "acme",
          text: "GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nPORT=1\ntoString=1\n",
        ]
      >,
      "matches",
      {
        rows: [
          { key: "GITHUB_TOKEN"; kind: "ask"; asked: true },
          { key: "PORT"; kind: "local"; by: "remembered" },
          { key: "toString"; kind: "value"; by: "name" },
        ];
      }
    >
  >;
  /** two choices for one key: refused */
  export type Twice = Given<
    [Fresh],
    Expect<
      Caught<
        Invoke<
          typeof decide,
          [
            domain: "acme",
            text: "GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
            choices: [{ key: "GITHUB_TOKEN"; kind: "out" }, { key: "GITHUB_TOKEN"; kind: "clear" }],
          ]
        >,
        Refusal
      >,
      "matches",
      { message: "GITHUB_TOKEN is chosen twice"; fix: "choose each key once"; code: 64 }
    >
  >;
}

/** Plan, set each secret in the root, remember what was decided, and the .env with names.
 *  `inPlace`: the .env will be overwritten with it (decide refuses what that would lose),
 *  checked before anything is set. */
export const importEnv = async (
  ops: Pick<SecretOps, "set" | "list">,
  domain: string,
  text: string,
  choices: Choice[] = [],
  inPlace = false,
): Promise<{ rows: PlanRow[]; env: string; secrets: SecretListed[] }> => {
  const others = (await ops.list(domain)).map((s) => s.name);
  const { rows, decided, lines, env } = decide(domain, text, choices, others, inPlace);
  const values = new Map<string, string>();
  for (const line of lines) if (line.kind === "entry") values.set(line.key, line.value);
  let secrets: SecretListed[] | null = null;
  // One by one, as `secret set` does. One the root refuses stops the import there, and says
  // which were set before it (each is a whole secret: set again, or removed, by name).
  const done: string[] = [];
  for (const row of rows.filter((r) => r.kind === "secret")) {
    try {
      secrets = await ops.set(domain, {
        name: row.name!,
        value: values.get(row.key)!,
        hosts: row.hosts!,
        headers: row.headers ?? [],
      });
    } catch (error) {
      refuse(
        `${row.key} (${row.name}) was not set: ${(error as Error).message}${done.length ? `. Set before it: ${done.join(", ")}` : ". Nothing was set"}`,
        `change ${row.key} in the plan (--choose ${row.key}=out leaves it out), and import again`,
      );
    }
    done.push(row.name!);
  }
  remember(domain, decided);
  return { rows, env, secrets: secrets ?? (await ops.list(domain)) };
};

declare namespace importEnv {
  type Fresh = Invoke<typeof emptyHome>;
  /** remembered for the domain: keys and where they go, never a value */
  export type Remembers = Given<
    [
      Fresh,
      Invoke<
        typeof importEnv,
        [
          ops: typeof quietOps,
          domain: "acme",
          text: "MYSTERY_TOKEN=zzz-the-value\n",
          choices: [{ key: "MYSTERY_TOKEN"; kind: "secret"; hosts: ["api.mystery.example"] }],
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof readState, [name: "env-import/acme.json"]>,
        "=",
        '{\n  "MYSTERY_TOKEN": {\n    "kind": "secret",\n    "hosts": [\n      "api.mystery.example"\n    ],\n    "headers": null\n  }\n}\n'
      >,
    ]
  >;
  /** a token that writes as the person is left out by default: a comment naming it, with no
   *  value; the value beside it stays (the control) */
  export type LeftOut = Given<
    [Fresh],
    Expect<
      Invoke<
        typeof importEnv,
        [
          ops: typeof quietOps,
          domain: "acme",
          text: "GITHUB_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ0123456789\nPORT=3000\n",
        ]
      >,
      "matches",
      {
        env: "# GITHUB_TOKEN left out by desolate, undecided: import the .env again on your Mac and choose secret, clear or out for it\nPORT=3000\n";
      }
    >
  >;
}

/** The plan, for a person: what becomes a secret and where it goes, what stays a value the
 *  program uses itself, what is left out (marked ? where it was not known), and each warning.
 *  No value, ever. */
export const describePlan = (rows: PlanRow[]): string[] => {
  const lines: string[] = [];
  const of = (kind: PlanRow["kind"]) => rows.filter((r) => r.kind === kind);
  for (const r of of("secret"))
    lines.push(
      `  secret  ${r.key} -> ${r.name}  to ${r.hosts!.join(", ")}${r.headers ? ` (in ${r.headers.join(", ")} only)` : " (anywhere in the request)"}: ${r.why}${r.headers ? "" : `; ${ANYWHERE_COST}`}`,
    );
  for (const r of of("local"))
    lines.push(`  stays   ${r.key}: ${r.why}. It stays readable in the workspace.`);
  for (const r of of("clear"))
    lines.push(`  clear   ${r.key}: ${r.why}. It stays in the workspace's .env in clear text.`);
  for (const r of of("named"))
    lines.push(
      `  already ${r.key} -> ${r.name}: ${r.why}; nothing is set, and its line stays as it is`,
    );
  // Every other key is left out (rewriteEnv), with what keeps it, for that row.
  for (const r of rows.filter(
    (r) => !["secret", "local", "clear", "value", "named"].includes(r.kind),
  ))
    lines.push(
      r.line
        ? `  out${r.kind === "out" ? " " : "?"}    ${r.key}: ${r.why}. Left out of the workspace's .env${r.kind === "out" ? "." : ": edit that line by hand to keep it"}`
        : r.kind === "out"
          ? `  out     ${r.key}: ${r.why}. Left out of the workspace's .env: --choose ${r.key}=${r.asked ? "clear" : "value"} keeps it there${r.long ? "" : `, --choose ${r.key}=secret:<host> makes it a secret`}`
          : `  out?    ${r.key}: ${r.why}. Left out of the workspace's .env, undecided: ${r.long ? "" : `--choose ${r.key}=secret:${r.hosts ? `${r.hosts.join(",")}${r.headers ? `@${r.headers.join(",")}` : ""}` : "<host>[@<header>]"} makes it a secret, `}--choose ${r.key}=clear keeps it there in clear text, --choose ${r.key}=out leaves it out`,
    );
  const plain = of("value").map((r) => r.key);
  if (plain.length) lines.push(`  values  ${plain.join(", ")}`);
  for (const r of rows) for (const w of r.warnings) lines.push(`  ! ${r.key}: ${w}`);
  return lines;
};

declare namespace describePlan {
  /** a secret with no headers says what that costs, beside one in a header that does not; a
   *  token that writes as the person is left out, with the commands that would keep it */
  export type Lines = Expect<
    Invoke<
      typeof describePlan,
      [
        rows: [
          {
            key: "OPENAI_API_KEY";
            kind: "secret";
            name: "OPENAI-API-KEY";
            hosts: ["api.openai.com"];
            headers: ["authorization"];
            by: "value";
            why: "an OpenAI key (sk-)";
            warnings: [];
          },
          {
            key: "SERPAPI_API_KEY";
            kind: "secret";
            name: "SERPAPI-API-KEY";
            hosts: ["serpapi.com"];
            headers: null;
            by: "table";
            why: "SerpApi, by its name";
            warnings: [];
          },
          {
            key: "GH_TOKEN";
            kind: "ask";
            hosts: ["api.github.com"];
            headers: ["authorization"];
            by: "table";
            why: "GitHub's API, by its name, which lets its holder write as you";
            warnings: ["leave it out unless the project needs it"];
          },
        ],
      ]
    >,
    "=",
    [
      "  secret  OPENAI_API_KEY -> OPENAI-API-KEY  to api.openai.com (in authorization only): an OpenAI key (sk-)",
      "  secret  SERPAPI_API_KEY -> SERPAPI-API-KEY  to serpapi.com (anywhere in the request): SerpApi, by its name; its value is put anywhere in a request to those hosts, the body included, so a service there that sends back what it is sent, changed in any way, can hand the value to a workspace",
      "  out?    GH_TOKEN: GitHub's API, by its name, which lets its holder write as you. Left out of the workspace's .env, undecided: --choose GH_TOKEN=secret:api.github.com@authorization makes it a secret, --choose GH_TOKEN=clear keeps it there in clear text, --choose GH_TOKEN=out leaves it out",
      "  ! GH_TOKEN: leave it out unless the project needs it",
    ]
  >;
}
