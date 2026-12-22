// The Linux half of the Lima backend's confinement (lima.ts, `Confinement`): QEMU with KVM,
// shares over virtiofs, every VM's QEMU and virtiofsd held from outside the VM by the helper
// (confine.py: Landlock and seccomp are system calls node does not make), each VM's Lima in a
// user and a mount namespace of its own, and a VM with no egress in a network namespace too.
// What each holds, and the control it was measured beside: docs/v3/decisions.md, "Linux".
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../shared/run.ts";
import { printable } from "../../shared/text.ts";
import { paths, RELEASE_DIR } from "../paths.ts";
import type { Check } from "./types.ts";
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { procSays } from "../../.harness/host-lima.ts";

/** A root-owned copy of util-linux's unshare, which Ubuntu's AppArmor profile lets make user
 *  namespaces: since 24.04 Ubuntu refuses them to every other unprivileged program (measured:
 *  `unshare --map-current-user` could not write its uid_map). */
export const NS_LAUNCHER = "/usr/local/libexec/desolate-ns";
export const HELPER = path.join(RELEASE_DIR, "host", "vm", "confine.py");
/** The one step a person runs as root, once: the launcher and its profile. The launcher is the
 *  person's group's alone to run (0750): through it a program of theirs may make user
 *  namespaces, and no other user's may. */
export const ADMIN_STEP = `sudo install -D -m 0750 -o root -g "$(id -gn)" /usr/bin/unshare ${NS_LAUNCHER} && printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile desolate-ns ${NS_LAUNCHER} flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/desolate-ns >/dev/null && sudo apparmor_parser -r /etc/apparmor.d/desolate-ns`;

/** What the helper is told of one VM's start (its confine.json, in the VM's Lima folder): the
 *  folder; each share by its location in Lima's lima.yaml, the path its virtiofsd may open
 *  (lima.ts, `sharesAt`) and its access; what the mount namespace hides (the person's home and
 *  desolate's, besides /run and /tmp: desolate's own daemon socket is there, and a pathname
 *  unix socket is not Landlock's to refuse) and what it puts back for Lima to read only (its
 *  keys, its image cache, the release desolate runs from, the folder of desolate's socket for
 *  the VM; a VM with egress, the host's resolver) or to write (`write`: its configuration's
 *  folder, where a start writes networks.yaml once, and the base's image cache, which its
 *  first start fills; every VM's own folder is written);
 *  where Lima is to find its home, the person's, and its cache (`env`); and for a VM with no
 *  egress its ssh port and its link, which cross into its network namespace (`net`). Every
 *  path as it really is: the namespace is made of real paths, and a link in one would lead
 *  nowhere. */
export const confineJson = (vm: {
  folder: string;
  limaHome: string;
  shares: { location: string; at: string; writable: boolean }[];
  net?: { ssh: number; link: number; socket?: string };
  hide: string[];
  cache: string;
  release: string;
  fills?: boolean;
}) =>
  JSON.stringify({
    vm: vm.folder,
    launcher: NS_LAUNCHER,
    shares: vm.shares.map((share) => ({
      location: share.location,
      path: share.at,
      writable: share.writable,
    })),
    hide: vm.hide,
    keep: [
      path.join(vm.limaHome, "_config", "user"),
      path.join(vm.limaHome, "_config", "user.pub"),
      ...(vm.fills ? [] : [vm.cache]),
      vm.release,
      ...(vm.net?.socket ? [path.dirname(vm.net.socket)] : []),
      ...(vm.net ? [] : ["/run/systemd/resolve"]),
    ],
    write: [path.join(vm.limaHome, "_config"), ...(vm.fills ? [vm.cache] : [])],
    env: { HOME: vm.hide[0], LIMA_HOME: vm.limaHome, XDG_CACHE_HOME: path.dirname(vm.cache) },
    net: vm.net ? { ssh: vm.net.ssh, link: vm.net.link, socket: vm.net.socket ?? null } : null,
  });

declare namespace confineJson {
  /** a workspace: no egress, so its ssh port and its link cross into its network namespace,
   *  the link to desolate's socket for it; the resolver is not put back */
  export type Workspace = Expect<
    Invoke<
      typeof confineJson,
      [
        vm: {
          folder: "/h/.desolate/lima/dsl-main-w1";
          limaHome: "/h/.desolate/lima";
          shares: [
            {
              location: "/h/.desolate/domains/acme/repos";
              at: "/h/.desolate/domains/acme/repos";
              writable: true;
            },
            {
              location: "/h/.desolate/mirrors/acme/web.git";
              at: "/h/.desolate/mirrors/acme/web.git";
              writable: false;
            },
          ];
          net: { ssh: 41022; link: 41023; socket: "/h/.desolate/run/dsl-main-w1/proxy.sock" };
          hide: ["/h", "/h/.desolate"];
          cache: "/h/.cache/lima";
          release: "/h/desolate/release";
        },
      ]
    >,
    "=",
    '{"vm":"/h/.desolate/lima/dsl-main-w1","launcher":"/usr/local/libexec/desolate-ns","shares":[{"location":"/h/.desolate/domains/acme/repos","path":"/h/.desolate/domains/acme/repos","writable":true},{"location":"/h/.desolate/mirrors/acme/web.git","path":"/h/.desolate/mirrors/acme/web.git","writable":false}],"hide":["/h","/h/.desolate"],"keep":["/h/.desolate/lima/_config/user","/h/.desolate/lima/_config/user.pub","/h/.cache/lima","/h/desolate/release","/h/.desolate/run/dsl-main-w1"],"write":["/h/.desolate/lima/_config"],"env":{"HOME":"/h","LIMA_HOME":"/h/.desolate/lima","XDG_CACHE_HOME":"/h/.cache"},"net":{"ssh":41022,"link":41023,"socket":"/h/.desolate/run/dsl-main-w1/proxy.sock"}}'
  >;
  /** the root: egress, so no network namespace, and the host's resolver kept for it; its
   *  share reached by Lima through a link, opened where it really is */
  export type Root = Expect<
    Invoke<
      typeof confineJson,
      [
        vm: {
          folder: "/h/.desolate/lima/dsl-main-root";
          limaHome: "/h/.desolate/lima";
          shares: [
            { location: "/l/.desolate/domains"; at: "/h/.desolate/domains"; writable: true },
          ];
          hide: ["/h"];
          cache: "/h/.cache/lima";
          release: "/h/desolate/release";
        },
      ]
    >,
    "=",
    '{"vm":"/h/.desolate/lima/dsl-main-root","launcher":"/usr/local/libexec/desolate-ns","shares":[{"location":"/l/.desolate/domains","path":"/h/.desolate/domains","writable":true}],"hide":["/h"],"keep":["/h/.desolate/lima/_config/user","/h/.desolate/lima/_config/user.pub","/h/.cache/lima","/h/desolate/release","/run/systemd/resolve"],"write":["/h/.desolate/lima/_config"],"env":{"HOME":"/h","LIMA_HOME":"/h/.desolate/lima","XDG_CACHE_HOME":"/h/.cache"},"net":null}'
  >;
}

/** Where a VM's confine.json is to say that its processes see their folders, each as it
 *  really is: the homes it hides (the person's first), the release, and Lima's image cache
 *  (Go's os.UserCacheDir, then lima, made if it is not there yet). */
export const hostPlaces = () => {
  const real = (p: string) => fs.realpathSync.native(p);
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "lima");
  fs.mkdirSync(cache, { recursive: true });
  return {
    hide: [...new Set([real(os.homedir()), real(paths.home)])],
    cache: real(cache),
    release: real(RELEASE_DIR),
  };
};

/** A VM's QEMU, from the pid Lima keeps (qemu.pid), or a virtiofsd from its wrapper's: the
 *  helper's wrapper, whose one child is the launcher of its jail, whose one child is QEMU (or
 *  virtiofsd). "" if it is not so. `proc`: where
 *  /proc is (a test's own, in runsConfined's). */
export const jailedPid = (pid: string, proc = "/proc"): string => {
  for (let hop = 0; hop < 2 && /^[1-9][0-9]*$/.test(pid); hop++) {
    const children = childrenOf(pid, proc);
    pid = children.length === 1 ? children[0]! : "";
  }
  return /^[1-9][0-9]*$/.test(pid) ? pid : "";
};
/** A process's children, those of each of its threads: a Go program's (Lima's host agent)
 *  start from whichever of its threads makes the call, and each thread lists only its own. */
const childrenOf = (pid: string, proc: string) =>
  fs
    .readdirSync(path.join(proc, pid, "task"))
    .flatMap((task) =>
      fs.readFileSync(path.join(proc, pid, "task", task, "children"), "utf8").split(" "),
    )
    .filter(Boolean);

/** Whether a running VM's QEMU and each of its virtiofsd run as the helper starts them: each in
 *  a jail whose mount and pid namespaces are not this process's, nor its network namespace (a
 *  virtiofsd's always; QEMU's with no egress), under no_new_privs (which Landlock sets) and a
 *  seccomp filter. QEMU is found from the pid Lima keeps (qemu.pid); each virtiofsd among the
 *  children of Lima's host agent (ha.pid), as QEMU is from its wrapper: the wrapper's one child
 *  a launcher, whose one child is virtiofsd; one for each share in confine.json (a share whose virtiofsd Lima ran as it is has none). null: the kernel
 *  could not be asked. A VM that Lima itself started has no such chain of processes. */
export const runsConfined = (dir: string, proc = "/proc"): boolean | null => {
  try {
    const said = JSON.parse(fs.readFileSync(path.join(dir, "confine.json"), "utf8")) as {
      shares: unknown[];
      net: unknown;
    };
    const ns = (of: string, kind: string) => fs.readlinkSync(path.join(proc, of, "ns", kind));
    const jailed = (pid: string, kinds: string[]) => {
      if (!pid || kinds.some((kind) => ns(pid, kind) === ns("self", kind))) return false;
      const status = fs.readFileSync(path.join(proc, pid, "status"), "utf8");
      return /^NoNewPrivs:\s*1$/m.test(status) && /^Seccomp:\s*2$/m.test(status);
    };
    const pidIn = (file: string) => fs.readFileSync(path.join(dir, file), "utf8").trim();
    const virtiofsds: string[] = [];
    for (const child of childrenOf(pidIn("ha.pid"), proc)) {
      const held = child === pidIn("qemu.pid") ? [] : childrenOf(child, proc);
      if (held.length === 1 && fs.readlinkSync(path.join(proc, held[0]!, "exe")) === NS_LAUNCHER)
        virtiofsds.push(jailedPid(child, proc));
    }
    return (
      jailed(
        jailedPid(pidIn("qemu.pid"), proc),
        said.net ? ["mnt", "pid", "net"] : ["mnt", "pid"],
      ) &&
      virtiofsds.length === said.shares.length &&
      virtiofsds.every((pid) => jailed(pid, ["mnt", "pid", "net"]))
    );
  } catch {
    return null;
  }
};

declare namespace runsConfined {
  /** as desolate starts a VM, every one is held; not so with a share's virtiofsd run by Lima as
   *  it is, or one in this host's network, or a share with none, or QEMU run as it is (each
   *  read from a /proc of the test's own) */
  export type Seen = Table<
    typeof procSays,
    [
      [args: [run: typeof runsConfined, tree: "as desolate starts it"], expected: true],
      [args: [run: typeof runsConfined, tree: "a virtiofsd as Lima starts it"], expected: false],
      [
        args: [run: typeof runsConfined, tree: "a virtiofsd in this host's network"],
        expected: false,
      ],
      [args: [run: typeof runsConfined, tree: "a share without its virtiofsd"], expected: false],
      [args: [run: typeof runsConfined, tree: "QEMU as Lima starts it"], expected: false],
    ]
  >;
}

/** What waits until every jail of a VM has ended (confine.py, `wait`): Lima's delete kills
 *  QEMU's; each virtiofsd's ends a moment after (measured: still there as destroy returned). */
export const endOf =
  (dir: string): (() => Promise<unknown>) =>
  () =>
    run("/usr/bin/python3", ["-I", HELPER, "wait", dir], { timeoutMs: 30_000 });

/** doctor's words for the Landlock ABI the helper found (0: none; null: it did not answer).
 *  ABI 6 (Linux 6.12) is needed: from it a ruleset also keeps a VM's QEMU and virtiofsd from
 *  signalling any process outside their jail and from reaching an abstract unix socket, which
 *  the root VM's, in this host's network namespace, could otherwise. */
export const landlockCheck = (abi: number | null): Check => ({
  name: "Landlock (holds each VM's QEMU and virtiofsd to what they need)",
  ok: abi !== null && abi >= 6,
  detail:
    abi === null
      ? `/usr/bin/python3 -I ${HELPER} check did not answer`
      : abi === 0
        ? "this kernel has no Landlock (ABI 6 or newer needed, Linux 6.12)"
        : abi < 6
          ? `ABI ${abi}: too old to keep a VM's QEMU from signalling this user's processes or reaching their abstract sockets (ABI 6 or newer needed, Linux 6.12)`
          : `ABI ${abi}: files, signals and abstract sockets`,
  fix: "a Linux kernel 6.12 or newer with Landlock on (Ubuntu 24.04: sudo apt-get install linux-generic-hwe-24.04, then reboot), and python3",
});

declare namespace landlockCheck {
  /** 6 and newer hold; Ubuntu 24.04's own 6.8 (ABI 4) and 5 are refused in words, as is a
   *  kernel without it and a helper that did not answer */
  export type Abi = Table<
    typeof landlockCheck,
    [
      [
        args: [abi: 8],
        condition: "matches",
        expected: { ok: true; detail: "ABI 8: files, signals and abstract sockets" },
      ],
      [
        args: [abi: 6],
        condition: "matches",
        expected: { ok: true; detail: "ABI 6: files, signals and abstract sockets" },
      ],
      [
        args: [abi: 5],
        condition: "matches",
        expected: {
          ok: false;
          detail: "ABI 5: too old to keep a VM's QEMU from signalling this user's processes or reaching their abstract sockets (ABI 6 or newer needed, Linux 6.12)";
        },
      ],
      [
        args: [abi: 4],
        condition: "matches",
        expected: {
          ok: false;
          detail: "ABI 4: too old to keep a VM's QEMU from signalling this user's processes or reaching their abstract sockets (ABI 6 or newer needed, Linux 6.12)";
        },
      ],
      [
        args: [abi: 0],
        condition: "matches",
        expected: {
          ok: false;
          detail: "this kernel has no Landlock (ABI 6 or newer needed, Linux 6.12)";
        },
      ],
      [args: [abi: null], condition: "matches", expected: { ok: false }],
    ]
  >;
}

/** doctor and bootstrap: what this confinement needs of the machine, each said with the
 *  command that gives it. */
export const linuxNeeds = async (): Promise<Check[]> => {
  const asked = await run("/usr/bin/python3", ["-I", HELPER, "check"], { timeoutMs: 30_000 });
  let said: {
    abi?: number;
    qemu?: string | null;
    virtiofsd?: string | null;
    "qemu-img"?: string | null;
  } = {};
  try {
    said = JSON.parse(asked.stdout);
  } catch {
    /* said below, as nothing found */
  }
  let kvm = true;
  try {
    fs.accessSync("/dev/kvm", fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    kvm = false;
  }
  const ns = await run(
    NS_LAUNCHER,
    ["--user", "--map-current-user", "--mount", "--pid", "--fork", "--net", "--", "/bin/true"],
    { timeoutMs: 30_000 },
  );
  const st = fs.statSync(NS_LAUNCHER, { throwIfNoEntry: false });
  const abi = said.abi ?? 0;
  const packages =
    os.arch() === "arm64" ? "qemu-system-arm qemu-efi-aarch64" : "qemu-system-x86 ovmf";
  return [
    {
      name: "KVM",
      ok: kvm,
      detail: kvm
        ? "/dev/kvm opens read-write"
        : "/dev/kvm is not there, or this user may not open it",
      fix: "sudo usermod -aG kvm $USER, then log in again",
    },
    {
      name: "QEMU and virtiofsd",
      ok: Boolean(said.qemu && said.virtiofsd && said["qemu-img"]),
      detail: `${said.qemu ?? "no qemu-system on PATH"}; ${said.virtiofsd ?? "no virtiofsd named in /usr/share/qemu/vhost-user"}${said["qemu-img"] ? "" : "; no /usr/bin/qemu-img"}`,
      fix: `sudo apt-get install --no-install-recommends ${packages} qemu-utils ipxe-qemu virtiofsd`,
    },
    landlockCheck(asked.code === 0 ? abi : null),
    launcherCheck(
      st ? { uid: st.uid, gid: st.gid, mode: st.mode & 0o7777 } : null,
      process.getgid!(),
      ns.code === 0 ? null : printable((ns.stderr || "nothing said").trim(), 200),
      st !== undefined && sameBytes(NS_LAUNCHER, "/usr/bin/unshare"),
    ),
  ];
};

const sameBytes = (a: string, b: string) => {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
};

/** doctor's words for the namespace launcher (`st`: its owner, group and mode; null: not
 *  there): root's, of this user's group (`gid`), which alone may run it (0750), able to make
 *  the namespaces a VM is held in (`refused`: what it said when it could not), and the same
 *  program as this system's unshare (`current`): a copy, which the system's updates of
 *  util-linux do not reach. */
export const launcherCheck = (
  st: { uid: number; gid: number; mode: number } | null,
  gid: number,
  refused: string | null,
  current = true,
): Check => {
  const right = st !== null && st.uid === 0 && st.gid === gid && st.mode === 0o750;
  return {
    name: "namespace launcher (each VM in namespaces of its own)",
    ok: right && refused === null && current,
    detail: !st
      ? `${NS_LAUNCHER} is not there`
      : !right
        ? `${NS_LAUNCHER} is uid ${st.uid}, gid ${st.gid}, mode ${st.mode.toString(8)}: it is to be root's, of this user's group (${gid}), mode 750, so that no other user's program may make user namespaces through it`
        : refused !== null
          ? `${NS_LAUNCHER} could not make them: ${refused}`
          : !current
            ? `${NS_LAUNCHER} is not this system's /usr/bin/unshare (updated since the copy was made): it is to be copied again`
            : `${NS_LAUNCHER} makes user, mount, pid and network namespaces, for this user's group alone`,
    fix: ADMIN_STEP,
  };
};

declare namespace launcherCheck {
  /** root's, this user's group's, 0750, working and the system's unshare: it holds; open to
   *  every user (0755), another group's, the user's own, not there, refused by the kernel, or
   *  older than the system's unshare: it does not */
  export type Installed = Table<
    typeof launcherCheck,
    [
      [
        args: [st: { uid: 0; gid: 1000; mode: 0o750 }, gid: 1000, refused: null],
        condition: "matches",
        expected: { ok: true },
      ],
      [
        args: [st: { uid: 0; gid: 1000; mode: 0o755 }, gid: 1000, refused: null],
        condition: "matches",
        expected: {
          ok: false;
          detail: "/usr/local/libexec/desolate-ns is uid 0, gid 1000, mode 755: it is to be root's, of this user's group (1000), mode 750, so that no other user's program may make user namespaces through it";
        },
      ],
      [
        args: [st: { uid: 0; gid: 0; mode: 0o750 }, gid: 1000, refused: null],
        condition: "matches",
        expected: { ok: false },
      ],
      [
        args: [st: { uid: 1000; gid: 1000; mode: 0o750 }, gid: 1000, refused: null],
        condition: "matches",
        expected: { ok: false },
      ],
      [
        args: [st: { uid: 0; gid: 1000; mode: 0o4750 }, gid: 1000, refused: null],
        condition: "matches",
        expected: { ok: false },
      ],
      [
        args: [st: null, gid: 1000, refused: "not there"],
        condition: "matches",
        expected: { ok: false; detail: "/usr/local/libexec/desolate-ns is not there" },
      ],
      [
        args: [
          st: { uid: 0; gid: 1000; mode: 0o750 },
          gid: 1000,
          refused: "unshare failed: Operation not permitted",
        ],
        condition: "matches",
        expected: {
          ok: false;
          detail: "/usr/local/libexec/desolate-ns could not make them: unshare failed: Operation not permitted";
        },
      ],
      [
        args: [st: { uid: 0; gid: 1000; mode: 0o750 }, gid: 1000, refused: null, current: false],
        condition: "matches",
        expected: {
          ok: false;
          detail: "/usr/local/libexec/desolate-ns is not this system's /usr/bin/unshare (updated since the copy was made): it is to be copied again";
        },
      ],
    ]
  >;
}
