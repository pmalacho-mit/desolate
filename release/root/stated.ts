// The state service (section 4.8): one long-running process in the root VM that holds the
// stack's current state in memory and PUSHES changes to whoever is watching. The dashboard
// renders from it, so nothing is spawned to draw anything: v2's panel waited on process
// start-up, not on data.
//
//   node stated.ts          as the root's user; listens on the root VM's loopback
//
// WHAT IT KNOWS, AND FROM WHERE
//   the root's own facts   repositories, domains, workspaces and their checkouts, offers,
//                          each domain's network mode and secret names, raw pushes waiting
//                          for approval. Read from the root's files when one changes.
//   what workspaces say    each checkout's status and note, read as data (P4).
//   the host's facts       which VMs run, forwarded ports, each editor's address, a
//                          start's progress. The root cannot see these, and cannot ask: no
//                          VM can open a connection to the host. The host's daemon dials
//                          IN and tells it (its socket, below), and nudges it when a file in
//                          a share changed (a VM gets no change events for a share).
//
// WHAT IT CAN DO
//   Nothing on the host by itself. The dashboard's actions are queued here; the host's
//   daemon collects them (a held question) and runs, as its own CLI, the ones on its
//   fixed list. A push is the exception that proves the rule: it starts here, as a raw
//   push (raw-push.ts), and then WAITS for the person to approve it on the host (the
//   approval page, or `desolate approve`). Nothing here can approve.
//
// WHO MAY TALK TO IT
//   a browser   only as desolate.localhost, only same-origin (the editor gate's rules),
//               only with the cookie it got for the address `desolate ui` prints (so no
//               other program on the machine), and for actions only with a header a
//               cross-site page cannot send.
//   the host    on a socket of its own, which only this user can open: the host reaches
//               it as this user, over ssh. No other user of the root VM can connect.
// Repository content (branch names, commit subjects, statuses, notes) leaves here as JSON
// strings and is put on the page as text, never as HTML.
import { pendingIn } from "./approvals.ts";
import { catchUp, squashedFrom } from "../shared/approval.ts";
import { CUT, printable } from "../shared/text.ts";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import { actionRefusal, hostArgv, SIGNED_KINDS } from "../shared/actions.ts";
import { stateEvents } from "../shared/events.ts";
import { LIMIT as ISSUE } from "../shared/issues.ts";
import { isRecord, writeJson } from "../shared/json.ts";
import { formatBytes, NAMES } from "../shared/limits.ts";
import { listed, PAGE } from "../shared/listed.ts";
import type { Listed } from "../shared/listed.ts";
import { outlived } from "../shared/plan.ts";
import { paced } from "../shared/run.ts";
import type { Unpushed } from "../shared/plan.ts";
import type { Stats } from "../shared/stats.ts";
import {
  domainNameFor,
  isBranch,
  isCommit,
  isLocalhostSuffix,
  isSlug,
  parseRepo,
  pullRequestUrl,
  ROOT_HOSTNAME,
  ROOT_UI,
} from "../shared/names.ts";
import { SIGNIN } from "../shared/signin.ts";
import { capToMac, defaultsFor, LIMITS as SIZE } from "../shared/size.ts";
import { readHead, statusView } from "../shared/status.ts";
import type { Head } from "../shared/status.ts";
import { refusal, sameSecret } from "../shared/gate.ts";
import { carriesCredential, cookieIn, cookieValue, signedInPage } from "../shared/page-key.ts";
import type { MoveFacts } from "../host/move.ts";
import * as domains from "./domains.ts";
import { branchesOf, refusalsOf } from "./outbox.ts";
import { forge, git } from "./git.ts";
import { APPROVALS, clonePath, domainPath, HOST_QUEUE, ROOT } from "./layout.ts";
import * as issues from "./issues.ts";
import * as offers from "./offers.ts";
import { fromHost, monitorPages, monitorStream } from "./monitor.ts";
import * as proxy from "./proxy/manage.ts";
import { proxyDomainDir } from "./proxy/as-proxy.ts";
import { SECRETS_DIR } from "./proxy/secret-store.ts";
import { landedFor, pushedList } from "./pushed.ts";
import type { Pushed } from "./pushed.ts";
import { pushCommit } from "./raw-push.ts";
import * as secrets from "./proxy/secrets.ts";
import * as repos from "./repos.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Given,
  Invoke,
  Mock,
  Table,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  aDomain,
  aRegistry,
  emptyRoot,
  mirrorsAndClonesHere,
  pathIn,
  writeIn,
  writeJsonIn,
} from "../.harness/root-state.ts";
import type {
  aCloneOfAcmeApp,
  dashboardPushDone,
  devHasFixAtB,
  forgeTakes,
  keyringApproves,
  offered,
  reviewerTakes,
} from "../.harness/root-offers.ts";
import type { originMoves } from "../.harness/root-git.ts";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const readToken = (file: string): string | null => {
  try {
    const token = fs.readFileSync(file, "utf8").trim();
    return /^[0-9a-f]{48}$/.test(token) ? token : null;
  } catch {
    return null;
  }
};
declare namespace readToken {
  type Fresh = Invoke<typeof emptyRoot>;
  /** a token the host installed: 48 hex digits, whitespace around it ignored */
  export type Reads = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [where: "state", name: "token", text: "0123456789abcdef0123456789abcdef0123456789abcdef\n"]
      >,
    ],
    Expect<
      Invoke<typeof readToken, [file: Invoke<typeof pathIn, [where: "state", name: "token"]>]>,
      "=",
      "0123456789abcdef0123456789abcdef0123456789abcdef"
    >
  >;
  /** anything else is no token at all, so nothing is let in with it: too short, not hex, none */
  export type NoToken = Given<
    [
      Fresh,
      Invoke<typeof writeIn, [where: "state", name: "short", text: "0123456789abcdef"]>,
      Invoke<
        typeof writeIn,
        [where: "state", name: "upper", text: "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF"]
      >,
    ],
    [
      Expect<
        Invoke<typeof readToken, [file: Invoke<typeof pathIn, [where: "state", name: "short"]>]>,
        "=",
        null
      >,
      Expect<
        Invoke<typeof readToken, [file: Invoke<typeof pathIn, [where: "state", name: "upper"]>]>,
        "=",
        null
      >,
      Expect<
        Invoke<typeof readToken, [file: Invoke<typeof pathIn, [where: "state", name: "missing"]>]>,
        "=",
        null
      >,
    ]
  >;
}

/** A page of a domain's branches, as the dashboard lists them: those a workspace has checked
 *  out first, so that every workspace row's own branch is on the first page, however many
 *  that takes; then the rest, a page at a time (GET /branches). The list is the domain's to
 *  write (R7: tens of thousands is allowed), and the first page is in the snapshot every open
 *  dashboard is sent on each change. `checkedOut`: `<repo>\n<branch>` of each. */
export const branchesPage = <B extends { repo: string; branch: string }>(
  all: readonly B[],
  checkedOut: readonly string[],
  from: number,
): Listed<B> => {
  const out = new Set(checkedOut);
  const first = all.filter((b) => out.has(`${b.repo}\n${b.branch}`));
  const ordered = [...first, ...all.filter((b) => !out.has(`${b.repo}\n${b.branch}`))];
  return listed(ordered, from, from > 0 ? PAGE : Math.max(PAGE, first.length));
};

declare namespace branchesPage {
  type A = { repo: "acme/app"; branch: "a" };
  type B = { repo: "acme/app"; branch: "b" };
  type C = { repo: "acme/app"; branch: "c" };
  /** a branch checked out comes first, though last in the domain's list; the rest follow, and
   *  the total is all of them, whatever the page holds */
  export type Pages = Table<
    typeof branchesPage,
    [
      [
        args: [all: [A, B, C], checkedOut: ["acme/app\nc"], from: 0],
        expected: { items: [C, A, B]; total: 3; from: 0 },
      ],
      [
        args: [all: [A, B, C], checkedOut: [], from: 2],
        expected: { items: [C]; total: 3; from: 2 },
      ],
      [args: [all: [A, B, C], checkedOut: [], from: 7], expected: { items: []; total: 3; from: 3 }],
    ]
  >;
}

/** The person's browser's credential for the dashboard. The host made it and installed it
 *  as root; `desolate ui` prints the dashboard's address with it. The name and the origin
 *  checks keep other web pages out; they do not keep out another program on the machine,
 *  which can connect to the loopback port and send any Host and no Origin. Without this,
 *  any user of the Mac, or a sandboxed app allowed to reach localhost, read every
 *  workspace's editor address with its token (found on the M1; release/docs/incidents.md). */
const UI_TOKEN_FILE = "/etc/desolate/ui-token";
const uiToken = () => readToken(UI_TOKEN_FILE);
/** A cookie's name of this stack's own: cookies are kept per host name, not per port, and
 *  two stacks on one machine (a test beside the real one) share `desolate.localhost`. */
const cookieName = (token: string) =>
  `desolate_ui_${createHash("sha256").update(token).digest("hex").slice(0, 12)}`;

declare namespace cookieName {
  /** a name of this stack's own, from its token: two stacks on one machine keep two cookies */
  export type PerStack = Table<
    typeof cookieName,
    [
      [
        args: [token: "000000000000000000000000000000000000000000000000"],
        expected: "desolate_ui_f9a2ba511957",
      ],
      [
        args: [token: "111111111111111111111111111111111111111111111111"],
        expected: "desolate_ui_2f7a94061bca",
      ],
    ]
  >;
}

// ------------------------------------------------------------------ state
type HostFacts = {
  stack?: {
    instance: string;
    backend: string;
    isolated: boolean;
    editorPort: number;
    rootHostname?: string;
    gitHostname?: string;
    approveHostname?: string;
    mac?: { cpus: number; memoryMiB: number };
  };
  workspaces?: Record<
    string,
    {
      status: string;
      devcontainer?: string;
      editor?: string;
      ports?: { port: number; url: string }[];
      reserved?: number[];
      heldOnMac?: { port: number; by: string }[];
      notes?: string[];
      /** On a box: whether it runs there (its VM here does not). */
      there?: boolean;
    }
  >;
  /** Its boxes, and each domain that was sent to one (host/move.ts). */
  moves?: MoveFacts;
  at?: string;
};
/** `link`: after a push, GitHub's page for opening its pull request (shared/names.ts).
 *  `lines`: the last of what it printed (SHOWN); `earlier`: how many lines came before
 *  those; `log`: the file that has all of them (`said`). */
type Action = {
  id: string;
  kind: string;
  args: Record<string, string | boolean>;
  command: string;
  state: "queued" | "running" | "done" | "failed";
  lines: string[];
  earlier: number;
  log?: string;
  at: string;
  code?: number;
  link?: string;
  /** A move that failed, and that another begun since has overtaken. */
  over?: boolean;
};
let facts: HostFacts = {};
let hostSeen = 0;
/** How many times a dashboard was opened: the host's daemon asks for a look at each change. */
let lookAsked = 0;
/** How long the host may say nothing before the page says it is not connected. */
const HOST_QUIET = 150_000;
const actions: Action[] = [];
/** What an action printed is kept whole, in a file of the root's own, and the page shows
 *  its last lines and says how many came before them and where they are (docs/v3/limits.md,
 *  R1: before, the oldest lines went, and with them the start of a long error). Each line is
 *  made safe to show, and is not shortened: fitting it is the page's. The files live as long
 *  as this process remembers their actions. */
const LOGS = path.join(ROOT.state, "actions");
/** The lines of an action the page is sent: what a row of the page shows without becoming
 *  the page. Not a cut of what is kept. */
const SHOWN = 60;
const said = (action: Action, lines: readonly string[]) => {
  const safe = lines.map((line) => printable(line, undefined, " "));
  if (safe.length === 0) return;
  try {
    const log = path.join(LOGS, `${action.id}.log`);
    fs.mkdirSync(LOGS, { recursive: true });
    fs.appendFileSync(log, `${safe.join("\n")}\n`, { mode: 0o600 });
    action.log = log;
  } catch (error) {
    // Not kept (a full disk): the page then says how many lines it lacks, and no path.
    console.error(`stated: an action's output could not be kept: ${String(error)}`);
  }
  const all = [...action.lines, ...safe];
  const drop = Math.max(0, all.length - SHOWN);
  action.lines = all.slice(drop);
  action.earlier += drop;
};
const forget = (action: Action) => {
  if (action.log) fs.rmSync(action.log, { force: true });
};
/** The host's held questions for something to do (serveHost). An action stays "queued"
 *  (and is handed to every question) until the host reports on it: a question whose
 *  connection died takes nothing with it. The host runs each id once. */
const waiters = new Set<() => void>();
/** The oldest of them, as many as fit in REQUESTS_BYTES (one at least, which BODY_BYTES
 *  bounds): the rest are handed over once these are reported on. A quarter of what the host
 *  reads of one answer (daemon.ts, STATE_ANSWER_BYTES), so a flood of large requests, the
 *  dashboard's or a domain's, never makes that answer one the host refuses whole. */
const REQUESTS_BYTES = 4 * 1024 * 1024;
const queued = () => {
  const out: Action[] = [];
  let bytes = 0;
  for (const action of actions) {
    if (action.state !== "queued" || action.kind === "offer.push") continue;
    bytes += Buffer.byteLength(JSON.stringify(action));
    if (out.length > 0 && bytes > REQUESTS_BYTES) break;
    out.push(action);
  }
  return out;
};

const pendingApprovals = () =>
  pendingIn(APPROVALS).map(({ approval, summary }) => ({
    repo: approval.repo,
    branch: approval.branch,
    commit: approval.commit,
    summary: printable(summary, undefined, " "),
  }));

/** The last HEAD each checkout was seen on: a read that caught one half written (null) shows
 *  that instead, so a `git switch` is one change and not two. */
const heads = new Map<string, Head>();
const settled = (key: string, head: Head | null): Head | null => {
  if (head) heads.set(key, head);
  return head ?? heads.get(key) ?? null;
};

/** The name of a domain's environment build (host/templates.ts): planned as a workspace for
 *  as long as it is being built, and refused as a workspace's name. */
export const TEMPLATE_BUILD = "template";

type Making = Pick<Action, "kind" | "args" | "state" | "lines" | "at">;

/** What a workspace waits on while the dashboard makes or starts it: the last line its
 *  action printed ("" before the first), or null when no action of the dashboard's is still
 *  at it. `desolate up` without a name makes a workspace named after it starts, so that one
 *  is the domain's workspace planned since. Dogfooding, 2026-11-17: the row said "planned",
 *  then "running" with Stop, a minute before its editor came, and none of it said it was
 *  still being made. */
/** What each of the dashboard's actions on a workspace is doing to it, said on its row. */
const DOING: Record<string, string> = {
  "workspace.up": "being made",
  "workspace.start": "starting",
  "workspace.stop": "stopping",
  "workspace.remove": "deleting",
  "workspace.resize": "resizing",
};
/** The dashboard's action still at this workspace, if any: a start, stop or delete names it;
 *  an up names it, or (without a name) made it, so it is the domain's workspace planned since. */
const actionFor = (
  w: { workspace: string; createdAt?: string },
  domain: string,
  list: readonly Making[],
): Making | null => {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const a = list[i]!;
    if ((a.state !== "queued" && a.state !== "running") || a.args.domain !== domain) continue;
    const named = a.args.workspace ?? "";
    const mine =
      a.kind === "workspace.up"
        ? // The environment is built by whichever up comes first, named or not.
          w.workspace === TEMPLATE_BUILD ||
          (named ? named === w.workspace : (w.createdAt ?? "") >= a.at)
        : DOING[a.kind] !== undefined && named === w.workspace;
    if (mine) return a;
  }
  return null;
};
export const makingOf = (
  w: { workspace: string; createdAt?: string },
  domain: string,
  list: readonly Making[],
): string | null => {
  const a = actionFor(w, domain, list);
  if (!a) return null;
  return stepOf(a);
};
/** The step an action is at: the last line it printed. */
const stepOf = (a: Making): string => {
  if (a.state === "queued") return "waiting for the Mac";
  // (Safe to show, and whole: the page fits it to its row, with all of it in its title.)
  const last = [...a.lines].reverse().find((line) => line.trim() !== "") ?? "";
  return printable(last.replace(/^progress:\s*/, "").trim());
};
/** What that action is doing to it, in a word or two ("starting", "stopping"...), or null. */
export const doingOf = (
  w: { workspace: string; createdAt?: string },
  domain: string,
  list: readonly Making[],
): string | null => {
  const a = actionFor(w, domain, list);
  return a ? (DOING[a.kind] ?? null) : null;
};

const MOVES: Record<string, (args: Action["args"]) => string> = {
  "domain.send": ({ box }) => `being sent to ${box}`,
  "domain.bring": () => "being brought back",
};
/** A domain's moves to a box and back, for its card: where the host says it is, what is being done
 *  to it and at which step, and why the dashboard's last move of it failed. Null: no box, and here. */
export const moveOf = (
  domain: string,
  moves: MoveFacts | undefined,
  list: readonly (Making & Pick<Action, "code" | "over">)[],
) => {
  const said = moves?.domains.find((d) => d.domain === domain);
  if (!moves || !(said?.box || moves.boxes.length)) return null;
  const a = list.findLast((a) => MOVES[a.kind] && a.args.domain === domain);
  const open = a?.state === "queued" || a?.state === "running";
  // (With no exit code, how it ended is not known: the host's word on where it is says enough.)
  const failed =
    a?.state === "failed" &&
    a.code !== undefined &&
    !a.over &&
    // (Refused as another was at it: that one's end is the domain's.)
    !a.lines.some((line) => /^desolate: the domain \S+ is being moved$/.test(line)) &&
    (a.kind === "domain.send" || !!said?.box);
  const from = failed ? a.lines.findLastIndex((line) => line.startsWith("desolate: ")) : -1;
  return {
    box: said?.box ?? null,
    stage: said?.stage ?? null,
    at: said?.at ?? null,
    // (null: a list too long to be told here.)
    carry: said?.carry === undefined ? moves.carry : said.carry,
    doing: open ? MOVES[a.kind]!(a.args) : said?.moving ? "being moved" : null,
    step: open ? stepOf(a) : null,
    pid: said?.moving || null,
    // (What an unexpected error says of its place in the code is in the activity below.)
    failed: failed
      ? [
          a.kind === "domain.send" ? "Sending it stopped" : "Bringing it back stopped",
          ...(from < 0 ? [stepOf(a)] : a.lines.slice(from)).filter((line) => !/^ +at /.test(line)),
        ]
      : null,
  };
};

declare namespace moveOf {
  type Den<Of> = { boxes: ["den"]; carry: ["~/.claude"]; domains: [Of] };
  type Cut = ["  1 of 9 parts", "desolate: the line went", "    at x (y.ts:1)", "  fix: again"];
  /** what a card says (T1 move-card has the rest): nothing where there is no box; where the host
   *  says it is; and why the last move stopped, with its fix, and not where in the code */
  export type Says = [
    Expect<Invoke<typeof moveOf, [domain: "acme", moves: undefined, list: []]>, "=", null>,
    Expect<
      Invoke<
        typeof moveOf,
        [
          domain: "acme",
          moves: Den<{ domain: "acme"; box: "den"; at: 7; moving: 0 }>,
          list: [
            {
              kind: "domain.send";
              args: { domain: "acme" };
              at: "";
              state: "failed";
              code: 1;
              lines: Cut;
            },
          ],
        ]
      >,
      "=",
      {
        box: "den";
        stage: null;
        at: 7;
        carry: ["~/.claude"];
        doing: null;
        step: null;
        pid: null;
        failed: ["Sending it stopped", "desolate: the line went", "  fix: again"];
      }
    >,
  ];
}

declare namespace doingOf {
  /** each of the dashboard's actions on a workspace, said in its own word */
  export type Says = Table<
    typeof doingOf,
    [
      [
        args: [
          w: { workspace: "w1" },
          domain: "acme",
          list: [
            {
              kind: "workspace.stop";
              args: { domain: "acme"; workspace: "w1" };
              state: "running";
              lines: [];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: "stopping",
      ],
      [
        args: [
          w: { workspace: "w1" },
          domain: "acme",
          list: [
            {
              kind: "workspace.remove";
              args: { domain: "acme"; workspace: "w1" };
              state: "queued";
              lines: [];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: "deleting",
      ],
      [
        args: [
          w: { workspace: "w1"; createdAt: "2026-11-17T20:00:05.000Z" },
          domain: "acme",
          list: [
            {
              kind: "workspace.up";
              args: { domain: "acme" };
              state: "running";
              lines: [];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: "being made",
      ],
      [args: [w: { workspace: "w1" }, domain: "acme", list: []], expected: null],
    ]
  >;
}

declare namespace makingOf {
  /** the dashboard's New workspace (no name) makes the one planned after it began; a named
   *  one, or a Start, is that workspace's; the environment build is the domain's first up's */
  export type Whose = Table<
    typeof makingOf,
    [
      [
        args: [
          w: { workspace: "w1"; createdAt: "2026-11-17T20:00:05.000Z" },
          domain: "acme",
          list: [
            {
              kind: "workspace.up";
              args: { domain: "acme"; workspace: "" };
              state: "running";
              lines: ["  its VM is up (10 s)", "progress:   docker (0.3 s)", ""];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: "docker (0.3 s)",
      ],
      [
        args: [
          w: { workspace: "template"; createdAt: "2026-11-17T20:00:01.000Z" },
          domain: "acme",
          list: [
            {
              kind: "workspace.up";
              args: { domain: "acme"; workspace: "w2" };
              state: "running";
              lines: ["  building acme's environment once"];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: "building acme's environment once",
      ],
      [
        args: [
          w: { workspace: "w1"; createdAt: "2026-11-16T09:00:00.000Z" },
          domain: "acme",
          list: [
            {
              kind: "workspace.start";
              args: { domain: "acme"; workspace: "w1" };
              state: "queued";
              lines: [];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: "waiting for the Mac",
      ],
    ]
  >;
  /** not this workspace's: one made before the action began, another domain's, another
   *  name's (an up, a stop), or an action that is over */
  export type NotItsOwn = Table<
    typeof makingOf,
    [
      [
        args: [
          w: { workspace: "w1"; createdAt: "2026-11-16T09:00:00.000Z" },
          domain: "acme",
          list: [
            {
              kind: "workspace.up";
              args: { domain: "acme" };
              state: "running";
              lines: ["docker"];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: null,
      ],
      [
        args: [
          w: { workspace: "w1"; createdAt: "2026-11-17T20:00:05.000Z" },
          domain: "acme",
          list: [
            {
              kind: "workspace.up";
              args: { domain: "other" };
              state: "running";
              lines: ["docker"];
              at: "2026-11-17T20:00:00.000Z";
            },
            {
              kind: "workspace.up";
              args: { domain: "acme"; workspace: "w2" };
              state: "running";
              lines: ["docker"];
              at: "2026-11-17T20:00:00.000Z";
            },
            {
              kind: "workspace.stop";
              args: { domain: "acme"; workspace: "w2" };
              state: "running";
              lines: [];
              at: "2026-11-17T20:00:00.000Z";
            },
            {
              kind: "workspace.up";
              args: { domain: "acme" };
              state: "done";
              lines: ["made"];
              at: "2026-11-17T20:00:00.000Z";
            },
          ],
        ],
        expected: null,
      ],
    ]
  >;
}

// Each workspace's commits against the remote (offers.unpushedOf), for the dashboard's Delete:
// counted in the background, since it runs git, and again only when what they were counted
// from moves (countAgain). Until 2026-11-29 every workspace was counted again every two
// minutes, each checkout with an import of its domain's branches, whatever had moved: 5.9% of
// a core in the root VM with every workspace stopped, more than all the rest of it together.
const pushedOf = new Map<string, { from: unknown[]; result: Counted[] }>();

/** Whether a workspace's commits are counted again. A count is a function of each checkout's
 *  repository and HEAD (its commit; and its branch, which the answer names and squashOf
 *  reads) and of origin/* in the root clone (originOf), and nothing else: so it is counted
 *  again when one of them moves, and while a count is not known (null: its commit not in the
 *  root clone yet, which rootd imports as the domain writes it out, or a HEAD read half
 *  written), at each look. */
const countAgain = (
  last: { from: unknown[]; result: { count: number | null }[] } | undefined,
  from: unknown[],
) =>
  !last ||
  JSON.stringify(last.from) !== JSON.stringify(from) ||
  last.result.some((u) => u.count === null);

declare namespace countAgain {
  type Main = { repo: "acme/app"; branch: "main"; commit: "c1"; origin: "o1" };
  type Known = { from: [Main]; result: [{ count: 0 }] };
  /** nothing moved and every count is known: nothing is counted; a count not known is counted
   *  again, and so is a workspace never counted */
  export type Unmoved = Table<
    typeof countAgain,
    [
      [args: [last: Known, from: [Main]], expected: false],
      [args: [last: { from: [Main]; result: [{ count: null }] }, from: [Main]], expected: true],
      [args: [last: undefined, from: [Main]], expected: true],
    ]
  >;
  /** each input of the count moved alone: a commit, amend or reset (the commit); a switch to
   *  another branch at the same commit; a push landing or the remote fetched (origin/*); a
   *  checkout added or removed; a checkout of another repository in its place */
  export type EachInput = Table<
    typeof countAgain,
    [
      [
        args: [
          last: Known,
          from: [{ repo: "acme/app"; branch: "main"; commit: "c2"; origin: "o1" }],
        ],
        expected: true,
      ],
      [
        args: [
          last: Known,
          from: [{ repo: "acme/app"; branch: "fix"; commit: "c1"; origin: "o1" }],
        ],
        expected: true,
      ],
      [
        args: [
          last: Known,
          from: [{ repo: "acme/app"; branch: "main"; commit: "c1"; origin: "o2" }],
        ],
        expected: true,
      ],
      [
        args: [
          last: Known,
          from: [Main, { repo: "acme/lib"; branch: "main"; commit: "c3"; origin: "o3" }],
        ],
        expected: true,
      ],
      [args: [last: Known, from: []], expected: true],
      [
        args: [
          last: Known,
          from: [{ repo: "acme/fork"; branch: "main"; commit: "c1"; origin: "o1" }],
        ],
        expected: true,
      ],
    ]
  >;
}

/** origin/* in a root clone as its files stand, with no git run (it is read at every look):
 *  git moves a ref by a rename in its folder, and rewrites packed-refs whole, so the time of
 *  each folder under refs/remotes/origin, and packed-refs' inode and time, move with every
 *  ref that does, whoever moved it (repos.ts following the mirror after a fetch or a push,
 *  ops.ts suede.changed, git in the root's terminal), and with none moved, none do. A
 *  domain's import moves only <domain>/*. (The clones are on the Mac's disk, whose times are
 *  to the nanosecond.) */
const originOf = (clone: string) => {
  const refs = path.join(clone, ".git", "refs", "remotes", "origin");
  const folders = fs.existsSync(refs)
    ? fs.readdirSync(refs, { recursive: true, withFileTypes: true }).filter((e) => e.isDirectory())
    : [];
  return [path.join(clone, ".git", "packed-refs"), refs]
    .concat(folders.map((e) => path.join(e.parentPath, e.name)))
    .map((at) => fs.statSync(at, { throwIfNoEntry: false }))
    .map((s) => `${s?.ino}:${s?.mtimeMs}`)
    .join(" ");
};

declare namespace originOf {
  /** it moves when git moves a ref of origin's (a branch, one in a folder, one added or
   *  deleted, the refs packed), and does not when nothing moved or a domain's branch did */
  export type Moves = Table<
    typeof originMoves,
    [
      [args: [of: typeof originOf, change: "nothing"], expected: false],
      [args: [of: typeof originOf, change: "a branch moved"], expected: true],
      [args: [of: typeof originOf, change: "a branch in a folder moved"], expected: true],
      [args: [of: typeof originOf, change: "a branch added"], expected: true],
      [args: [of: typeof originOf, change: "a branch deleted"], expected: true],
      [args: [of: typeof originOf, change: "refs packed"], expected: true],
      [args: [of: typeof originOf, change: "a packed branch deleted"], expected: true],
      [args: [of: typeof originOf, change: "a domain's branch moved"], expected: false],
    ]
  >;
}
/** A checkout's commits against the remote, and, when the remote's branch is the squash of
 *  one of them (a squashed push), the command that carries the branch on from the squash: it
 *  was "on the remote", which the commits squashed were not (dogfooding, 2026-11-21). */
type Counted = Unpushed & { carryOn?: string };
const squashOf = async (u: Unpushed): Promise<Counted> => {
  const parsed = parseRepo(u.repo);
  if (!parsed || !isBranch(u.branch) || !isCommit(u.commit) || !u.count) return u;
  const clone = clonePath(parsed);
  const tip = (
    await git(clone, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${u.branch}^{commit}`,
    ])
  ).stdout.trim();
  // (Only a tip the branch does not build on: one it does is a push that is just behind.)
  const squashed =
    isCommit(tip) && (await git(clone, ["merge-base", "--is-ancestor", tip, u.commit])).code === 1
      ? await squashedFrom((args) => git(clone, args), tip, u.commit).catch(() => null)
      : null;
  return squashed ? { ...u, carryOn: catchUp(u.branch, squashed, u.branch) } : u;
};
// What each workspace's project asks for (its devcontainer.json in the mirror: domains.ts
// projectSizeOf), for the dashboard's Resize. Read in the same loop: no git while the
// mirror's default branch has not moved.
const asksOf = new Map<string, domains.ProjectAsk | null>();
/** Each domain's environments, for New workspace (domains.ts envKey): the one its workspaces
 *  get unless another is chosen, and the repositories that have one. */
const envsOf = new Map<string, { used: string | null; choices: string[] }>();
const checkEnvs = async (d: { slug: string; repos: string[]; env?: string }) => {
  const choices: string[] = [];
  if (d.repos.length > 1)
    for (const repo of d.repos)
      if ((await domains.envKey(d.slug, repo))?.repo === repo) choices.push(repo);
  envsOf.set(d.slug, { used: (await domains.envKey(d.slug))?.repo ?? null, choices });
};
let checkingPushed = false;
const checkPushed = async () => {
  if (checkingPushed) return;
  checkingPushed = true;
  const seen = new Set<string>();
  try {
    for (const d of domains.domains()) {
      await checkEnvs(d).catch((error) =>
        console.error(`stated: ${d.slug}'s environments could not be read: ${String(error)}`),
      );
      for (const w of domains.workspaces(d.slug)) {
        if (w.workspace === TEMPLATE_BUILD) continue;
        const key = `${d.slug}/${w.workspace}`;
        seen.add(key);
        try {
          asksOf.set(key, await domains.projectSizeOf(d.slug, w.env));
        } catch (error) {
          console.error(
            `stated: what ${key}'s project asks for could not be read: ${String(error)}`,
          );
        }
        const reposDir = path.join(domainPath(d.slug), "repos");
        try {
          // Counted again when a HEAD moves, and when the remote's side moves: a push fetches
          // as it lands (push.ts), and the count must not say "2 not on the remote" after it
          // (dogfooding, 2026-11-18).
          const from = w.checkouts.map((c) => {
            const repo = parseRepo(c.repo);
            return {
              repo: c.repo,
              ...readHead(reposDir, c),
              origin: repo && originOf(clonePath(repo)),
            };
          });
          if (!countAgain(pushedOf.get(key), from)) continue;
          // Not imported here: rootd imports as the domain writes its branches out.
          const counted = await offers.unpushedOf(d.slug, w, { importFirst: false });
          // (A squash not looked for is a count still shown.)
          const result = await Promise.all(counted.map((u) => squashOf(u).catch(() => u)));
          pushedOf.set(key, { from, result });
        } catch (error) {
          console.error(`stated: ${key}'s commits could not be counted: ${String(error)}`);
        }
      }
    }
    for (const key of pushedOf.keys()) if (!seen.has(key)) pushedOf.delete(key);
    for (const key of asksOf.keys()) if (!seen.has(key)) asksOf.delete(key);
    for (const slug of envsOf.keys())
      if (!domains.domains().some((d) => d.slug === slug)) envsOf.delete(slug);
  } finally {
    checkingPushed = false;
  }
};

/** GitHub's page for opening a pushed branch's pull request (null on another forge). */
const pullRequestOf = (p: Pushed): string | null => {
  try {
    return forge().kind === "github" ? pullRequestUrl(p.repo, p.branch, p.base) : null;
  } catch {
    return null; // no forge on record
  }
};

/** A page of a domain's branches (branchesPage), each marked with the base it has landed in,
 *  if it has, or else with what was pushed of it and its pull request's page (pushed.ts):
 *  the link was only in the activity log, at the foot of the page (dogfooding, 2026-11-21). */
const branchesFor = (
  d: { slug: string; repos: string[] },
  from: number,
  pushed = pushedList(),
  listed = branchesOf(d.slug, d.repos),
) => {
  const page = branchesPage(
    listed,
    domains.workspaces(d.slug).flatMap((w) => w.checkouts.map((c) => `${c.repo}\n${c.branch}`)),
    from,
  );
  return {
    ...page,
    items: page.items.map((b) => {
      const landed = landedFor(pushed, b.repo, b.branch, b.commit);
      const p = landed ? null : pushed.find((e) => e.repo === b.repo && e.branch === b.branch);
      return {
        ...b,
        landed,
        pushed: p && !p.landed ? { commit: p.commit, pullRequest: pullRequestOf(p) } : null,
      };
    }),
  };
};

/** The repositories the page shows, cloned ones only: it offers each as one to give a domain. */
const reposOf = () =>
  repos
    .list()
    .filter(repos.cloned)
    .map((r) => ({
      repo: r.repo,
      pushable: r.pushable,
      defaultBranch: r.defaultBranch,
      fetchedAt: r.fetchedAt ?? null,
    }));

declare namespace reposOf {
  /** a repository whose clone has not finished is not offered (control: a cloned one is) */
  export type ClonedOnly = Given<
    [
      Invoke<typeof emptyRoot>,
      Invoke<typeof aRegistry, [repos: { "acme/app": {}; "acme/new": { fetchedAt: null } }]>,
    ],
    Expect<
      Invoke<typeof reposOf>,
      "=",
      [
        {
          repo: "acme/app";
          pushable: true;
          defaultBranch: "main";
          fetchedAt: "2026-11-16T12:00:00.000Z";
        },
      ]
    >
  >;
}

const snapshot = () => {
  // What was pushed and has since landed in the branch it was for (pushed.ts): a branch
  // still at that commit is marked "merged into <base>".
  const pushed = pushedList();
  // Each domain's own list of branches, read once: its branches, and each offer's branch now.
  const lists = new Map(domains.domains().map((d) => [d.slug, branchesOf(d.slug, d.repos)]));
  const list = domains.domains().map((d) => ({
    slug: d.slug,
    title: d.title,
    repos: d.repos,
    // The repository whose own domain this is (`desolate clone` made it, owner--repo), or
    // null: the dashboard calls it the repository's home domain, and offers a new domain for
    // work across repositories instead of adding one to it.
    home:
      d.repos.find((r) => {
        const repo = parseRepo(r);
        return repo !== null && domainNameFor(repo) === d.slug;
      }) ?? null,
    // Their first page, and how many there are (R2): `desolate branches <domain>` and the
    // dashboard's Show more (GET /branches) have the rest.
    branches: branchesFor(d, 0, pushed, lists.get(d.slug)),
    net: proxy.policy(d.slug).mode,
    secrets: secrets.list(d.slug).map((s) => ({ name: s.name, on: s.on })),
    // Whose devcontainer New workspace runs, and which it may choose instead (null: not read yet).
    env: envsOf.get(d.slug) ?? null,
    // Where it is, when it is on a box or could be (null: no box).
    move: moveOf(d.slug, facts.moves, actions),
    // The domain's environment, while it is built for its first workspace: shown as that,
    // not as a workspace named "template" with a Start button (dogfooding, 2026-11-17).
    building: domains.workspaces(d.slug).some((w) => w.workspace === TEMPLATE_BUILD)
      ? { line: makingOf({ workspace: TEMPLATE_BUILD }, d.slug, actions) ?? "" }
      : null,
    workspaces: domains
      .workspaces(d.slug)
      .filter((w) => w.workspace !== TEMPLATE_BUILD)
      .map((w, _, all) => {
        const says = statusView(path.join(domainPath(d.slug), "repos"), w);
        return {
          workspace: w.workspace,
          vm: w.vm,
          state: w.state,
          // Still being made, started, stopped or deleted by the dashboard's action: what it
          // is doing, and the step it is at.
          doing: doingOf(w, d.slug, actions),
          making: makingOf(w, d.slug, actions),
          // Its commits against the remote, as last counted (checkPushed): for Delete.
          pushed: pushedOf.get(`${d.slug}/${w.workspace}`)?.result ?? null,
          // What its project asks for, as data for the Resize form (shown as text).
          asks: asksOf.get(`${d.slug}/${w.workspace}`) ?? null,
          size: w.size ?? null,
          // Who asked for it (null: the person), and whether that one is gone before it.
          startedBy: w.startedBy?.workspace ?? null,
          outlived: outlived(all, w),
          // `branch` is what the checkout started on; `head`, what it has checked out now (its
          // HEAD, read as data: the host's daemon nudges when one changes).
          checkouts: w.checkouts.map((c, i) => ({
            repo: c.repo,
            branch: c.branch,
            kind: c.kind,
            head: settled(`${d.slug}/${w.workspace}/${c.repo}`, says.checkouts[i]?.head ?? null),
          })),
          says,
          host: facts.workspaces?.[w.vm] ?? null,
        };
      }),
  }));
  return {
    stack: facts.stack ?? null,
    // The host's daemon tells this service what only the host knows. If it has gone quiet,
    // what is shown about VMs is stale, and the page says so.
    hostConnected: Date.now() - hostSeen < HOST_QUIET,
    repos: reposOf(),
    domains: list,
    boxes: facts.moves?.boxes ?? [],
    spawnMax: Object.fromEntries(domains.domains().map((d) => [d.slug, d.spawnMax ?? null])),
    // Each with the commit its branch is at now (null: gone): one it has left is "moved".
    offers: offers.allOffers().map((o) => ({
      ...o,
      now:
        lists.get(o.domain)?.find((b) => b.repo === o.repo && b.branch === o.branch)?.commit ??
        null,
    })),
    // Issues workspaces offered: every one still waiting, and the last few done with.
    issues: (() => {
      const all = issues.list();
      // (Done with: their title and page are enough; the body is sent only while it waits.)
      const done = all
        .filter((i) => i.state === "published" || i.state === "rejected")
        .slice(-10)
        .map((i) => ({ ...i, body: "" }));
      return [...all.filter((i) => i.state === "offered" || i.state === "approving"), ...done];
    })(),
    refused: domains.domains().flatMap((d) => refusalsOf(d.slug)),
    approvals: pendingApprovals(),
    actions: actions.slice(-12),
    lookAsked,
    // How many monitor pages are open: the host samples its VMs only while one is.
    monitors: monitorPages(),
    bounds: bounds(),
  };
};
/** What the page's forms may take, each from where its rule is written, so that the page
 *  holds no copy of a number (R3). A size's `defaults` and `most` are this Mac's (shared/
 *  size.ts: what a workspace gets when nothing says, and the most one may have here), and
 *  null until the host has said what the Mac has. */
const bounds = () => {
  const mac = facts.stack?.mac;
  return {
    slug: NAMES.slug,
    issueTitle: ISSUE.title,
    size: {
      limits: SIZE,
      defaults: mac ? defaultsFor(mac.cpus, mac.memoryMiB) : null,
      most: mac
        ? capToMac({ cpus: SIZE.cpus[1], memoryMiB: SIZE.memoryMiB[1] }, mac.cpus, mac.memoryMiB)
            .size
        : null,
    },
  };
};

// ------------------------------------------------------------------ pushing changes
let last = "";
const subscribers = new Set<ServerResponse>();
const publish = () => {
  let text: string;
  let state: ReturnType<typeof snapshot>;
  try {
    state = snapshot();
    text = JSON.stringify(state);
  } catch (error) {
    console.error(`stated: the state could not be read: ${String(error)}`);
    return;
  }
  if (text === last) return;
  last = text;
  try {
    forDomains(state);
  } catch (error) {
    console.error(`stated: a domain's stats or events could not be written: ${String(error)}`);
  }
  for (const subscriber of subscribers) subscriber.write(`data: ${text}\n\n`);
  for (const wake of [...stateWaiters]) wake();
};
/** The host's held questions for the state (serveHost; host/events.ts), until it changes. */
const stateWaiters = new Set<() => void>();
const stateTag = () => createHash("sha256").update(last).digest("hex").slice(0, 16);
// WHAT THE STATE IS MADE OF, AND WHAT SAYS IT CHANGED (snapshot, above). Each input, and its event:
//   this process's own memory: the host's facts, the actions and what they printed, offers
//     dismissed and issues edited here   each change calls `changed` where it is made
//   what is counted in git (checkPushed: commits against the remote, a project's size, a
//     domain's environments)            `nudged` when a count is done
//   the root's own files, written by its own processes (rootd, rootctl, the pusher):
//     /var/lib/desolate: the registry, what was pushed, the forge; approvals; refusals;
//     issues; the host queue. The secrets' index, each domain's network policy. On the
//     domains' share: a domain's record and offers, its workspaces' records
//                                       a watch on each directory (watchDomains), `nudged`:
//                                       a VM's own writes to a share are its events, another
//                                       VM's are not
//   what workspaces write (their checkouts' statuses, notes and HEADs; each repository's list
//     of branches in the outbox)        the host's nudge, paced there (`changed`): their
//                                       VMs' writes are the Mac's file events (host/daemon.ts,
//                                       register)
//   time: whether the host has gone quiet (hostConnected), a secret's end, a raw push whose
//     process was killed (its approval file stays, its pid does not)
//                                       the slow look, every 10 s
// The slow look also answers for a lost event, as the look every second did.
/** The directories watched, each by itself (never a tree: see below), and what watches it. */
const watching = new Map<string, fs.FSWatcher>();
/** Watch what the root's processes write: the fixed directories, and each domain's, as
 *  domains come and go. One that cannot be watched yet (not made) is tried at the next look.
 *
 *  EACH DIRECTORY BY ITSELF, NEVER A TREE. node's recursive watch on Linux scans every
 *  directory that appears under the tree. One that is gone again by then (git's quarantine,
 *  while a bundle is checked) is an error it raises on the watcher, and with nobody
 *  listening that ended this process: the dashboard died the first time a domain sent work,
 *  on real VMs only, where the timing allows it (found by tier T3). So: no recursion, and
 *  every watcher has a listener. One that fails is dropped, and tried again at the next look. */
const watchDomains = () => {
  // Each directory, and the names in it that the state is read from (null: any). Not the
  // logs beside them: rootd's, rootctl's and this service's own are in /var/lib/desolate,
  // and a look for each line they wrote would be a look a second whenever the root works.
  const any = null;
  const only = (...names: string[]) => new Set(names);
  const wanted = new Map<string, Set<string> | null>([
    [ROOT.state, only("registry.json", "pushed.json", "forge.json")],
    [APPROVALS, any],
    [path.join(ROOT.state, "refused"), any],
    [path.join(ROOT.state, "issues"), any],
    [HOST_QUEUE, any],
    [SECRETS_DIR, any],
    [ROOT.domains, any],
    ...domains.domains().flatMap((d): [string, Set<string> | null][] => [
      [domainPath(d.slug), only("domain.json", "offers.json")],
      [path.join(domainPath(d.slug), "workspaces"), any],
      [proxyDomainDir(d.slug), only("policy.json")],
    ]),
  ]);
  for (const [dir, watcher] of watching)
    if (!wanted.has(dir)) {
      watcher.close();
      watching.delete(dir);
    }
  for (const [dir, names] of wanted) {
    if (watching.has(dir) || !fs.existsSync(dir)) continue;
    try {
      // A push waiting for its approval is looked at at once: it is the person's own (a raw
      // push from the root's terminal or the git VM; a workspace offers, it cannot push), so
      // it needs no pace, and paced it could be approved before the state ever held it. Then
      // `desolate events` never said approval-waiting (T2 11, traced on 2026-11-24: the
      // request written, approved 868 ms later, no look between: one had begun just before).
      const at = dir === APPROVALS ? changed : nudged;
      const watcher = fs.watch(dir, (_, file) => {
        if (!file || !names || names.has(String(file))) at();
      });
      watcher.on("error", (error) => {
        console.error(`stated: no longer watching ${dir}: ${String(error)}`);
        watcher.close();
        watching.delete(dir);
      });
      watching.set(dir, watcher);
    } catch (error) {
      // (Said once: it is tried again at every look.)
      if (!unwatched.has(dir)) console.error(`stated: cannot watch ${dir}: ${String(error)}`);
      unwatched.add(dir);
    }
  }
};
const unwatched = new Set<string>();
const look = () => {
  watchDomains();
  takeQueue();
  publish();
};
/** What this process did, or the host or a dashboard told it: looked at 40 ms after, once,
 *  so that a click's action is on the dashboard at once (T2 09-ui reads it straight after). */
let soon: NodeJS.Timeout | null = null;
const changed = () => {
  soon ??= setTimeout(() => {
    soon = null;
    look();
  }, 40);
};
/** A file of the root's changed (rootd, rootctl and the pusher write them, on what domains
 *  ask), or a workspace's request was queued: looked at 40 ms after, and never more than once
 *  a second. (The host's nudges, which a workspace writing its outbox in a loop makes, are
 *  paced by the host at one a second: `changed`. It was the look every second, and one per
 *  nudge.) */
const nudged = paced(async () => look(), undefined, undefined, 40).poke;

// ------------------------------------------------------------------ each domain's own view
// Into each domain's inbox, which its workspaces read and cannot write: its stats
// (`desolate domain stats` there) and its events (`desolate events`). Only that domain's.
type Snapshot = ReturnType<typeof snapshot>;
let before: Snapshot | null = null;
const written = new Map<string, string>();
const seq = new Map<string, number>();
const EVENTS_MAX = 512 * 1024;
const forDomains = (state: Snapshot) => {
  for (const d of state.domains) {
    const inbox = path.join(domainPath(d.slug), "inbox");
    if (!fs.existsSync(inbox)) continue;
    const running = d.workspaces.filter((w) => w.host?.status === "running");
    const stats: Omit<Stats, "at"> = {
      v: 1,
      domain: d.slug,
      title: d.title,
      repos: d.repos,
      spawn: {
        max: state.spawnMax[d.slug] ?? null,
        used: d.workspaces.filter((w) => w.startedBy).length,
      },
      mac: state.stack?.mac ?? null,
      running: {
        workspaces: running.length,
        memoryMiB: running.reduce((sum, w) => sum + (w.size?.memoryMiB ?? 0), 0),
      },
      workspaces: d.workspaces.map((w) => ({
        workspace: w.workspace,
        state: w.state,
        vm: w.host?.status ?? null,
        startedBy: w.startedBy,
        outlived: w.outlived,
        size: w.size,
        checkouts: w.checkouts.map((c) => ({
          repo: c.repo,
          branch: c.branch,
          head: c.head ? (c.head.branch ?? c.head.commit ?? null) : null,
        })),
        status: w.says.status
          ? {
              color: String(w.says.status.color),
              message: printable(w.says.status.message, NAMES.status),
            }
          : null,
      })),
      // Of a branch it still has (`now`): an offer of a deleted one is kept, for the person,
      // but is no answer to `desolate offer --check`, and this way the list is as bounded as
      // the domain's lists of branches are.
      offers: state.offers
        .filter((o) => o.domain === d.slug && o.now !== null)
        .map((o) => ({ repo: o.repo, branch: o.branch, commit: o.commit })),
    };
    const text = JSON.stringify(stats);
    if (written.get(d.slug) !== text) {
      writeJson(path.join(inbox, "domain.json"), { ...stats, at: new Date().toISOString() });
      written.set(d.slug, text);
    }
  }
  // Events: what changed since the last state, each to the domain it is about. (The first
  // state is where things stand, not news.)
  if (before) {
    const by = new Map<string, unknown[]>();
    for (const e of stateEvents(
      before as Parameters<typeof stateEvents>[0],
      state as Parameters<typeof stateEvents>[1],
    )) {
      const slug = (e as { domain?: unknown }).domain;
      if (
        typeof slug !== "string" ||
        (!state.domains.some((d) => d.slug === slug) &&
          !before.domains.some((d) => d.slug === slug))
      )
        continue;
      by.set(slug, [...(by.get(slug) ?? []), e]);
    }
    for (const [slug, events] of by) appendEvents(slug, events);
  }
  before = state;
};
const appendEvents = (slug: string, events: unknown[]) => {
  const file = path.join(domainPath(slug), "inbox", "events.jsonl");
  if (events.length === 0 || !fs.existsSync(path.dirname(file))) return;
  let n = seq.get(slug) ?? lastSeq(file);
  fs.appendFileSync(
    file,
    events.map((e) => `${JSON.stringify({ ...(e as object), seq: (n += 1) })}\n`).join(""),
    { mode: 0o644 },
  );
  seq.set(slug, n);
  // Kept to its last half when it grows past half a MiB: a reader follows by `seq`.
  if (fs.statSync(file).size > EVENTS_MAX) {
    const kept = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    fs.writeFileSync(`${file}.new`, `${kept.slice(Math.floor(kept.length / 2)).join("\n")}\n`, {
      mode: 0o644,
    });
    fs.renameSync(`${file}.new`, file);
  }
};
/** How a workspace's spawn or close ended, as the host reported it: an event in that domain,
 *  so the workspace that asked learns whether it was done, and if not, why. */
const requestEnded = (action: Action) => {
  // Ended either way: it no longer holds its name or a place against the limit (rootd counts
  // the queue). A spawn that failed held its name for half an hour, though no workspace had
  // it (dogfooding: a retry under another branch was refused, "already has a workspace").
  const queued = fromQueue.get(action.id);
  if (queued) {
    fs.rmSync(queued, { force: true });
    fromQueue.delete(action.id);
  }
  if (!SIGNED_KINDS.has(action.kind) || !isSlug(action.args.domain)) return;
  appendEvents(action.args.domain, [
    {
      v: 1,
      at: new Date().toISOString(),
      type: "request",
      source: "root",
      request: action.kind === "workspace.spawn" ? "spawn" : "close",
      domain: action.args.domain,
      workspace: isSlug(action.args.workspace) ? action.args.workspace : null,
      parent: isSlug(action.args.parent) ? action.args.parent : null,
      ok: action.code === 0,
      said: action.lines
        .filter((line) => !/tkn=/.test(line))
        .slice(-4)
        .map((line) => printable(line, 300))
        .join(" / "),
    },
  ]);
};
const lastSeq = (file: string) => {
  try {
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    return Number((JSON.parse(lines[lines.length - 1] ?? "{}") as { seq?: unknown }).seq) || 0;
  } catch {
    return 0;
  }
};

// ------------------------------------------------------------------ a workspace's requests
// A workspace's signed spawn or close, queued by rootd (rootd.ts): handed to the host as an
// action, which runs it only once it has checked the signature (host/spawn.ts). Renamed as
// it is taken, so rootd still counts it against the domain's limit until the workspace
// exists; swept after half an hour.
/** Which queue file each action came from, to remove it when the action ends. */
const fromQueue = new Map<string, string>();
const takeQueue = () => {
  let names: string[];
  try {
    names = fs.readdirSync(HOST_QUEUE);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(HOST_QUEUE, name);
    if (name.endsWith(".taken")) {
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > 30 * 60_000) fs.rmSync(file, { force: true });
      } catch {
        /* gone */
      }
      continue;
    }
    if (!/^[0-9a-z]+-[0-9a-f]{10}\.json$/.test(name)) continue;
    try {
      const item = JSON.parse(fs.readFileSync(file, "utf8")) as {
        kind?: unknown;
        args?: Record<string, string>;
      };
      const taken = file.replace(/\.json$/, ".taken");
      fs.renameSync(file, taken);
      if (typeof item.kind === "string" && SIGNED_KINDS.has(item.kind) && item.args) {
        const action = act(item.kind, item.args, { signed: true });
        if ("id" in action) fromQueue.set(action.id, taken);
      }
      // (A workspace's: at the pace of what workspaces write.)
      nudged();
    } catch (error) {
      console.error(`stated: a workspace's request could not be taken: ${String(error)}`);
      fs.rmSync(file, { force: true });
    }
  }
};

// ------------------------------------------------------------------ actions
const quote = (word: string) =>
  /^[A-Za-z0-9_./:=@-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;

declare namespace quote {
  /** the command shown on the dashboard is one a person could paste: a word that a shell
   *  would read as more than a word is quoted */
  export type Words = Table<
    typeof quote,
    [
      [args: [word: "acme/w1"], expected: "acme/w1"],
      [args: [word: "--title"], expected: "--title"],
      [args: [word: "Acme widgets"], expected: "'Acme widgets'"],
      [args: [word: "it's"], expected: "'it'\\''s'"],
      [args: [word: "$(rm -rf ~)"], expected: "'$(rm -rf ~)'"],
    ]
  >;
}

const act = (
  kind: string,
  args: Record<string, unknown>,
  from: { signed?: boolean } = {},
): Action | { error: string } => {
  // A spawn or a close is a workspace's signed request, never a click on the dashboard.
  if (SIGNED_KINDS.has(kind) && !from.signed)
    return { error: `'${kind}' is asked for by a workspace, not from the dashboard` };
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  // A push keeps its four names; any other action, the arguments hostArgv took.
  const record = (command: string, kept: Action["args"]): Action => {
    const action: Action = {
      id,
      kind,
      args: kept,
      command,
      state: "queued",
      lines: [],
      earlier: 0,
      at: new Date().toISOString(),
    };
    actions.push(action);
    // The oldest finished one goes: never one still waiting for the host (a flood of a
    // domain's requests pushed others', and the person's clicks, out before they ran: audit).
    if (actions.length > 50) {
      const done = actions.findIndex((a) => a.state === "done" || a.state === "failed");
      if (done >= 0) forget(actions.splice(done, 1)[0]!);
      else if (actions.length > 1000) forget(actions.shift()!);
    }
    return action;
  };
  if (kind === "offer.push") return push(args, record);
  const argv = hostArgv(kind, args);
  // Refused in the action's own words (shared/actions.ts): which bound was hit, or that the
  // arguments are not ones it takes. (A title the host would leave out is refused there too:
  // the domain was once made without it, and nothing said so.)
  if (!argv)
    return {
      error: `the dashboard does not do that: ${actionRefusal(kind, args) ?? `those are not arguments '${kind}' takes`}`,
    };
  // (Two clicks, or one while a terminal moves it: said at once. The host's lock is what holds.)
  if (MOVES[kind] && moveOf(String(args.domain), facts.moves, actions)?.doing)
    return { error: `the domain ${args.domain} is being moved: wait for that to end` };
  // The command shown is the one the host will run: the dashboard teaches the CLI. A
  // workspace's spawn carries a whole command: its start is enough to know it by.
  const shown = `desolate ${argv.map(quote).join(" ")}`;
  const action = record(
    shown.length > 600 ? `${shown.slice(0, 599)}${CUT}` : shown,
    args as Action["args"],
  );
  for (const wake of [...waiters]) wake();
  return action;
};

declare namespace act {
  /** a click is queued for the host as the one command it will run, which the page shows */
  export type Queues = [
    Expect<
      Invoke<typeof act, [kind: "workspace.start", args: { domain: "acme"; workspace: "w1" }]>,
      "matches",
      { kind: "workspace.start"; state: "queued"; command: "desolate start acme/w1"; lines: [] }
    >,
    Expect<
      Invoke<typeof act, [kind: "domain.create", args: { domain: "acme"; title: "Acme widgets" }]>,
      "matches",
      { command: "desolate domain create acme --title 'Acme widgets'" }
    >,
  ];
  /** a spawn or a close is a workspace's signed request, never a click; and nothing off the
   *  host's fixed list is anything */
  export type Refuses = Table<
    typeof act,
    [
      [
        args: [kind: "workspace.spawn", args: { domain: "acme"; workspace: "helper" }],
        expected: {
          error: "'workspace.spawn' is asked for by a workspace, not from the dashboard";
        },
      ],
      [
        args: [kind: "workspace.close", args: { domain: "acme"; workspace: "helper" }],
        expected: {
          error: "'workspace.close' is asked for by a workspace, not from the dashboard";
        },
      ],
      [
        args: [kind: "workspace.rm", args: { domain: "acme"; workspace: "w1" }],
        expected: {
          error: "the dashboard does not do that: 'workspace.rm' is not something the host does";
        },
      ],
      [
        args: [kind: "workspace.start", args: { domain: "acme"; workspace: "--all" }],
        expected: {
          error: "the dashboard does not do that: those are not arguments 'workspace.start' takes";
        },
      ],
      [
        args: [kind: "workspace.start", args: { domain: "acme"; workspace: 7 }],
        expected: { error: "the dashboard does not do that: its workspace is not text" },
      ],
    ]
  >;
}

/** A push from the dashboard: the commit reviewed, pushed as a raw push is (raw-push.ts),
 *  so it waits for the person to approve it on the host. This process cannot approve it. It
 *  was a `git push` through the root terminal's helper, which named it "a raw git push from
 *  the root's terminal", and after a squash git set origin/<branch> to the commit not pushed
 *  (dogfooding, 2026-11-21). */
const push = (
  args: Record<string, unknown>,
  record: (command: string, kept: Record<string, string>) => Action,
): Action | { error: string } => {
  const repo = parseRepo(args.repo);
  if (!isSlug(args.domain) || !repo || !isBranch(args.branch) || !isCommit(args.commit))
    return {
      error: "a push names a domain, a repository, a branch and the commit that was reviewed",
    };
  // What is kept is what was checked.
  const kept = {
    domain: args.domain,
    repo: args.repo as string,
    branch: args.branch,
    commit: args.commit,
  };
  const offer = offers
    .offersOf(kept.domain)
    .find((o) => o.repo === kept.repo && o.branch === kept.branch);
  if (!offer || offer.commit !== kept.commit)
    return {
      error: `${kept.branch} is no longer offered at ${kept.commit.slice(0, 12)}: it moved, or was withdrawn. Review it again.`,
    };
  // Offered there, and the branch has left it since (a commit after, or rewritten): the old
  // commit is not pushed. The workspace offers it again, as the dashboard's card says.
  const now = branchesOf(kept.domain, [kept.repo]).find((b) => b.branch === kept.branch)?.commit;
  if (now !== kept.commit)
    return {
      error: `${kept.branch} has moved since it was offered at ${kept.commit.slice(0, 12)} (it is ${now ? `at ${now.slice(0, 12)}` : "gone"} now): the workspace offers it again, then review it again`,
    };
  const action = record(
    `desolate push ${kept.domain} ${kept.repo} ${kept.branch} --expect ${kept.commit}`,
    kept,
  );
  action.state = "running";
  said(action, ["approve it on the approval page, which Push opened in a new tab"]);
  const say = (text: string) => {
    said(action, text.split("\n"));
    changed();
  };
  // Waited for as long as the person takes (R4): the approval page's Refuse ends it. Its
  // domain is the one whose offer was found above: its own offer's --base is the base.
  void pushCommit(
    repo,
    kept.commit,
    kept.branch,
    false,
    "a push from the dashboard",
    say,
    new AbortController().signal,
    kept.domain,
  )
    .catch((error: Error) => error.message)
    .then((failed) => {
      action.code = failed ? 1 : 0;
      action.state = failed ? "failed" : "done";
      if (failed) say(failed);
      else {
        // (The push withdrew its offer: raw-push.ts.) What the remote got: the commit, or the
        // squash of it the person chose.
        const sent = pushedList().find((p) => p.repo === kept.repo && p.branch === kept.branch);
        say(`pushed ${kept.repo} ${kept.branch} at ${sent?.commit ?? kept.commit}`);
        action.link = sent ? (pullRequestOf(sent) ?? undefined) : undefined;
      }
      changed();
    });
  return action;
};

declare namespace push {
  type Fresh = Invoke<typeof emptyRoot>;
  /** the dashboard's Push is for the commit the person reviewed, still offered at it: a
   *  malformed one, one never offered, and one that moved since are refused before git runs.
   *  (One that passes waits for the person's approval on the host: T2's.) */
  export type Refuses = Given<
    [
      Fresh,
      Invoke<typeof aDomain, [slug: "acme", repos: ["acme/app"]]>,
      Invoke<
        typeof writeJsonIn,
        [
          where: "domains",
          name: "acme/offers.json",
          value: [
            {
              domain: "acme";
              repo: "acme/app";
              branch: "fix";
              commit: "0123456789abcdef0123456789abcdef01234567";
              workspace: "w1";
              lfs: 0;
              at: "2026-11-16T12:00:00.000Z";
            },
          ],
        ]
      >,
    ],
    [
      Expect<
        Invoke<
          typeof act,
          [
            kind: "offer.push",
            args: { domain: "acme"; repo: "acme/app"; branch: "fix"; commit: "HEAD" },
          ]
        >,
        "=",
        { error: "a push names a domain, a repository, a branch and the commit that was reviewed" }
      >,
      Expect<
        Invoke<
          typeof act,
          [
            kind: "offer.push",
            args: {
              domain: "acme";
              repo: "acme/app";
              branch: "--force";
              commit: "0123456789abcdef0123456789abcdef01234567";
            },
          ]
        >,
        "=",
        { error: "a push names a domain, a repository, a branch and the commit that was reviewed" }
      >,
      Expect<
        Invoke<
          typeof act,
          [
            kind: "offer.push",
            args: {
              domain: "acme";
              repo: "acme/app";
              branch: "other";
              commit: "0123456789abcdef0123456789abcdef01234567";
            },
          ]
        >,
        "=",
        {
          error: "other is no longer offered at 0123456789ab: it moved, or was withdrawn. Review it again.";
        }
      >,
      Expect<
        Invoke<
          typeof act,
          [
            kind: "offer.push",
            args: {
              domain: "acme";
              repo: "acme/app";
              branch: "fix";
              commit: "89abcdef0123456789abcdef0123456789abcdef";
            },
          ]
        >,
        "=",
        {
          error: "fix is no longer offered at 89abcdef0123: it moved, or was withdrawn. Review it again.";
        }
      >,
    ]
  >;
  /** a push from the dashboard takes its base from the offer it pushes, of the domain it
   *  named, through the real pushCommit: not from another domain's offer of the same commit,
   *  or of one under it, with a base of its own and a name that sorts first. (The keyring,
   *  the reviewer and the pusher stand in, each saying yes at once.) */
  export type OwnBase = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Mock<"./keyring-client.ts", typeof keyringApproves>,
      Mock<"./review-client.ts", typeof reviewerTakes>,
      Mock<"./send.ts", typeof forgeTakes>,
      Mock<"./outbox.ts", typeof devHasFixAtB>,
      Fresh,
      Invoke<typeof aCloneOfAcmeApp>,
      Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
      Invoke<typeof aDomain, [slug: "aaa", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "aab", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "dev", repos: ["acme/app"]]>,
      Invoke<
        typeof offered,
        [domain: "aaa", offers: [["fix", "e9a7226230fa87012e3b560af804587d2acddd4b", "evil"]]]
      >,
      Invoke<
        typeof offered,
        [domain: "aab", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5", "worse"]]]
      >,
      Invoke<
        typeof offered,
        [domain: "dev", offers: [["fix", "e9a7226230fa87012e3b560af804587d2acddd4b", "develop"]]]
      >,
      Invoke<
        typeof act,
        [
          kind: "offer.push",
          args: {
            domain: "dev";
            repo: "acme/app";
            branch: "fix";
            commit: "e9a7226230fa87012e3b560af804587d2acddd4b";
          },
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof dashboardPushDone>,
        "=",
        "pushed acme/app fix at e9a7226230fa87012e3b560af804587d2acddd4b"
      >,
      Expect<
        Invoke<typeof pushedList>,
        "matches",
        [
          {
            repo: "acme/app";
            branch: "fix";
            commit: "e9a7226230fa87012e3b560af804587d2acddd4b";
            base: "develop";
          },
        ]
      >,
    ]
  >;
}

// ------------------------------------------------------------------ http
/** The most a request to this service may carry, in bytes. It bounds what a browser page or
 *  the host's daemon can make this process hold (R7): the largest honest one is the host's
 *  facts (every VM's state and ports, a few kilobytes each) or an issue's text (64 KiB,
 *  shared/issues.ts), and 256 KiB is four of the larger. */
const BODY_BYTES = 256 * 1024;
const body = (req: IncomingMessage, as: "json" | "text" = "json"): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > BODY_BYTES) {
        reject(
          new Error(
            `the request is over the ${formatBytes(BODY_BYTES)} the dashboard's service takes`,
          ),
        );
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(as === "text" ? text : text ? JSON.parse(text) : {});
      } catch (error) {
        reject(error as Error);
      }
    });
    req.on("error", reject);
  });
const SECURITY = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "cross-origin-resource-policy": "same-origin",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), clipboard-read=()",
};
const send = (res: ServerResponse, status: number, type: string, content: string) => {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(content),
    ...SECURITY,
  });
  res.end(content);
};
const json = (res: ServerResponse, status: number, value: unknown) =>
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value));
const STATIC: Record<string, [string, string]> = {
  "/": ["dashboard.html", "text/html; charset=utf-8"],
  "/ui.js": ["dashboard.js", "text/javascript; charset=utf-8"],
  "/ui.css": ["dashboard.css", "text/css; charset=utf-8"],
  // The monitor (root/monitor.ts): the running workspaces, their processes, their proxies' log.
  "/monitor": ["monitor.html", "text/html; charset=utf-8"],
  "/monitor.js": ["monitor.js", "text/javascript; charset=utf-8"],
  "/monitor.css": ["monitor.css", "text/css; charset=utf-8"],
  // Syntax colour for the diff (shared/ui/highlight.js says how it is kept to colour).
  "/highlight.js": ["../../shared/ui/highlight.js", "text/javascript; charset=utf-8"],
  "/highlight-worker.js": ["../../shared/ui/highlight-worker.js", "text/javascript; charset=utf-8"],
  // Text a repository wrote, shown as itself (the approval page's rule too).
  "/shown-text.js": ["../../shared/ui/shown-text.js", "text/javascript; charset=utf-8"],
  // An offered issue's preview: Markdown built as elements, never as HTML.
  "/markdown.js": ["../../shared/ui/markdown.js", "text/javascript; charset=utf-8"],
  // Every desolate command, a form for each, and the command line it makes (shared/commands.ts).
  "/commands": ["commands.html", "text/html; charset=utf-8"],
  "/commands.js": ["commands.js", "text/javascript; charset=utf-8"],
  "/commands.css": ["commands.css", "text/css; charset=utf-8"],
};

// The dashboard's sign-in codes, the last page of `desolate ui --open`'s chain
// (host/signin.ts): each code's digest, as the host told it, until it is spent or a minute
// is up. The host sends only a digest: the code itself first reaches the root in the
// browser's request, after the host's own pages spent theirs.
const signinCodes = new Map<string, number>();
const takeSignin = (given: string, now = Date.now()) => {
  for (const [key, until] of signinCodes) if (until <= now) signinCodes.delete(key);
  if (!/^[0-9a-f]{48}$/.test(given)) return false;
  return signinCodes.delete(createHash("sha256").update(given).digest("hex"));
};
/** After the code, the page the browser lands on: it goes on to the dashboard by itself. A
 *  303 would not do: the browser came by way of the other two pages' names, so it counts the
 *  dashboard's address as another site's request, and sends it no cookie (SameSite=Strict).
 *  A refresh from this page of its own is the dashboard's own request. */

const handle = async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://x");

  // A browser. The gate's rules: this name only, this origin only.
  // The dashboard's name, as the host says it is (a stack inside a workspace has its own:
  // shared/names.ts, HOSTNAME_SUFFIX); checked, and desolate.localhost until it says.
  const named = facts.stack?.rootHostname;
  // The chain's last link (above), which the git terminal's page sends the browser to: another
  // site's navigation, so let through to its code alone. Nothing else comes in that way.
  const signin = url.searchParams.get("signin");
  const toSignin =
    req.method === "GET" &&
    url.pathname === "/" &&
    signin !== null &&
    [...url.searchParams.keys()].length === 1 &&
    req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "document";
  const refused = refusal(
    typeof named === "string" && named.startsWith("desolate.") && isLocalhostSuffix(named.slice(9))
      ? named
      : ROOT_HOSTNAME,
    req.headers,
    toSignin,
  );
  if (refused)
    return send(
      res,
      refused.status,
      "text/plain; charset=utf-8",
      `desolate: refused ${refused.why.replace("this is the editor of", "this is the dashboard at")}\n`,
    );
  const ui = uiToken();
  if (!ui)
    return send(
      res,
      503,
      "text/plain; charset=utf-8",
      "desolate: the dashboard has no credential installed yet; run `desolate bootstrap` on the host\n",
    );
  const name = cookieName(ui);
  if (req.method === "GET" && url.pathname === "/" && signin !== null) {
    if (!toSignin || !takeSignin(signin))
      return send(
        res,
        403,
        "text/plain; charset=utf-8",
        "desolate: refused: that sign-in link is spent or too old; `desolate ui --open` makes another\n",
      );
    // A page of this origin's own, which keeps the page key (shared/page-key.ts) and opens the
    // dashboard: a navigation of this name's own, which is sent the cookie this answer sets.
    const page = signedInPage(ui, "/");
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(page),
      "set-cookie": `${name}=${cookieValue(ui)}; HttpOnly; SameSite=Strict; Path=/`,
      ...SECURITY,
    });
    return res.end(page);
  }
  const given = url.searchParams.get("tkn");
  if (req.method === "GET" && url.pathname === "/" && given !== null) {
    if (!sameSecret(given, ui))
      return send(
        res,
        403,
        "text/plain; charset=utf-8",
        "desolate: refused: that is not this dashboard's address; `desolate ui` prints it\n",
      );
    // Exchanged for a cookie the page's own script cannot read, sent to this name only,
    // and never on a request another site starts; the token leaves the address bar.
    const rest = url.search
      .slice(1)
      .split("&")
      .filter((part) => part !== "" && !part.startsWith("tkn="))
      .join("&");
    const page = signedInPage(ui, `/${rest ? `?${rest}` : ""}`);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-length": Buffer.byteLength(page),
      "set-cookie": `${name}=${cookieValue(ui)}; HttpOnly; SameSite=Strict; Path=/`,
      ...SECURITY,
    });
    return res.end(page);
  }
  // The page key's keeper, which holds nothing: loaded by the page above before any cookie.
  if (req.method === "GET" && url.pathname === "/page-key.js")
    return send(
      res,
      200,
      "text/javascript; charset=utf-8",
      fs.readFileSync(path.join(HERE, "..", "shared", "ui", "page-key.js"), "utf8"),
    );
  // The page itself and its scripts, by the cookie: they hold no data. Everything else, by
  // the cookie and the page's key (shared/page-key.ts); the event streams, EventSources,
  // which send no header, carry the key in their address.
  const cookie = cookieIn(req.headers, name);
  if (!cookie || !sameSecret(cookie, cookieValue(ui)))
    return send(
      res,
      401,
      "text/plain; charset=utf-8",
      "desolate: this browser is not signed in. On the Mac, `desolate ui --open` signs it in to every page (`desolate ui --link` prints the link, for another browser)\n",
    );
  if (req.method === "GET" && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname]!;
    return send(res, 200, type, fs.readFileSync(path.join(HERE, "ui", file), "utf8"));
  }
  if (
    !carriesCredential(
      req.headers,
      name,
      ui,
      req.method === "GET" && (url.pathname === "/events" || url.pathname === "/monitor/events")
        ? url.searchParams
        : undefined,
    )
  )
    return send(
      res,
      401,
      "text/plain; charset=utf-8",
      "desolate: this page has no key for the dashboard (a page from before an upgrade, or another port): open it again with `desolate ui --open`\n",
    );
  if (req.method === "GET" && url.pathname === "/state")
    return send(res, 200, "application/json; charset=utf-8", last || JSON.stringify(snapshot()));
  // The Commands page: each command's JSON Schema, the search over them, and the command line a
  // form makes. Text to copy only: none of these runs anything or reads the stack.
  if (req.method === "GET" && url.pathname === "/commands.json") {
    const { COMMANDS, jsonSchema } = await import("../shared/commands.ts");
    return json(
      res,
      200,
      COMMANDS.map((c) => jsonSchema(c.id)),
    );
  }
  if (req.method === "GET" && url.pathname === "/commands/search") {
    const { search } = await import("../shared/command-search.ts");
    return json(res, 200, search(url.searchParams.get("q") ?? ""));
  }
  if (req.method === "POST" && url.pathname === "/commands/line") {
    const { lineAsked } = await import("../shared/commands.ts");
    // Its text, read as lineAsked reads it: a body that is not JSON is a bad request.
    const [status, answer] = lineAsked((await body(req, "text")) as string);
    return json(res, status, answer);
  }
  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      ...SECURITY,
      connection: "keep-alive",
    });
    res.write(`data: ${last || JSON.stringify(snapshot())}\n\n`);
    subscribers.add(res);
    // A dashboard opened: the host asks each workspace to look now at what a remove would
    // lose (an edit raises no event there: workspace/wsd.ts), so what it shows is current.
    lookAsked += 1;
    changed();
    const beat = setInterval(() => res.write(": still here\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(beat);
      subscribers.delete(res);
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/monitor/events")
    return monitorStream(req, res, SECURITY, changed);
  // More of a domain's branches than the snapshot's first page: the page from `from` on.
  if (req.method === "GET" && url.pathname === "/branches") {
    const slug = url.searchParams.get("domain");
    const d = domains.domains().find((domain) => domain.slug === slug);
    if (!d) return json(res, 404, { error: "no such domain" });
    return json(res, 200, branchesFor(d, Number(url.searchParams.get("from"))));
  }
  // A review (root/offers.ts): what a branch would send, then more of its lists and its
  // diff, a page at a time, as the person reads. None has a timer here: git runs for as long
  // as the page waits, and what only reads is ended when the page goes away (the review
  // closed, the tab). The fetch a review starts with is not: it writes the shared clone.
  const reviews: Record<
    string,
    (
      domain: string,
      repo: unknown,
      branch: unknown,
      against: unknown,
      ask: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<unknown>
  > = {
    "/review": (domain, repo, branch, against, _ask, signal) =>
      offers.review(domain, repo, branch, against, signal),
    "/review/more": offers.more,
    "/diff": offers.diff,
  };
  if (req.method === "GET" && Object.hasOwn(reviews, url.pathname)) {
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) gone.abort();
    });
    try {
      return json(
        res,
        200,
        await reviews[url.pathname]!(
          domains.slugOf(url.searchParams.get("domain"), "domain"),
          url.searchParams.get("repo"),
          url.searchParams.get("branch"),
          url.searchParams.get("against"),
          Object.fromEntries(url.searchParams),
          gone.signal,
        ),
      );
    } catch (error) {
      if (gone.signal.aborted) return res.end();
      return json(res, 400, { error: (error as Error).message });
    }
  }
  if (req.method === "POST" && url.pathname === "/offer") {
    // The person dismisses an offer: it leaves "Needs you", the branch stays (offers.ts).
    if (
      req.headers["x-desolate-ui"] !== "1" ||
      !String(req.headers["content-type"] ?? "").startsWith("application/json")
    )
      return json(res, 403, { error: "this comes from the dashboard itself" });
    const asked = (await body(req)) as {
      domain?: unknown;
      repo?: unknown;
      branch?: unknown;
      commit?: unknown;
      do?: unknown;
    };
    const result =
      asked.do === "dismiss"
        ? await offers.dismiss(asked.domain, asked.repo, asked.branch, asked.commit)
        : { error: "dismiss" };
    changed();
    return "error" in result ? json(res, 400, result) : json(res, 200, result);
  }
  if (req.method === "POST" && url.pathname === "/issue") {
    // The person's edit of an offered issue, or their decision on it. Publishing only freezes
    // it here: the issue is created by the host, once the person approves it on the Mac.
    if (
      req.headers["x-desolate-ui"] !== "1" ||
      !String(req.headers["content-type"] ?? "").startsWith("application/json")
    )
      return json(res, 403, { error: "this comes from the dashboard itself" });
    const asked = (await body(req)) as {
      id?: unknown;
      do?: unknown;
      title?: unknown;
      body?: unknown;
      labels?: unknown;
    };
    const fields = {
      ...(typeof asked.title === "string" ? { title: asked.title } : {}),
      ...(typeof asked.body === "string" ? { body: asked.body } : {}),
      ...(Array.isArray(asked.labels) ? { labels: asked.labels as string[] } : {}),
    };
    let result;
    if (asked.do === "save") result = issues.edit(asked.id, fields);
    else if (asked.do === "publish") {
      const saved = issues.edit(asked.id, fields);
      result = "error" in saved ? saved : issues.toApprove(asked.id);
    } else if (asked.do === "draft") result = issues.backToDraft(asked.id);
    else if (asked.do === "reject") result = issues.reject(asked.id);
    else result = { error: "save, publish, draft or reject" };
    changed();
    return "error" in result
      ? json(res, 400, result)
      : json(res, 200, { ok: true, state: result.state });
  }
  if (req.method === "POST" && url.pathname === "/action") {
    // A header a cross-site page cannot add without a preflight this server never grants,
    // on top of the gate: a form or an image cannot press a button here.
    if (
      req.headers["x-desolate-ui"] !== "1" ||
      !String(req.headers["content-type"] ?? "").startsWith("application/json")
    )
      return json(res, 403, { error: "actions come from the dashboard itself" });
    const request = (await body(req)) as { kind?: unknown; args?: unknown };
    // Every argument is checked once, by the action (shared/actions.ts, or push's own names),
    // and refused in its words: one not text, or past its bound, is never left out.
    const result = act(String(request.kind ?? ""), (request.args ?? {}) as Record<string, unknown>);
    changed();
    return "error" in result
      ? json(res, 400, result)
      : json(res, 202, { id: result.id, command: result.command });
  }
  return json(res, 404, { error: "no such thing" });
};

// ------------------------------------------------------------------ the host's side
/** The host daemon's way in (host/daemon.ts heldAsker): a socket in a directory only this
 *  user may open (start.sh), which the Mac reaches as this user, over ssh. No other user of
 *  this VM can connect: not a domain's proxies, the pusher or the reviewer. (It was HTTP on
 *  the dashboard's port, which every process here can open, with a token.) */
export const HOST_SOCKET = path.join(ROOT.run, "stated", "host.sock");
/** How long a held question waits before it is answered as things are: the host gives one
 *  70 s, then ends its stream. */
const HELD_MS = 50_000;
const ok = (result: unknown = null) => JSON.stringify({ ok: true, result });

/** The answer to one of the host's questions, as its JSON, in rootctl's envelope; null: not
 *  yet, held until something changes, or until it is `late` and answered as things are. */
const hostAnswer = (op: unknown, args: Record<string, unknown>, late: boolean): string | null => {
  if (op === "facts") {
    facts = args as HostFacts;
    // (One begun in a terminal: what the dashboard's last one failed on is no longer how it is.)
    for (const { domain, moving } of facts.moves?.domains ?? [])
      for (const a of moving ? actions : [])
        if (a.state === "failed" && MOVES[a.kind] && a.args.domain === domain) a.over = true;
    changed();
    return ok();
  }
  if (op === "monitor") {
    fromHost(args);
    return ok();
  }
  if (op === "nudge") {
    // The host paces its nudges (host/daemon.ts, nudge): looked at at once.
    changed();
    return ok();
  }
  if (op === "signin") {
    const digest = args.digest;
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
      return JSON.stringify({ ok: false, error: "a sign-in code's digest is 64 hex digits" });
    signinCodes.set(digest, Date.now() + SIGNIN.ttlMs);
    while (signinCodes.size > SIGNIN.most) signinCodes.delete(signinCodes.keys().next().value!);
    return ok();
  }
  if (op === "progress") {
    const report = args as { id?: string; lines?: string[]; done?: boolean; code?: number };
    const action = actions.find((a) => a.id === report.id);
    // (The host sends an end again when its answer was lost: an ended action takes no more.)
    if (action && action.state !== "done" && action.state !== "failed") {
      action.state = report.done ? (report.code === 0 ? "done" : "failed") : "running";
      if (report.done) action.code = report.code;
      said(action, (report.lines ?? []).map(String));
      if (report.done) requestEnded(action);
      changed();
    }
    return ok();
  }
  if (op === "state") {
    // The state, when it is not the one the host has (by its tag): for `desolate events`.
    // (Put in as the text it is kept as: it is up to 16 MiB, and was parsed to be sent.)
    if (!last) publish();
    if (args.since === stateTag() && !late) return null;
    return `{"ok":true,"result":{"tag":"${stateTag()}","state":${last || "{}"}}}`;
  }
  if (op === "requests") {
    // A daemon that has only just begun (a bootstrap, a crash) runs none of these: how they ended
    // was told to the one before it. (They were shown running for ever.)
    for (const action of args.first === true ? actions : []) {
      if (action.state !== "running" || action.kind === "offer.push") continue;
      action.state = "failed";
      said(action, ["the Mac's desolate was started again meanwhile: how this ended is not known"]);
      requestEnded(action);
      changed();
    }
    // Held until there is something to do: the host learns of a click at once.
    const items = queued();
    return items.length > 0 || late ? ok(items) : null;
  }
  return JSON.stringify({ ok: false, error: "the state service takes no such question" });
};

/** Each line from the host a question, `{n, op, args}`, each line back an answer, `{n, reply}`;
 *  a held one waits for the state to change (`stateWaiters`) or a request (`waiters`). A line
 *  past BODY_BYTES, or one that is not a question, ends the connection. */
const serveHost = () => {
  fs.rmSync(HOST_SOCKET, { force: true });
  createSocketServer((connection) => {
    const held = new Set<() => void>();
    const close = () => {
      for (const done of [...held]) done();
      connection.destroy();
    };
    connection.on("error", close);
    connection.on("close", close);
    connection.setEncoding("utf8");
    let text = "";
    connection.on("data", (chunk: string) => {
      text += chunk;
      for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
        let asked: { n?: unknown; op?: unknown; args?: unknown } = {};
        try {
          asked = Object(JSON.parse(text.slice(0, end)));
        } catch {
          /* not a question: below */
        }
        text = text.slice(end + 1);
        const n = asked.n;
        if (!Number.isSafeInteger(n)) return close();
        // The host back after a silence is a change: the page said it was not connected.
        if (Date.now() - hostSeen >= HOST_QUIET) changed();
        hostSeen = Date.now();
        const args = isRecord(asked.args) ? asked.args : {};
        const answer = (late: boolean) => {
          const reply = hostAnswer(asked.op, args, late);
          if (reply !== null) connection.write(`{"n":${n},"reply":${reply}}\n`);
          return reply !== null;
        };
        if (answer(false)) continue;
        const waiting = asked.op === "state" ? stateWaiters : waiters;
        const wake = () => void (answer(false) && done());
        const timer = setTimeout(() => (answer(true), done()), HELD_MS);
        const done = () => {
          clearTimeout(timer);
          waiting.delete(wake);
          held.delete(done);
        };
        waiting.add(wake);
        held.add(done);
      }
      // (In UTF-16 units: at least that many bytes.)
      if (text.length > BODY_BYTES) close();
    });
  }).listen(HOST_SOCKET, () => fs.chmodSync(HOST_SOCKET, 0o600));
};

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  offers.fetchesLogged();
  createServer((req, res) => {
    handle(req, res).catch((error: Error) => {
      if (!res.headersSent) json(res, 500, { error: error.message });
      else res.end();
    });
  }).listen(ROOT_UI.port, "127.0.0.1", () =>
    console.error(`stated: listening on 127.0.0.1:${ROOT_UI.port}`),
  );
  serveHost();
  // The actions of a process before this one are not remembered: nor is what they printed.
  fs.rmSync(LOGS, { recursive: true, force: true });
  // A workspace's request (rootd queues it here) is taken on its event (watchDomains), and
  // at each slow look besides, which also sweeps what was taken long ago.
  fs.mkdirSync(HOST_QUEUE, { recursive: true });
  // The slow look: every 10 s, for what raises no event (above, at watchDomains), and for an
  // event lost. It was every second, for ever, though the Mac's daemon always waits on the
  // state (ticket #258). What is counted in git (checkPushed) is looked at with it, and shown
  // when the count is done.
  // (One look, once the count is done: two, one before it, were two states in a second.)
  setInterval(() => void checkPushed().then(nudged), 10_000);
  void checkPushed().then(changed);
  changed();
}
