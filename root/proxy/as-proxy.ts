#!/usr/local/bin/node --disable-warning=ExperimentalWarning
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
// data, may run one thing as them (root/start.sh's sudo rule): this file, by its path, whose
// verbs (`launch`) build the whole command and environment themselves, and only as the
// domain's own user with its own groups.
//
// The root's user cannot read a domain's values file, cannot run a program of its choosing
// as the domain's proxies' user, and gets no value out of what those proxies write. It can
// still do with a domain's secrets what that domain's workspaces can: it writes the handoff
// token and the policy and relays every workspace's traffic, so it can use a secret toward its
// hosts, or read an unconfined one back from a host that echoes it. Closing that would take
// the root's user out of the path between a workspace and its secrets proxy.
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

/** What root/start.sh's sudo rule lets the root's user run as a domain's proxies' user: this
 *  file, by its path alone, so any words but only after it. The kernel starts it by its first
 *  line (node, one fixed option, then this path), so no word of the caller's is node's option
 *  or the program node runs: each is a word for `launch`. All of it is root's: node, and
 *  root's copy of the release's root/ and shared/ (start.sh), which holds everything this file
 *  imports and everything its verbs run but mitmproxy, which is root's in the image. */
export const NODE = "/usr/local/bin/node";
export const LAUNCHER = path.join(PROXY_CODE, "root", "proxy", "as-proxy.ts");
export const MITMDUMP = "/opt/desolate/proxy-venv/bin/mitmdump";
/** The domain's CA and mitmproxy's own state: the domain's proxies' own. Made by mitmproxy,
 *  as that user, in the directory root made for it. */
export const confdir = (domain: string) => path.join(proxyOutDir(domain), "ca");
/** The `sudo` words that run this file's `verb` for `domain`, as its proxies' user. */
export const asProxy = (domain: string, verb: string, words: string[] = []) =>
  ["-n", "-u", proxyUserOf(domain), LAUNCHER, verb, domain].concat(words);

/** A verb of this file, as `launch` takes it, detached, its proxies' output in the root's log
 *  `log`, which kept.sh holds to its bound as it does every log on the root VM's disk. The
 *  pid is sudo's (kept.sh runs it in its own place), which waits for the command (this file,
 *  replaced by what it runs) and ends with it. */
export const spawnAsProxy = (
  domain: string,
  verb: "proxy" | "secrets",
  words: string[],
  log: string,
): ChildProcess => {
  const kept = path.join(import.meta.dirname, "..", "kept.sh");
  const child = spawn("bash", [kept, "log", log, "sudo", ...asProxy(domain, verb, words)], {
    detached: true,
    stdio: "ignore",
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
 *  to signal, and sudo ends with it. `orphans`: the domain's proxies whose sudo has gone. */
export const stopProxy = (domain: string, pid: number | "orphans") => {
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
 *    stop <domain> orphans                           end its proxies whose sudo has gone
 *    check <domain>                                  what this user reaches (`reaches`)
 *  The numbers' bounds are their settings' (audit.ts AUDIT_MIB, secrets.ts HELD_MIB), and the
 *  ports secrets.ts chooses from. */
export const launch = (argv: string[], user: string): Plan | { check: string } => {
  const [verb = "", domain = "", ...words] = argv;
  const fix = "desolate bootstrap (the root starts a domain's proxies through this file)";
  if (!Object.hasOwn(VERBS, verb) || words.length !== VERBS[verb])
    refuse(
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid | orphans> | check <domain>",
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
  if (verb === "stop" && words[0] === "orphans") {
    // A proxy whose sudo has gone has parent 1, and no record names it: each of the domain's
    // two programs, by its whole command from its first word, as `launch` starts it (mitmdump
    // by its venv's python, the kernel's reading of its first line). Signalled by this user
    // (-u, and pkill can signal nothing else): never another domain's.
    const esc = (text: string) => text.replace(/[.^$*+?()[\]{}|\\]/g, "\\$&");
    const proxy = `${esc(NODE)} --disable-warning=ExperimentalWarning ${esc(path.join(PROXY_CODE, "root", "proxy", "proxy.ts"))} ${esc(proxyOutDir(domain))}/[a-z0-9-]{1,60}\\.sock ${domain} `;
    const mitm = `(${esc(path.dirname(MITMDUMP))}/python[0-9.]* )?${esc(MITMDUMP)} --mode=regular `;
    const which = `^(${proxy}|${mitm})`;
    return {
      file: "/usr/bin/pkill",
      args: ["pkill", "-TERM", "-P", "1", "-u", user, "-f", which],
      env,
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
  /** stop orphans: pkill, as this user, of the domain's proxies whose parent is 1, each by its
   *  whole command (the domain's own sockets, the venv's mitmdump)
   *  @control */
  export type Orphans = Expect<
    Invoke<typeof launch, [argv: ["stop", "acme", "orphans"], user: Acme]>,
    "matches",
    {
      file: "/usr/bin/pkill";
      args: [
        "pkill",
        "-TERM",
        "-P",
        "1",
        "-u",
        "dsp-822b33ad87",
        "-f",
        "^(/usr/local/bin/node --disable-warning=ExperimentalWarning /opt/desolate/proxy-code/root/proxy/proxy\\.ts /var/lib/desolate-proxies/out/acme/[a-z0-9-]{1,60}\\.sock acme |(/opt/desolate/proxy-venv/bin/python[0-9.]* )?/opt/desolate/proxy-venv/bin/mitmdump --mode=regular )",
      ];
    }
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
      Invoke<typeof launch, [argv: ["stop", "acme", "orphans"], user: "dsp-89683d3644"]>,
      "this runs as the domain acme's proxies' user (dsp-822b33ad87), not as dsp-89683d3644"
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
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid | orphans> | check <domain>"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["stop", "acme", "orphans", "--all"], user: Acme]>,
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid | orphans> | check <domain>"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["--eval", "acme"], user: Acme]>,
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid | orphans> | check <domain>"
    >,
    Throws<
      Invoke<typeof launch, [argv: ["toString", "acme"], user: Acme]>,
      "usage: as-proxy.ts proxy <domain> <vm> <workspace> <audit MiB> | secrets <domain> <port> <audit MiB> <held MiB> | stop <domain> <pid | orphans> | check <domain>"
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

/** What `file` holds, or null: only a plain file of at most `most` bytes, with one name,
 *  opened without following a link or waiting on a FIFO. For what the domain's proxies read by
 *  name in the domain's directory, which the root's user owns: never another file this user
 *  may read, and never a read held open. secrets_addon.py's read_plain is the same (T1). */
export const readPlain = (file: string, most: number): string | null => {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > most) return null;
    return fs.readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
};
/** The most a domain's policy (or where its secrets proxy listens) is, read so. */
export const POLICY_BYTES = 1024 * 1024;
/** `file`'s JSON, read so; `fallback` when there is none to read. */
export const readPlainJson = <T>(file: string, fallback: T): T => {
  try {
    return JSON.parse(readPlain(file, POLICY_BYTES) ?? "") as T;
  } catch {
    return fallback;
  }
};

/** The token in `file`, or "" when there is none to use: only a token's shape. */
export const readLinkToken = (file: string): string => {
  const token = (readPlain(file, 128) ?? "").trim();
  return LINK_TOKEN.test(token) ? token : "";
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

/** Whether a process's groups (`have`: its supplementary groups and its own) are exactly its
 *  user's (`own`): what sudo gives it, unless asked to keep the caller's (`sudo -P`), which
 *  would hand a domain's proxies the root's user's groups. */
export const sameGroups = (have: number[], own: number[]) =>
  new Set(have).size === new Set(own).size && have.every((gid) => own.includes(gid));

declare namespace sameGroups {
  export type Groups = Table<
    typeof sameGroups,
    [
      /** its own groups, in any order and repeated: as sudo leaves them
       *  @control */
      [args: [have: [998, 997, 998], own: [997, 998]], expected: true],
      /** the caller's kept (`sudo -P`): one more, or another in place of its own */
      [args: [have: [998, 997, 501], own: [997, 998]], expected: false],
      [args: [have: [998, 501], own: [997, 998]], expected: false],
      [args: [have: [998], own: [997, 998]], expected: false],
    ]
  >;
}

/** The Defaults a stock Ubuntu 24.04 gives the root's user, with start.sh's own (secure_path
 *  aside, whatever it names: the rule names its file by its whole path). */
const DEFAULTS = ["env_reset", "mail_badpass", "use_pty", "!setenv"];

/** What `sudo -n -l` (`listing`, run as the root's user with LC_ALL=C) says it may do beyond
 *  start.sh's rule: any other command, as anyone; any Default but a stock one and the rule's;
 *  anything else it says. Each is said with sudo's own words, so a listing read wrongly is
 *  seen in one doctor run. sudo folds a long line when its output is not a terminal: a line
 *  indented deeper than its section's entries goes on with the one before. */
export const grantsBeyond = (listing: string): string[] => {
  const sections: [heading: string, lines: string[]][] = [];
  for (const line of listing.split("\n").filter((each) => each.trim())) {
    const indent = line.length - line.trimStart().length;
    const lines = sections.at(-1)?.[1];
    if (indent === 0 || !lines) sections.push([line.trim(), []]);
    else if (indent > 4 && lines.length > 0) lines[lines.length - 1] += ` ${line.trim()}`;
    else lines.push(line.trim());
  }
  const said = (text: string) => printable(text.replace(/\s+/g, " "), 300);
  const allowed = ["(ALL) !ALL", `(%desolate-proxies) NOPASSWD: ${LAUNCHER}`];
  const defaults: string[] = [];
  const beyond: string[] = [];
  let runs = 0;
  for (const [heading, lines] of sections)
    if (heading.startsWith("Matching Defaults entries for "))
      defaults.push(
        ...lines
          .join(" ")
          .split(/,\s*/)
          .map((entry) => entry.trim()),
      );
    else if (/^User \S+ may run the following commands on /.test(heading))
      for (const run of lines.map((line) => line.replace(/\s+/g, " "))) {
        runs++;
        if (!allowed.includes(run)) beyond.push(`sudo lets it run ${said(run)}`);
      }
    else beyond.push(`sudo says ${said([heading, ...lines].join(" "))}`);
  return [
    ...(runs === 0 ? ["sudo -n -l lists nothing it may run"] : []),
    ...beyond,
    ...defaults
      .filter((entry) => !DEFAULTS.includes(entry) && !entry.startsWith("secure_path="))
      .map((entry) => `sudo has the Default ${said(entry)}`),
    ...(defaults.includes("env_reset") ? [] : ["sudo does not reset its environment"]),
  ];
};

declare namespace grantsBeyond {
  /** what Ubuntu 24.04's sudo is expected to say for start.sh's rule, on one line each and
   *  folded at 80 columns (to be checked against the real output from a root VM) */
  type Head = "Matching Defaults entries for lima on dsl-t-root:\n";
  type Defaults =
    "    env_reset, mail_badpass, secure_path=/usr/local/sbin\\:/usr/local/bin\\:/usr/sbin\\:/usr/bin\\:/sbin\\:/bin\\:/snap/bin, use_pty, env_reset, !setenv\n";
  type Folded =
    "    env_reset, mail_badpass,\n    secure_path=/usr/local/sbin\\:/usr/local/bin\\:/usr/sbin\\:/usr/bin\\:/sbin\\:/bin\\:/snap/bin,\n    use_pty, env_reset, !setenv\n";
  type Runs = "\nUser lima may run the following commands on dsl-t-root:\n    (ALL) !ALL\n";
  type Rule = "    (%desolate-proxies) NOPASSWD: /opt/desolate/proxy-code/root/proxy/as-proxy.ts\n";
  type RuleFolded =
    "    (%desolate-proxies) NOPASSWD:\n        /opt/desolate/proxy-code/root/proxy/as-proxy.ts\n";
  type Listed = `${Head}${Defaults}${Runs}${Rule}`;
  /** the rule as start.sh writes it, on one line or folded: nothing beyond it
   *  @control */
  export type TheRule = Table<
    typeof grantsBeyond,
    [
      [args: [listing: Listed], expected: []],
      [args: [listing: `${Head}${Folded}${Runs}${RuleFolded}`], expected: []],
    ]
  >;
  /** another grant beside it (cloud-init's, back), the launcher behind node with a wildcard,
   *  or a heading doctor does not read: each said as sudo said it */
  export type Beyond = Table<
    typeof grantsBeyond,
    [
      [
        args: [listing: `${Listed}    (ALL) NOPASSWD: ALL\n`],
        expected: ["sudo lets it run (ALL) NOPASSWD: ALL"],
      ],
      [
        args: [
          listing: `${Head}${Defaults}${Runs}    (%desolate-proxies) NOPASSWD: /usr/local/bin/node\n        /opt/desolate/proxy-code/root/proxy/as-proxy.ts *\n`,
        ],
        expected: [
          "sudo lets it run (%desolate-proxies) NOPASSWD: /usr/local/bin/node /opt/desolate/proxy-code/root/proxy/as-proxy.ts *",
        ],
      ],
      [
        args: [
          listing: `${Listed}\nRunas and Command-specific defaults for lima:\n    Defaults!/bin/sh setenv\n`,
        ],
        expected: [
          "sudo says Runas and Command-specific defaults for lima: Defaults!/bin/sh setenv",
        ],
      ],
      [
        args: [listing: ""],
        expected: ["sudo -n -l lists nothing it may run", "sudo does not reset its environment"],
      ],
    ]
  >;
  /** a Default that is not stock nor the rule's: a root of its choosing, variables kept for
   *  the loader or OpenSSL or node, open descriptors, its own environment */
  export type NotStock = Table<
    typeof grantsBeyond,
    [
      [
        args: [listing: `${Head}    env_reset, runchroot=*, closefrom_override${Runs}${Rule}`],
        expected: ["sudo has the Default runchroot=*", "sudo has the Default closefrom_override"],
      ],
      [
        args: [
          listing: `${Head}    env_reset, env_keep+=LD_PRELOAD, env_keep+="node_options"${Runs}${Rule}`,
        ],
        expected: [
          "sudo has the Default env_keep+=LD_PRELOAD",
          'sudo has the Default env_keep+="node_options"',
        ],
      ],
      [
        args: [listing: `${Head}    !env_reset, setenv${Runs}${Rule}`],
        expected: [
          "sudo has the Default !env_reset",
          "sudo has the Default setenv",
          "sudo does not reset its environment",
        ],
      ],
    ]
  >;
}

/** Run as the domain's proxies' user, through sudo: the program `launch` says, in place of
 *  this one (so sudo's pid is still the proxy's parent), from /, with only its environment. */
const main = () => {
  const user = os.userInfo().username;
  const plan = launch(process.argv.slice(2), user);
  const own = spawnSync("/usr/bin/id", ["-G", user], { encoding: "utf8" }).stdout;
  if (
    !sameGroups([...process.getgroups!(), process.getegid!()], own.trim().split(/\s+/).map(Number))
  )
    refuse(
      `this runs with ${user}'s own groups only, not the caller's (sudo -P)`,
      "desolate bootstrap (the root starts a domain's proxies through this file)",
    );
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
