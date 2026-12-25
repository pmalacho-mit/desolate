// `desolate domain ...`: create, add, show.
import { EXIT, Refusal, refuse } from "../shared/exit.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { andMore, PAGE } from "../shared/listed.ts";
import type { Listed } from "../shared/listed.ts";
import { ANYWHERE_COST } from "./envfile.ts";
import type { PlanRow } from "./envfile.ts";
import type { Choice } from "./env-import.ts";
import { over } from "../shared/limits.ts";
import { isSlug, parseRepo } from "../shared/names.ts";
import { printable } from "../shared/text.ts";
import { there } from "./boxes.ts";
import { boxWith, refuseAway } from "./move.ts";
import { guest, paths } from "./paths.ts";
import { readRules, ruleProblem, RULES, sharers } from "./local-services.ts";
import { backend, changeSecrets, ensureProxyUser, revealSecret, rootctl } from "./stack.ts";
import type {
  Call,
  Expect,
  Given,
  Invoke,
  Mock,
  Table,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { emptyHome, readState, writeInHome } from "../.harness/home.ts";
import type { daemonWritesRules } from "../.harness/host-local-services.ts";
import type {
  dirScratch,
  emptyScratch,
  fifoScratch,
  linkScratch,
  readScratch,
  scratch,
  writeScratch,
} from "../.harness/shared-files.ts";
import type {
  collect,
  fakeStack,
  rootAnswers,
  repliesAre,
  reply,
  rootAsked,
  said,
  stdinGives,
  vmAnswers,
} from "../.harness/host-stack.ts";
import type { reachedHosts, reportOf } from "../.harness/host-net.ts";
import type { refusalOf } from "../.harness/refusal.ts";

type Out = (line: string) => void;

/** One line from stdin; on a terminal, asked for with `ask` and read without echo. The echo
 *  is off before the question is there: a value typed the moment it shows was echoed. */
const readSecretLine = (ask: string): Promise<string> =>
  new Promise((resolve) => {
    const tty = process.stdin.isTTY;
    if (tty) process.stdin.setRawMode(true);
    if (tty) process.stderr.write(ask);
    let text = "";
    const done = () => {
      if (tty) {
        process.stdin.setRawMode(false);
        process.stderr.write("\n");
      }
      process.stdin.pause();
      resolve(text.replace(/\r?\n$/, ""));
    };
    process.stdin.on("data", (chunk) => {
      for (const char of chunk.toString("utf8")) {
        if (tty && (char === "\r" || char === "\n" || char === "\u0004")) return done();
        if (tty && char === "\u0003") process.exit(130);
        if (tty && (char === "\u007f" || char === "\b")) text = text.slice(0, -1);
        else text += char;
      }
      if (!tty && text.includes("\n")) {
        text = text.slice(0, text.indexOf("\n"));
        done();
      }
    });
    process.stdin.on("end", done);
    process.stdin.resume();
  });

/** The headers a secret goes in, asked of the person until they say: header names, or the
 *  word `anywhere` for none (ANYWHERE_COST). An empty answer is not taken for anywhere. */
export const askHeaders = async (ask: (question: string) => Promise<string>) => {
  for (;;) {
    const answer = (
      await ask(
        "  Only in these headers (comma-separated; usually authorization), or the word anywhere: ",
      )
    ).trim();
    if (answer.toLowerCase() === "anywhere") return [];
    const headers = answer
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    if (headers.length) return headers;
  }
};

declare namespace askHeaders {
  /** Enter asks again; the headers named are the answer */
  export type Headers = Given<
    Invoke<typeof repliesAre, [answers: ["", " authorization , x-api-key"]]>,
    Expect<Invoke<typeof askHeaders, [ask: typeof reply]>, "=", ["authorization", "x-api-key"]>
  >;
  /** the word anywhere, and only it, is no headers */
  export type Anywhere = Given<
    Invoke<typeof repliesAre, [answers: ["", "Anywhere"]]>,
    Expect<Invoke<typeof askHeaders, [ask: typeof reply]>, "=", []>
  >;
}

/** On a terminal, each key of an import that desolate leaves out unless the person chooses:
 *  hosts make it a secret; a word is that choice (clear, out; decide refuses value and any
 *  other); Enter leaves it undecided, and left out. */
export const askChoices = async (
  rows: PlanRow[],
  ask: (question: string) => Promise<string>,
): Promise<Choice[]> => {
  const choices: Choice[] = [];
  for (const r of rows.filter((r) => r.kind === "ask" && !r.line)) {
    const said = (
      await ask(
        `${[`${r.key}: ${r.why}.`, ...r.warnings.map((w) => `  ! ${w}`)].join("\n")}\n  The hosts it may be sent to (comma-separated) to make it a secret, clear to keep it in clear text, out to leave it out, or Enter to leave it out undecided: `,
      )
    ).trim();
    if (!said) continue;
    if (!/[.,]/.test(said)) choices.push({ key: r.key, kind: said as Choice["kind"] });
    else {
      const hosts = said.split(",").map((h) => h.trim());
      choices.push({ key: r.key, kind: "secret", hosts, headers: await askHeaders(ask) });
    }
  }
  return choices;
};

declare namespace askChoices {
  type Ask<K extends string> = { key: K; kind: "ask"; by: "name"; why: "w"; warnings: [] };
  /** Enter keeps nothing (the key stays undecided, left out); clear, hosts and any other word
   *  are the person's, for decide; a key desolate placed is not asked (the control) */
  export type Answers = Given<
    Invoke<typeof repliesAre, [answers: ["", "clear", "api.x.example", "authorization", "value"]]>,
    Expect<
      Invoke<
        typeof askChoices,
        [
          rows: [
            Ask<"A">,
            { key: "PORT"; kind: "value"; by: "name"; why: "w"; warnings: [] },
            Ask<"B">,
            Ask<"C">,
            Ask<"D">,
          ],
          ask: typeof reply,
        ]
      >,
      "=",
      [
        { key: "B"; kind: "clear" },
        { key: "C"; kind: "secret"; hosts: ["api.x.example"]; headers: ["authorization"] },
        { key: "D"; kind: "value" },
      ]
    >
  >;
}

/** A domain that has secrets has a CA its workspaces must trust: the running ones take it
 *  now, the others when they start. */
const trustCa = async (domain: string) => {
  const d = await rootctl("domain.show", { slug: domain }, { quiet: true });
  const b = backend();
  const running = new Set(
    (await b.list()).filter((vm) => vm.status === "running").map((vm) => vm.name),
  );
  for (const w of d.workspaces)
    if (running.has(w.vm))
      await b.exec(w.vm, ["bash", `${guest.release}/workspace/net/trust-ca.sh`], {
        root: true,
        timeoutMs: 120_000,
      });
};

/** --repo, given once or more. */
const repoList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : [];

/** A repository into a domain, as its root has it. On a box its mirror came with the domain, and
 *  is shown to the root and taken as cloned first (vm/types.ts, `places`). */
const addRepo = async (domain: string, repo: string) => {
  refuseAway(domain);
  const { places } = backend();
  const named = places && parseRepo(repo);
  if (named) {
    await places.repo(domain, named);
    await rootctl("repo.adopt", { repo }, { quiet: true });
  }
  return rootctl("domain.add-repo", { slug: domain, repo }, { quiet: true });
};

/** One repository out of a domain (`domain <d> remove --repo`), only while none of its
 *  workspaces runs (each mounts the domain's whole folder, and its clone goes) and, unless
 *  `discard`, only if nothing of it would be lost: the root's word and the Mac's last look at
 *  each of its checkouts (workspaces.ts lostInDomain), as for a domain. The root does the
 *  rest, in order (ops.ts); the domain's templates go, made with it; its checkouts' looks go.
 *  A stopped workspace's plan still names it, and drops it at its next start. */
export const removeRepo = async (domain: string, repo: string, discard: boolean, out: Out) => {
  refuseAway(domain);
  const shown = await rootctl("domain.show", { slug: domain }, { quiet: true });
  const vms = await backend().list();
  const running = shown.workspaces
    .filter((w) => vms.some((v) => v.name === w.vm && v.status === "running"))
    .map((w) => w.workspace);
  if (running.length > 0)
    refuse(
      `${repo} was not removed from ${domain}: ${running.length} of its workspaces run (${running.join(", ")}), and each sees the clone that goes`,
      `${running.map((w) => `desolate stop ${domain}/${w}`).join(" && ")}, then: desolate domain ${domain} remove --repo ${repo}`,
      EXIT.busy,
    );
  const workspaces = await import("./workspaces.ts");
  if (!discard && shown.repos.includes(repo)) {
    const lost = await workspaces.lostInDomain(domain, repo, shown.workspaces);
    if (lost.length > 0)
      refuse(
        `${repo} was not removed from ${domain}: it holds what would be lost: ${lost.join("; ")}`,
        `push it or discard it first (desolate start ${domain}/<name> to work on it), or remove it and lose it: desolate domain ${domain} remove --repo ${repo} --discard`,
        EXIT.busy,
      );
  }
  const done = await rootctl("domain.remove-repo", { slug: domain, repo }, { quiet: true });
  const { places } = backend();
  await places?.drop(domain, parseRepo(repo)!);
  workspaces.forgetLooks(domain, done.repo);
  await (await import("./templates.ts")).removeAll(domain);
  if (!done.removed)
    return out(`${done.repo} was not in the domain ${domain}; nothing was left of it there.`);
  out(
    `removed ${done.repo} from the domain ${domain}: its clone and worktrees there, the domain's branches of it in the root clone, and its offers${done.issues ? ` and ${done.issues} issue(s) not yet published (rejected)` : ""}.`,
  );
  if (done.env)
    out(
      `note: it was the domain's environment; new workspaces run the devcontainer.json of the first checkout that has one (to choose: desolate domain ${domain} env --from <owner>/<repo>).`,
    );
  out(
    `${places ? "its mirror went too: another domain may bring it" : `kept: the repository itself, its mirror and its keys (${done.others === 0 ? "no other domain lists it" : `${done.others} other domain(s) list it`})`}. A stopped workspace of ${domain} drops it at its next start.`,
  );
};

declare namespace removeRepo {
  type W1 = {
    domain: "acme";
    workspace: "w1";
    vm: "dsl-main-ddb30a57cc";
    title: "w1";
    checkouts: [];
    fetch: false;
    createdAt: "2026-11-16T09:00:00Z";
    state: "stopped";
  };
  type Shown = {
    slug: "acme";
    title: "acme";
    repos: ["acme/api", "acme/web"];
    createdAt: "2026-11-16T09:00:00Z";
    workspaces: [W1];
  };
  type Removed = {
    domain: "acme";
    repo: "acme/web";
    removed: true;
    env: true;
    others: 1;
    issues: 0;
  };
  /** a workspace of the domain running refuses it before anything is asked or looked at, and
   *  says how to stop it; Removes, with it stopped, is the control */
  export type Running = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<typeof rootAnswers, [answers: { "domain.show": Shown }]>,
      Invoke<
        typeof vmAnswers,
        [answers: { list: [{ name: "dsl-main-ddb30a57cc"; status: "running"; labels: {} }] }]
      >,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof removeRepo, args: ["acme", "acme/web", false, typeof collect]]
        >,
        "=",
        {
          message: "acme/web was not removed from acme: 1 of its workspaces run (w1), and each sees the clone that goes";
          fix: "desolate stop acme/w1, then: desolate domain acme remove --repo acme/web";
          code: 75;
        }
      >,
      Expect<Invoke<typeof rootAsked>, "=", [{ op: "domain.show"; args: { slug: "acme" } }]>,
    ]
  >;
  /** what would be lost of it (the root's word; its checkout never looked at) refuses it, and
   *  says both ways out */
  export type Lost = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<typeof writeInHome, [name: "domains/acme/repos/acme/web/.git/HEAD", text: "x"]>,
      Invoke<typeof writeInHome, [name: "domains/acme/repos/acme/api/.git/HEAD", text: "x"]>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "domain.show": Shown;
            "domain.lost": [{ repo: "acme/web"; lost: ["1 offer(s) waiting: fix"] }];
          },
        ]
      >,
      Invoke<
        typeof vmAnswers,
        [answers: { list: [{ name: "dsl-main-ddb30a57cc"; status: "stopped"; labels: {} }] }]
      >,
    ],
    Expect<
      Invoke<
        typeof refusalOf,
        [f: typeof removeRepo, args: ["acme", "acme/web", false, typeof collect]]
      >,
      "=",
      {
        message: "acme/web was not removed from acme: it holds what would be lost: acme/web: 1 offer(s) waiting: fix; /workspaces/acme/web was not looked at as its workspace stopped or was removed";
        fix: "push it or discard it first (desolate start acme/<name> to work on it), or remove it and lose it: desolate domain acme remove --repo acme/web --discard";
        code: 75;
      }
    >
  >;
  /** with --discard (or nothing lost) the root removes it, and the answer says what went and
   *  what is kept */
  export type Removes = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [answers: { "domain.show": Shown; "domain.remove-repo": Removed }]
      >,
      Invoke<
        typeof vmAnswers,
        [answers: { list: [{ name: "dsl-main-ddb30a57cc"; status: "stopped"; labels: {} }] }]
      >,
      Invoke<
        typeof removeRepo,
        [domain: "acme", repo: "acme/web", discard: true, out: typeof collect]
      >,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "removed acme/web from the domain acme: its clone and worktrees there, the domain's branches of it in the root clone, and its offers.",
        "note: it was the domain's environment; new workspaces run the devcontainer.json of the first checkout that has one (to choose: desolate domain acme env --from <owner>/<repo>).",
        "kept: the repository itself, its mirror and its keys (1 other domain(s) list it). A stopped workspace of acme drops it at its next start.",
      ]
    >
  >;
}

/** A domain's secrets as the root lists them: names and where each goes, never a value. */
export type SecretListed = {
  name: string;
  hosts: string[];
  headers: string[] | null;
  on: boolean;
  secondsLeft?: number;
};
/** What the secrets page (approve-web.ts) does, as the CLI's `domain <d> secret ...` does:
 *  through the root's control socket, from the host. The value goes from here to the root's
 *  secret store, and nowhere else: not the dashboard, which the root's ordinary user serves. */
export const secretOps = {
  domains: async () =>
    (await rootctl("domain.list", {}, { quiet: true })).domains.map((d) => d.slug),
  list: (domain: string) => rootctl("secret.list", { domain }, { quiet: true }),
  set: async (
    domain: string,
    secret: { name: string; value: string; hosts: string[]; headers: string[] },
  ) => {
    await ensureProxyUser(domain);
    const listed = await changeSecrets(domain, "set", secret);
    await trustCa(domain);
    return listed;
  },
  switch: (domain: string, name: string, on: boolean) =>
    changeSecrets(domain, "switch", { name, on }),
  remove: (domain: string, name: string) => changeSecrets(domain, "remove", { name }),
};
export type SecretOps = typeof secretOps;

type Ranked = { host: string; count: number };
type Recommended = {
  mode: string;
  listed: string[];
  reached: Listed<Ranked>;
  refused: Listed<Ranked>;
};

/** `desolate domain <d> net recommend [--all] [--json]`: what the domain's workspaces reached
 *  that its list does not name, and the command that allows it. The root counts every host
 *  its log keeps; this shows a page of each list unless --all, and the command it prints
 *  allows exactly the hosts it shows. When that is not all of them it says so before the
 *  command: following a command for the first hundred, then enforcing, cut off the rest
 *  (the limits triage, in 422ef78). */
export const netRecommend = async (
  domain: string,
  values: Record<string, unknown>,
  out: Out,
): Promise<void> => {
  const r = await rootctl("net.recommend", { domain }, { quiet: true });
  if (values.json === true) return out(JSON.stringify(r));
  const every = `desolate domain ${domain} net recommend --all`;
  const shown = (list: Listed<Ranked>): Listed<Ranked> => ({
    ...list,
    items: values.all === true ? list.items : list.items.slice(0, PAGE),
  });
  const section = (list: Listed<Ranked>, heading: string, then: string, commands: string[]) => {
    const page = shown(list);
    out(heading);
    for (const entry of page.items) out(`  ${String(entry.count).padStart(5)}  ${entry.host}`);
    const more = andMore(page, "host");
    if (more) out(`  ${more}`);
    out(then);
    if (page.from > 0 || page.items.length < page.total)
      out(
        `  (only the ${page.items.length} above, of ${page.total}: every one, ${every}; for a program, --json)`,
      );
    const names = page.items.map((entry) => entry.host).join(" ");
    out(`  desolate domain ${domain} net allow ${names}`);
    for (const command of commands) out(`  ${command}`);
  };
  if (r.reached.total === 0 && r.refused.total === 0)
    return out(
      `${domain}: its workspaces have reached nothing that is not already listed${r.listed.length ? ` (${r.listed.length} listed)` : ""}.`,
    );
  if (r.reached.total)
    section(
      r.reached,
      `${domain} (${r.mode}): hosts its workspaces reached that are not on its list, most used first:`,
      "to keep reaching them once the network is enforced:",
      [`desolate domain ${domain} net enforce`],
    );
  if (r.refused.total)
    section(r.refused, "refused for not being on the list:", "to allow them:", []);
  return out("Read the list before you allow it: a workspace chooses what it asks for.");
};

declare namespace netRecommend {
  type Report = { domain: "acme"; values: {}; out: typeof collect };
  /** 120 hosts: a page of a hundred, the rest counted, and an allow command for exactly those
   *  hundred, said before it to be not all. (A command for the first hundred, then enforce,
   *  cut off the other twenty: the control is the `--all` below.) */
  export type Paged = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<typeof reachedHosts, [count: 120]>,
      Invoke<typeof netRecommend, [domain: "acme", values: {}, out: typeof collect]>,
    ],
    Expect<
      Invoke<typeof reportOf, [lines: Invoke<typeof said>]>,
      "=",
      { listed: 100; more: "and 20 more hosts"; allows: 100; saidBefore: true }
    >
  >;
  /** --all: every host, and a command that keeps every one reachable once enforced */
  export type All = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<typeof reachedHosts, [count: 120]>,
      Invoke<typeof netRecommend, [domain: "acme", values: { all: true }, out: typeof collect]>,
    ],
    Expect<
      Invoke<typeof reportOf, [lines: Invoke<typeof said>]>,
      "=",
      { listed: 120; more: null; allows: 120; saidBefore: false }
    >
  >;
  /** a list that fits a page is whole, and says nothing of more */
  export type Whole = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<typeof reachedHosts, [count: 3]>,
      Invoke<typeof netRecommend, [domain: "acme", values: {}, out: typeof collect]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "acme (open): hosts its workspaces reached that are not on its list, most used first:",
        "      3  h1.example",
        "      2  h2.example",
        "      1  h3.example",
        "to keep reaching them once the network is enforced:",
        "  desolate domain acme net allow h1.example h2.example h3.example",
        "  desolate domain acme net enforce",
        "Read the list before you allow it: a workspace chooses what it asks for.",
      ]
    >
  >;
}

type Entry = {
  time: string;
  domain: string;
  workspace: string;
  host: string;
  port: number;
  verdict: string;
  reason?: string;
  secrets?: string[];
};

/** `desolate net log [<domain>] [--last <n>] [--json]`: the last of what each workspace asked
 *  to reach, and the verdict, oldest first; a hundred unless --last says, and how many the
 *  log keeps when that is more. */
export const netLog = async (
  domain: string | undefined,
  values: Record<string, unknown>,
  out: Out,
): Promise<void> => {
  const last = values.last === undefined ? PAGE : Number(values.last);
  if (!Number.isSafeInteger(last) || last < 1)
    refuse(
      `--last '${printable(values.last, 80)}' is not a number of entries`,
      `desolate net log${domain ? ` ${domain}` : ""} --last 500`,
      EXIT.usage,
    );
  const answer = await rootctl("net.log", { domain, last }, { quiet: true });
  const log = { ...answer, items: answer.items.kept };
  (await import("./push.ts")).left(answer.items.dropped, out, values.json === true);
  if (values.json === true) return out(JSON.stringify(log));
  if (log.from > 0)
    out(
      `the last ${log.items.length} of ${log.total} entries (more: desolate net log${domain ? ` ${domain}` : ""} --last <n>):`,
    );
  for (const e of log.items)
    out(
      `${e.time}  domain=${e.domain} workspace=${e.workspace ?? "?"}  ${e.verdict}  ${String(e.host).replace(/[^\x21-\x7e]/g, "?")}:${e.port ?? "?"}${Array.isArray(e.secrets) ? `  [${e.secrets.join(", ").replace(/[^\x21-\x7e ]/g, "?")}]` : ""}${e.reason ? `  (${printable(e.reason)})` : ""}`,
    );
};

declare namespace netLog {
  /** --last is a number of entries, from one */
  export type NotANumber = Table<
    typeof refusalOf,
    [
      [
        args: [
          run: typeof netLog,
          args: [domain: "acme", values: { last: "lots" }, out: typeof collect],
        ],
        expected: {
          message: "--last 'lots' is not a number of entries";
          fix: "desolate net log acme --last 500";
          code: 64;
        },
      ],
      [
        args: [
          run: typeof netLog,
          args: [domain: undefined, values: { last: "0" }, out: typeof collect],
        ],
        condition: "matches",
        expected: {
          message: "--last '0' is not a number of entries";
          fix: "desolate net log --last 500";
        },
      ],
    ]
  >;
  /** the last of them, and how many the log keeps when that is more */
  export type Last = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "net.log": {
              items: [
                {
                  time: "2026-11-21T10:00:00Z";
                  domain: "acme";
                  workspace: "w1";
                  host: "pypi.org";
                  port: 443;
                  verdict: "allowed";
                },
              ];
              total: 5;
              from: 4;
            };
          },
        ]
      >,
      Invoke<typeof netLog, [domain: "acme", values: { last: "1" }, out: typeof collect]>,
    ],
    [
      Expect<
        Invoke<typeof said>,
        "=",
        [
          "the last 1 of 5 entries (more: desolate net log acme --last <n>):",
          "2026-11-21T10:00:00Z  domain=acme workspace=w1  allowed  pypi.org:443",
        ]
      >,
      Expect<
        Invoke<typeof rootAsked>,
        "matches",
        [{ op: "net.log"; args: { domain: "acme"; last: 1 } }]
      >,
    ]
  >;
}

/** A path, as a shell would take it back: quoted unless it is plain. */
const shellPath = (file: string) =>
  /^[\w@%+=:,./-]+$/.test(file) ? file : `'${file.replace(/'/g, "'\\''")}'`;

/** `ls -la` of a folder, as one command a shell can run: a path longer than macOS lets a
 *  call be given (PATH_MAX, 1024 bytes) is gone into a part at a time. */
const lookAt = (dir: string, flags = "-la", name = ""): string => {
  const parts = dir.split(path.sep).filter(Boolean);
  const steps: string[] = [];
  for (const part of parts)
    if (steps.length && `${steps.at(-1)}/${part}`.length < 900)
      steps.push(`${steps.pop()}/${part}`);
    else steps.push(steps.length ? part : `/${part}`);
  if (!steps.length) steps.push(path.sep);
  if (steps.length === 1 && dir.length < 900)
    return `ls ${flags} ${shellPath(path.join(dir, name))}`;
  return `${steps.map((s) => `cd ${shellPath(s)}`).join(" && ")} && ls ${flags} ${shellPath(name || ".")}`;
};

/** What a name that is not a plain file is, said plainly. */
const kindOf = (seen: fs.Stats) =>
  seen.isDirectory()
    ? "a folder"
    : seen.isFIFO()
      ? "a FIFO"
      : seen.isSocket()
        ? "a socket"
        : seen.isSymbolicLink()
          ? "a link"
          : seen.isFile()
            ? "a file"
            : "a device";

/** The .env `secret import` was named, open, at most `most` bytes; `domain`: the domain in
 *  whose files it is, or null. Inside the domains' files (`shares`: this stack's, known by
 *  its device and inode, whatever path reaches it) every folder is a workspace's to change,
 *  so no link is followed there: one could lead to another project's .env, whose values
 *  would become this domain's secrets and which --in-place would then overwrite. Outside
 *  them a link on the way is the person's own (macOS has /tmp and /var as links), and where
 *  it leads is walked by the same rule. A link at the file's own name is never followed.
 *
 *  Looking a folder up by its name twice would let a workspace swap a link in between the
 *  look and the use. So the walk moves this process's working directory one folder at a
 *  time, and each name is looked up once, in the folder the step before checked: lstat says
 *  what is there, chdir enters it, and the folder now entered must be the one lstat saw
 *  (device and inode), else it changed on the way. The file is then opened by its name in
 *  the last folder, without following a link, and must be the file lstat saw. That pins:
 *  a folder or file with the inode seen IS the one seen, and a workspace can only move
 *  things within its own share and cannot bring a file from outside it into its share
 *  (no hard link reaches across). The file is read and written through the one descriptor:
 *  no name is looked up between the read and the write.
 *
 *  The working directory is the CLI's own (only `secret import` calls this; nothing in the
 *  daemon does), and the walk ends in /, never back where it began: going back would be a
 *  lookup by a path a workspace may have changed meanwhile (the person may have run this
 *  from inside a checkout), and node has no fchdir. Nothing the command does afterwards
 *  uses a relative path (its argument was made absolute before the walk), and a child's
 *  working directory is never the person's shell's. */
export const envFile = (
  file: string,
  write: boolean,
  most: number,
  shares: string = paths.domains,
) => {
  const top = fs.statSync(shares, { throwIfNoEntry: false });
  const left = path.resolve(file).split(path.sep).filter(Boolean);
  const name = left.pop() ?? ".";
  let at: string = path.sep;
  let domain: string | null = null;
  let inside = false;
  let fd: number | null = null;
  let seen: fs.Stats | undefined;
  const changed = (): never =>
    inside
      ? refuse(
          `${file} changed while it was being opened: something in the domain ${domain ?? "?"}'s workspaces is moving the folders on its way. Stop what is changing it there, then import the .env again`,
          `desolate agent list ${shellPath(domain ?? "")}`,
        )
      : refuse(
          `${file} changed while it was being opened: something on this Mac is moving the folders on its way`,
          lookAt(at),
        );
  const usage = (why: string, dir: string, look = ""): never =>
    refuse(`${file} ${why}`, lookAt(dir, "-la", look), EXIT.usage);
  try {
    process.chdir(path.sep);
    for (let links = 0; left.length;) {
      const part = left.shift()!;
      const here = path.join(at, part);
      const step = fs.lstatSync(part, { throwIfNoEntry: false });
      if (step?.isSymbolicLink()) {
        if (inside)
          refuse(
            `${file} is reached through a link in a domain's files (${here}), which that domain's workspaces can change: import the .env by its own path, with no link in it`,
            lookAt(at, "-l", part),
          );
        if (++links > 40) return usage("is reached through more than 40 links", at, part);
        // Normalised, a target's ".." are at its start, which is outside the domains'
        // files (a folder's parent is in them only if the folder is): none is met inside.
        const target = path.normalize(fs.readlinkSync(part));
        if (path.isAbsolute(target)) process.chdir((at = path.sep));
        left.unshift(...target.split(path.sep).filter(Boolean));
        continue;
      }
      if (!step) return usage(`is not there: ${here} does not exist`, at);
      if (!step.isDirectory()) return usage(`is not in a folder: ${here} is ${kindOf(step)}`, at);
      process.chdir(part);
      const entered = fs.statSync(".");
      if (entered.dev !== step.dev || entered.ino !== step.ino) return changed();
      at = path.normalize(here);
      if (inside) domain ??= part;
      inside ||= entered.dev === top?.dev && entered.ino === top.ino;
    }
    seen = fs.lstatSync(name, { throwIfNoEntry: false });
    if (!seen) return usage("does not exist", at);
    if (seen.isSymbolicLink())
      refuse(
        `${file} is a symlink: import the file it points to, by its own path`,
        lookAt(at, "-l", name),
      );
    if (!seen.isFile()) return usage(`is not a plain file: it is ${kindOf(seen)}`, at, name);
    fd = fs.openSync(
      name,
      (write ? fs.constants.O_RDWR : fs.constants.O_RDONLY) |
        fs.constants.O_NOFOLLOW |
        fs.constants.O_NONBLOCK,
    );
    const stat = fs.fstatSync(fd);
    if (stat.dev !== seen.dev || stat.ino !== seen.ino) return changed();
    if (stat.size > most)
      return usage(
        `${over("is", most, stat.size, "bytes", "a .env may be")}: not a .env`,
        at,
        name,
      );
    const opened = fd;
    fd = null;
    return {
      domain: inside ? domain : null,
      /** Its text, as far as the size it had when it was looked at; read at an offset, so
       *  the descriptor's own position stays at the start, where `rewrite` writes. */
      read: () => {
        const buffer = Buffer.alloc(stat.size);
        const text = buffer
          .subarray(0, fs.readSync(opened, buffer, 0, buffer.length, 0))
          .toString();
        if (!write) fs.closeSync(opened);
        return text;
      },
      /** The same file, holding `text` now (its mode and owner its own still): written over
       *  the old text from the start, and only then cut to its length, so a failure part way
       *  leaves the old text's end after the new text's start, never fewer bytes than the
       *  old .env had. */
      rewrite: (text: string) => {
        fs.writeFileSync(opened, text);
        fs.ftruncateSync(opened, Buffer.byteLength(text));
        fs.closeSync(opened);
      },
    };
  } catch (error) {
    if (error instanceof Refusal) throw error;
    const code = String((error as NodeJS.ErrnoException).code);
    if (code === "ENAMETOOLONG")
      return usage("has a name on its way longer than this Mac allows (255 bytes)", at);
    // Whatever lstat just saw, gone or another kind by the next call: it changed.
    if (["ENOENT", "ENOTDIR", "ELOOP", "EISDIR", "EOPNOTSUPP", "ENXIO"].includes(code))
      return changed();
    if (code === "EACCES" || code === "EPERM") {
      if (!seen) return usage("cannot be reached: a folder on its way is not open to you", at);
      let readable = true;
      try {
        fs.accessSync(name, fs.constants.R_OK);
      } catch {
        readable = false;
      }
      // Inside a share, a fix by the file's full name would be walked again by whoever runs
      // it, through folders a workspace may have re-pointed by then: the person looks first.
      refuse(
        `${file} cannot be ${readable ? "written" : "read"} by you${inside ? ": change its mode from inside its folder, or import a copy" : ""}`,
        inside
          ? lookAt(at, "-l", name)
          : `chmod u+${write ? "rw" : "r"} ${shellPath(path.join(at, name))}`,
      );
    }
    return refuse(`${file} could not be opened: ${code} at ${at}`, lookAt(at));
  } finally {
    if (fd !== null) fs.closeSync(fd);
    process.chdir(path.sep);
  }
};

declare namespace envFile {
  type Env = Invoke<typeof scratch, [name: "domains/acme/repos/acme/web/.env"]>;
  type Shares = Invoke<typeof scratch, [name: "domains"]>;
  // Every test below ends by asserting the process is in / (where the walk ends, whether it
  // answered or refused): a folder no workspace can choose.
  /** a .env in a checkout, read; and one outside the domains' files reached through a link
   *  of the person's own. Each test's files are under the temporary folder, on macOS under
   *  /var, itself a link: the ordinary path is the control for every refusal below */
  export type Reads = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/acme/repos/acme/web/.env", text: "A=1\n"]>,
      Invoke<typeof writeScratch, [name: "projects/app/.env", text: "B=2\n"]>,
      Invoke<typeof linkScratch, [name: "mine", target: "projects/app"]>,
    ],
    [
      Expect<
        Call<Invoke<typeof envFile, [file: Env, write: false, most: 100, shares: Shares]>, "read">,
        "=",
        "A=1\n"
      >,
      Expect<
        Call<
          Invoke<
            typeof envFile,
            [
              file: Invoke<typeof scratch, [name: "mine/.env"]>,
              write: false,
              most: 100,
              shares: Shares,
            ]
          >,
          "read"
        >,
        "=",
        "B=2\n"
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** a folder of the checkout made a link to another project's folder: refused, though the
   *  path does lead to that project's .env (the control)
   *  @principle P4 */
  export type LinkOnTheWay = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "projects/other/.env", text: "OTHER=secret\n"]>,
      Invoke<typeof dirScratch, [name: "domains/acme/repos/acme"]>,
      Invoke<typeof linkScratch, [name: "domains/acme/repos/acme/web", target: "projects/other"]>,
    ],
    [
      Expect<
        Invoke<typeof readScratch, [name: "domains/acme/repos/acme/web/.env"]>,
        "=",
        "OTHER=secret\n"
      >,
      Throws<
        Invoke<typeof envFile, [file: Env, write: true, most: 100, shares: Shares]>,
        "is reached through a link in a domain's files"
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** a link to another folder of the same checkout is refused too: a workspace can point it
   *  anywhere between the look and the open, and the .env has a path of its own (the control) */
  export type LinkWithinTheShare = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/acme/repos/acme/real/.env", text: "A=1\n"]>,
      Invoke<
        typeof linkScratch,
        [name: "domains/acme/repos/acme/web", target: "domains/acme/repos/acme/real"]
      >,
    ],
    [
      Expect<
        Call<
          Invoke<
            typeof envFile,
            [
              file: Invoke<typeof scratch, [name: "domains/acme/repos/acme/real/.env"]>,
              write: false,
              most: 100,
              shares: Shares,
            ]
          >,
          "read"
        >,
        "=",
        "A=1\n"
      >,
      Throws<
        Invoke<typeof envFile, [file: Env, write: false, most: 100, shares: Shares]>,
        "is reached through a link in a domain's files"
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** the person's own link into a checkout is followed, and a link the workspace made past
   *  it, or at the very folder theirs names, is not: where a link leads is held to the same
   *  rule as a path typed
   *  @principle P4 */
  export type ThroughTheirLink = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/acme/repos/acme/real/.env", text: "A=1\n"]>,
      Invoke<typeof writeScratch, [name: "projects/other/.env", text: "OTHER=secret\n"]>,
      Invoke<typeof linkScratch, [name: "domains/acme/repos/acme/web", target: "projects/other"]>,
      Invoke<typeof linkScratch, [name: "mine", target: "domains/acme/repos/acme"]>,
      Invoke<typeof linkScratch, [name: "web", target: "domains/acme/repos/acme/web"]>,
    ],
    [
      Expect<
        Call<
          Invoke<
            typeof envFile,
            [
              file: Invoke<typeof scratch, [name: "mine/real/.env"]>,
              write: false,
              most: 100,
              shares: Shares,
            ]
          >,
          "read"
        >,
        "=",
        "A=1\n"
      >,
      Throws<
        Invoke<
          typeof envFile,
          [
            file: Invoke<typeof scratch, [name: "mine/web/.env"]>,
            write: false,
            most: 100,
            shares: Shares,
          ]
        >,
        "is reached through a link in a domain's files"
      >,
      Throws<
        Invoke<
          typeof envFile,
          [
            file: Invoke<typeof scratch, [name: "web/.env"]>,
            write: false,
            most: 100,
            shares: Shares,
          ]
        >,
        "is reached through a link in a domain's files"
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** a folder of the checkout made a link to another domain's: refused like any other
   *  @principle P4 */
  export type AnotherDomain = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/beta/repos/beta/app/.env", text: "B=sk-beta\n"]>,
      Invoke<typeof dirScratch, [name: "domains/acme/repos/acme"]>,
      Invoke<
        typeof linkScratch,
        [name: "domains/acme/repos/acme/web", target: "domains/beta/repos/beta/app"]
      >,
    ],
    [
      Expect<
        Invoke<typeof readScratch, [name: "domains/acme/repos/acme/web/.env"]>,
        "=",
        "B=sk-beta\n"
      >,
      Throws<
        Invoke<typeof envFile, [file: Env, write: false, most: 100, shares: Shares]>,
        "is reached through a link in a domain's files"
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** what is at the .env's name and is not a plain file: a link (to a file that is fine to
   *  read, so only the link is refused), a loop of links, a FIFO (refused without waiting for
   *  a writer), a folder */
  export type NotAPlainFile = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "projects/other/.env", text: "OTHER=secret\n"]>,
      Invoke<
        typeof linkScratch,
        [name: "domains/acme/repos/acme/web/.env", target: "projects/other/.env"]
      >,
      Invoke<
        typeof linkScratch,
        [name: "domains/acme/repos/acme/loop/.env", target: "domains/acme/repos/acme/loop/.env2"]
      >,
      Invoke<
        typeof linkScratch,
        [name: "domains/acme/repos/acme/loop/.env2", target: "domains/acme/repos/acme/loop/.env"]
      >,
      Invoke<typeof fifoScratch, [name: "domains/acme/repos/acme/fifo/.env"]>,
      Invoke<typeof dirScratch, [name: "domains/acme/repos/acme/api/.env"]>,
    ],
    [
      Throws<
        Invoke<typeof envFile, [file: Env, write: true, most: 100, shares: Shares]>,
        "is a symlink"
      >,
      Throws<
        Invoke<
          typeof envFile,
          [
            file: Invoke<typeof scratch, [name: "domains/acme/repos/acme/loop/.env"]>,
            write: false,
            most: 100,
            shares: Shares,
          ]
        >,
        "is a symlink"
      >,
      Throws<
        Invoke<
          typeof envFile,
          [
            file: Invoke<typeof scratch, [name: "domains/acme/repos/acme/fifo/.env"]>,
            write: true,
            most: 100,
            shares: Shares,
          ]
        >,
        "is not a plain file"
      >,
      Throws<
        Invoke<
          typeof envFile,
          [
            file: Invoke<typeof scratch, [name: "domains/acme/repos/acme/api/.env"]>,
            write: false,
            most: 100,
            shares: Shares,
          ]
        >,
        "is not a plain file"
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** a .env of exactly the most it may be is read; one byte more is refused, unread */
  export type AtTheBound = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/acme/repos/acme/web/.env", text: "A=1\n"]>,
    ],
    [
      Expect<
        Call<Invoke<typeof envFile, [file: Env, write: false, most: 4, shares: Shares]>, "read">,
        "=",
        "A=1\n"
      >,
      Throws<
        Invoke<typeof envFile, [file: Env, write: false, most: 3, shares: Shares]>,
        "is 4 bytes, over the 3 a .env may be"
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** the domain whose files hold it, decided as the walk decides (by the folder itself, not
   *  by how the path is spelled): through the person's own link into a checkout too, and
   *  none outside the domains' files */
  export type InWhichDomain = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/acme/repos/acme/web/.env", text: "A=1\n"]>,
      Invoke<typeof writeScratch, [name: "projects/app/.env", text: "B=2\n"]>,
      Invoke<typeof linkScratch, [name: "mine", target: "domains/acme/repos/acme"]>,
    ],
    [
      Expect<
        Invoke<typeof envFile, [file: Env, write: false, most: 100, shares: Shares]>,
        "matches",
        { domain: "acme" }
      >,
      Expect<
        Invoke<
          typeof envFile,
          [
            file: Invoke<typeof scratch, [name: "mine/web/.env"]>,
            write: false,
            most: 100,
            shares: Shares,
          ]
        >,
        "matches",
        { domain: "acme" }
      >,
      Expect<
        Invoke<
          typeof envFile,
          [
            file: Invoke<typeof scratch, [name: "projects/app/.env"]>,
            write: false,
            most: 100,
            shares: Shares,
          ]
        >,
        "matches",
        { domain: null }
      >,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  type Opened = Invoke<typeof envFile, [file: Env, write: true, most: 100, shares: Shares]>;
  /** --in-place: what was read is replaced in the file itself, and the file is cut to the new
   *  text (shorter than the old) */
  export type Rewrites = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/acme/repos/acme/web/.env", text: "A=sk-1\n"]>,
      Call<Opened, "read">,
      Call<Opened, "rewrite", [text: "A=A\n"]>,
    ],
    [
      Expect<Invoke<typeof readScratch, [name: "domains/acme/repos/acme/web/.env"]>, "=", "A=A\n">,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
  /** the .env made a link to another project's after it was read: the write goes to the file
   *  that was opened, not through the name, and the other project's .env is as it was
   *  (beside Rewrites, the control)
   *  @principle P4 */
  export type SwappedBeforeTheWrite = Given<
    [
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "domains/acme/repos/acme/web/.env", text: "A=sk-1\n"]>,
      Call<Opened, "read">,
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "projects/other/.env", text: "OTHER=secret\n"]>,
      Invoke<
        typeof linkScratch,
        [name: "domains/acme/repos/acme/web/.env", target: "projects/other/.env"]
      >,
      Call<Opened, "rewrite", [text: "A=A\n"]>,
    ],
    [
      Expect<Invoke<typeof readScratch, [name: "projects/other/.env"]>, "=", "OTHER=secret\n">,
      Expect<Invoke<typeof process.cwd>, "=", "/">,
    ]
  >;
}

/** `desolate domain <d> net local <name> <port>|off`: a service on the Mac the domain's
 *  workspaces reach as http://<name>.mac.internal/ (local-services.ts), or no longer. The
 *  daemon writes the rule (daemon-client.ts, setLocal): never at a port of this stack's own,
 *  and what was carried under the name before ends. What the rule gives is said as it is
 *  written, and which other domains share its port. */
const netLocal = async (domain: string, [name, to]: string[], json: boolean, out: Out) => {
  const usage = `desolate domain ${domain} net local <name> <port>   (or: net local <name> off)`;
  if (!name || !to)
    refuse("net local takes a service's name and a port, or off", usage, EXIT.usage);
  const port = to === "off" ? null : /^\d{1,5}$/.test(to) ? Number(to) : to;
  const problem = ruleProblem(name, port ?? 80);
  if (problem) refuse(problem, usage, EXIT.usage);
  // The domain is asked of the root only to give a service: taking one away is the Mac's
  // alone, and works with the root stopped or not answering.
  if (port !== null) await rootctl("domain.show", { slug: domain }, { quiet: true });
  const { setLocal } = await import("./daemon-client.ts");
  await setLocal(domain, name, port as number | null).catch((error: Error) =>
    refuse(
      error.message,
      error.message.startsWith("port ")
        ? `give it another port: desolate domain ${domain} net local ${name} <port>`
        : error.message.endsWith("so no rule is changed")
          ? `look at it, or move it away to start with no service on the Mac for any domain: mv ${RULES} ${RULES}.old`
          : "desolate doctor",
    ),
  );
  if (json) return out(JSON.stringify({ domain, name, port }));
  if (port === null)
    return out(
      `${domain}: its workspaces no longer reach ${name}.mac.internal; what they had open to it was ended.`,
    );
  const shared = sharers(readRules().all, domain, port as number);
  out(
    `${domain}: its workspaces reach the Mac's 127.0.0.1:${port} as http://${name}.mac.internal/ (port 80 of that name, nothing else).\n  Only a program of yours listening on 127.0.0.1 itself (not on every address) is reached, and it acts for them: one that fetches, writes files or runs things when asked gives them that. It sees Host: ${name}.mac.internal.${shared.length ? `\n  shared with ${shared.join(", ")}, whose workspaces reach port ${port} too: through that service, these domains can reach each other.` : ""}`,
  );
};

export const domainCommand = async (
  args: string[],
  values: Record<string, unknown>,
  out: Out,
): Promise<void> => {
  const json = values.json === true;
  const [first, second] = args;
  if (first === "create") {
    if (!second)
      refuse(
        "a domain needs a name",
        'desolate domain create <slug> [--title "..."] [--repo <owner>/<repo>]...',
        EXIT.usage,
      );
    await backend().places?.give(second);
    const made = await rootctl(
      "domain.create",
      { slug: second, title: values.title },
      { quiet: true },
    );
    await ensureProxyUser(made.slug);
    // Its repositories at once: `desolate domain create acme --repo a/x --repo a/y`.
    const repos = repoList(values.repo);
    for (const repo of repos) await addRepo(made.slug, repo);
    if (json) return out(JSON.stringify({ ...made, repos }));
    return out(
      `created the domain ${made.slug} ("${printable(made.title, Infinity)}")${repos.length ? ` with ${repos.join(", ")}` : ""}.\nnext: ${repos.length ? `desolate up ${made.slug} --branch <branch>` : `desolate domain ${made.slug} add --repo <owner>/<repo>`}`,
    );
  }
  if (!first)
    refuse(
      "which domain?",
      "desolate domain create <slug> | desolate domain <slug> add --repo <owner>/<repo> | desolate domain <slug> show",
      EXIT.usage,
    );
  if (second === "send" || second === "bring" || second === "carry")
    return (await import("./move.ts")).moveCommand(args, values, out);
  if (second === "add") {
    if (repoList(values.repo).length) {
      const all = [];
      for (const repo of repoList(values.repo)) {
        const added = await addRepo(first, repo);
        all.push(added);
        if (json) continue;
        out(
          added.added
            ? `${added.repo} is now in the domain ${first}: every workspace in it gets a checkout, borrowing the mirror's objects.`
            : `${added.repo} was already in the domain ${first}.`,
        );
        if (added.note) out(`note: ${added.note}`);
      }
      return out(
        json ? JSON.stringify(all.length === 1 ? all[0] : all) : `next: desolate up ${first}`,
      );
    }
    // The spec's spelling for a secret (section 8): `add --secret NAME --hosts ... (--headers ... | --anywhere)`.
    if (typeof values.secret === "string")
      return domainCommand([first, "secret", "set", values.secret], values, out);
    refuse(
      "add what?",
      `desolate domain ${first} add --repo <owner>/<repo> | add --secret <NAME> --hosts <host>[,...] --headers <header>[,...] (or --anywhere)`,
      EXIT.usage,
    );
  }
  if (second === "remove") {
    // desolate domain <d> remove --repo <owner/repo> [--discard]: the inverse of add.
    const repos = repoList(values.repo);
    if (repos.length !== 1)
      refuse(
        "remove which repository?",
        `desolate domain ${first} remove --repo <owner>/<repo> [--discard]`,
        EXIT.usage,
      );
    return removeRepo(first, repos[0]!, values.discard === true, out);
  }
  if (second === "spawn") {
    // desolate domain <d> spawn [--max N|none]: how many workspaces its workspaces may have
    // started at once. No limit unless a person sets one; 0 turns it off. Held here, on the Mac
    // (host/spawn.ts); the root is told, to answer early and show it.
    const spawn = await import("./spawn.ts");
    if (values.max !== undefined) {
      const max = values.max === "none" ? null : Number(values.max);
      // Any whole number is a limit a person may mean (0 is none): no upper bound of its own
      // here. (The root keeps one of its own, and says so: root/domains.ts.)
      if (max !== null && (!Number.isSafeInteger(max) || max < 0))
        refuse(
          `--max '${String(values.max)}' is not a number of workspaces`,
          `desolate domain ${first} spawn --max 2   (0: none; none: no limit)`,
          EXIT.usage,
        );
      await rootctl("domain.spawn", { slug: first, max }, { quiet: true });
      spawn.setMax(first, max);
    } else await rootctl("domain.show", { slug: first }, { quiet: true });
    const max = spawn.maxFor(first);
    if (json) return out(JSON.stringify({ domain: first, max }));
    const how = `in ${first} only, each labelled with who started it`;
    return out(
      max === 0
        ? `${first}: its workspaces cannot start workspaces (desolate domain ${first} spawn --max none lets them again)`
        : max === null
          ? `${first}: its workspaces may start workspaces, ${how}, with no limit (desolate domain ${first} spawn --max <n> sets one; 0 turns it off)`
          : `${first}: its workspaces may have up to ${max} workspace(s) they started at once, ${how}. Each one counts until it is removed.`,
    );
  }
  if (second === "stats") {
    // What the root last wrote for the domain's workspaces to read (desolate domain stats, in
    // one): the same view, here. The root's word, and so its text is made printable.
    const { readJson } = await import("../shared/json.ts");
    const { statsLines } = await import("../shared/stats.ts");
    await rootctl("domain.show", { slug: first }, { quiet: true });
    const stats = readJson<unknown>(path.join(paths.inbox(first), "domain.json"), null);
    if (stats === null)
      refuse(
        `the root has not written ${first}'s stats yet`,
        "desolate doctor (is the root's state service up?)",
      );
    if (json) return out(JSON.stringify(stats));
    for (const line of statsLines(stats)) out(line);
    return;
  }
  if (second === "size") {
    // desolate domain <d> size [--cpus N] [--memory 8g] [--disk 60g] [--clear]
    const { sizeFlags, stackDefaults } = await import("./workspaces.ts");
    const { describe, merge } = await import("../shared/size.ts");
    const given =
      values.clear === true
        ? null
        : values.cpus !== undefined || values.memory !== undefined || values.disk !== undefined
          ? sizeFlags(values)
          : undefined;
    const set = await rootctl("domain.size", { slug: first, size: given }, { quiet: true });
    if (json) return out(JSON.stringify({ ...set, effective: merge(set.size, stackDefaults()) }));
    return out(
      `${first}: new workspaces get ${describe(merge(set.size, stackDefaults()))}${set.size ? "" : " (the stack's defaults, from this Mac)"}. Existing ones keep what they were made with.`,
    );
  }
  if (second === "env") {
    // desolate domain <d> env [--from <owner/repo>]   (section 4.5, way 1; `compose` is not built)
    if (args[2] === "compose")
      refuse(
        "composing one environment from several specs is not built yet",
        `choose one repository's: desolate domain ${first} env --from <owner>/<repo>`,
      );
    const env = await rootctl(
      "domain.env",
      { slug: first, repo: typeof values.from === "string" ? values.from : undefined },
      { quiet: true },
    );
    if (json) return out(JSON.stringify(env));
    return out(
      env.env
        ? `${first}: its workspaces run ${env.env}'s devcontainer.json. (New workspaces; an existing one keeps what it was made with.)`
        : `${first}: its workspaces run the devcontainer.json of the first checkout that has one${env.repos.length > 1 ? `. To choose: desolate domain ${first} env --from <owner>/<repo>` : ""}.`,
    );
  }
  if (second === "net") {
    // desolate domain <d> net [show] | open | enforce | allow <host>... | deny <host>...
    const [, , action, ...rest] = args;
    if (action === "recommend") return netRecommend(first, values, out);
    if (action === "local") return netLocal(first, rest, json, out);
    const change =
      action === "open" || action === "enforce"
        ? { mode: action }
        : action === "allow"
          ? { allow: rest }
          : action === "deny"
            ? { deny: rest }
            : action === "hold" && rest.length === 1
              ? { held: rest[0] }
              : null;
    if (action && action !== "show" && !change)
      refuse(
        `'net ${action}' is not understood`,
        `desolate domain ${first} net show | open | enforce | allow <host>... | deny <host>... | hold <size>|default | recommend [--all] | local <name> <port>|off`,
        EXIT.usage,
      );
    const policy = await rootctl(
      "net.policy",
      { domain: first, change: change ?? undefined },
      { quiet: true },
    );
    // (Kept here, which the next send goes by, and used where the domain is.)
    const box = change && boxWith(first);
    if (box) await there(box, ["domain", first, "net", action!, ...rest], out);
    // The services on the Mac it reaches, from the Mac's own file: never the root's word.
    const { all, error } = readRules();
    const local = all.get(first) ?? new Map<string, number>();
    if (json) return out(JSON.stringify({ ...policy, local: Object.fromEntries(local) }));
    out(
      `${first}: ${policy.mode === "enforce" ? `only these hosts are reachable: ${policy.hosts.join(", ") || "(none)"}` : `any public host is reachable (open). Its workspaces still reach nothing internal${local.size ? ", but for the services on the Mac below" : ""}`}`,
    );
    for (const [name, port] of local) {
      const shared = sharers(all, first, port);
      out(
        `  http://${name}.mac.internal/ reaches the Mac's 127.0.0.1:${port}${shared.length ? ` (shared with ${shared.join(", ")}: a way between those domains)` : ""}`,
      );
    }
    if (error)
      out(
        `  no service on the Mac is reached: ${error} (desolate domain ${first} net local <name> <port> writes it anew)`,
      );
    if (policy.mode === "open" && policy.hosts.length)
      out(`  listed, for when it is enforced: ${policy.hosts.join(", ")}`);
    if (policy.heldMiB !== undefined)
      out(
        `  its secrets proxy holds a body whole up to ${policy.heldMiB} MiB (desolate domain ${first} net hold default: the stack's)`,
      );
    return;
  }
  if (second === "secret") {
    await ensureProxyUser(first);
    // desolate domain <d> secret [list] | set <NAME> --hosts a,b (--headers h,... | --anywhere) | rm <NAME>
    const [, , action, name] = args;
    type Listed = {
      name: string;
      hosts: string[];
      headers: string[] | null;
      on: boolean;
      secondsLeft?: number;
    };
    const usage = `desolate domain ${first} secret list | set <NAME> --hosts <host>[,...] --headers <header>[,...] (or --anywhere) | copy <NAME> --from <domain> | copy --all --from <domain> [--exclude <NAME>]... | off <NAME> | on <NAME> [--ttl 30m] | rm <NAME> | show <NAME> | import <.env> [--dry-run] [--print-env | --in-place]`;
    const left = (seconds: number) =>
      seconds >= 7200
        ? `${Math.round(seconds / 3600)} h`
        : seconds >= 120
          ? `${Math.round(seconds / 60)} min`
          : `${seconds} s`;
    const stateOf = (s: Listed) =>
      !s.on ? "OFF" : s.secondsLeft !== undefined ? `on for ${left(s.secondsLeft)} more` : "on";
    const csv = (value: unknown) =>
      typeof value === "string"
        ? value
            .split(",")
            .map((part) => part.trim())
            .filter(Boolean)
        : [];
    // The secret just changed, in the root's list after the change: one that is not there is
    // said, not taken for one that is.
    const named = <S extends { name: string }>(listed: S[]): S =>
      listed.find((s) => s.name === name) ??
      refuse(
        `the root's list of ${first}'s secrets after the change does not hold ${name}`,
        `desolate domain ${first} secret list`,
      );
    if (action === "import") {
      // desolate domain <d> secret import <file> [--dry-run] [--print-env | --in-place]
      //   [--choose KEY=secret:host[,host][@header[,header]] | KEY=clear | KEY=out | KEY=value | KEY=local]...
      const how = `desolate domain ${first} secret import <path/to/.env> [--dry-run] [--print-env | --in-place] [--choose KEY=secret:<host>[@<header>] | KEY=clear | KEY=out | KEY=value]`;
      if (!name) refuse("import which .env?", how, EXIT.usage);
      if (values["print-env"] === true && values["in-place"] === true)
        refuse("--print-env or --in-place, not both", how, EXIT.usage);
      const { decide, describePlan, ENV_MAX, importEnv, parseChoose } =
        await import("./env-import.ts");
      const file = path.resolve(name);
      const env = envFile(file, values["in-place"] === true && values["dry-run"] !== true, ENV_MAX);
      const text = env.read();
      // With --print-env, stdout is the new .env alone: everything else goes to stderr.
      const say =
        values["print-env"] === true ? (line: string) => process.stderr.write(`${line}\n`) : out;
      const given = Array.isArray(values.choose)
        ? values.choose
        : values.choose === undefined
          ? []
          : [values.choose];
      const choices = given.map((c) => parseChoose(String(c)));
      // What nothing could tell, asked on a terminal (and remembered for the domain); left out
      // of the workspace's .env unless the person answers.
      if (values["dry-run"] !== true && process.stdin.isTTY && process.stderr.isTTY) {
        const unknown = decide(first, text, choices).rows.filter((r) => r.kind === "ask");
        if (unknown.length) {
          const { createInterface } = await import("node:readline/promises");
          const asker = createInterface({ input: process.stdin, output: process.stderr });
          try {
            choices.push(...(await askChoices(unknown, (q) => asker.question(q))));
          } finally {
            asker.close();
          }
        }
      }
      if (values["dry-run"] === true) {
        say(
          `${name}: what importing it into the domain ${first} would do (--dry-run: nothing is set)`,
        );
        const others = (await secretOps.list(first)).map((s) => s.name);
        const plan = decide(first, text, choices, others, values["in-place"] === true);
        for (const line of describePlan(plan.rows)) say(line);
        return;
      }
      const done = await importEnv(secretOps, first, text, choices, values["in-place"] === true);
      const made = done.rows.filter((r) => r.kind === "secret").length;
      const left = done.rows.filter(
        (r) => !["secret", "value", "local", "clear", "named"].includes(r.kind),
      ).length;
      say(
        `${name} into the domain ${first}: ${made} secret${made === 1 ? "" : "s"} held in the root${left ? `; ${left} left out of the workspace's .env (each is below, with what keeps it)` : ""}`,
      );
      for (const line of describePlan(done.rows)) say(line);
      // A .env in a workspace's checkout has been readable there, by anything in the domain.
      if (made && env.domain !== null)
        say(
          `! ${name} is in the domain ${env.domain}'s files: its values have been readable in that domain's workspaces. Rotate the keys that are secrets now, and set the new values with secret set.`,
        );
      if (values["print-env"] === true) process.stdout.write(done.env);
      else if (values["in-place"] === true) {
        env.rewrite(done.env);
        say(`${name} now holds each secret's name in place of its value.`);
      } else
        say(
          `the workspace's .env, with each secret's name: add --print-env (to stdout) or --in-place (into ${name})`,
        );
      return;
    }
    if (action === "on" || action === "off") {
      if (!name) refuse("which secret?", usage, EXIT.usage);
      let ttlSeconds: number | undefined;
      if (values.ttl !== undefined) {
        const match = /^(\d+)([smhd])$/.exec(String(values.ttl));
        if (!match || action === "off")
          refuse(
            action === "off"
              ? "--ttl goes with `secret on`"
              : `'${String(values.ttl)}' is not a time to live`,
            `desolate domain ${first} secret on ${name} --ttl 30m   (s, m, h or d)`,
            EXIT.usage,
          );
        ttlSeconds =
          Number(match![1]) *
          { s: 1, m: 60, h: 3600, d: 86400 }[match![2] as "s" | "m" | "h" | "d"];
      }
      const switched = named(
        await changeSecrets(first, "switch", { name, on: action === "on", ttlSeconds }),
      );
      if (json) return out(JSON.stringify(switched));
      return out(
        switched.on
          ? `${name} is ${stateOf(switched)}${switched.secondsLeft !== undefined ? ", then off" : ""}.`
          : `${name} is OFF: its value goes nowhere, and a request that carries its name toward ${switched.hosts.join(", ")} is sent with the name as it is. To switch it on: desolate domain ${first} secret on ${name} [--ttl 30m]`,
      );
    }
    if (action === "show") {
      // Its value, to this terminal: the one way back out of the root's store, for the person
      // on the Mac (who controls the root VM anyway). Only the value goes to stdout, so
      // `$(desolate domain <d> secret show <NAME>)` is the value itself.
      if (!name) refuse("which secret?", usage, EXIT.usage);
      const value = await revealSecret(first, name);
      if (json) return out(JSON.stringify({ name, value }));
      if (process.stderr.isTTY)
        process.stderr.write(
          `the value of ${name}, held in the root for the domain ${first} (shown here only):\n`,
        );
      return out(value);
    }
    const exclude = Array.isArray(values.exclude) ? values.exclude.map(String) : [];
    if (action === "copy" && values.all === true) {
      // desolate domain <d> secret copy --all --from <other> [--exclude <NAME>]...: every
      // secret of another domain, values staying in the root, and the .env import's remembered
      // choices, which are the Mac's. Whole or not at all: a name or a choice this domain has
      // already is refused, before anything changes.
      const usageAll = `desolate domain ${first} secret copy --all --from <domain> [--exclude <NAME>]...`;
      const from = typeof values.from === "string" ? values.from : "";
      if (name || !from)
        refuse(
          name
            ? "--all copies every secret: name none, or --exclude it"
            : "copy from which domain?",
          usageAll,
          EXIT.usage,
        );
      if (!isSlug(from) || from === first)
        refuse(`'${from}' is not another domain`, usageAll, EXIT.usage);
      const names = ((await secretOps.list(from)) as Listed[])
        .map((s) => s.name)
        .filter((n) => !exclude.includes(n));
      const { choicesToCopy, rememberCopied } = await import("./env-import.ts");
      const choices = choicesToCopy(from, first, names);
      const applied = (await changeSecrets(first, "copy-all", { from, exclude })) as Listed[];
      // The secrets are copied by now: a choice that cannot be written is said, not thrown,
      // since running the copy again would be refused on every name it now holds.
      let unwritten = "";
      try {
        rememberCopied(first, choices);
      } catch (error) {
        unwritten = (error as Error).message;
      }
      await trustCa(first);
      const copied = applied.filter((s) => names.includes(s.name));
      if (json) return out(JSON.stringify({ copied, choices: Object.keys(choices).sort() }));
      out(
        `copied ${copied.length} secret${copied.length === 1 ? "" : "s"} from ${from} to ${first}, inside the root (no value went anywhere else):`,
      );
      for (const s of copied)
        out(
          `  ${s.name}  ->  ${s.hosts.join(", ")}${s.headers ? `  (headers: ${s.headers.join(", ")})` : ""}${stateOf(s) === "on" ? "" : `  [${stateOf(s)}]`}`,
        );
      if (Object.keys(choices).length > 0)
        out(
          unwritten
            ? `${from}'s remembered .env import choices were not copied (${unwritten}): ${first}'s next import asks about ${Object.keys(choices).sort().join(", ")}`
            : `and ${from}'s remembered .env import choices for ${Object.keys(choices).sort().join(", ")}: the hosts each goes to, never a value`,
        );
      return out(
        `A .env that names these secrets works in ${first}'s workspaces as it is: the names do not depend on the domain.`,
      );
    }
    if (exclude.length > 0 || values.all === true)
      refuse(
        "--all and --exclude go with secret copy",
        `desolate domain ${first} secret copy --all --from <domain> [--exclude <NAME>]...`,
        EXIT.usage,
      );
    if (action === "copy") {
      // desolate domain <d> secret copy <NAME> --from <other>: the value stays in the root.
      if (!name || typeof values.from !== "string")
        refuse(
          "copy which secret, from which domain?",
          `desolate domain ${first} secret copy <NAME> --from <domain>`,
          EXIT.usage,
        );
      const copied = named(await changeSecrets(first, "copy", { name, from: values.from }));
      await trustCa(first);
      if (json) return out(JSON.stringify(copied));
      return out(
        `${copied.name} is held for the domain ${first} too, copied from ${values.from} inside the root (its value went nowhere else). It is put in place on the way to: ${copied.hosts.join(", ")}${copied.headers ? ` (in the header${copied.headers.length > 1 ? "s" : ""} ${copied.headers.join(", ")} only)` : ""}.`,
      );
    }
    if (action === "set" || action === "rm") {
      if (!name) refuse("which secret?", usage, EXIT.usage);
      if (action === "set") {
        // Where in a request it goes is said, never assumed: with no headers the proxy puts the
        // value anywhere it finds the name, the body included (ANYWHERE_COST).
        const headers = csv(values.headers);
        const where = `desolate domain ${first} secret set ${name} --hosts ${csv(values.hosts).join(",") || "<host>"} --headers authorization   (the usual one; or --anywhere)`;
        if (headers.length && values.anywhere === true)
          refuse("--headers or --anywhere, not both", where, EXIT.usage);
        if (!headers.length && values.anywhere !== true)
          refuse(
            `where in a request may ${name} go? Name its headers, or say --anywhere`,
            where,
            EXIT.usage,
          );
        // The value comes on stdin, never as an argument: arguments are visible to every
        // process on the machine and are kept in shell history.
        const value = await readSecretLine(
          `Paste the value of ${name} and press Enter (it is not shown): `,
        );
        const set = named(
          await changeSecrets(first, "set", { name, value, hosts: csv(values.hosts), headers }),
        );
        await trustCa(first);
        if (json) return out(JSON.stringify(set));
        out(
          `${set.name} is held in the root for the domain ${first}. Its workspaces send the name; the value is put in its place on the way to: ${set.hosts.join(", ")}${set.headers ? ` (in the header${set.headers.length > 1 ? "s" : ""} ${set.headers.join(", ")} only)` : ""}.`,
        );
        if (!set.headers) out(`note: with --anywhere, ${ANYWHERE_COST}. Prefer --headers.`);
        return out(`in a workspace: export SOME_API_KEY=${set.name}   (the name is not a secret)`);
      }
      const existed = (await rootctl("secret.list", { domain: first }, { quiet: true })).some(
        (s) => s.name === name,
      );
      await changeSecrets(first, "remove", { name });
      return out(
        json
          ? JSON.stringify({ existed })
          : existed
            ? `${name} is no longer held for the domain ${first}.`
            : `the domain ${first} had no secret named ${name}.`,
      );
    }
    if (action && action !== "list")
      refuse(`'secret ${action}' is not understood`, usage, EXIT.usage);
    const listed = await rootctl("secret.list", { domain: first }, { quiet: true });
    if (json) return out(JSON.stringify(listed));
    if (listed.length === 0)
      return out(`the domain ${first} has no secrets. To add one: ${usage.split(" | ")[1]}`);
    for (const s of listed)
      out(
        `${s.name}  ->  ${s.hosts.join(", ")}${s.headers ? `  (headers: ${s.headers.join(", ")})` : ""}${stateOf(s) === "on" ? "" : `  [${stateOf(s)}]`}`,
      );
    return;
  }
  if (second === "show" || second === undefined) {
    const d = await rootctl("domain.show", { slug: first }, { quiet: true });
    if (json) return out(JSON.stringify(d));
    out(`${d.slug}  "${printable(d.title, Infinity)}"`);
    out(`  repositories: ${d.repos.join(", ") || "none"}`);
    return out(
      `  workspaces: ${d.workspaces.map((w) => `${w.workspace} (${w.state})`).join(", ") || "none"}`,
    );
  }
  refuse(
    `'desolate domain ${first} ${second}' is not a command`,
    `desolate domain ${first} add --repo <owner>/<repo> | desolate domain ${first} show | desolate domain ${first} secret ...`,
    EXIT.usage,
  );
};

declare namespace domainCommand {
  /** what is refused before the root is asked: each a usage error (exit 64) with its spelling */
  export type Usage = Table<
    typeof refusalOf,
    [
      [
        args: [
          run: typeof domainCommand,
          args: [args: ["create"], values: {}, out: typeof collect],
        ],
        expected: {
          message: "a domain needs a name";
          fix: 'desolate domain create <slug> [--title "..."] [--repo <owner>/<repo>]...';
          code: 64;
        },
      ],
      [
        args: [run: typeof domainCommand, args: [args: [], values: {}, out: typeof collect]],
        condition: "matches",
        expected: { message: "which domain?"; code: 64 },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [args: ["acme", "add"], values: {}, out: typeof collect],
        ],
        condition: "matches",
        expected: { message: "add what?"; code: 64 },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [args: ["acme", "spawn"], values: { max: "-1" }, out: typeof collect],
        ],
        expected: {
          message: "--max '-1' is not a number of workspaces";
          fix: "desolate domain acme spawn --max 2   (0: none; none: no limit)";
          code: 64;
        },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [args: ["acme", "net", "open-everything"], values: {}, out: typeof collect],
        ],
        condition: "matches",
        expected: { message: "'net open-everything' is not understood"; code: 64 },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [
            args: ["acme", "net", "allow-internal", "10.0.0.5"],
            values: {},
            out: typeof collect,
          ],
        ],
        expected: {
          message: "'net allow-internal' is not understood";
          fix: "desolate domain acme net show | open | enforce | allow <host>... | deny <host>... | hold <size>|default | recommend [--all] | local <name> <port>|off";
          code: 64;
        },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [args: ["acme", "net", "local", "model"], values: {}, out: typeof collect],
        ],
        expected: {
          message: "net local takes a service's name and a port, or off";
          fix: "desolate domain acme net local <name> <port>   (or: net local <name> off)";
          code: 64;
        },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [args: ["acme", "net", "local", "a.b", "11434"], values: {}, out: typeof collect],
        ],
        condition: "matches",
        expected: {
          message: "'a.b' is not a service's name: a lowercase letter, then up to 30 of a-z, 0-9 and -";
          code: 64;
        },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [
            args: ["acme", "net", "local", "model", "11434x"],
            values: {},
            out: typeof collect,
          ],
        ],
        condition: "matches",
        expected: { message: "'11434x' is not a port: a whole number from 1 to 65535"; code: 64 },
      ],
      [
        args: [
          run: typeof domainCommand,
          args: [args: ["acme", "frobnicate"], values: {}, out: typeof collect],
        ],
        condition: "matches",
        expected: { message: "'desolate domain acme frobnicate' is not a command"; code: 64 },
      ],
    ]
  >;

  /** a domain, made with its repositories at once, each added in the order given */
  export type Creates = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "domain.create": {
              slug: "acme";
              title: "Acme";
              repos: [];
              createdAt: "2026-11-16T09:00:00Z";
            };
            "domain.add-repo": { domain: "acme"; repo: "acme/web"; added: true; note: "" };
          },
        ]
      >,
      Invoke<
        typeof domainCommand,
        [
          args: ["create", "acme"],
          values: { title: "Acme"; repo: ["acme/web", "acme/api"] },
          out: typeof collect,
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof said>,
        "=",
        [
          'created the domain acme ("Acme") with acme/web, acme/api.',
          "next: desolate up acme --branch <branch>",
        ]
      >,
      Expect<
        Invoke<typeof rootAsked>,
        "matches",
        [
          { op: "domain.create" },
          { op: "domain.add-repo"; args: { repo: "acme/web" } },
          { op: "domain.add-repo"; args: { repo: "acme/api" } },
        ]
      >,
    ]
  >;

  /** the limit on workspaces its workspaces start: none by default, a number, or off */
  export type SpawnLimit = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "domain.spawn": {};
            "domain.show": {
              slug: "acme";
              title: "acme";
              repos: [];
              createdAt: "2026-11-16T09:00:00Z";
              workspaces: [];
            };
          },
        ]
      >,
    ],
    [
      Given<
        Invoke<typeof domainCommand, [args: ["acme", "spawn"], values: {}, out: typeof collect]>,
        Expect<
          Invoke<typeof said>,
          "=",
          [
            "acme: its workspaces may start workspaces, in acme only, each labelled with who started it, with no limit (desolate domain acme spawn --max <n> sets one; 0 turns it off)",
          ]
        >
      >,
      Given<
        Invoke<
          typeof domainCommand,
          [args: ["acme", "spawn"], values: { max: "2" }, out: typeof collect]
        >,
        Expect<
          Invoke<typeof said>,
          "=",
          [
            "acme: its workspaces may have up to 2 workspace(s) they started at once, in acme only, each labelled with who started it. Each one counts until it is removed.",
          ]
        >
      >,
      Given<
        Invoke<
          typeof domainCommand,
          [args: ["acme", "spawn"], values: { max: "0" }, out: typeof collect]
        >,
        Expect<
          Invoke<typeof said>,
          "=",
          [
            "acme: its workspaces cannot start workspaces (desolate domain acme spawn --max none lets them again)",
          ]
        >
      >,
    ]
  >;

  /** the network rules, as the root holds them */
  export type Net = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "net.policy": {
              mode: "enforce";
              hosts: ["registry.npmjs.org", "pypi.org"];
            };
          },
        ]
      >,
      Invoke<typeof domainCommand, [args: ["acme", "net"], values: {}, out: typeof collect]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      ["acme: only these hosts are reachable: registry.npmjs.org, pypi.org"]
    >
  >;

  /** the services on the Mac it reaches, from the Mac's own file, each with the other domains
   *  that share its port; open, it says it reaches nothing internal but for them */
  export type NetLocal = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof writeInHome,
        [
          name: "state/local-services.json",
          text: '{"acme":{"model":11434},"beta":{"llm":11434},"gamma":{"web":8080}}',
        ]
      >,
      Invoke<typeof rootAnswers, [answers: { "net.policy": { mode: "open"; hosts: [] } }]>,
      Invoke<typeof domainCommand, [args: ["acme", "net"], values: {}, out: typeof collect]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "acme: any public host is reachable (open). Its workspaces still reach nothing internal, but for the services on the Mac below",
        "  http://model.mac.internal/ reaches the Mac's 127.0.0.1:11434 (shared with beta: a way between those domains)",
      ]
    >
  >;

  /** taking a service away needs no root: with the root not answering, `off` still removes
   *  the rule; the control: giving a port is refused while the root does not answer */
  export type OffWithoutTheRoot = Given<
    [
      Invoke<typeof emptyHome>,
      Mock<"./stack.ts", typeof fakeStack>,
      Mock<"./daemon-client.ts", typeof daemonWritesRules>,
      Invoke<
        typeof writeInHome,
        [name: "state/local-services.json", text: '{"acme":{"model":11434}}']
      >,
      Invoke<typeof rootAnswers, [answers: {}]>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof domainCommand,
            args: [args: ["acme", "net", "local", "web", "8080"], values: {}, out: typeof collect],
          ]
        >,
        "matches",
        { message: "the root did not answer 'domain.show'" }
      >,
      Given<
        Invoke<
          typeof domainCommand,
          [args: ["acme", "net", "local", "model", "off"], values: {}, out: typeof collect]
        >,
        Expect<Invoke<typeof readState, [name: "local-services.json"]>, "=", "{}\n">
      >,
    ]
  >;

  /** secrets by name, where each may be sent, and whether it is switched on */
  export type Secrets = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "secret.list": [
              {
                name: "ACME-OPENAI-KEY";
                hosts: ["api.openai.com"];
                headers: ["authorization"];
                on: false;
              },
              {
                name: "ACME-NPM-TOKEN";
                hosts: ["registry.npmjs.org"];
                headers: null;
                on: true;
                secondsLeft: 1800;
              },
            ];
          },
        ]
      >,
      Invoke<typeof domainCommand, [args: ["acme", "secret"], values: {}, out: typeof collect]>,
    ],
    Expect<
      Invoke<typeof said>,
      "=",
      [
        "ACME-OPENAI-KEY  ->  api.openai.com  (headers: authorization)  [OFF]",
        "ACME-NPM-TOKEN  ->  registry.npmjs.org  [on for 30 min more]",
      ]
    >
  >;
  /** a secret says where in a request it goes: in the headers named, or --anywhere, which
   *  costs what it says; neither, or both, is refused before its value is read */
  export type SetWhere = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<
        typeof rootAnswers,
        [
          answers: {
            "domain.show": {
              slug: "acme";
              title: "acme";
              repos: [];
              createdAt: "2026-11-16T09:00:00Z";
              workspaces: [];
            };
            "secret.set": [
              { name: "ACME-KEY"; hosts: ["api.example.com"]; headers: null; on: true },
              {
                name: "ACME-OPENAI-KEY";
                hosts: ["api.openai.com"];
                headers: ["authorization"];
                on: true;
              },
            ];
          },
        ]
      >,
      Invoke<typeof vmAnswers, [answers: { list: [] }]>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof domainCommand,
            args: [
              args: ["acme", "secret", "set", "ACME-KEY"],
              values: { hosts: "api.example.com" },
              out: typeof collect,
            ],
          ]
        >,
        "=",
        {
          message: "where in a request may ACME-KEY go? Name its headers, or say --anywhere";
          fix: "desolate domain acme secret set ACME-KEY --hosts api.example.com --headers authorization   (the usual one; or --anywhere)";
          code: 64;
        }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof domainCommand,
            args: [
              args: ["acme", "secret", "set", "ACME-KEY"],
              values: { hosts: "api.example.com"; headers: "authorization"; anywhere: true },
              out: typeof collect,
            ],
          ]
        >,
        "matches",
        { message: "--headers or --anywhere, not both"; code: 64 }
      >,
      Expect<Invoke<typeof rootAsked>, "=", []>,
      Given<
        [
          Invoke<typeof stdinGives, [text: "sk-1"]>,
          Invoke<
            typeof domainCommand,
            [
              args: ["acme", "secret", "set", "ACME-KEY"],
              values: { hosts: "api.example.com"; anywhere: true },
              out: typeof collect,
            ]
          >,
        ],
        [
          Expect<
            Invoke<typeof rootAsked>,
            "matches",
            [
              { op: "secret.set"; args: { name: "ACME-KEY"; value: "sk-1"; headers: [] } },
              { op: "domain.show" },
            ]
          >,
          Expect<
            Invoke<typeof said>,
            "=",
            [
              "ACME-KEY is held in the root for the domain acme. Its workspaces send the name; the value is put in its place on the way to: api.example.com.",
              "note: with --anywhere, its value is put anywhere in a request to those hosts, the body included, so a service there that sends back what it is sent, changed in any way, can hand the value to a workspace. Prefer --headers.",
              "in a workspace: export SOME_API_KEY=ACME-KEY   (the name is not a secret)",
            ]
          >,
        ]
      >,
      Given<
        [
          Invoke<typeof stdinGives, [text: "sk-2"]>,
          Invoke<
            typeof domainCommand,
            [
              args: ["acme", "secret", "set", "ACME-OPENAI-KEY"],
              values: { hosts: "api.openai.com"; headers: "authorization" },
              out: typeof collect,
            ]
          >,
        ],
        Expect<
          Invoke<typeof said>,
          "=",
          [
            "ACME-OPENAI-KEY is held in the root for the domain acme. Its workspaces send the name; the value is put in its place on the way to: api.openai.com (in the header authorization only).",
            "in a workspace: export SOME_API_KEY=ACME-OPENAI-KEY   (the name is not a secret)",
          ]
        >
      >,
      /** a list after the change that does not hold the secret is said, in words */
      Given<
        Invoke<typeof stdinGives, [text: "sk-3"]>,
        Expect<
          Invoke<
            typeof refusalOf,
            [
              run: typeof domainCommand,
              args: [
                args: ["acme", "secret", "set", "ACME-OTHER-KEY"],
                values: { hosts: "api.example.com"; headers: "authorization" },
                out: typeof collect,
              ],
            ]
          >,
          "=",
          {
            message: "the root's list of acme's secrets after the change does not hold ACME-OTHER-KEY";
            fix: "desolate domain acme secret list";
            code: 1;
          }
        >
      >,
    ]
  >;
  type Mine = Invoke<typeof scratch, [name: "mine/.env"]>;
  /** --in-place with a key left out undecided: refused before anything is set, and the file is
   *  as it was; --dry-run with --in-place says the same; --print-env goes ahead (the control) */
  export type ImportInPlace = Given<
    [
      Mock<"./stack.ts", typeof fakeStack>,
      Invoke<typeof rootAnswers, [answers: { "secret.list": [] }]>,
      Invoke<typeof emptyScratch>,
      Invoke<typeof writeScratch, [name: "mine/.env", text: "GITHUB_TOKEN=ghp_x\nPORT=1\n"]>,
    ],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof domainCommand,
            args: [
              args: ["acme", "secret", "import", Mine],
              values: { "in-place": true },
              out: typeof collect,
            ],
          ]
        >,
        "matches",
        {
          message: "--in-place would leave GITHUB_TOKEN out of the .env, and its value would then be in no file and no store";
          code: 64;
        }
      >,
      Expect<Invoke<typeof readScratch, [name: "mine/.env"]>, "=", "GITHUB_TOKEN=ghp_x\nPORT=1\n">,
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof domainCommand,
            args: [
              args: ["acme", "secret", "import", Mine],
              values: { "in-place": true; "dry-run": true },
              out: typeof collect,
            ],
          ]
        >,
        "matches",
        { code: 64 }
      >,
      Expect<
        Invoke<
          typeof domainCommand,
          [
            args: ["acme", "secret", "import", Mine],
            values: { "print-env": true },
            out: typeof collect,
          ]
        >,
        "=",
        undefined
      >,
    ]
  >;
  /** a time to live is a number and a unit, and only for switching one on */
  export type Ttl = Given<
    [Mock<"./stack.ts", typeof fakeStack>, Invoke<typeof rootAnswers, [answers: {}]>],
    [
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof domainCommand,
            args: [
              args: ["acme", "secret", "on", "ACME-NPM-TOKEN"],
              values: { ttl: "forever" },
              out: typeof collect,
            ],
          ]
        >,
        "=",
        {
          message: "'forever' is not a time to live";
          fix: "desolate domain acme secret on ACME-NPM-TOKEN --ttl 30m   (s, m, h or d)";
          code: 64;
        }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [
            run: typeof domainCommand,
            args: [
              args: ["acme", "secret", "off", "ACME-NPM-TOKEN"],
              values: { ttl: "30m" },
              out: typeof collect,
            ],
          ]
        >,
        "matches",
        { message: "--ttl goes with `secret on`"; code: 64 }
      >,
    ]
  >;
}
