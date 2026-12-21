// The monitor page's data (root/ui/monitor.html). A workspace's daemon reads its /proc (procOf,
// busiest), the host takes what a workspace may show (shownInside), the root its proxy log
// (shownEntry). What each part may show, and why:
//   the proxy log  time, domain, workspace, host, port, verdict, and the names of the secrets a
//                  request carried; nothing else a line holds. Never its method, path or query
//                  (a URL can carry a token), nor a secret's value, which no proxy writes.
//   processes      the command, the value of every argument that looks like a credential masked
//                  (shownCommand): a token someone typed (`curl -H "Authorization: ..."`) is on
//                  its command line. Masked before it is sent, never hidden by the page: what
//                  the page holds is what a screen share shows. The environment is never read.
//   neither        an editor's address or anything with a token in it (shared/stats.ts).
// All of it was written in a workspace, which is not trusted: made printable and cut where the
// host or the root takes it, and set on the page as text.
import { printable } from "./text.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Repeat, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

/** A workspace's processes sent each round: its busiest, by CPU then memory, and how many
 *  more there are. A VM with a devcontainer and an editor runs about 150; the forty at the top
 *  are what Activity Monitor's first screen shows. */
export const PROCESSES_MOST = 40;
/** The most characters of a command the VM sends (each argument's whole, until this), and
 *  then the page shows, masked. Enough for a program, its flags and a URL. */
export const COMMAND_CHARS = 300;
/** Linux's clock ticks a second in /proc (USER_HZ), which is 100 on every architecture. */
const HZ = 100;

export type Proc = {
  pid: number;
  ticks: number;
  rssKiB: number;
  where: "vm" | "container";
  argv: string[];
};

/** A process of the VM as /proc says it: its stat, status, cmdline and cgroup files. CPU as
 *  ticks used so far; memory as its resident set; in a container (Docker's, which a
 *  devcontainer is) or in the VM itself, by its cgroup; its argv cut to COMMAND_CHARS. A kernel
 *  thread, with no command line, is its name in brackets, as ps shows it. null: not a stat. */
export const procOf = (
  stat: string,
  status: string,
  cmdline: string,
  cgroup: string,
): Proc | null => {
  // The name in parentheses may hold spaces and parentheses itself: the last ")" ends it.
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  const pid = Number(stat.slice(0, open));
  const fields = stat.slice(close + 2).split(" ");
  const ticks = Number(fields[11]) + Number(fields[12]);
  if (open < 1 || close < open || !Number.isSafeInteger(pid) || !Number.isSafeInteger(ticks))
    return null;
  const args = cmdline.split("\0");
  if (args.at(-1) === "") args.pop();
  const argv: string[] = [];
  let room = COMMAND_CHARS;
  for (const arg of args.length ? args : [`[${stat.slice(open + 1, close)}]`]) {
    if (room <= 0) break;
    argv.push(arg.slice(0, room));
    room -= arg.length + 1;
  }
  return {
    pid,
    ticks,
    rssKiB: Number(/^VmRSS:\s*(\d+) kB$/m.exec(status)?.[1] ?? 0),
    where: /docker|containerd|libpod/.test(cgroup) ? "container" : "vm",
    argv,
  };
};

declare namespace procOf {
  type Stat = "812 (node (x) y) S 1 812 812 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 11 0 900";
  /** a devcontainer's process (its cgroup is Docker's), with a name that holds ") ": its ticks
   *  are user and system time; a kernel thread is its name in brackets, in the VM; what is not
   *  a stat is no process */
  export type Parsed = Table<
    typeof procOf,
    [
      [
        args: [
          stat: Stat,
          status: "Name:\tnode\nVmRSS:\t   51200 kB\n",
          cmdline: "node\u0000server.js\u0000",
          cgroup: "0::/system.slice/docker-0123abcd.scope\n",
        ],
        expected: {
          pid: 812;
          ticks: 300;
          rssKiB: 51200;
          where: "container";
          argv: ["node", "server.js"];
        },
      ],
      [
        args: [
          stat: "9 (kworker/0:1) I 2 0 0 0 -1 69238880 0 0 0 0 7 3 0 0 20 0 1 0 5",
          status: "Name:\tkworker/0:1\n",
          cmdline: "",
          cgroup: "0::/\n",
        ],
        expected: { pid: 9; ticks: 10; rssKiB: 0; where: "vm"; argv: ["[kworker/0:1]"] },
      ],
      [args: [stat: "garbage", status: "", cmdline: "", cgroup: ""], expected: null],
    ]
  >;
}

/** The busiest of a VM's processes: CPU as a percentage of one core since the last round
 *  (`before`, each pid's ticks then, `seconds` ago; null for one that is new, or with no last
 *  round), most first, then memory; at most PROCESSES_MOST, and how many more there are. */
export const busiest = (procs: Proc[], before: Record<number, number>, seconds: number) => {
  const shown = procs.map(({ pid, ticks, rssKiB, where, argv }) => {
    const then = Object.hasOwn(before, pid) ? before[pid] : undefined;
    const cpu =
      then === undefined || seconds <= 0 || ticks < then
        ? null
        : Math.round(((ticks - then) / HZ / seconds) * 1000) / 10;
    return { pid, cpu, rssKiB, where, argv };
  });
  shown.sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0) || b.rssKiB - a.rssKiB);
  return {
    processes: shown.slice(0, PROCESSES_MOST),
    more: Math.max(0, shown.length - PROCESSES_MOST),
  };
};

declare namespace busiest {
  /** 150 ticks in 3 s is half a core; a process not seen last round has no CPU yet, and sorts
   *  by its memory after the busy one */
  export type Percent = Expect<
    Invoke<
      typeof busiest,
      [
        procs: [
          { pid: 1; ticks: 500; rssKiB: 10; where: "vm"; argv: ["make"] },
          { pid: 2; ticks: 9; rssKiB: 99; where: "vm"; argv: ["new"] },
        ],
        before: { 1: 350 },
        seconds: 3,
      ]
    >,
    "matches",
    { processes: [{ pid: 1; cpu: 50 }, { pid: 2; cpu: null }]; more: 0 }
  >;
}

const MASK = "•••";
/** A name that says its value is a credential: of a flag, an assignment, a header, a URL's
 *  query parameter. */
const SECRET_NAME =
  /pass(?:word|wd|phrase)?|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|auth|credential|cookie|session|signature|bearer/i;
/** A value that is a credential by its shape, whatever names it: the key prefixes of GitHub,
 *  GitLab, Slack, OpenAI and Anthropic, Stripe, AWS and Google, and a JWT. */
const SECRET_SHAPE =
  /(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|sk_(?:live|test)_|rk_live_|AKIA|ASIA|AIza|ya29\.|eyJ)[\w.+/=-]{8,}/g;
/** A run of 32 or more letters, digits and `_+=-` with two digits and two letters in it: a hex
 *  or base64 key named by nothing (desolate's own tokens are 48 hex digits). A commit's id or
 *  a container's is hidden with it. A slash ends a run, so that a path stays readable: a base64
 *  key with one in it, given unnamed, can show in pieces of under 32. */
const LONG_RUN = /[A-Za-z0-9_+=-]{32,}/g;

/** One argument, its credential masked: `<name>=<value>` and `<Header>: <value>` by the name;
 *  in any argument a URL's password and query values by their names, and values by their shape. */
const maskedArg = (arg: string): string =>
  arg
    .replace(/^(--?[\w.-]+|[A-Za-z_][\w.]*)=.*$/s, (whole, name: string) =>
      SECRET_NAME.test(name) ? `${name}=${MASK}` : whole,
    )
    .replace(/^([\w-]+)\s*:\s*\S.*$/s, (whole, name: string) =>
      SECRET_NAME.test(name) ? `${name}: ${MASK}` : whole,
    )
    .replace(/(\w+:\/\/[^\s/:@]*):[^\s/@]*@/g, `$1:${MASK}@`)
    .replace(/([?&;#][^=&\s#]*=)([^&\s#]*)/g, (whole, name: string) =>
      SECRET_NAME.test(name) ? `${name}${MASK}` : whole,
    )
    .replace(SECRET_SHAPE, MASK)
    .replace(LONG_RUN, (run) =>
      (run.match(/\d/g)?.length ?? 0) >= 2 && (run.match(/[A-Za-z]/g)?.length ?? 0) >= 2
        ? MASK
        : run,
    );

/** A command line as the page may show it: each argument masked (maskedArg), and the one after
 *  a flag that names a credential (`--password x`, `--token x`) masked whole, and curl's
 *  `-u user:password` past its colon; then printable (a control character is a visible `?`)
 *  and cut to COMMAND_CHARS, its cut marked. What is not a list of strings shows nothing. */
export const shownCommand = (argv: unknown): string => {
  if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string")) return "";
  const shown = (argv as string[]).map((arg, i) => {
    const flag = i > 0 ? (argv[i - 1] as string) : "";
    if (/^(-u|--user)$/.test(flag)) return arg.replace(/:.*$/s, `:${MASK}`);
    if (/^--?[\w-]+$/.test(flag) && SECRET_NAME.test(flag)) return MASK;
    return maskedArg(arg);
  });
  return printable(shown.join(" "), COMMAND_CHARS);
};

declare namespace shownCommand {
  /** each way a credential is typed on a command line, masked, and what is around it kept;
   *  the controls: a flag, a path, a URL and a short value that name nothing are shown whole */
  export type Masked = Table<
    typeof shownCommand,
    [
      [
        args: [argv: ["curl", "-H", "Authorization: Bearer abc123", "https://api.example/v1"]],
        expected: "curl -H Authorization: ••• https://api.example/v1",
      ],
      [
        args: [argv: ["psql", "--password=hunter2", "--host=db", "--port", "5432"]],
        expected: "psql --password=••• --host=db --port 5432",
      ],
      [
        args: [argv: ["gh", "--token", "plain", "-u", "me:hunter2", "--user", "you"]],
        expected: "gh --token ••• -u me:••• --user you",
      ],
      [
        args: [argv: ["env", "GITHUB_TOKEN=abc", "PATH=/usr/bin", "node", "/srv/app/main.js"]],
        expected: "env GITHUB_TOKEN=••• PATH=/usr/bin node /srv/app/main.js",
      ],
      [
        args: [
          argv: ["git", "clone", "https://me:hunter2@host.example/r.git?x=1&access_token=t0k"],
        ],
        expected: "git clone https://me:•••@host.example/r.git?x=1&access_token=•••",
      ],
      [
        args: [
          argv: [
            "agent",
            "ghp_abcdefghij0123456789",
            "sk-ant-api03-abcdefgh",
            "0123456789abcdef0123456789abcdef0123456789abcdef",
            "node_modules/typescript/lib/tsserver.js",
          ],
        ],
        expected: "agent ••• ••• ••• node_modules/typescript/lib/tsserver.js",
      ],
      [args: [argv: "rm -rf /"], expected: ""],
    ]
  >;
  /** text from a workspace arrives as text: markup as itself, a terminal's escape made a
   *  visible `?` */
  export type Hostile = Table<
    typeof shownCommand,
    [
      [
        args: [argv: ["<img src=x onerror=alert(1)>", "\u001b[2J\u001b]0;owned\u0007"]],
        expected: "<img src=x onerror=alert(1)> ?[2J?]0;owned?",
      ],
    ]
  >;
  /** a line of 10,000 is cut to 300, its cut marked */
  export type Long = Expect<
    Invoke<typeof shownCommand, [argv: [Repeat<"x", 10000>]]>,
    "matches",
    "^x{299}…$"
  >;
}

type Cut = { usedKiB: number; totalKiB: number } | null;
const usage = (value: unknown): Cut => {
  const { usedKiB, totalKiB } = (value ?? {}) as Record<string, unknown>;
  return [usedKiB, totalKiB].every((n) => Number.isFinite(n) && Number(n) >= 0)
    ? { usedKiB: Number(usedKiB), totalKiB: Number(totalKiB) }
    : null;
};

/** What the host takes of a workspace's own answer (workspace/wsd.ts, `processes`), which is
 *  not trusted: its memory and disk as numbers, and each of at most PROCESSES_MOST processes
 *  with its command masked and made printable (shownCommand). Any other field is left behind. */
export const shownInside = (reply: Record<string, unknown>) => ({
  memory: usage(reply.memory),
  disk: usage(reply.disk),
  processes: (Array.isArray(reply.processes) ? reply.processes : [])
    .slice(0, PROCESSES_MOST)
    .map((p: Record<string, unknown>) => ({
      pid: Number.isSafeInteger(p?.pid) ? Number(p.pid) : 0,
      cpu: Number.isFinite(p?.cpu) ? Number(p.cpu) : null,
      rssKiB: Number.isFinite(p?.rssKiB) ? Number(p.rssKiB) : 0,
      where: p?.where === "container" ? "container" : "vm",
      command: shownCommand(p?.argv),
    })),
  more: Number.isSafeInteger(reply.more) ? Number(reply.more) : 0,
});

declare namespace shownInside {
  /** a process's command arrives as printable text with its credential masked, and only the
   *  fields named: what the VM added (its environment) is not passed on */
  export type Hostile = Expect<
    Invoke<
      typeof shownInside,
      [
        reply: {
          ok: true;
          memory: { usedKiB: 1024; totalKiB: 4096 };
          disk: "lots";
          processes: [
            {
              pid: 7;
              cpu: 1.5;
              rssKiB: 10;
              where: "container";
              argv: ["<b>x</b>\u001b[31m", "--token=s3cret"];
              environ: "AWS_SECRET=s3cret";
            },
          ];
          more: 3;
        },
      ]
    >,
    "=",
    {
      memory: { usedKiB: 1024; totalKiB: 4096 };
      disk: null;
      processes: [
        { pid: 7; cpu: 1.5; rssKiB: 10; where: "container"; command: "<b>x</b>?[31m --token=•••" },
      ];
      more: 3;
    }
  >;
}

/** A line of a domain's proxy log (root/proxy/audit.ts) as the page may show it: the fields
 *  named in this file's head, each printable and cut, the port a number, the secrets a list of
 *  at most 16 names. */
export const shownEntry = (entry: Record<string, unknown>) => ({
  time: printable(entry.time, 40),
  domain: printable(entry.domain, 64),
  workspace: printable(entry.workspace, 64),
  host: printable(entry.host, 255),
  port: Number.isSafeInteger(entry.port) ? Number(entry.port) : null,
  verdict: printable(entry.verdict, 32),
  secrets: Array.isArray(entry.secrets)
    ? entry.secrets.slice(0, 16).map((name) => printable(name, 64))
    : [],
});

declare namespace shownEntry {
  /** a request that carried a secret: its name is shown, and nothing of its route, its query
   *  (a token in it), its method, its reason or a field the line should not have had */
  export type Fields = Expect<
    Invoke<
      typeof shownEntry,
      [
        entry: {
          time: "2026-12-21T10:00:00Z";
          domain: "acme";
          workspace: "w1";
          host: "api.github.com";
          port: 443;
          verdict: "substituted";
          secrets: ["GH_TOKEN"];
          method: "GET";
          route: "/user?access_token=ghp_s3cretvalue";
          reason: "x";
          value: "ghp_s3cretvalue";
        },
      ]
    >,
    "=",
    {
      time: "2026-12-21T10:00:00Z";
      domain: "acme";
      workspace: "w1";
      host: "api.github.com";
      port: 443;
      verdict: "substituted";
      secrets: ["GH_TOKEN"];
    }
  >;
  /** a host with markup and an escape arrives as printable text; a port or secrets not in
   *  their form are none */
  export type Hostile = Expect<
    Invoke<
      typeof shownEntry,
      [entry: { host: "<script>x</script>\u001b[2J"; port: "443"; secrets: "GH_TOKEN" }]
    >,
    "matches",
    { host: "<script>x</script>?[2J"; port: null; secrets: []; verdict: "" }
  >;
}
