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
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";

/** A root-owned copy of util-linux's unshare, which Ubuntu's AppArmor profile lets make user
 *  namespaces: since 24.04 Ubuntu refuses them to every other unprivileged program (measured:
 *  `unshare --map-current-user` could not write its uid_map). */
export const NS_LAUNCHER = "/usr/local/libexec/desolate-ns";
export const HELPER = path.join(RELEASE_DIR, "host", "vm", "confine.py");
/** The one step a person runs as root, once: the launcher and its profile. */
export const ADMIN_STEP = `sudo install -D -m 0755 -o root -g root /usr/bin/unshare ${NS_LAUNCHER} && printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile desolate-ns ${NS_LAUNCHER} flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee /etc/apparmor.d/desolate-ns >/dev/null && sudo apparmor_parser -r /etc/apparmor.d/desolate-ns`;

/** What the helper is told of one VM's start (its confine.json, in the VM's Lima folder): the
 *  folder; each share at the path its virtiofsd may open (lima.ts, `sharesAt`) and its access;
 *  what the mount namespace hides (the person's home and desolate's, besides /run and /tmp:
 *  desolate's own daemon socket is there, and a pathname unix socket is not Landlock's to
 *  refuse) and the folders it puts back for Lima (its keys, its image cache, the release
 *  desolate runs from; a VM with egress, the host's resolver); and for a VM with no egress
 *  its ssh port and its link, which cross into its network namespace (`net`). Every path as it
 *  really is: the namespace is made of real paths, and a link in one would lead nowhere. */
export const confineJson = (vm: {
  folder: string;
  limaHome: string;
  shares: { at: string; writable: boolean }[];
  egress: "open" | "none";
  sshPort: number;
  linkPort: number;
  socket?: string;
  hide: string[];
  cache: string;
  release: string;
}) =>
  JSON.stringify({
    vm: vm.folder,
    launcher: NS_LAUNCHER,
    shares: vm.shares.map((share) => ({ path: share.at, writable: share.writable })),
    hide: vm.hide,
    keep: [
      path.join(vm.limaHome, "_config"),
      vm.cache,
      vm.release,
      ...(vm.socket ? [path.dirname(vm.socket)] : []),
      ...(vm.egress === "open" ? ["/run/systemd/resolve"] : []),
    ],
    net:
      vm.egress === "none"
        ? { ssh: vm.sshPort, link: vm.linkPort, socket: vm.socket ?? null }
        : null,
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
            { at: "/h/.desolate/domains/acme/repos"; writable: true },
            { at: "/h/.desolate/mirrors/acme/web.git"; writable: false },
          ];
          egress: "none";
          sshPort: 41022;
          linkPort: 41023;
          socket: "/h/.desolate/run/dsl-main-w1/proxy.sock";
          hide: ["/h", "/h/.desolate"];
          cache: "/h/.cache/lima";
          release: "/h/desolate/release";
        },
      ]
    >,
    "=",
    '{"vm":"/h/.desolate/lima/dsl-main-w1","launcher":"/usr/local/libexec/desolate-ns","shares":[{"path":"/h/.desolate/domains/acme/repos","writable":true},{"path":"/h/.desolate/mirrors/acme/web.git","writable":false}],"hide":["/h","/h/.desolate"],"keep":["/h/.desolate/lima/_config","/h/.cache/lima","/h/desolate/release","/h/.desolate/run/dsl-main-w1"],"net":{"ssh":41022,"link":41023,"socket":"/h/.desolate/run/dsl-main-w1/proxy.sock"}}'
  >;
  /** the root: egress, so no network namespace, and the host's resolver kept for it */
  export type Root = Expect<
    Invoke<
      typeof confineJson,
      [
        vm: {
          folder: "/h/.desolate/lima/dsl-main-root";
          limaHome: "/h/.desolate/lima";
          shares: [{ at: "/h/.desolate/domains"; writable: true }];
          egress: "open";
          sshPort: 41024;
          linkPort: 41025;
          hide: ["/h"];
          cache: "/h/.cache/lima";
          release: "/h/desolate/release";
        },
      ]
    >,
    "=",
    '{"vm":"/h/.desolate/lima/dsl-main-root","launcher":"/usr/local/libexec/desolate-ns","shares":[{"path":"/h/.desolate/domains","writable":true}],"hide":["/h"],"keep":["/h/.desolate/lima/_config","/h/.cache/lima","/h/desolate/release","/run/systemd/resolve"],"net":null}'
  >;
}

/** Where a VM's confine.json is to say that its processes see their folders: the homes it
 *  hides, Lima's image cache and the release, as they really are. */
export const hostPlaces = () => {
  const real = (p: string) => fs.realpathSync.native(p);
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return {
    hide: [...new Set([real(os.homedir()), real(paths.home)])],
    cache: path.join(fs.existsSync(cache) ? real(cache) : cache, "lima"),
    release: real(RELEASE_DIR),
  };
};

/** Whether a running VM's QEMU (its qemu.pid) runs as the helper starts it: in a mount
 *  namespace not this process's, with no egress in a network namespace not this one's either,
 *  and with no_new_privs, which Landlock sets. null: the kernel could not be asked. A VM that
 *  Lima itself started shares this process's namespaces. */
export const runsConfined = (dir: string, egress: "open" | "none"): boolean | null => {
  try {
    const pid = fs.readFileSync(path.join(dir, "qemu.pid"), "utf8").trim();
    if (!/^[1-9][0-9]*$/.test(pid)) return false;
    const ns = (of: string, kind: string) => fs.readlinkSync(`/proc/${of}/ns/${kind}`);
    if (ns(pid, "mnt") === ns("self", "mnt")) return false;
    if (egress === "none" && ns(pid, "net") === ns("self", "net")) return false;
    return /^NoNewPrivs:\s*1$/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return null;
  }
};

/** What waits until every process of a VM has ended: each one naming a file in its folder
 *  (QEMU its pid file, each virtiofsd its socket). Lima's delete kills QEMU and the host
 *  agent; the virtiofsd end a moment after (measured: still there as destroy returned). */
export const endOf = (dir: string): (() => Promise<unknown>) => {
  const named = (pid: string) => {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(`${dir}/`);
    } catch {
      return false;
    }
  };
  return async () => {
    const pids = fs.readdirSync("/proc").filter((p) => /^[0-9]+$/.test(p) && named(p));
    return (
      pids.length && run("/usr/bin/python3", ["-I", HELPER, "wait", ...pids], { timeoutMs: 30_000 })
    );
  };
};

/** doctor and bootstrap: what this confinement needs of the machine, each said with the
 *  command that gives it. */
export const linuxNeeds = async (): Promise<Check[]> => {
  const asked = await run("/usr/bin/python3", ["-I", HELPER, "check"], { timeoutMs: 30_000 });
  let said: { abi?: number; qemu?: string | null; virtiofsd?: string | null } = {};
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
    ["--user", "--map-current-user", "--mount", "--net", "--", "/bin/true"],
    { timeoutMs: 30_000 },
  );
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
      ok: Boolean(said.qemu && said.virtiofsd),
      detail: `${said.qemu ?? "no qemu-system on PATH"}; ${said.virtiofsd ?? "no virtiofsd named in /usr/share/qemu/vhost-user"}`,
      fix: `sudo apt-get install --no-install-recommends ${packages} qemu-utils ipxe-qemu virtiofsd`,
    },
    {
      name: "Landlock (holds each VM's QEMU and virtiofsd to its own folder and shares)",
      ok: abi >= 3,
      detail:
        asked.code === 0
          ? `ABI ${abi} (3 or newer needed)`
          : `/usr/bin/python3 -I ${HELPER} check did not answer`,
      fix: "a Linux kernel with Landlock on, 6.2 or newer (Ubuntu 24.04's), and python3",
    },
    {
      name: "namespace launcher (each VM in namespaces of its own)",
      ok: ns.code === 0,
      detail:
        ns.code === 0
          ? `${NS_LAUNCHER} makes user, mount and network namespaces`
          : `${NS_LAUNCHER} could not make them: ${printable((ns.stderr || "not there").trim(), 200)}`,
      fix: ADMIN_STEP,
    },
  ];
};
