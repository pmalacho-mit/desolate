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
/** The most characters of a command a VM sends and the host takes, its arguments whole until
 *  then (cutArgv): masked whole, before it is cut to be shown. */
export const ARGV_CHARS = 4096;
/** The most characters of a command shown: a program, its flags and a URL. */
export const COMMAND_CHARS = 300;
/** Linux's clock ticks a second in /proc (USER_HZ), which is 100 on every architecture. */
const HZ = 100;

export type Proc = {
  pid: number;
  ticks: number;
  rssKiB: number;
  where: "vm" | "container";
  argv: string[];
  cut: boolean;
};

/** Arguments as a VM sends them and the host takes them: whole, until ARGV_CHARS in all (each
 *  counts one more, for its separator); the one that crosses it cut there and those after it
 *  left out, which `cut` says. */
export const cutArgv = (args: string[]): { argv: string[]; cut: boolean } => {
  const argv: string[] = [];
  let room = ARGV_CHARS;
  for (const arg of args) {
    if (arg.length >= room) return { argv: [...argv, arg.slice(0, room)], cut: true };
    argv.push(arg);
    room -= arg.length + 1;
  }
  return { argv, cut: false };
};

declare namespace cutArgv {
  /** a command whole up to 4 KiB, a token after 4,000 characters of path kept whole (it is
   *  masked before it is cut to be shown); past it, the argument cut and said to be */
  export type Bound = [
    Expect<
      Invoke<
        typeof cutArgv,
        [args: ["tool", Repeat<"x", 4000>, "0123456789abcdef0123456789abcdef"]]
      >,
      "matches",
      { argv: ["tool", Repeat<"x", 4000>, "0123456789abcdef0123456789abcdef"]; cut: false }
    >,
    Expect<Invoke<typeof cutArgv, [args: ["tool", Repeat<"x", 5000>]]>, "matches", { cut: true }>,
  ];
}

/** A process of the VM as /proc says it: its stat, status, cmdline and cgroup files. CPU as
 *  ticks used so far; memory as its resident set; in a container (Docker's, which a
 *  devcontainer is) or in the VM itself, by its cgroup; its argv as cutArgv takes it. A kernel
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
  return {
    pid,
    ticks,
    rssKiB: Number(/^VmRSS:\s*(\d+) kB$/m.exec(status)?.[1] ?? 0),
    where: /docker|containerd|libpod/.test(cgroup) ? "container" : "vm",
    ...cutArgv(args.length ? args : [`[${stat.slice(open + 1, close)}]`]),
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
          cut: false;
        },
      ],
      [
        args: [
          stat: "9 (kworker/0:1) I 2 0 0 0 -1 69238880 0 0 0 0 7 3 0 0 20 0 1 0 5",
          status: "Name:\tkworker/0:1\n",
          cmdline: "",
          cgroup: "0::/\n",
        ],
        expected: {
          pid: 9;
          ticks: 10;
          rssKiB: 0;
          where: "vm";
          argv: ["[kworker/0:1]"];
          cut: false;
        },
      ],
      [args: [stat: "garbage", status: "", cmdline: "", cgroup: ""], expected: null],
    ]
  >;
}

/** The busiest of a VM's processes: CPU as a percentage of one core since the last round
 *  (`before`, each pid's ticks then, `seconds` ago; null for one that is new, or with no last
 *  round), most first, then memory; at most PROCESSES_MOST, and how many more there are. */
export const busiest = (procs: Proc[], before: Record<number, number>, seconds: number) => {
  const shown = procs.map(({ pid, ticks, rssKiB, where, argv, cut }) => {
    const then = Object.hasOwn(before, pid) ? before[pid] : undefined;
    const cpu =
      then === undefined || seconds <= 0 || ticks < then
        ? null
        : Math.round(((ticks - then) / HZ / seconds) * 1000) / 10;
    return { pid, cpu, rssKiB, where, argv, cut };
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
          { pid: 1; ticks: 500; rssKiB: 10; where: "vm"; argv: ["make"]; cut: false },
          { pid: 2; ticks: 9; rssKiB: 99; where: "vm"; argv: ["new"]; cut: false },
        ],
        before: { 1: 350 },
        seconds: 3,
      ]
    >,
    "matches",
    { processes: [{ pid: 1; cpu: 50 }, { pid: 2; cpu: null }]; more: 0 }
  >;
}

// MASKING IS BEST EFFORT. A command line is the workspace's own, and any user of its VM reads
// it; what is masked here is what a person typed or a program was given, so that the page (and
// a screen share of it) does not show it. It cannot find every form: a workspace holds secrets'
// names, not their values (the proxy puts the value in on the way out), so what a command line
// can hold is the person's own short-lived typing, and a form missed here shows that only.
// Two kinds of rule: a value's shape (a piece of 16 or more mixing letters and digits, a UUID),
// and a name that says what follows is a credential (a flag, `name=` and `"name":` masked to
// the argument's end, a header, a URL's password, the password flags of a short list of
// programs, in a shell's `-c` too). Not masked, among others: a short value named by nothing
// (`?code=`, sqlplus's `scott/tiger@db`, a program's own positional password not listed
// here), and an unnamed key split by `/` or `-` into pieces under 16. Every pattern is linear:
// nothing here can be made to take long by what a workspace writes.
const MASK = "•••";
/** In a name, the word that makes its value a credential. Only names of at most 64 are tried. */
const CREDENTIAL = /pass|pw|secret|token|tkn|key|auth|credential|cookie|session|sig/i;
const named = (name: string) => name.length <= 64 && CREDENTIAL.test(name);
/** Where an argument is cut into pieces: anything but letters, digits and `_+%~`. */
const SEPARATORS = /([^A-Za-z0-9_+%~]+)/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** An Authorization or Cookie header anywhere in an argument: its value is to the next quote. */
const HEADER = /(?:authorization|cookie)["']?\s*[:=]\s*["']?/gi;
/** Programs whose -p (or -P, -k, -a...) is a password: the flags whose next argument is one,
 *  and those whose own rest is (`-pX`). `login` stands for any `<tool> login` (docker, az). */
const PASSWORD_FLAGS: Record<string, { next?: string[]; attached?: string }> = {
  login: { next: ["-p", "-P"] },
  mongosh: { next: ["-p"] },
  mongo: { next: ["-p"] },
  sqlcmd: { next: ["-P"] },
  sshpass: { next: ["-p"], attached: "-p" },
  mysql: { attached: "-p" },
  mariadb: { attached: "-p" },
  mysqldump: { attached: "-p" },
  mysqladmin: { attached: "-p" },
  "7z": { attached: "-p" },
  zip: { next: ["-P"] },
  openssl: { next: ["-k", "-pass", "-passin", "-passout"] },
  "redis-cli": { next: ["-a"] },
};
/** Where a user is given with its password, what comes before the password: curl's and others'
 *  `-u user:pw`, lftp's `-u user,pw`, smbclient's `-U user%pw`. */
const USER_FLAGS: Record<string, string> = { "-u": ":", "--user": ":", "-U": "%" };

/** An argument's Authorization and Cookie headers, each value masked to the next quote. */
const maskedHeaders = (arg: string): string => {
  let text = "";
  let at = 0;
  for (const m of arg.matchAll(HEADER)) {
    if (m.index < at) continue;
    const from = m.index + m[0].length;
    let end = from;
    while (end < arg.length && arg[end] !== '"' && arg[end] !== "'") end++;
    text += arg.slice(at, from) + (end > from ? MASK : "");
    at = end;
  }
  return text + arg.slice(at);
};

/** One argument, masked: a header's value, a URL's password, the value after a credential's
 *  name (whole, to the argument's end or a query's next `&`), and any piece shaped like a key.
 *  `cut`: it was cut (cutArgv), so its last piece may be part of one: masked. */
const maskedArg = (arg: string, cut: boolean): string => {
  let text = maskedHeaders(arg.replace(UUID, MASK));
  // A URL's password: from the first colon after `://` to the last `@` before a space or a
  // quote, so that one holding `/` or `@` is masked whole.
  for (let from = text.indexOf("://"); from >= 0; from = text.indexOf("://", from)) {
    let end = from + 3;
    while (end < text.length && !/[\s"']/.test(text[end]!)) end++;
    const authority = text.slice(from + 3, end);
    const [colon, last] = [authority.indexOf(":"), authority.lastIndexOf("@")];
    if (colon >= 0 && last > colon)
      text = `${text.slice(0, from + 4 + colon)}${MASK}${text.slice(from + 3 + last)}`;
    from = end - (last > colon && colon >= 0 ? last - colon - 1 - MASK.length : 0);
  }
  const parts = text.split(SEPARATORS);
  for (let i = 0; i < parts.length; i += 2) {
    const piece = parts[i]!;
    if (i >= 2 && /^\W{0,3}[:=]\W{0,3}$/.test(parts[i - 1]!) && named(parts[i - 2]!) && piece) {
      parts[i] = MASK;
      for (; i + 2 < parts.length && !parts[i + 1]!.includes("&"); i += 2)
        parts[i + 1] = parts[i + 2] = "";
    } else if (
      (piece.length >= 16 && /\d/.test(piece) && /[A-Za-z]/.test(piece)) ||
      // `user=me:pw` (curl's --user=): the password after the colon.
      (parts[i - 1] === ":" &&
        /=/.test(parts[i - 3] ?? "") &&
        /^u(ser)?$/i.test(parts[i - 4] ?? ""))
    )
      parts[i] = MASK;
  }
  if (cut) parts[parts.length - 1] = MASK;
  return parts.join("");
};

/** Each argument as shownCommand shows it; `cut`: the last was cut. */
const shownArgs = (argv: string[], cut: boolean): string[] => {
  const programs = new Set<string>();
  const shown = argv.map((arg, i) => {
    const flag = argv[i - 1] ?? "";
    const base = arg.slice(arg.lastIndexOf("/") + 1);
    if (Object.hasOwn(PASSWORD_FLAGS, base)) programs.add(base);
    for (const program of programs) {
      const { next = [], attached } = PASSWORD_FLAGS[program]!;
      if (next.includes(flag)) return MASK;
      if (attached && arg.length > 2 && arg.startsWith(attached)) return `${attached}${MASK}`;
    }
    // A shell's command: its words, each by these rules (its headers first, which hold spaces).
    if (flag === "-c" && /\s/.test(arg))
      return shownArgs(maskedHeaders(arg).split(/\s+/), false).join(" ");
    if (Object.hasOwn(USER_FLAGS, flag)) {
      const at = arg.search(/[:,%]/);
      return at < 0 ? arg : `${arg.slice(0, at + 1)}${MASK}`;
    }
    if (/^-u[^:]+:/.test(arg)) return `${arg.slice(0, arg.indexOf(":") + 1)}${MASK}`;
    if (/^--from-literal=[^=]*=/.test(arg))
      return `${arg.slice(0, arg.indexOf("=", 15) + 1)}${MASK}`;
    // After a flag that names a credential (`--password x`, `--password= x`), or a word that
    // does, as a key is named (`aws configure set aws_secret_access_key V`): the next one, whole.
    if (
      (/^--?[\w.-]+=?$/.test(flag) || /^[A-Za-z]\w*_\w*$/.test(flag)) &&
      named(flag) &&
      !arg.startsWith("-")
    )
      return MASK;
    return maskedArg(arg, cut && i === argv.length - 1);
  });
  // htpasswd -b: its password is its last argument.
  if (argv.some((arg) => /(^|\/)htpasswd$/.test(arg)) && argv.includes("-b"))
    shown[shown.length - 1] = MASK;
  return shown;
};

/** A command line as the page may show it (this file's head says what is masked, and why): the
 *  arguments as cutArgv takes them (`cut`: the VM said it cut them), each as shownArgs shows
 *  it; then printable (a control character is a visible `?`) and cut to COMMAND_CHARS, its cut
 *  marked. What is not a list of strings shows nothing. */
export const shownCommand = (given: unknown, cut = false): string => {
  if (!Array.isArray(given) || !given.every((arg) => typeof arg === "string")) return "";
  const { argv, cut: cutHere } = cutArgv(given as string[]);
  const shown = shownArgs(argv, cut || cutHere);
  return printable(`${shown.join(" ")}${cut || cutHere ? " …" : ""}`, COMMAND_CHARS);
};

declare namespace shownCommand {
  /** each way a credential is typed on a command line that the masking knows, masked, and what
   *  is around it kept */
  export type Masked = Table<
    typeof shownCommand,
    [
      [
        args: [given: ["curl", "-H", "Authorization: Bearer abc123", "https://api.example/v1"]],
        expected: "curl -H Authorization: ••• https://api.example/v1",
      ],
      [
        args: [given: ["psql", "--password=hunter2", "--host=db", "--port", "5432"]],
        expected: "psql --password=••• --host=db --port 5432",
      ],
      [
        args: [given: ["gh", "--token", "plain", "-u", "me:hunter2", "--user", "you"]],
        expected: "gh --token ••• -u me:••• --user you",
      ],
      [
        args: [given: ["env", "GITHUB_TOKEN=abc", "PATH=/usr/bin", "node", "/srv/app/main.js"]],
        expected: "env GITHUB_TOKEN=••• PATH=/usr/bin node /srv/app/main.js",
      ],
      [
        args: [
          given: ["git", "clone", "https://me:hunter2@host.example/r.git?x=1&access_token=t0k"],
        ],
        expected: "git clone https://me:•••@host.example/r.git?x=1&access_token=•••",
      ],
      [
        args: [
          given: [
            "agent",
            "ghp_abcdefghij0123456789",
            "sk-ant-api03-Ab3dEf6hIj9kLm2nOp5q",
            "0123456789abcdef0123456789abcdef0123456789abcdef",
            "node_modules/typescript/lib/tsserver.js",
          ],
        ],
        expected: "agent ••• sk-ant-api03-••• ••• node_modules/typescript/lib/tsserver.js",
      ],
      [args: [given: ["curl", "--user=me:hunter2", "x"]], expected: "curl --user=me:••• x"],
      [args: [given: ["mysql", "-phunter2", "app"]], expected: "mysql -p••• app"],
      [args: [given: ["sshpass", "-p", "hunter2", "ssh", "h"]], expected: "sshpass -p ••• ssh h"],
      [args: [given: ["redis-cli", "-a", "hunter2", "ping"]], expected: "redis-cli -a ••• ping"],
      [
        args: [given: ["x", "--pw", "hunter2", "--db.password", "hunter2"]],
        expected: "x --pw ••• --db.password •••",
      ],
      [
        args: [
          given: ["docker", "run", "--env=GITHUB_TOKEN=shorttok", "-e", "GH_TOKEN=abc", "img"],
        ],
        expected: "docker run --env=GITHUB_TOKEN=••• -e GH_TOKEN=••• img",
      ],
      [
        args: [given: ["docker", "build", "--build-arg=NPM_TOKEN=shorttok", "."]],
        expected: "docker build --build-arg=NPM_TOKEN=••• .",
      ],
      [
        args: [given: ["curl", "--header=Authorization: Bearer shorttok", "x"]],
        expected: "curl --header=Authorization: ••• x",
      ],
      [
        args: [given: ["bash", "-c", "curl -H 'Authorization: Bearer shorttok' https://x"]],
        expected: "bash -c curl -H 'Authorization: •••' https://x",
      ],
      [
        args: [given: ["curl", "-d", '{"password":"hunter2"}', "x"]],
        expected: 'curl -d {"password":"••• x',
      ],
      [
        args: [
          given: ["git", "-c", "http.extraheader=AUTHORIZATION: basic dXNlcjpodW50ZXIy", "fetch"],
        ],
        expected: "git -c http.extraheader=AUTHORIZATION: ••• fetch",
      ],
      [
        args: [
          given: [
            "azcopy",
            "copy",
            "https://a.blob.core.windows.net/c?sv=2022-11-02&sig=AbCdEfGh%2BIjKlMnOpQr%2FStUvWxYz0123456789ab%3D",
          ],
        ],
        expected: "azcopy copy https://a.blob.core.windows.net/c?sv=2022-11-02&sig=•••",
      ],
      [
        args: [given: ["git", "clone", "https://me:hun/ter2@host/r"]],
        expected: "git clone https://me:•••@host/r",
      ],
      [
        args: [given: ["git", "clone", "https://me:p@ss@host/r"]],
        expected: "git clone https://me:•••@host/r",
      ],
      [
        args: [given: ["node", "-e", "fetch(u,{headers:{authorization:'Bearer shorttok'}})"]],
        expected: "node -e fetch(u,{headers:{authorization:'•••'}})",
      ],
      [
        args: [given: ["open", "http://h:3000/?tkn=abcdef"]],
        expected: "open http://h:3000/?tkn=•••",
      ],
      [
        args: [
          given: [
            "env",
            "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI7K7/MDENG/bPxRfiCYEXAMPLEKEY",
            "aws",
            "s3",
            "ls",
          ],
        ],
        expected: "env AWS_SECRET_ACCESS_KEY=••• aws s3 ls",
      ],
      [
        args: [given: ["docker", "login", "-u", "me", "-p", "hunter2", "ghcr.io"]],
        expected: "docker login -u me -p ••• ghcr.io",
      ],
      [
        args: [given: ["mongosh", "--host", "db", "-u", "admin", "-p", "hunter2"]],
        expected: "mongosh --host db -u admin -p •••",
      ],
      [
        args: [given: ["sqlcmd", "-S", "db", "-U", "sa", "-P", "Hunter2!x"]],
        expected: "sqlcmd -S db -U sa -P •••",
      ],
      [
        args: [given: ["az", "login", "-u", "app", "-p", "Hunter2xyz", "--tenant", "t"]],
        expected: "az login -u app -p ••• --tenant t",
      ],
      [args: [given: ["sshpass", "-phunter2", "ssh", "h"]], expected: "sshpass -p••• ssh h"],
      [
        args: [given: ["mysqladmin", "-uroot", "-phunter2", "status"]],
        expected: "mysqladmin -uroot -p••• status",
      ],
      [args: [given: ["zip", "-P", "hunter2", "a.zip", "f"]], expected: "zip -P ••• a.zip f"],
      [args: [given: ["7z", "a", "-phunter2", "a.7z", "f"]], expected: "7z a -p••• a.7z f"],
      [
        args: [given: ["openssl", "enc", "-k", "hunter2", "-pass", "pass:hunter2"]],
        expected: "openssl enc -k ••• -pass •••",
      ],
      [args: [given: ["htpasswd", "-b", "f", "me", "hunter2"]], expected: "htpasswd -b f me •••"],
      [args: [given: ["curl", "-ume:hunter2", "x"]], expected: "curl -ume:••• x"],
      [
        args: [given: ["lftp", "-u", "me,hunter2", "ftp.example"]],
        expected: "lftp -u me,••• ftp.example",
      ],
      [
        args: [given: ["smbclient", "//h/s", "-U", "me%hunter2"]],
        expected: "smbclient //h/s -U me%•••",
      ],
      [
        args: [
          given: ["kubectl", "create", "secret", "generic", "s", "--from-literal=api=hunter2"],
        ],
        expected: "kubectl create secret generic s --from-literal=api=•••",
      ],
      [
        args: [
          given: [
            "aws",
            "configure",
            "set",
            "aws_secret_access_key",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
          ],
        ],
        expected: "aws configure set aws_secret_access_key •••",
      ],
      [
        args: [given: ["sh", "-c", "PGPASSWORD=hunter2 mysql -uroot -phunter2 app"]],
        expected: "sh -c PGPASSWORD=••• mysql -uroot -p••• app",
      ],
      [
        args: [given: ["sh", "-c", "docker login -u me -p hunter2"]],
        expected: "sh -c docker login -u me -p •••",
      ],
      [
        args: [given: ["psql", "host=db user=me password=hunter 2 dbname=x"]],
        expected: "psql host=db user=me password=•••",
      ],
      [args: [given: ["x", "--password=", "hunter2"]], expected: "x --password= •••"],
    ]
  >;
  /** the controls: ordinary commands, a port, a path, a container's name, stay readable; what
   *  is not a list of strings shows nothing */
  export type Readable = Table<
    typeof shownCommand,
    [
      [
        args: [given: ["node", "server.js", "--port", "3000"]],
        expected: "node server.js --port 3000",
      ],
      [args: [given: ["npm", "run", "dev"]], expected: "npm run dev"],
      [
        args: [given: ["python", "-m", "http.server", "8080"]],
        expected: "python -m http.server 8080",
      ],
      [args: [given: ["/usr/bin/git", "status"]], expected: "/usr/bin/git status"],
      [
        args: [
          given: ["docker", "run", "--name", "dsl-main-95f4640a2a", "-p", "8080:80", "nginx:1.27"],
        ],
        expected: "docker run --name dsl-main-95f4640a2a -p 8080:80 nginx:1.27",
      ],
      [
        args: [given: ["git", "-c", "core.editor=vim", "commit"]],
        expected: "git -c core.editor=vim commit",
      ],
      [args: [given: ["ssh-keygen", "-t", "ed25519"]], expected: "ssh-keygen -t ed25519"],
      [args: [given: "rm -rf /"], expected: ""],
    ]
  >;
  /** a command the VM cut (cutArgv): its last piece may be part of a token, and is masked; the
   *  cut is said */
  export type Cut = Table<
    typeof shownCommand,
    [[args: [given: ["tool", "--opt", "0123abcd"], cut: true], expected: "tool --opt ••• …"]]
  >;
  /** text from a workspace arrives as text: markup as itself, a terminal's escape made a
   *  visible `?` */
  export type Hostile = Table<
    typeof shownCommand,
    [
      [
        args: [given: ["<img src=x onerror=alert(1)>", "\u001b[2J\u001b]0;owned\u0007"]],
        expected: "<img src=x onerror=alert(1)> ?[2J?]0;owned?",
      ],
    ]
  >;
  /** a command of 4,000 characters is taken whole, masked, and shown cut to 300, its cut
   *  marked (a longer one is cut where it is taken: Cut) */
  export type Long = Expect<
    Invoke<typeof shownCommand, [given: [Repeat<"x", 4000>]]>,
    "matches",
    "^x{299}…$"
  >;
}

/** A number a workspace said, if it is one from 0 to `most`: else none. Linux's own bounds
 *  (pid_max, 2^22), a CPU's share of 1,024 cores, 1 PiB. */
const within = (value: unknown, most: number): number | null =>
  typeof value === "number" && value >= 0 && value <= most ? value : null;
const usage = (value: unknown) => {
  const { usedKiB, totalKiB } = (value ?? {}) as Record<string, unknown>;
  const [used, total] = [within(usedKiB, 2 ** 40), within(totalKiB, 2 ** 40)];
  return used === null || total === null ? null : { usedKiB: used, totalKiB: total };
};

/** What the host takes of a workspace's own answer (workspace/wsd.ts, `processes`), which is
 *  not trusted: its memory and disk, and each of at most PROCESSES_MOST processes with its
 *  command masked and made printable (shownCommand), every number within its bound (within).
 *  Any other field is left behind. */
export const shownInside = (reply: Record<string, unknown>) => ({
  memory: usage(reply.memory),
  disk: usage(reply.disk),
  processes: (Array.isArray(reply.processes) ? reply.processes : [])
    .slice(0, PROCESSES_MOST)
    .map((p: Record<string, unknown>) => ({
      pid: within(p?.pid, 2 ** 22) ?? 0,
      cpu: within(p?.cpu, 100 * 1024),
      rssKiB: within(p?.rssKiB, 2 ** 40) ?? 0,
      where: p?.where === "container" ? "container" : "vm",
      command: shownCommand(p?.argv, p?.cut === true),
    })),
  more: within(reply.more, 2 ** 22) ?? 0,
});

declare namespace shownInside {
  /** a number past its bound, or below 0, is none (or 0); the control: one within it stays */
  export type Bounds = Expect<
    Invoke<
      typeof shownInside,
      [
        reply: {
          processes: [
            { pid: -1; cpu: 1e9; rssKiB: -5; argv: ["x"] },
            { pid: 7; cpu: 0.5; rssKiB: 9 },
          ];
          more: 1e12;
        },
      ]
    >,
    "matches",
    {
      processes: [{ pid: 0; cpu: null; rssKiB: 0 }, { pid: 7; cpu: 0.5; rssKiB: 9 }];
      more: 0;
    }
  >;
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
