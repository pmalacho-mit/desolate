// Each domain's proxies run as a user of that domain's own (dsp-<hash>), not as the root's
// ordinary user, and not as one user for every domain.
//
// They are what parses everything a workspace sends: proxy.ts reads its CONNECTs and TLS
// ClientHellos, mitmproxy whole HTTP exchanges for a secret's hosts. A bug there should
// reach what that domain's proxies need and nothing else: the domain's policy, its secret
// values and its handoff token (read, through the domain's proxies' group, in
// proxy-domains/<domain>), and their own output (proxy-out/<domain>). Not another domain's
// secrets, and not another domain's secrets proxy (it takes a connection only with its own
// domain's token). Not the keyring's sockets (no proxies' user is in the root user's group),
// so not the read keys; not the shares (/desolate is closed to them: root/start.sh).
//
// The users and their directories are made by root (root/proxy-user.sh, which the host runs
// when a domain's proxies are first wanted). The root's user, which parses every domain's
// data, may run one thing as them (root/start.sh's sudo rule): node on this file, whose verbs
// (`launch`) build the whole command and environment themselves, and only as the domain's
// own user. So it starts and stops proxies, and cannot read what they read: a domain's
// secret values are its proxies' alone.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";
import { Refusal, refuse } from "../../shared/exit.ts";
import { isSlug } from "../../shared/names.ts";
import { printable } from "../../shared/text.ts";
import { ROOT } from "../layout.ts";
import { indexFile, storeFile } from "./secret-store.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Given,
  Invoke,
  Table,
  Throws,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { refusalOf } from "../../.harness/refusal.ts";
import type { emptyRoot, makeDirIn, readIn, textIn, writeIn } from "../../.harness/root-state.ts";

/** A domain's proxies' user: what root/proxy-user.sh makes for it. */
export const proxyUserOf = (domain: string) =>
  `dsp-${createHash("sha256").update(domain).digest("hex").slice(0, 10)}`;
declare namespace proxyUserOf {
  /** a user of each domain's own, named by a hash: never another domain's, and short enough
   *  for useradd */
  export type Users = Table<
    typeof proxyUserOf,
    [
      [args: [domain: "acme"], expected: "dsp-822b33ad87"],
      [args: [domain: "acme-2"], expected: "dsp-89683d3644"],
    ]
  >;
}

/** The domain's directory of what its proxies read: policy, secrets, token, the secrets
 *  proxy's port. The root's user writes it; the domain's proxies read it. */
export const proxyDomainDir = (domain: string) => `${ROOT.proxies}/domains/${domain}`;
/** Where the proxies' code is for them: a root-owned copy root/start.sh makes. /desolate,
 *  where the release is shared, is closed to them (on vz any user that reaches a share can
 *  write it; start.sh). Outside the root VM (tests on the host), the release itself. */
export const PROXY_CODE = process.env.DESOLATE_PROXY_CODE ?? "/opt/desolate/proxy-code";
/** What a domain's proxies write: theirs, readable by the root's user. */
export const proxyOutDir = (domain: string) => `${ROOT.proxies}/out/${domain}`;

/** A workspace's VM's name, which names its proxy's socket (`<vm>.sock`, in its domain's
 *  out/). names.ts makes them short and opaque (`dsl-<instance>-<10 hex>`): this is the
 *  shape of one as a file name, and nothing that could leave the directory. Checked by the
 *  root that starts a proxy (manage.ts) and by the proxy itself (proxy.ts). */
export const VM_NAME = /^[a-z0-9-]{1,60}$/;

/** What root/start.sh's sudo rule lets the root's user run as a domain's proxies' user, word
 *  for word: node, then this file, then a verb and its words. Nothing can come between node
 *  and the file, so nothing is read by node as an option. All of it is root's: node, and root's
 *  copy of the release's root/ and shared/ (start.sh), which holds everything this file imports
 *  and everything its verbs run but mitmproxy, which is root's in the image. */
export const NODE = "/usr/local/bin/node";
export const LAUNCHER = path.join(PROXY_CODE, "root", "proxy", "as-proxy.ts");
export const MITMDUMP = "/opt/desolate/proxy-venv/bin/mitmdump";
/** The domain's CA and mitmproxy's own state: the domain's proxies' own. Made by mitmproxy,
 *  as that user, in the directory root made for it. */
export const confdir = (domain: string) => path.join(proxyOutDir(domain), "ca");
/** The `sudo` words that run this file's `verb` for `domain`, as its proxies' user. */
export const asProxy = (domain: string, verb: string, words: string[] = []) =>
  ["-n", "-u", proxyUserOf(domain), NODE, LAUNCHER, verb, domain].concat(words);

/** A verb of this file, as `launch` takes it, its proxies' output to `log`, detached. The pid
 *  is sudo's, which waits for the command (this file, replaced by what it runs) and ends with
 *  it. */
export const spawnAsProxy = (
  domain: string,
  verb: "proxy" | "secrets",
  words: string[],
  log: number,
): ChildProcess => {
  const child = spawn("sudo", asProxy(domain, verb, words), {
    detached: true,
    stdio: ["ignore", log, log],
  });
  child.unref();
  return child;
};

/** Whether a proxy started by spawnAsProxy is still there: sudo runs as root, so asking
 *  it is refused (EPERM) while it lives. */
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Stop a proxy started by spawnAsProxy: the command (sudo's child) is the proxies' user's
 *  to signal, and sudo ends with it. */
export const stopProxy = (domain: string, pid: number) => {
  spawnSync("sudo", asProxy(domain, "stop", [String(pid)]), { stdio: "ignore", timeout: 10_000 });
};

/** `text` if it is a whole number from `low` to `high`, written plainly; else null. */
const whole = (text: string | undefined, low: number, high: number) =>
  /^[1-9][0-9]{0,6}$/.test(text ?? "") && +text! >= low && +text! <= high ? text! : null;

/** A program to run in place of this one: its path, its whole argv and its whole environment. */
type Plan = { file: string; args: string[]; env: Record<string, string> };
/** Each verb, and the words it takes after the domain. */
const VERBS: Record<string, number> = { proxy: 3, secrets: 3, stop: 1, check: 0 };

/** What this file runs for its words (`argv`) as `user`: the program, its whole argv and its
 *  whole environment, built here from nothing the caller passed but checked words; or, for
 *  `check`, the domain whose user's reach doctor asks for. Refused unless `user` is exactly
 *  the domain's proxies' user, and every word is what its verb takes:
 *    proxy <domain> <vm> <workspace> <audit MiB>     a workspace's proxy (proxy.ts)
 *    secrets <domain> <port> <audit MiB> <held MiB>  the domain's secrets proxy (mitmproxy)
 *    stop <domain> <pid>                             end the proxy sudo started as <pid>
 *    check <domain>                                  what this user reaches (`reaches`)
 *  The numbers' bounds are their settings' (audit.ts AUDIT_MIB, secrets.ts HELD_MIB), and the
 *  ports secrets.ts chooses from. */
export const launch = (argv: string[], user: string): Plan | { check: string } => {
  const [verb = "", domain = "", ...words] = argv;
  const fix = "desolate bootstrap (the root starts a domain's proxies through this file)";
  if (!Object.hasOwn(VERBS, verb) || words.length !== VERBS[verb])
    refuse(
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid> | check <domain>",
      fix,
    );
  if (!isSlug(domain)) refuse(`'${printable(domain, 60)}' is not a domain`, fix);
  if (user !== proxyUserOf(domain))
    refuse(
      `this runs as the domain ${domain}'s proxies' user (${proxyUserOf(domain)}), not as ${printable(user, 40)}`,
      fix,
    );
  const take = (word: string | undefined, what: string, ok: string | null | boolean) =>
    ok ? word! : refuse(`'${printable(word ?? "", 60)}' is not ${what}`, fix);
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  if (verb === "proxy") {
    const vm = take(words[0], "a VM's name", VM_NAME.test(words[0]!));
    const workspace = take(words[1], "a workspace's name", isSlug(words[1]));
    const audit = take(words[2], "an audit budget in MiB", whole(words[2], 4, 65536));
    return {
      file: NODE,
      args: [
        NODE,
        "--disable-warning=ExperimentalWarning",
        path.join(PROXY_CODE, "root", "proxy", "proxy.ts"),
        path.join(proxyOutDir(domain), `${vm}.sock`),
        domain,
        workspace,
      ],
      env: { ...env, DESOLATE_PROXY_AUDIT_MIB: audit },
    };
  }
  if (verb === "secrets") {
    const port = take(words[0], "a secrets proxy's port", whole(words[0], 22000, 22999));
    const audit = take(words[1], "an audit budget in MiB", whole(words[1], 4, 65536));
    const held = take(words[2], "a held size in MiB", whole(words[2], 1, 1024));
    return {
      file: MITMDUMP,
      args: [
        MITMDUMP,
        "--mode=regular",
        "--listen-host=127.0.0.1",
        `--listen-port=${port}`,
        `--set=confdir=${confdir(domain)}`,
        // Upstream certificates are checked against this VM's own trust store.
        "--set=ssl_verify_upstream_trusted_ca=/etc/ssl/certs/ca-certificates.crt",
        "--set=flow_detail=0",
        "--set=termlog_verbosity=warn",
        `--scripts=${path.join(PROXY_CODE, "root", "proxy", "secrets_addon.py")}`,
      ],
      env: {
        ...env,
        HOME: confdir(domain),
        DESOLATE_SECRETS: storeFile(domain),
        DESOLATE_POLICY: path.join(proxyDomainDir(domain), "policy.json"),
        DESOLATE_AUDIT: proxyOutDir(domain),
        DESOLATE_PROXY_AUDIT_MIB: audit,
        DESOLATE_SECRETS_HELD_MIB: held,
        DESOLATE_LINK_TOKEN: linkTokenFile(domain),
      },
    };
  }
  if (verb === "stop") {
    // pkill signals only what this user may: the domain's own proxies.
    const pid = take(words[0], "a process id", whole(words[0], 2, 4194304));
    return { file: "/usr/bin/pkill", args: ["pkill", "-TERM", "-P", pid], env };
  }
  return { check: domain };
};

declare namespace launch {
  type Acme = "dsp-822b33ad87";
  /** a workspace's proxy: node on root's copy of proxy.ts, with an environment of a fixed PATH
   *  and the audit budget, nothing of the caller's
   *  @control */
  export type Proxy = Expect<
    Invoke<typeof launch, [argv: ["proxy", "acme", "dsl-t-1", "w1", "128"], user: Acme]>,
    "matches",
    {
      file: "/usr/local/bin/node";
      env: { PATH: "/usr/local/bin:/usr/bin:/bin"; DESOLATE_PROXY_AUDIT_MIB: "128" };
    }
  >;
  /** the secrets proxy: mitmproxy, its bounds as given
   *  @control */
  export type Secrets = Expect<
    Invoke<typeof launch, [argv: ["secrets", "acme", "22000", "128", "256"], user: Acme]>,
    "matches",
    {
      file: "/opt/desolate/proxy-venv/bin/mitmdump";
      env: { DESOLATE_PROXY_AUDIT_MIB: "128"; DESOLATE_SECRETS_HELD_MIB: "256" };
    }
  >;
  /** stop: pkill of sudo's child, as this user */
  export type Stop = Expect<
    Invoke<typeof launch, [argv: ["stop", "acme", "4242"], user: Acme]>,
    "matches",
    { file: "/usr/bin/pkill"; args: ["pkill", "-TERM", "-P", "4242"] }
  >;
  /** check: the domain, for `reaches` */
  export type Check = Expect<
    Invoke<typeof launch, [argv: ["check", "acme"], user: Acme]>,
    "=",
    { check: "acme" }
  >;
  /** as another domain's proxies' user (or the root's own), nothing: one domain's user never
   *  starts what reads another's secrets */
  export type NotItsUser = [
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof launch,
          args: [argv: ["secrets", "acme", "22000", "128", "256"], user: "dsp-89683d3644"],
        ]
      >,
      "=",
      {
        message: "this runs as the domain acme's proxies' user (dsp-822b33ad87), not as dsp-89683d3644";
        fix: "desolate bootstrap (the root starts a domain's proxies through this file)";
        code: 1;
      }
    >,
    Throws<
      Invoke<typeof launch, [argv: ["check", "acme"], user: "lima"]>,
      "this runs as the domain acme's proxies' user (dsp-822b33ad87), not as lima"
    >,
  ];
  /** a domain or a VM's name that is a path, or a workspace's name that would end a header:
   *  refused before it is one */
  export type Paths = [
    Throws<
      Invoke<typeof launch, [argv: ["check", "../acme"], user: Acme]>,
      "'../acme' is not a domain"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["proxy", "acme", "../../domains/x", "w1", "128"], user: Acme]>,
      "'../../domains/x' is not a VM's name"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["proxy", "acme", "dsl-t-1", "w1\r\nX", "128"], user: Acme]>,
      "'w1??X' is not a workspace's name"
    >,
  ];
  /** a word more (a flag), or a verb it does not have: usage, nothing run */
  export type Shape = [
    Throws<
      Invoke<
        typeof launch,
        [argv: ["proxy", "acme", "dsl-t-1", "w1", "128", "--require=/tmp/x"], user: Acme]
      >,
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid> | check <domain>"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["--eval", "acme"], user: Acme]>,
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid> | check <domain>"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["toString", "acme"], user: Acme]>,
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid> | check <domain>"
    >,
  ];
  /** numbers out of their range, or not plainly written: a port not secrets.ts's, pid 1
   *  (pkill -P 1 is every orphan), a budget of none */
  export type Numbers = [
    Throws<
      Invoke<typeof launch, [argv: ["secrets", "acme", "8080", "128", "256"], user: Acme]>,
      "'8080' is not a secrets proxy's port"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["secrets", "acme", "22000", "128", "1025"], user: Acme]>,
      "'1025' is not a held size in MiB"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["stop", "acme", "1"], user: Acme]>,
      "'1' is not a process id"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["stop", "acme", "0x10"], user: Acme]>,
      "'0x10' is not a process id"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["proxy", "acme", "dsl-t-1", "w1", "0"], user: Acme]>,
      "'0' is not an audit budget in MiB"
    >,
  ];
}

/** What a domain's proxies' user reaches of what is not its domain's: the shares, the root's
 *  user's state, root's services' logs, and each other domain's directory, values and index;
 *  and its groups. Run as that user (`check`), for doctor (ops.ts). */
export const reaches = (domain: string) => {
  const { R_OK, X_OK } = fs.constants;
  const others = fs.readdirSync(`${ROOT.proxies}/domains`).filter((d) => isSlug(d) && d !== domain);
  const asked: [string, number][] = [
    ["/desolate/root", X_OK],
    [ROOT.state, X_OK],
    [`${ROOT.sys}/keyring.log`, R_OK],
    [`${ROOT.sys}/pusher.log`, R_OK],
    [`${ROOT.sys}/reviewer.log`, R_OK],
    ...others.flatMap((o): [string, number][] => [
      [proxyDomainDir(o), R_OK],
      [proxyDomainDir(o), X_OK],
      [storeFile(o), R_OK],
      [indexFile(o), R_OK],
    ]),
  ];
  const can = ([file, mode]: [string, number]) => {
    try {
      fs.accessSync(file, mode);
      return true;
    } catch {
      return false;
    }
  };
  return { groups: process.getgroups!(), reaches: [...new Set(asked.filter(can).map(([f]) => f))] };
};

/** Whether root has made this domain's proxies' user (root/proxy-user.sh). */
export const hasProxyUser = (domain: string) =>
  spawnSync("id", ["-u", proxyUserOf(domain)], { stdio: "ignore" }).status === 0;

/** The token a workspace's proxy shows its domain's secrets proxy: made once, in the
 *  domain's directory (its proxies' to read, nobody else's). */
export const linkTokenFile = (domain: string) => `${proxyDomainDir(domain)}/link-token`;
/** A token's shape: 32 random bytes in hex. secrets_addon.py's _read_token repeats it (T1:
 *  proxy-launcher.test.ts). */
export const LINK_TOKEN = /^[0-9a-f]{64}$/;

/** The token in `file`, or "" when there is none to use. Read by the domain's proxies in a
 *  directory the root's user owns: so only a plain file named there, never one a link or a
 *  second name leads to (another file this user may read, a FIFO that would hold the read),
 *  and only a token's shape of what it holds. */
export const readLinkToken = (file: string): string => {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return "";
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128) return "";
    const token = fs.readFileSync(fd, "utf8").trim();
    return LINK_TOKEN.test(token) ? token : "";
  } catch {
    return "";
  } finally {
    fs.closeSync(fd);
  }
};

export const ensureLinkToken = (domain: string) => {
  const file = linkTokenFile(domain);
  if (readLinkToken(file)) return;
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, randomBytes(32).toString("hex") + "\n", { mode: 0o640 });
  fs.renameSync(temp, file);
};

declare namespace ensureLinkToken {
  type Fresh = Invoke<typeof emptyRoot>;
  // The domain's directory, as root/proxy-user.sh makes it.
  type Dir = Invoke<typeof makeDirIn, [where: "proxies", name: "domains/acme"]>;
  /** a token is made once, 32 random bytes in hex (64 digits and a newline); one that is
   *  there is kept */
  export type Made = Given<
    [Fresh, Dir, Invoke<typeof ensureLinkToken, [domain: "acme"]>],
    Expect<
      Invoke<typeof textIn, [where: "proxies", name: "domains/acme/link-token"]>["length"],
      "=",
      65
    >
  >;
  export type Kept = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "domains/acme/link-token",
          text: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n",
        ]
      >,
      Invoke<typeof ensureLinkToken, [domain: "acme"]>,
    ],
    Expect<
      Invoke<typeof readIn, [where: "proxies", name: "domains/acme/link-token"]>,
      "=",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n"
    >
  >;
  /** one that is not a token (short, or guessable) is replaced */
  export type Replaced = Given<
    [
      Fresh,
      Invoke<typeof writeIn, [where: "proxies", name: "domains/acme/link-token", text: "secret"]>,
      Invoke<typeof ensureLinkToken, [domain: "acme"]>,
    ],
    [
      Expect<
        Invoke<typeof textIn, [where: "proxies", name: "domains/acme/link-token"]>["length"],
        "=",
        65
      >,
      Expect<
        Invoke<typeof textIn, [where: "proxies", name: "domains/acme/link-token"]>,
        "excludes",
        "secret"
      >,
    ]
  >;
}

/** The uid that owns the socket listening on 127.0.0.1:<port> in this VM, from the kernel's
 *  own table; null if none. A port is anyone's to take first: a secrets proxy is believed to
 *  be on its port only if its domain's proxies' user is what listens there (an audit on the
 *  M1 found the race: another domain's proxies binding the port before mitmproxy did). */
export const listenerUid = (port: number): number | null => {
  let table = "";
  try {
    table = fs.readFileSync("/proc/net/tcp", "utf8");
  } catch {
    return null;
  }
  return listenerIn(table, port);
};

/** The uid listening on 127.0.0.1:<port>, in the kernel's table (/proc/net/tcp's text). */
export const listenerIn = (table: string, port: number): number | null => {
  const want = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  for (const row of table.split("\n").slice(1)) {
    const cols = row.trim().split(/\s+/);
    if (cols[1] === want && cols[3] === "0A") return Number(cols[7]);
  }
  return null;
};

declare namespace listenerIn {
  // /proc/net/tcp: a heading, then a row a socket, its local address in hex (127.0.0.1 is
  // 0100007F), its state (0A: listening) and the uid that owns it.
  type Table =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:55F0 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 4242 1\n   1: 0100007F:55F1 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1002        0 4243 1\n   2: 00000000:55F2 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1003        0 4244 1\n";
  /** who listens on the secrets proxy's port, on loopback: the uid believed */
  export type Listening = Expect<Invoke<typeof listenerIn, [table: Table, port: 22000]>, "=", 1001>;
  /** a connection on the port (not a listener), a listener on every address rather than
   *  loopback, or nothing there: nobody */
  export type Nobody = [
    Expect<Invoke<typeof listenerIn, [table: Table, port: 22001]>, "=", null>,
    Expect<Invoke<typeof listenerIn, [table: Table, port: 22002]>, "=", null>,
    Expect<Invoke<typeof listenerIn, [table: Table, port: 22003]>, "=", null>,
  ];
}
/** The uid of a domain's proxies' user; null if root has not made it. */
export const proxyUid = (domain: string): number | null => {
  const found = spawnSync("id", ["-u", proxyUserOf(domain)], { encoding: "utf8" });
  return found.status === 0 ? Number(found.stdout.trim()) : null;
};

/** Run as the domain's proxies' user, through sudo: the program `launch` says, in place of
 *  this one (so sudo's pid is still the proxy's parent), from /, with only its environment. */
const main = () => {
  const plan = launch(process.argv.slice(2), os.userInfo().username);
  if ("check" in plan) return void process.stdout.write(JSON.stringify(reaches(plan.check)) + "\n");
  process.chdir("/");
  process.execve!(plan.file, plan.args, plan.env);
};

// Last, so that everything `launch` uses is defined when it runs.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname)
  try {
    main();
  } catch (error) {
    const fix = error instanceof Refusal ? `\n  fix: ${error.fix}` : "";
    process.stderr.write(`as-proxy.ts: ${(error as Error).message}${fix}\n`);
    process.exit(2);
  }
