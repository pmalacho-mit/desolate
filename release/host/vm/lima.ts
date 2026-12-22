// The Lima backend: `vz` (Apple's Virtualization framework) on macOS, `qemu` with KVM on Linux.
// One backend, which picks its `Confinement` by platform: how it enforces, OUTSIDE the VM, the
// two things the interface demands (P5), with the measurements behind each in
// docs/v3/decisions.md:
//
//                       macOS (vz)                          Linux (qemu)
//   read-only shares    virtiofs; the host refuses the      virtiofs; each share's virtiofsd
//                       write (measured on an M1). The      under Landlock and a metadata
//                       same profile lets it hand the VM    filter, its share opened without
//                       only its own shares (`profile`).    links and passed by descriptor.
//   a workspace's       Lima's host process under           the VM's whole Lima in a network
//   egress              sandbox-exec, allowed one loopback  namespace of its own; its ssh and
//                       port: the link.                     its link cross as sockets.
//
// desolate keeps its own Lima home under ~/.desolate, so it never touches a VM it did not
// make, and `doctor` fails while Lima's user-wide _config overrides, which could add a
// network, are there.
import { attachFiltered } from "./attach.ts";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { refuse } from "../../shared/exit.ts";
import { withLock } from "../../shared/lock.ts";
import { ended, run, started } from "../../shared/run.ts";
import type { RunResult } from "../../shared/run.ts";
import { readJson, writeJson } from "../../shared/json.ts";
import { rootVmName } from "../../shared/names.ts";
import { printable } from "../../shared/text.ts";
import { define, valueOf, whole } from "../../shared/settings.ts";
import { because } from "../failures.ts";
import { imageFingerprint } from "../image.ts";
import { INSTANCE, paths, RELEASE_DIR } from "../paths.ts";
import { runStreamed } from "./stream.ts";
import { socatAddress } from "./types.ts";
import { shareRefused } from "./shares.ts";
import {
  confineJson,
  endOf,
  hostPlaces,
  jailedPid,
  linuxNeeds,
  runsConfined,
  HELPER,
} from "./linux.ts";
import type { Backend, Check, ExecOptions, VmInfo, VmSpec, VmStatus } from "./types.ts";
import type {
  Call,
  Configure,
  Expect,
  Invoke,
  SkipIfNotFound,
  Table,
  Throws,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  alone,
  baseStarts,
  baseYaml,
  afterState,
  channelsAfter,
  checkThatFails,
  channelsConfigured,
  lineRan,
  cloneCall,
  confinement,
  sessionOf,
  sharesWaited,
  statusOf,
  stepsSaid,
} from "../../.harness/host-lima.ts";
import type { refusalOf } from "../../.harness/refusal.ts";

export const LIMA_HOME = path.join(paths.home, "lima");
/** The base VM's disk, which every desolate VM is cloned from: the smallest any of them has. */
export const BASE_DISK_GIB = 30;
const LIMACTL = process.env.DESOLATE_LIMACTL ?? "limactl";
const PREFIX = `dsl-${INSTANCE}-`;
const BASE = `${PREFIX}base`;
/** The image the base was provisioned from (host/image.ts), beside Lima's files for it:
 *  read without booting it. */
const STAMP = "desolate-image";
const baseStamp = () => {
  try {
    return (
      /^[0-9a-f]{16}$/.exec(
        fs.readFileSync(path.join(LIMA_HOME, BASE, STAMP), "utf8").trim(),
      )?.[0] ?? null
    );
  } catch {
    return null;
  }
};
/** How long Lima waits for a VM it started to be up (its ssh answering, its own checks passed).
 *  Lima must be given a number, and the right one is this Mac's: seconds on Apple's hypervisor,
 *  more on a Mac that is busy, or downloading Lima's image the first time. Thirty minutes by
 *  default, for every VM alike. */
export const BOOT_MINUTES = define({
  name: "vm.bootMinutes",
  env: "DESOLATE_VM_BOOT_MINUTES",
  side: "host",
  default: 30,
  parse: whole(1, 24 * 60),
  why: "How long Lima waits for a VM it started to come up before it gives up: more on a Mac where VMs boot slowly.",
});
/** `limactl start`'s own `--timeout`, and the time after which a limactl that did not keep
 *  to it is ended: one number, the setting, and the second derived from it. Lima's is the
 *  bound that is meant to end a start (it says what it was waiting for, and leaves the VM
 *  in a state it knows); ten minutes past it, limactl itself is taken to be stuck. Ten,
 *  because Lima's clock starts when the VM does, and before that a first start downloads
 *  Lima's Ubuntu image. */
const boot = () => {
  const minutes = valueOf(BOOT_MINUTES);
  return { flag: `${minutes}m`, timeoutMs: (minutes + 10) * 60_000 };
};
type Meta = { spec: VmSpec; sshPort: number; linkPort: number; linkToken: string } & KeyRecord;
/** How a VM's host processes are held, from outside the VM, to its shares and its network
 *  (P5): the Mac's or Linux's (linux.ts), chosen once by `limaBackend`. */
type Confinement = {
  /** Lima's vmType, and so its driver's pid file (`<vmType>.pid`). */
  vmType: "vz" | "qemu";
  /** The file `start` writes in the VM's folder after its check of the shares, just before
   *  it starts Lima; what it says; and the command that runs Lima's start (`start`) under it,
   *  which every process Lima starts for the VM keeps for its life. */
  file: string;
  written: (m: Meta) => string;
  under: (file: string, start: string[]) => string[];
  /** What the base VM starts under (`file`, written before each of its starts), on a host
   *  where it is held like every VM: Linux's, where virtiofsd's read-only is the host's to
   *  hold, and the base runs provision.sh as root, which fetches from the network. None on a
   *  Mac: Lima starts it as it is, and vz holds its release read-only. */
  base?: () => string;
  /** What the start says when a share changed after desolate's check. */
  swapSays: string;
  link: (m: Meta) => { guest: string; hostPort?: number; token?: string };
  /** The pid file of the process that holds a VM's ssh port on this host's 127.0.0.1, and
   *  where the pid it names leads to that process (Linux: QEMU, in its jail). */
  sshHolder: (egress?: string) => string;
  sshPid?: (pid: string, egress?: string) => string;
  lsof: string;
  /** doctor and bootstrap: what it needs of this machine. */
  needs: () => Promise<Check[]>;
  /** Whether a running VM's processes are under it (null: this host could not say), and
   *  doctor's words for each answer. */
  confined: (name: string) => Promise<boolean | null>;
  said: { ok: string; loose: string; undecided: string; undecidedFix: string; limaFix: string };
  /** What waits, after Lima's delete, until every process of the VM has ended. */
  endOf?: (dir: string) => () => Promise<unknown>;
};
/** Every share a real directory, reached through no symlink (shares.ts): else nothing starts. */
const sharesPlain = (shares: { host: string }[]) => {
  for (const share of shares) {
    const why = shareRefused(share.host, paths.home);
    if (why)
      throw new Error(
        `refused to share ${share.host} with a VM: ${why}. Something replaced a folder desolate shares; look at it before anything starts (desolate doctor)`,
      );
  }
};

const metaFile = (name: string) => path.join(LIMA_HOME, name, "desolate.json");
/** desolate's record of a VM, if it is this VM's: Lima copies a VM's folder to clone it, so
 *  for a moment (or for good, if desolate stopped then) a clone's folder holds its source's. */
const meta = (name: string) => {
  const m = readJson<Meta | null>(metaFile(name), null);
  return m?.spec?.name === name ? m : null;
};

/** A new link token for the VM's next run (`start`, before it boots): the daemon reads it at
 *  each connection and start.sh is given it on its session's input, so a token from an
 *  earlier run opens nothing. */
const newLinkToken = (name: string) => {
  const m = meta(name);
  if (m) writeJson(metaFile(name), { ...m, linkToken: randomBytes(16).toString("hex") });
};

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** Which of a VM's shares are not mounted yet, and which are mounted the wrong way, from
 *  the guest's /proc/mounts: each a virtiofs mount, read-only or read-write as the spec says
 *  (the guest's flag and the host's refusal agree; measured).
 *
 *  Why it exists: on vz, ssh answers before every virtiofs share is mounted, so the first
 *  command after `limactl start` can see a share's bare mount point: an empty directory
 *  owned by root (release/docs/incidents.md). And a VM that came up without a share, or
 *  with a read-only one writable, must not be used at all (P6). */
export const unmounted = (
  procMounts: string,
  shares: { guest: string; writable: boolean }[],
): { missing: string[]; wrong: string[] } => {
  // /proc/mounts escapes space, tab, newline and backslash as octal.
  const decode = (field: string) =>
    field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
  const mounted = new Map<string, { type: string; ro: boolean }>();
  for (const line of procMounts.split("\n")) {
    const [, where, type, options] = line.split(" ");
    // The last mount at a path is the one that is seen.
    if (where && type && options)
      mounted.set(decode(where), { type, ro: options.split(",").includes("ro") });
  }
  const missing: string[] = [];
  const wrong: string[] = [];
  for (const share of shares) {
    const found = mounted.get(share.guest);
    if (!found || found.type !== "virtiofs") missing.push(share.guest);
    else if (found.ro === share.writable)
      wrong.push(`${share.guest} is mounted ${found.ro ? "read-only" : "read-write"}`);
  }
  return { missing, wrong };
};

declare namespace unmounted {
  /** every share mounted, by its file system, the right way round: nothing to wait for */
  export type Ready = Expect<
    Invoke<
      typeof unmounted,
      [
        procMounts: "mount0 /desolate/release virtiofs ro,relatime 0 0\nmount1 /workspaces virtiofs rw,relatime 0 0\n",
        shares: [
          { guest: "/desolate/release"; writable: false },
          { guest: "/workspaces"; writable: true },
        ],
      ]
    >,
    "=",
    { missing: []; wrong: [] }
  >;
  /** a bare mount point (the root disk's, before virtiofs got there) is not the share yet */
  export type NotYet = Expect<
    Invoke<
      typeof unmounted,
      [procMounts: "/dev/vda1 / ext4 rw 0 0\n", shares: [{ guest: "/workspaces"; writable: true }]]
    >,
    "=",
    { missing: ["/workspaces"]; wrong: [] }
  >;
  /** a read-only share that came up writable is wrong, and so is the reverse; the last mount at
   *  a path is the one that counts */
  export type WrongWay = Expect<
    Invoke<
      typeof unmounted,
      [
        procMounts: "m /desolate/release virtiofs ro 0 0\nm /desolate/release virtiofs rw 0 0\nm /workspaces virtiofs ro 0 0\n",
        shares: [
          { guest: "/desolate/release"; writable: false },
          { guest: "/workspaces"; writable: true },
        ],
      ]
    >,
    "=",
    {
      missing: [];
      wrong: ["/desolate/release is mounted read-write", "/workspaces is mounted read-only"];
    }
  >;
  /** /proc/mounts writes a space in a path as \\040 */
  export type Escaped = Expect<
    Invoke<
      typeof unmounted,
      [
        procMounts: "m /git/acme/my\\040app virtiofs rw 0 0\n",
        shares: [{ guest: "/git/acme/my app"; writable: true }],
      ]
    >,
    "=",
    { missing: []; wrong: [] }
  >;
}

/** The one command that waits in a VM for its shares: until each of `guests` is mounted by
 *  `fsType` (either way round: unmounted says whether it is the right one), or for
 *  `seconds` by the VM's clock, whichever comes first; then it prints the mounts (`mounts`:
 *  /proc/mounts, but in a test). A look is bash's own `read`, no program started, a quarter
 *  second apart. A path is compared as /proc/mounts writes it. */
export const sharesWait = (
  guests: string[],
  fsType: string,
  seconds: number,
  mounts = "/proc/mounts",
): string[] => [
  "bash",
  "-c",
  'm=$1 limit=$2 type=$3; shift 3\nuntil [ "$SECONDS" -ge "$limit" ]; do\n  seen=1\n  for want in "$@"; do\n    seen=\n    while read -r _ at fs _; do [ "$at" = "$want" ] && [ "$fs" = "$type" ] && seen=1; done <"$m"\n    [ -n "$seen" ] || break\n  done\n  [ -n "$seen" ] && break\n  sleep 0.25\ndone\ncat "$m"',
  "_",
  mounts,
  String(seconds),
  fsType,
  ...guests.map((guest) =>
    guest.replace(/[\\ \t\n]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`),
  ),
];

declare namespace sharesWait {
  /** the command: its script, then the file, the bound, the file system and each share as
   *  /proc/mounts writes it (a space as \040, a backslash as \134) */
  export type Command = Expect<
    Invoke<
      typeof sharesWait,
      [guests: ["/workspaces", "/git/acme/my app", "/a\\b"], fsType: "virtiofs", seconds: 60]
    >,
    "=",
    [
      "bash",
      "-c",
      'm=$1 limit=$2 type=$3; shift 3\nuntil [ "$SECONDS" -ge "$limit" ]; do\n  seen=1\n  for want in "$@"; do\n    seen=\n    while read -r _ at fs _; do [ "$at" = "$want" ] && [ "$fs" = "$type" ] && seen=1; done <"$m"\n    [ -n "$seen" ] || break\n  done\n  [ -n "$seen" ] && break\n  sleep 0.25\ndone\ncat "$m"',
      "_",
      "/proc/mounts",
      "60",
      "virtiofs",
      "/workspaces",
      "/git/acme/my\\040app",
      "/a\\134b",
    ]
  >;
  /** run by bash here, on a file in place of /proc/mounts, with a bound of 2 s: it answers at
   *  once when every share is there; when the last one comes (written 300 ms on); at its
   *  bound when one never comes, or comes as another file system's. Each answer is the
   *  mounts as they were then */
  export type Waits = Table<
    typeof sharesWaited,
    [
      [
        args: [
          wait: typeof sharesWait,
          guests: ["/workspaces", "/git/acme/my app"],
          now: "m /workspaces virtiofs rw 0 0\nm /git/acme/my\\040app virtiofs rw 0 0\n",
          later: "",
        ],
        expected: {
          printed: "m /workspaces virtiofs rw 0 0\nm /git/acme/my\\040app virtiofs rw 0 0\n";
          answered: "at once";
        },
      ],
      [
        args: [
          wait: typeof sharesWait,
          guests: ["/workspaces", "/git/acme/my app"],
          now: "m /workspaces virtiofs rw 0 0\n",
          later: "m /git/acme/my\\040app virtiofs rw 0 0\n",
        ],
        expected: {
          printed: "m /workspaces virtiofs rw 0 0\nm /git/acme/my\\040app virtiofs rw 0 0\n";
          answered: "when mounted";
        },
      ],
      [
        args: [
          wait: typeof sharesWait,
          guests: ["/workspaces", "/git/acme/my app"],
          now: "m /workspaces virtiofs rw 0 0\n",
          later: "",
        ],
        expected: { printed: "m /workspaces virtiofs rw 0 0\n"; answered: "at its bound" },
      ],
      [
        args: [
          wait: typeof sharesWait,
          guests: ["/workspaces"],
          now: "m /workspaces ext4 rw 0 0\n",
          later: "",
        ],
        expected: { printed: "m /workspaces ext4 rw 0 0\n"; answered: "at its bound" },
      ],
      [
        args: [wait: typeof sharesWait, guests: [], now: "", later: ""],
        expected: { printed: ""; answered: "at once" },
      ],
    ]
  >;
}

/** A line provision.sh printed, for the person waiting on it: its steps (`==> packages`) are
 *  said, as what is being done now; anything else it prints is kept for a failure's text
 *  and not shown (apt's and npm's own lines differ from run to run). */
export const provisionStep = (line: string, log: (line: string) => void) => {
  const step = /^==> (.+)$/.exec(line);
  if (step) log(`  ${printable(step[1])}`);
};

declare namespace provisionStep {
  /** a step is said; the tools' own chatter is not */
  export type Steps = Expect<
    Invoke<
      typeof stepsSaid,
      [
        lines: [
          "==> packages",
          "Get:1 http://archive.ubuntu.com noble InRelease",
          "==> node 22.11.0",
        ],
      ]
    >,
    "=",
    ["  packages", "  node 22.11.0"]
  >;
  /** what a VM printed is text, not commands for the terminal */
  export type Safe = Expect<
    Invoke<typeof stepsSaid, [lines: ["==> docker\u001b[2J"]]>,
    "=",
    ["  docker?[2J"]
  >;
}

/** The host keys a Lima `ssh.known_hosts` accepts: each line's key (its type and base64),
 *  whatever hosts it names. Lima writes one line, `lima-<vm>,[127.0.0.1]:<port> <key>`, and
 *  reads back the first key (pkg/sshutil/hostkey.go, v2.3.0); ssh accepts any line that names
 *  the alias, with a comment after the key or not, so every such line counts here. */
const keysIn = (knownHosts: string): string[] =>
  knownHosts
    .split("\n")
    .map((line) => /^[^#@\s]\S*\s+(\S+)\s+(\S+)(?:\s.*)?$/.exec(line.trim()))
    .filter((found) => found !== null)
    .map((found) => `${found[1]} ${found[2]}`);

/** Which VMs accept an ssh host key that another VM in the same Lima home accepts too, each
 *  with those others, from each one's `ssh.known_hosts` (`known`, by VM). A clone starts with
 *  the key of what it was cloned from (Lima copies both the disk and this file) until its
 *  first start gives it one of its own. */
export const sharedHostKeys = (known: Record<string, string>): Record<string, string[]> => {
  const holders = new Map<string, Set<string>>();
  for (const [name, text] of Object.entries(known))
    for (const key of keysIn(text)) holders.set(key, (holders.get(key) ?? new Set()).add(name));
  const shared: Record<string, string[]> = {};
  for (const names of holders.values())
    if (names.size > 1)
      for (const name of names)
        shared[name] = [...new Set([...(shared[name] ?? []), ...names])]
          .filter((other) => other !== name)
          .sort();
  return shared;
};

declare namespace sharedHostKeys {
  /** every VM with a key of its own: none shared (the control for the rows below) */
  export type Own = Expect<
    Invoke<
      typeof sharedHostKeys,
      [
        known: {
          "dsl-main-root": "lima-dsl-main-root,[127.0.0.1]:52436 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y\n";
          "dsl-main-git": "lima-dsl-main-git,[127.0.0.1]:49704 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcKyDrVxoAU5CYkk5mX3v4SMXrJF+c0G8NwEQNAQwXl\n";
        },
      ]
    >,
    "=",
    {}
  >;
  /** a clone not yet given its own key has its source's, whatever its alias and port; the
   *  base, which is never given one, is named too */
  export type Cloned = Expect<
    Invoke<
      typeof sharedHostKeys,
      [
        known: {
          "dsl-main-base": "lima-dsl-main-base,[127.0.0.1]:51376 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H\n";
          "dsl-main-root": "lima-dsl-main-root,[127.0.0.1]:52436 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y\n";
          "dsl-main-1646e35410": "lima-dsl-main-1646e35410,[127.0.0.1]:50001 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H\n";
        },
      ]
    >,
    "=",
    { "dsl-main-base": ["dsl-main-1646e35410"]; "dsl-main-1646e35410": ["dsl-main-base"] }
  >;
  /** a second line counts, as ssh accepts it, and so does a line with a comment after its
   *  key; a comment line, a marker line and a file that holds no key accept nothing */
  export type EveryLine = Expect<
    Invoke<
      typeof sharedHostKeys,
      [
        known: {
          a: "lima-a,[127.0.0.1]:1 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y\nlima-a ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcKyDrVxoAU5CYkk5mX3v4SMXrJF+c0G8NwEQNAQwXl\n";
          b: "lima-b,[127.0.0.1]:2 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcKyDrVxoAU5CYkk5mX3v4SMXrJF+c0G8NwEQNAQwXl\n";
          e: "lima-e  ssh-ed25519   AAAAC3NzaC1lZDI1NTE5AAAAIDcKyDrVxoAU5CYkk5mX3v4SMXrJF+c0G8NwEQNAQwXl a comment\n";
          c: "# lima-c ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y\n@revoked * ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y\n";
          d: "";
        },
      ]
    >,
    "=",
    { a: ["b", "e"]; b: ["a", "e"]; e: ["a", "b"] }
  >;
}

/** The ed25519 key in what a VM printed of a host key file (`said`: its one line, the key and
 *  any comment), or null. What a VM prints is not trusted to be a key: a line with anything
 *  more in it is not one. */
export const hostKeyOf = (said: string): string | null =>
  /^(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48})(?: [ -~]*)?$/.exec(said.trim())?.[1] ??
  null;

declare namespace hostKeyOf {
  /** a key file's line, its comment left out (the control); then not a key: another type, a
   *  second line, a key cut short, nothing */
  export type Keys = Table<
    typeof hostKeyOf,
    [
      [
        args: [
          said: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y root@lima-dsl-main-root\n",
        ],
        expected: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y",
      ],
      [args: [said: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7"], expected: null],
      [
        args: [
          said: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y\n* ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcKyDrVxoAU5CYkk5mX3v4SMXrJF+c0G8NwEQNAQwXl",
        ],
        expected: null,
      ],
      [args: [said: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr"], expected: null],
      [args: [said: ""], expected: null],
    ]
  >;
}

/** desolate's own record of a VM's ssh host key, in its desolate.json: `hostKey`, the key it
 *  gave the VM, recorded once the VM was proved to hold it; `hostKeyNext` while a new one is
 *  being given, written before the VM puts it in place (`was`, the key it held; `next`), and
 *  kept beside `hostKey` until a later start proves the VM still holds `next`: a power loss
 *  can keep the Mac's record and lose the VM's renames, and so can a restore of the two from
 *  different moments. */
type KeyRecord = { hostKey?: string; hostKeyNext?: { was: string; next: string } };

/** What a start or bootstrap does next for a VM, from its record and the key it proved it
 *  holds to a new connection (`shown`, null when not asked): `own` (it has its own; nothing to
 *  do), `make` (give it one: it never was, or a change did not reach its disk), `finish` (the
 *  VM holds the new key: record it), `confirm` (a later start found the new key still there:
 *  the old one is forgotten), or `refuse` (it holds neither key desolate recorded for it, and
 *  is used no further). Neither key of a change is trusted unless desolate recorded it for
 *  this VM. */
export const hostKeyStep = (
  record: KeyRecord,
  shown: string | null,
): "own" | "make" | "finish" | "confirm" | "refuse" => {
  const change = record.hostKeyNext;
  if (!change) return record.hostKey ? "own" : "make";
  if (shown === change.next) return record.hostKey === change.next ? "confirm" : "finish";
  return shown === change.was ? "make" : "refuse";
};

declare namespace hostKeyStep {
  /** given its own (the control); never given one; a change cut short before the VM put the
   *  new key in place, or after; a VM showing neither key of its change; a later start that
   *  finds the new key, and one that finds the disk without it (the record ahead) */
  export type Steps = Table<
    typeof hostKeyStep,
    [
      [
        args: [
          record: {
            hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
          },
          shown: null,
        ],
        expected: "own",
      ],
      [args: [record: {}, shown: null], expected: "make"],
      [
        args: [
          record: {
            hostKeyNext: {
              was: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H";
              next: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            };
          },
          shown: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H",
        ],
        expected: "make",
      ],
      [
        args: [
          record: {
            hostKeyNext: {
              was: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H";
              next: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            };
          },
          shown: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y",
        ],
        expected: "finish",
      ],
      [
        args: [
          record: {
            hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcKyDrVxoAU5CYkk5mX3v4SMXrJF+c0G8NwEQNAQwXl";
            hostKeyNext: {
              was: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H";
              next: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            };
          },
          shown: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDcKyDrVxoAU5CYkk5mX3v4SMXrJF+c0G8NwEQNAQwXl",
        ],
        expected: "refuse",
      ],
      [
        args: [
          record: {
            hostKeyNext: {
              was: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H";
              next: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            };
          },
          shown: null,
        ],
        expected: "refuse",
      ],
      [
        args: [
          record: {
            hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            hostKeyNext: {
              was: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H";
              next: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            };
          },
          shown: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y",
        ],
        expected: "confirm",
      ],
      [
        args: [
          record: {
            hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            hostKeyNext: {
              was: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H";
              next: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFM8xLr+qw7yTqHEeSPf/tFGY2pYJGKsqfTxD3VcPq5y";
            };
          },
          shown: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIifSSU/i37Vd79NFJoy3q7e8izZ+5TT2hZGlUUBy55H",
        ],
        expected: "make",
      ],
    ]
  >;
}

/** Whether `lsof -Fpn` (of the listeners on one TCP port) says that process `pid` listens on
 *  127.0.0.1:`port`. A VM's ssh port on the Mac is its Lima host process's own listener
 *  (measured on the M1, Lima 2.3.0: `limactl`, the pid in the VM's ha.pid, on
 *  127.0.0.1:<its port>), and while that process holds it nothing else can bind that address
 *  and port; a listener on another address of the port (`*:port`) is not what a connection to
 *  127.0.0.1 reaches. */
export const ownListener = (lsof: string, pid: string, port: number): boolean => {
  let at = "";
  for (const line of lsof.split("\n")) {
    if (line.startsWith("p")) at = line.slice(1);
    else if (line === `n127.0.0.1:${port}` && /^[0-9]+$/.test(pid) && at === pid) return true;
  }
  return false;
};

declare namespace ownListener {
  /** the VM's own process on 127.0.0.1 at its port (the control); another process there; only
   *  on the wildcard address; at another port; nothing listening; no pid read */
  export type Listeners = Table<
    typeof ownListener,
    [
      [args: [lsof: "p14904\nf25\nn127.0.0.1:52436\n", pid: "14904", port: 52436], expected: true],
      [args: [lsof: "p777\nf3\nn127.0.0.1:52436\n", pid: "14904", port: 52436], expected: false],
      [args: [lsof: "p14904\nf25\nn*:52436\n", pid: "14904", port: 52436], expected: false],
      [
        args: [
          lsof: "p777\nf3\nn*:52436\np14904\nf25\nn127.0.0.1:52436\n",
          pid: "14904",
          port: 52436,
        ],
        expected: true,
      ],
      [args: [lsof: "p14904\nf25\nn127.0.0.1:52437\n", pid: "14904", port: 52436], expected: false],
      [args: [lsof: "", pid: "14904", port: 52436], expected: false],
      [args: [lsof: "p\nf25\nn127.0.0.1:52436\n", pid: "", port: 52436], expected: false],
    ]
  >;
}

/** Whether a pid file of Lima's names a process that is alive now, read as Lima's own
 *  `ReadPIDFile` reads it (pkg/store/instance.go, v2.3.0): a file that is not there, or
 *  holds no number, names nothing; a number whose process is gone names nothing (Lima
 *  then removes the file; this only reads). A process that exists but is another user's
 *  answers EPERM, and is alive: Lima says so too ("if we get a permissions error, it means
 *  the process is still running"). A file written before this boot of the Mac names
 *  nothing either, whatever its number: its process died with that boot, and the number may
 *  be anyone's now. Lima tells by a marker holding the boot's id (pkg/store/pidfile.go),
 *  which macOS gives only to `sysctl`; the file's own time, against when this boot began,
 *  says the same without a process. Found on the M1: 4 of 28 VM folders still
 *  held pid files from earlier boots, their numbers then dead. Ten seconds of slack, for
 *  the boot's time in whole seconds and a clock set right just after boot. Bounded: Lima
 *  writes the number and a newline, so a longer file is not one of its pid files. */
const pidAlive = (file: string): boolean => {
  let text: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const { mtimeMs, size } = fs.fstatSync(fd);
      if (size > 16 || mtimeMs < Date.now() - os.uptime() * 1000 - 10_000) return false;
      const buffer = Buffer.alloc(16);
      text = buffer.toString("latin1", 0, fs.readSync(fd, buffer, 0, buffer.length, 0)).trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  // Positive: kill(2) given 0 or -1 asks about a group, or every process. (Past what a pid can
  // be, node's kill refuses the number: not EPERM, so not alive.)
  if (!/^[1-9][0-9]{0,9}$/.test(text)) return false;
  try {
    process.kill(Number(text), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The longest path a unix socket may have here (sockaddr_un's sun_path, less its NUL). */
const SOCKET_PATH_MAX = process.platform === "darwin" ? 103 : 107;

/** Whether something accepts a connection on the unix socket at `socket`: connected, then
 *  closed at once, nothing sent. A refusal (a socket file left by a listener that is gone),
 *  no file, any other error, or no answer within a second is no. A second, against Lima's
 *  3 s for a whole Info round trip: the kernel completes a connect to a local listener with
 *  room in its backlog at once (to a running host agent's socket on the M1:
 *  0.05 ms in the middle of 20, 4 ms the slowest). The verdict waits a turn of the loop after
 *  the timer, so a connect that completed while this process was busy is counted first. A
 *  path longer than a socket's may be is no: nothing could have bound it (Lima binds the real
 *  one, and doctor's "socket paths fit" keeps every path under a home within the limit), and
 *  libuv cuts such a path short rather than refuse it (on the M1: a connect to a 108-byte
 *  path reached the socket named by its first 104). */
const accepts = (socket: string): Promise<boolean> =>
  new Promise((resolve) => {
    if (Buffer.byteLength(socket) > SOCKET_PATH_MAX) return resolve(false);
    const connection = net.connect(socket);
    const answer = (yes: boolean) => {
      clearTimeout(timer);
      connection.destroy();
      resolve(yes);
    };
    const timer = setTimeout(() => setImmediate(() => answer(false)), 1000);
    connection.once("connect", () => answer(true));
    connection.once("error", () => answer(false));
  });

/** A VM's state from the files Lima keeps in its folder (`dir`), with no process started:
 *  `missing` with no lima.yaml; `running` when the host agent's pid file (ha.pid) and the
 *  driver's (`<vmType>.pid`: vz.pid, qemu.pid) both name a live process and the host agent's
 *  socket (ha.sock) accepts a connection; `stopped` otherwise. The rule is Lima's own
 *  (pkg/store/instance.go, v2.3.0), which `limactl list` applies to both drivers (neither has
 *  an `InspectStatus` of its own): `Inspect` asks the host agent's socket for Info whenever
 *  ha.pid names a live process, and calls it Broken if that fails;
 *  `inspectStatusWithPIDFiles` then says Running for both pids alive, Stopped for neither,
 *  Broken for one alone. Broken is "stopped" here. Not `limactl list` itself: asked once a VM
 *  folder each pass of the daemon's loop, that is about 20 a second with 28 folders, each 50 ms
 *  of CPU and 87 MB at its peak (measured on the M1).
 *
 *  The socket is asked because pids alone can lie for as long as another process lives: under
 *  vz the driver runs in the host agent, so ha.pid and vz.pid hold one number (the root VM's,
 *  14904, in both on the M1), and a host agent killed without cleaning up leaves both files
 *  naming whatever later takes that number, while its socket file refuses (one such stopped
 *  VM's, on the M1). Callers start a VM that is not running, and would never start that one.
 *  Only a VM whose pids are alive is asked: a stopped one costs a few file reads.
 *
 *  A start in progress reads stopped until the VM runs: the host agent writes ha.pid, then
 *  binds ha.sock, then runs the driver, which writes its pid file once the VM runs
 *  (cmd/limactl/hostagent.go, pkg/driver/vz/vm_darwin.go). A stop reads running while the
 *  guest shuts down, as Lima's Running did, then stopped: the driver's pid file goes when the
 *  VM has stopped, then the socket, then ha.pid. Like Lima's Running, `running` means the VM's
 *  process is up, not that its ssh answers: `start` waits for that itself. */
export const vmStatus = async (dir: string, driver: "vz" | "qemu"): Promise<VmStatus> => {
  if (!fs.existsSync(path.join(dir, "lima.yaml"))) return "missing";
  return processesUp(dir, driver) && (await accepts(path.join(dir, "ha.sock")))
    ? "running"
    : "stopped";
};
/** `vmStatus`'s first half, for a caller that cannot wait for the socket: the host agent's
 *  and the driver's pid files both name a live process. */
const processesUp = (dir: string, driver: "vz" | "qemu") =>
  pidAlive(path.join(dir, "ha.pid")) && pidAlive(path.join(dir, `${driver}.pid`));

declare namespace vmStatus {
  type Vz = Invoke<typeof limaBackend, [platform: "darwin"]>;

  /** What `info` says of a VM folder, from Lima's files and its host agent's socket alone.
   *  `<self>` is this test's own process, alive; `<gone>` a child that has exited;
   *  `<listening>` a socket this test accepts on. Every row fails if limactl was started to
   *  answer it. */
  export type FromLimasFiles = Table<
    typeof statusOf,
    [
      /** both processes alive: running */
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "<self>\n";
            "vz.pid": "<self>\n";
            "ha.sock": "<listening>";
          },
        ],
        expected: "running",
      ],
      /** made, and never started: stopped */
      [args: [backend: Vz, files: { "lima.yaml": "" }], expected: "stopped"],
      /** no lima.yaml is no VM, whatever else the folder holds */
      [args: [backend: Vz, files: { "ha.pid": "<self>"; "vz.pid": "<self>" }], expected: "missing"],
      /** one alive and the other gone (Lima's Broken), either way round: stopped */
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "<self>";
            "vz.pid": "<gone>";
            "ha.sock": "<listening>";
          },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "<gone>";
            "vz.pid": "<self>";
            "ha.sock": "<listening>";
          },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "<self>"; "ha.sock": "<listening>" },
        ],
        expected: "stopped",
      ],
      /** another user's process exists (pid 1, the system's first): kill says EPERM, and it is
       *  alive (run as root, kill succeeds: alive too) */
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "1"; "vz.pid": "1"; "ha.sock": "<listening>" },
        ],
        expected: "running",
      ],
    ]
  >;
  /** both pids alive is not enough: the host agent's socket must take a connection, which
   *  one left behind by a host agent that is gone does not (under vz both files hold the host
   *  agent's one pid, which another process may have now). The control is the first row
   *  above. */
  export type HostAgentSocket = Table<
    typeof statusOf,
    [
      /** no socket */
      [
        args: [backend: Vz, files: { "lima.yaml": ""; "ha.pid": "<self>"; "vz.pid": "<self>" }],
        expected: "stopped",
      ],
      /** its file, and nobody listening on it */
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "<self>"; "vz.pid": "<self>"; "ha.sock": "<closed>" },
        ],
        expected: "stopped",
      ],
      /** a listener that never reads is still there: a connect is all that is asked */
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "<self>"; "vz.pid": "<self>"; "ha.sock": "<unread>" },
        ],
        expected: "running",
      ],
      /** a plain file by its name is no socket */
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "<self>"; "vz.pid": "<self>"; "ha.sock": "" },
        ],
        expected: "stopped",
      ],
    ]
  >;
  /** a pid file that holds no pid names nothing, and never throws: beside the control above,
   *  each of these is the host agent's file, the driver's naming this live process */
  export type NotAPid = Table<
    typeof statusOf,
    [
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "abc"; "vz.pid": "<self>"; "ha.sock": "<listening>" },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "-1"; "vz.pid": "<self>"; "ha.sock": "<listening>" },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": "0"; "vz.pid": "<self>"; "ha.sock": "<listening>" },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: { "lima.yaml": ""; "ha.pid": ""; "vz.pid": "<self>"; "ha.sock": "<listening>" },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "<self>abc";
            "vz.pid": "<self>";
            "ha.sock": "<listening>";
          },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "<self> 1";
            "vz.pid": "<self>";
            "ha.sock": "<listening>";
          },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "2147483648";
            "vz.pid": "<self>";
            "ha.sock": "<listening>";
          },
        ],
        expected: "stopped",
      ],
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "99999999999999999999";
            "vz.pid": "<self>";
            "ha.sock": "<listening>";
          },
        ],
        expected: "stopped",
      ],
      /** (a pid, and more past what a pid file holds) */
      [
        args: [
          backend: Vz,
          files: {
            "lima.yaml": "";
            "ha.pid": "<self>                        \n1";
            "vz.pid": "<self>";
          },
        ],
        expected: "stopped",
      ],
    ]
  >;
  /** pid files from before this boot of the Mac name nothing, though their number is alive
   *  now: the control is the first row above, the same files written now */
  export type BeforeThisBoot = Expect<
    Invoke<
      typeof statusOf,
      [
        backend: Vz,
        files: {
          "lima.yaml": "";
          "ha.pid": "<self>\n";
          "vz.pid": "<self>\n";
          "ha.sock": "<listening>";
        },
        written: "before this boot",
      ]
    >,
    "=",
    "stopped"
  >;
  /** the control for "starts nothing": the same watch sees a limactl the backend does start */
  export type WatchSeesLimactl = Throws<
    Invoke<
      typeof statusOf,
      [backend: Vz, files: { "lima.yaml": "" }, written: undefined, first: "stop"]
    >,
    "limactl was started: --tty=false stop dsl-main-status"
  >;
}

/** Why `dir` cannot hold a VM's channels, or null: its control socket (`ctl`, which ssh binds
 *  as `ctl.` and 16 characters, then renames) and its local sockets (16 hex and `.sock`) must
 *  each fit a unix socket's path, or ssh refuses them and no connection to the VM is carried. */
export const channelsDontFit = (dir: string) => {
  const longest = Math.max(
    Buffer.byteLength(path.join(dir, "ctl.0123456789abcdef")),
    Buffer.byteLength(path.join(dir, "0123456789abcdef.sock")),
  );
  return longest <= SOCKET_PATH_MAX
    ? null
    : `${dir} is too long a folder for the sockets desolate carries a VM's connections on (${longest} bytes, more than a socket's path may have here): set DESOLATE_HOME to a shorter path (the default, ~/.desolate, fits unless your home's path is very long)`;
};

declare namespace channelsDontFit {
  /** a folder under the default home fits; one whose sockets would pass the limit is refused,
   *  saying how long and what to do */
  export type Fits = Table<
    typeof channelsDontFit,
    [
      [args: [dir: "/Users/someone/.desolate/lima/dsl-main-0123456789/ch"], expected: null],
      [
        args: [
          dir: "/Users/someone/a-very-long-folder-name-for-a-home/.desolate/lima/dsl-main-0123456789/ch",
        ],
        expected: "/Users/someone/a-very-long-folder-name-for-a-home/.desolate/lima/dsl-main-0123456789/ch is too long a folder for the sockets desolate carries a VM's connections on (109 bytes, more than a socket's path may have here): set DESOLATE_HOME to a shorter path (the default, ~/.desolate, fits unless your home's path is very long)",
      ],
    ]
  >;
}

/** Where a VM's channels from the Mac are kept: its ssh configuration and control socket and
 *  one local socket per target, in a folder of the VM's own Lima folder that only this Mac's
 *  user may enter (made 0700 here; Lima makes the VM's folder 0700 too). A folder that is
 *  anything else (a link, another user's, open to others), or too long for its sockets, is
 *  refused, not used. */
const channelDir = (lima: string, name: string) => {
  const dir = path.join(lima, name, "ch");
  const long = channelsDontFit(dir);
  if (long) throw new Error(long);
  // Only `ch`, in the VM's folder: a VM deleted a moment before does not get its folder back.
  if (!fs.existsSync(path.join(lima, name)))
    throw new Error(`${name} is not a VM of this Mac any more: its folder is gone`);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const seen = fs.lstatSync(dir);
  // Ours, but not one this user can enter or read (a chmod): made so again.
  if (seen.isDirectory() && seen.uid === process.getuid?.() && (seen.mode & 0o777) !== 0o700)
    fs.chmodSync(dir, 0o700);
  const now = fs.lstatSync(dir);
  if (!now.isDirectory() || now.uid !== process.getuid?.() || (now.mode & 0o077) !== 0)
    throw new Error(
      `${dir} is not a folder only this user may enter: desolate keeps ${name}'s connections there. Remove it, and connect again.`,
    );
  return dir;
};

/** The local socket a target's channel is reached at, by a name this Mac makes: a port by
 *  its number, a socket in the VM by the start of its path's SHA-256 (the path itself would
 *  not fit a socket's 104 bytes). */
const channelSocket = (dir: string, target: number | string) =>
  path.join(
    dir,
    typeof target === "number"
      ? `${target}.sock`
      : `${createHash("sha256").update(target).digest("hex").slice(0, 16)}.sock`,
  );

/** ssh's `-L` for a channel from `local` on this Mac to `target` in the VM: a port on the VM's
 *  own loopback, or a socket by an absolute path of plain names, checked by socatAddress; never
 *  anything a VM said. `-L` splits at colons, so a local path with one is refused (this Mac
 *  makes it, under its home). */
export const forwardSpec = (local: string, target: number | string) => {
  socatAddress(target);
  if (/[:\s]/.test(local)) throw new Error(`bad local socket path ${printable(local, 120)}`);
  return `${local}:${typeof target === "number" ? `127.0.0.1:${target}` : target}`;
};

declare namespace forwardSpec {
  /** a port on the VM's loopback and a socket by its path, as the Mac named them; the controls
   *  for the refusals below */
  export type Targets = Table<
    typeof forwardSpec,
    [
      [args: [local: "/h/ch/5173.sock", target: 5173], expected: "/h/ch/5173.sock:127.0.0.1:5173"],
      [
        args: [local: "/h/ch/a.sock", target: "/var/lib/desolate-proxies/out/acme/dsl-main-x.sock"],
        expected: "/h/ch/a.sock:/var/lib/desolate-proxies/out/acme/dsl-main-x.sock",
      ],
    ]
  >;
  /** nothing but the one target: no other host, no port out of range, no path that climbs,
   *  holds a colon (which `-L` would read as host:port) or anything but plain names, and no
   *  local path with a colon or a space */
  export type Refuses = [
    Throws<Invoke<typeof forwardSpec, [local: "/h/a.sock", target: 0]>, "bad port 0">,
    Throws<Invoke<typeof forwardSpec, [local: "/h/a.sock", target: 65536]>, "bad port 65536">,
    Throws<Invoke<typeof forwardSpec, [local: "/h/a.sock", target: 80.5]>, "bad port 80.5">,
    Throws<
      Invoke<typeof forwardSpec, [local: "/h/a.sock", target: "/a/../etc/x"]>,
      "bad socket path"
    >,
    Throws<Invoke<typeof forwardSpec, [local: "/h/a.sock", target: "/a/b:22"]>, "bad socket path">,
    Throws<
      Invoke<typeof forwardSpec, [local: "/h/a.sock", target: "github.com:22"]>,
      "bad socket path"
    >,
    Throws<Invoke<typeof forwardSpec, [local: "/h/a.sock", target: "/a b/c"]>, "bad socket path">,
    Throws<Invoke<typeof forwardSpec, [local: "/h/a.sock", target: "/a/b\nc"]>, "bad socket path">,
    Throws<
      Invoke<typeof forwardSpec, [local: "/h:x/a.sock", target: 80]>,
      "bad local socket path /h:x/a.sock"
    >,
    Throws<
      Invoke<typeof forwardSpec, [local: "/h x/a.sock", target: 80]>,
      "bad local socket path /h x/a.sock"
    >,
  ];
}

/** The ssh configuration of desolate's own connection to a VM, written by the Mac from the few
 *  values it takes from Lima's (`shown`: what `ssh -G` makes of Lima's ssh.config for the VM):
 *  where it is, who logs in with which key, and the host key it must present. Nothing else of
 *  Lima's file rides along: ssh reads its configuration again for every `-O forward` and sends
 *  the master every forward named there, and a master carries a forward asked over its control
 *  socket whatever its own ClearAllForwardings (seen with ssh -G). A value not in the form Lima
 *  writes is refused. */
export const channelConfig = (name: string, shown: string) => {
  const value = (key: string) =>
    shown
      .split("\n")
      .find((line) => line.startsWith(`${key} `))
      ?.slice(key.length + 1) ?? "";
  const file = (key: string) => {
    const at = value(key).split(" ")[0] ?? "";
    if (!/^\/[^"\s\0]+$/.test(at))
      throw new Error(`Lima's ssh ${key} for ${name} is not a plain path: ${printable(at, 120)}`);
    return at;
  };
  const port = Number(value("port"));
  if (value("hostname") !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(
      `Lima's ssh for ${name} is not this Mac's loopback: ${printable(value("hostname"), 80)}:${printable(value("port"), 8)}`,
    );
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(value("user")))
    throw new Error(
      `Lima's ssh user for ${name} is not a plain name: ${printable(value("user"), 40)}`,
    );
  if (value("hostkeyalias") !== `lima-${name}` || value("stricthostkeychecking") !== "true")
    throw new Error(`Lima's ssh for ${name} does not check its host key as lima-${name}`);
  return [
    `Host lima-${name}`,
    `  HostName 127.0.0.1`,
    `  Port ${port}`,
    `  User ${value("user")}`,
    `  IdentityFile "${file("identityfile")}"`,
    "  IdentitiesOnly yes",
    "  PreferredAuthentications publickey",
    "  BatchMode yes",
    "  StrictHostKeyChecking yes",
    `  UserKnownHostsFile "${file("userknownhostsfile")}"`,
    "  GlobalKnownHostsFile none",
    // A VM that stops answering for a minute while this Mac is awake ends its connection, and
    // with it every channel on it: it is then plainly gone, and the next dial makes another.
    // Without, the master and its channels hung for as long as the far end did (measured with
    // a local sshd stopped: interval 2, count 2, gone after 6 s, its channels cut; without,
    // there after 12 s, its channels waiting). A Mac asleep stops ssh's own count too, and a
    // VM that answers on waking keeps its connection.
    "  ServerAliveInterval 15",
    "  ServerAliveCountMax 4",
    `  HostKeyAlias lima-${name}`,
    "",
  ].join("\n");
};

declare namespace channelConfig {
  type Shown =
    "hostname 127.0.0.1\nport 52436\nuser desolate\nidentityfile /Users/d/.desolate/lima/_config/user\nuserknownhostsfile /Users/d/.desolate/lima/dsl-main-root/ssh.known_hosts\nhostkeyalias lima-dsl-main-root\nstricthostkeychecking true\nforwardagent yes\nremoteforward 9999 [127.0.0.1]:22\nlocalforward 8888 [127.0.0.1]:22\n";
  /** the values a connection needs, and nothing else of what Lima's file said (here, an agent
   *  and two forwards, which are not carried over) */
  export type Written = Expect<
    Invoke<typeof channelConfig, [name: "dsl-main-root", shown: Shown]>,
    "=",
    'Host lima-dsl-main-root\n  HostName 127.0.0.1\n  Port 52436\n  User desolate\n  IdentityFile "/Users/d/.desolate/lima/_config/user"\n  IdentitiesOnly yes\n  PreferredAuthentications publickey\n  BatchMode yes\n  StrictHostKeyChecking yes\n  UserKnownHostsFile "/Users/d/.desolate/lima/dsl-main-root/ssh.known_hosts"\n  GlobalKnownHostsFile none\n  ServerAliveInterval 15\n  ServerAliveCountMax 4\n  HostKeyAlias lima-dsl-main-root\n'
  >;
  /** another host, no host key check, another VM's alias, a path that would end the quoted
   *  value: refused */
  export type Refuses = [
    Throws<
      Invoke<typeof channelConfig, [name: "dsl-main-root", shown: "hostname 10.0.0.1\nport 22\n"]>,
      "Lima's ssh for dsl-main-root is not this Mac's loopback: 10.0.0.1:22"
    >,
    Throws<
      Invoke<
        typeof channelConfig,
        [
          name: "dsl-main-root",
          shown: "hostname 127.0.0.1\nport 22\nuser desolate\nhostkeyalias lima-dsl-main-root\nstricthostkeychecking false\n",
        ]
      >,
      "Lima's ssh for dsl-main-root does not check its host key as lima-dsl-main-root"
    >,
    Throws<
      Invoke<
        typeof channelConfig,
        [
          name: "dsl-main-root",
          shown: "hostname 127.0.0.1\nport 22\nuser desolate\nhostkeyalias lima-dsl-main-w1\nstricthostkeychecking true\n",
        ]
      >,
      "Lima's ssh for dsl-main-root does not check its host key as lima-dsl-main-root"
    >,
    Throws<
      Invoke<
        typeof channelConfig,
        [
          name: "dsl-main-root",
          shown: 'hostname 127.0.0.1\nport 22\nuser desolate\nhostkeyalias lima-dsl-main-root\nstricthostkeychecking true\nidentityfile /a"b\n',
        ]
      >,
      "Lima's ssh identityfile for dsl-main-root is not a plain path: /a\"b"
    >,
  ];
}

/** pkill's pattern for desolate's connections for channels under the Lima home `lima`: the
 *  VM `name`'s, or every VM's. Each names its control socket on its command line; the home and
 *  the name are matched as they are, whatever signs they hold. */
export const mastersOf = (lima: string, name?: string) => {
  const plain = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `ControlPath=${plain(lima)}/${name ? plain(name) : "[^/ ]+"}/ch/ctl( |$)`;
};

declare namespace mastersOf {
  /** one VM's, its home's dots matched as dots; every VM's */
  export type Patterns = Table<
    typeof mastersOf,
    [
      [
        args: [lima: "/Users/a.b/.desolate/lima", name: "dsl-main-root"],
        expected: "ControlPath=/Users/a\\.b/\\.desolate/lima/dsl-main-root/ch/ctl( |$)",
      ],
      [args: [lima: "/h/lima"], expected: "ControlPath=/h/lima/[^/ ]+/ch/ctl( |$)"],
    ]
  >;
}

/** ssh to a VM on desolate's own connection for its channels (`dir`: its configuration and
 *  control socket), then `op`. With `-F`, ssh reads no other configuration, and that file is
 *  channelConfig's: no agent, no X11, no local command, no forward but the one an `op` names.
 *  No remote forward (-R) is ever asked for, so the OpenSSH client refuses every channel a
 *  server opens of its own ("forwarded-tcpip" and "forwarded-streamlocal" name no forward it
 *  asked for; "x11" and "auth-agent" are off: clientloop.c). */
export const channelArgs = (name: string, dir: string, ...op: string[]) => [
  "-F",
  path.join(dir, "ssh.config"),
  "-o",
  "LogLevel=ERROR",
  "-o",
  `ControlPath=${path.join(dir, "ctl")}`,
  ...op,
  `lima-${name}`,
];

/** The connection itself: desolate's own (not Lima's, which limactl, `exec` and refreshSessions
 *  share and end), as a master for `-O forward`, in the background once it is up (`-f`: ssh
 *  exits 0 when its control socket listens), with no session (`-N`). */
export const masterArgs = (name: string, dir: string) =>
  channelArgs(name, dir, "-o", "ControlMaster=yes", "-o", "ControlPersist=no", "-f", "-N");

declare namespace masterArgs {
  /** what ssh makes of each invocation (`ssh -G`, which reads the configuration and connects
   *  nowhere), with the configuration channelConfig writes from a Lima file that asks for an
   *  agent, X11, a local command, a tunnel and a forward of each kind: agent and X11 off, no
   *  tunnel, local command or system-wide known hosts, and no forward but the one asked; the controls are the same
   *  invocations with that Lima file itself, where each shows */
  export type Configured = Table<
    typeof channelsConfigured,
    [
      [
        args: [call: "master", ours: true],
        expected: {
          forwardagent: "no";
          forwardx11: "no";
          permitlocalcommand: "no";
          globalknownhostsfile: "none";
          serveraliveinterval: "15";
          serveralivecountmax: "4";
          tunnel: "false";
          forwards: [];
        },
      ],
      [
        args: [call: "forward", ours: true],
        expected: {
          forwardagent: "no";
          forwardx11: "no";
          permitlocalcommand: "no";
          globalknownhostsfile: "none";
          serveraliveinterval: "15";
          serveralivecountmax: "4";
          tunnel: "false";
          forwards: ["localforward <dir>/5173.sock [127.0.0.1]:5173"];
        },
      ],
      [
        args: [call: "cancel", ours: true],
        expected: {
          forwardagent: "no";
          forwardx11: "no";
          permitlocalcommand: "no";
          globalknownhostsfile: "none";
          serveraliveinterval: "15";
          serveralivecountmax: "4";
          tunnel: "false";
          forwards: ["localforward <dir>/5173.sock [127.0.0.1]:5173"];
        },
      ],
      [
        args: [call: "master", ours: false],
        expected: {
          forwardagent: "yes";
          forwardx11: "yes";
          permitlocalcommand: "yes";
          globalknownhostsfile: "/etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2";
          serveraliveinterval: "0";
          serveralivecountmax: "3";
          tunnel: "point-to-point";
          forwards: [
            "dynamicforward 7777",
            "localforward 8888 [127.0.0.1]:22",
            "remoteforward 9999 [127.0.0.1]:22",
          ];
        },
      ],
      [
        args: [call: "forward", ours: false],
        expected: {
          forwardagent: "yes";
          forwardx11: "yes";
          permitlocalcommand: "yes";
          globalknownhostsfile: "/etc/ssh/ssh_known_hosts /etc/ssh/ssh_known_hosts2";
          serveraliveinterval: "0";
          serveralivecountmax: "3";
          tunnel: "point-to-point";
          forwards: [
            "dynamicforward 7777",
            "localforward 8888 [127.0.0.1]:22",
            "localforward <dir>/5173.sock [127.0.0.1]:5173",
            "remoteforward 9999 [127.0.0.1]:22",
          ];
        },
      ],
    ]
  >;
}

/** A stream that is `ready`'s socket once it connects: what is written before is held (in
 *  order, under the stream's own high-water mark), an end is passed on as the socket's end
 *  (a half-close: the VM's side then sends what it has left), and reading is paced by the
 *  reader (back-pressure). A `ready` that fails ends the stream with its error. */
const later = (ready: Promise<Socket>): Duplex => {
  let socket: Socket | null = null;
  let eof = false;
  const end = () => {
    if (!eof) stream.push(null);
    eof = true;
  };
  const stream = new Duplex({
    allowHalfOpen: true,
    read() {
      socket?.resume();
    },
    write(chunk, encoding, callback) {
      ready.then((s) => void s.write(chunk, encoding, callback), callback);
    },
    final(callback) {
      ready.then((s) => void s.end(callback), callback);
    },
    destroy(error, callback) {
      ready.then(
        (s) => void s.destroy(),
        () => {},
      );
      callback(error);
    },
  });
  ready.then(
    (s) => {
      socket = s;
      s.on("data", (chunk) => {
        if (!stream.push(chunk)) s.pause();
      });
      s.on("end", end);
      s.on("error", (error) => stream.destroy(error));
      // What came before the close is read first: the reader (a pipe) takes it, then the end.
      s.on("close", () => {
        end();
        if (stream.readableEnded) stream.destroy();
        else stream.once("end", () => stream.destroy());
      });
    },
    (error) => stream.destroy(error),
  );
  return stream;
};

/** What `ssh -O check` said of a master that came up as `pid`: `yes`, it answers as itself;
 *  `gone`, ssh ran and found no master on the control socket (none there, it refuses, the
 *  path is no socket or cannot be entered, the connection's configuration is not there), or
 *  another process answers; or, for anything else (ssh could not be started, ran out of
 *  time, said something else), what happened, in words: nothing is known of the master. */
export const checked = (check: RunResult, pid: number): "yes" | "gone" | string => {
  if (check.code === 0)
    return /\(pid=(\d+)\)/.exec(check.stderr)?.[1] === String(pid) ? "yes" : "gone";
  // ssh's answer about this socket or this configuration: nothing to be had there, so the
  // next master writes both again.
  if (
    check.code === 255 &&
    (/^Control socket connect\(.*\): (No such file or directory|Connection refused|Socket operation on non-socket|Permission denied)$/m.test(
      check.stderr,
    ) ||
      /^Can't open user config file .*: /m.test(check.stderr))
  )
    return "gone";
  return printable(check.stderr.trim() || `exit ${check.code}`, 200);
};

declare namespace checked {
  /** gone only when ssh answered so: no master on the socket, or another pid; a spawn that
   *  failed, a timeout or anything else is not known; the control, the master as it came up */
  export type Verdicts = Table<
    typeof checked,
    [
      [
        args: [check: { code: 0; stdout: ""; stderr: "Master running (pid=4242)\n" }, pid: 4242],
        expected: "yes",
      ],
      [
        args: [check: { code: 0; stdout: ""; stderr: "Master running (pid=4243)\n" }, pid: 4242],
        expected: "gone",
      ],
      [
        args: [
          check: {
            code: 255;
            stdout: "";
            stderr: "Control socket connect(/h/ch/ctl): No such file or directory\n";
          },
          pid: 4242,
        ],
        expected: "gone",
      ],
      [
        args: [
          check: {
            code: 255;
            stdout: "";
            stderr: "Control socket connect(/h/ch/ctl): Connection refused\n";
          },
          pid: 4242,
        ],
        expected: "gone",
      ],
      [
        args: [check: { code: 127; stdout: ""; stderr: "spawn ssh EAGAIN" }, pid: 4242],
        expected: "spawn ssh EAGAIN",
      ],
      [
        args: [check: { code: 128; stdout: ""; stderr: "\n(timed out after 10000 ms)" }, pid: 4242],
        expected: "(timed out after 10000 ms)",
      ],
      [
        args: [
          check: {
            code: 255;
            stdout: "";
            stderr: "Control socket connect(/h/ch/ctl): Socket operation on non-socket\n";
          },
          pid: 4242,
        ],
        expected: "gone",
      ],
      [
        args: [
          check: {
            code: 255;
            stdout: "";
            stderr: "Control socket connect(/h/ch/ctl): Permission denied\n";
          },
          pid: 4242,
        ],
        expected: "gone",
      ],
      [
        args: [
          check: {
            code: 255;
            stdout: "";
            stderr: "Can't open user config file /h/ch/ssh.config: No such file or directory\n";
          },
          pid: 4242,
        ],
        expected: "gone",
      ],
      [
        args: [
          check: {
            code: 255;
            stdout: "";
            stderr: "Control socket connect(/h/ch/ctl): Too many open files\n";
          },
          pid: 4242,
        ],
        expected: "Control socket connect(/h/ch/ctl): Too many open files",
      ],
    ]
  >;
}

/** How many checks running a master may answer not known before it is replaced (channelsIn). */
const UNKNOWN_MOST = 3;

/** Every VM's connections for channels from this Mac, under the Lima home `lima` (ssh run
 *  with `env`): `dial` a target, `release` what is kept for one, for one VM, or for every VM
 *  (and any an earlier process left), and `exit` a VM's master, as refreshSessions does. The
 *  backend's dial and release are these; a harness makes its own, in a short home. */
export const channelsIn = (lima: string, env: () => NodeJS.ProcessEnv, controlMs = 10_000) => {
  /** Each VM's connection for channels, as this process knows it: the pid its master gave
   *  when it came up, and each target's forward (by its local socket). `closed` once let go
   *  (released: a dial still on its way then makes nothing more; or `retired`: it no longer
   *  answered, and the next dial makes another). Every ssh run against a VM's control
   *  socket (making, forwarding, cancelling, ending) waits its turn behind the one before
   *  (`turns`), so that what was let go is ended after it was made, never before. */
  type Master = {
    dir: string;
    pid: number;
    up: Promise<void>;
    closed: boolean;
    retired: boolean;
    forwards: Map<string, Promise<void>>;
    asking: Promise<string> | null;
    unknown: number;
  };
  const masters = new Map<string, Master>();
  const turns = new Map<string, Promise<unknown>>();
  const inTurn = <T>(name: string, step: () => Promise<T>): Promise<T> => {
    const next = (turns.get(name) ?? Promise.resolve()).then(step);
    turns.set(
      name,
      next.catch(() => {}),
    );
    return next;
  };
  const control = (name: string, dir: string, ...op: string[]) =>
    run("ssh", channelArgs(name, dir, ...op), {
      env: env(),
      timeoutMs: controlMs,
    });
  const released = (name: string) => new Error(`${name}'s connections were let go`);
  /** A master ended: told to exit on its control socket; if that cannot be reached (removed,
   *  or the master no longer answers), every process whose command names this control socket
   *  is told to end: never a pid kept from before, which another process may have by now. */
  const end = async (name: string, master: Master) => {
    if ((await control(name, master.dir, "-O", "exit")).code !== 0)
      // KILL: one that did not answer its control socket may not be running at all (stopped).
      await run("pkill", ["-KILL", "-f", mastersOf(lima, name)], { timeoutMs: 10_000 });
  };
  /** desolate's connection to `name` for channels, made if this process has none: its
   *  configuration written from Lima's (channelConfig), and its folder emptied first (ssh
   *  leaves a forward's socket behind when it goes, and will not bind over one). ssh -f
   *  answers once the master listens: about 220 ms into the root VM (measured on the M1). */
  const masterOf = (name: string): Master => {
    const known = masters.get(name);
    if (known) return known;
    const dir = path.join(lima, name, "ch");
    const made: Master = {
      dir,
      pid: 0,
      up: Promise.resolve(),
      closed: false,
      retired: false,
      forwards: new Map(),
      asking: null,
      unknown: 0,
    };
    made.up = inTurn(name, async () => {
      if (made.closed) throw released(name);
      channelDir(lima, name);
      for (const entry of fs.readdirSync(dir))
        fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
      const shown = await run(
        "ssh",
        ["-G", "-F", path.join(lima, name, "ssh.config"), `lima-${name}`],
        { env: env(), timeoutMs: 10_000 },
      );
      fs.writeFileSync(path.join(dir, "ssh.config"), channelConfig(name, shown.stdout), {
        mode: 0o600,
      });
      const master = await run("ssh", masterArgs(name, dir), { env: env(), timeoutMs: 60_000 });
      const check = master.code === 0 ? await control(name, dir, "-O", "check") : master;
      made.pid = Number(/\(pid=(\d+)\)/.exec(check.stderr)?.[1]);
      if (check.code !== 0 || !made.pid)
        throw new Error(
          `could not open desolate's connection to ${name}: ${printable(check.stderr || check.stdout, 300)}`,
        );
    });
    made.up.catch(() => masters.get(name) === made && masters.delete(name));
    masters.set(name, made);
    return made;
  };
  /** Whether `master` still answers on its control socket as the process it came up as. Asked
   *  only when a connection failed; the dials that failed at once share one asking. */
  const answers = (name: string, master: Master) =>
    (master.asking ??= control(name, master.dir, "-O", "check").then((check) => {
      master.asking = null;
      const verdict = checked(check, master.pid);
      // A check not known three times running is taken for gone: what is short on this Mac
      // (descriptors, processes) has cleared by then or the daemon has worse to say, and a
      // master that hangs is never anything else (each such check waits its whole 10 s).
      // One remake a dial (channel), and the next master starts its own count: no loop.
      master.unknown = verdict === "yes" || verdict === "gone" ? 0 : master.unknown + 1;
      return master.unknown >= UNKNOWN_MOST ? "gone" : verdict;
    }));
  /** A master that no longer answers, let go and ended: the next dial makes another. */
  const retire = (name: string, master: Master) => {
    if (master.retired) return;
    master.closed = master.retired = true;
    if (masters.get(name) === master) masters.delete(name);
    void inTurn(name, () => end(name, master));
  };
  /** The local socket that reaches `target` in `name`, its forward added on desolate's
   *  connection if it is not there (9 ms; once a target for as long as the connection lasts). */
  const forwarded = async (
    name: string,
    master: Master,
    target: number | string,
    local: string,
  ) => {
    await master.up;
    if (master.closed) throw released(name);
    let added = master.forwards.get(local);
    if (!added) {
      const adding: Promise<void> = inTurn(name, async () => {
        if (master.closed || master.forwards.get(local) !== adding) throw released(name);
        fs.rmSync(local, { force: true });
        const forward = await control(
          name,
          master.dir,
          "-O",
          "forward",
          "-L",
          forwardSpec(local, target),
        );
        if (forward.code !== 0)
          throw new Error(
            `could not open a channel to ${name}: ${printable(forward.stderr || forward.stdout, 300)}`,
          );
      });
      added = adding;
      master.forwards.set(local, adding);
      adding.catch(() => master.forwards.get(local) === adding && master.forwards.delete(local));
    }
    await added;
  };
  const connected = (local: string) =>
    new Promise<Socket>((resolve, reject) => {
      const socket = net.connect({ path: local, allowHalfOpen: true });
      socket.once("connect", () => (socket.removeListener("error", reject), resolve(socket)));
      socket.once("error", reject);
    });
  /** A connection to `target` in `name`, as a channel on desolate's connection to it: no
   *  process here or in the VM (sshd opens the channel itself). When one cannot connect, the
   *  master is asked whether it still answers as itself. If not (gone, killed, its control
   *  socket removed), it is ended and another made, once. If it does, a refusal is its listen
   *  queue full (ssh listens with a backlog of 128: a burst of 800 connects at once had 262
   *  refused on the M1, and with 64 at a time none), tried again for up to 2 s;
   *  and a socket that is not there is forwarded again. */
  const channel = async (name: string, target: number | string): Promise<Socket> => {
    let remade = false;
    let readded = false;
    let answered = false;
    for (let tries = 0; ; tries++) {
      const master = masterOf(name);
      const local = channelSocket(master.dir, target);
      try {
        await forwarded(name, master, target, local);
        return await connected(local);
      } catch (error) {
        // Let go (its workspace went, the daemon stops), or never made: nothing more is made.
        if ((master.closed && !master.retired) || !master.pid) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        const verdict = master.retired || answered ? "yes" : await answers(name, master);
        if (master.retired || verdict === "gone") {
          if (remade) throw error;
          remade = true;
          retire(name, master);
          continue;
        }
        // Not known (the check could not run, or ran out of time: this Mac short of something):
        // this connection fails, and the master, which may be well, is kept.
        if (verdict !== "yes")
          throw new Error(
            `${printable(error instanceof Error ? error.message : String(error), 200)}; and desolate's connection to ${name} could not be asked whether it answers: ${verdict}`,
          );
        answered = true;
        if (code === "ENOENT" && !readded) {
          // The master would answer a forward it already has with yes, and not bind it again.
          readded = true;
          master.forwards.delete(local);
          await inTurn(name, () =>
            control(name, master.dir, "-O", "cancel", "-L", forwardSpec(local, target)),
          );
          continue;
        }
        if (code === "ECONNREFUSED" && tries < 200) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          continue;
        }
        throw error;
      }
    }
  };
  /** Every connection for channels this Mac has left under the Lima home, ended where they
   *  are found (their control sockets) and their folders removed, at once: a daemon that
   *  stops, and a daemon that starts after one that did not (a crash): its masters would
   *  otherwise live on until their VMs stop. */
  const releaseAll = () => {
    for (const master of masters.values()) master.closed = true;
    masters.clear();
    spawnSync("pkill", ["-f", mastersOf(lima)], {
      stdio: "ignore",
      timeout: 10_000,
    });
    let names: string[] = [];
    try {
      names = fs.readdirSync(lima);
    } catch {
      return;
    }
    // (Lima keeps files beside its VMs' folders too: _config's, a cache's.) Each by itself: one
    // that cannot be removed is said, and the rest are still removed.
    for (const name of names) {
      const dir = path.join(lima, name, "ch");
      try {
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        console.error(
          `desolate: could not remove ${dir}, where ${name}'s connections were: ${printable(error instanceof Error ? error.message : String(error), 200)}`,
        );
      }
    }
  };

  return {
    dial: (name: string, target: number | string) => later(channel(name, target)),
    release(name?: string, target?: number | string) {
      if (name === undefined) return releaseAll();
      const master = masters.get(name);
      if (!master) return;
      if (target === undefined) {
        // The VM's connection and every channel on it, ended once whatever was on its way
        // (making it, a forward) has been, and its folder removed unless another took its place.
        master.closed = true;
        masters.delete(name);
        void inTurn(name, async () => {
          await end(name, master);
          if (!masters.has(name)) fs.rmSync(master.dir, { recursive: true, force: true });
        });
        return;
      }
      const local = channelSocket(master.dir, target);
      if (!master.forwards.delete(local)) return;
      void inTurn(name, async () => {
        // Forwarded again meanwhile: kept.
        if (master.closed || master.forwards.has(local)) return;
        await control(name, master.dir, "-O", "cancel", "-L", forwardSpec(local, target));
        fs.rmSync(local, { force: true });
      });
    },
    exit: async (name: string) => {
      const dir = path.join(lima, name, "ch");
      if (fs.existsSync(path.join(dir, "ssh.config"))) await control(name, dir, "-O", "exit");
    },
  };
};

/** One argument for a remote shell, quoted so that it stays one argument. */
const quote = (arg: string) => `'${arg.replace(/'/g, "'\\''")}'`;
/** The one line a session hands the shell sshd starts in the VM: in `cwd` (/ unless said), with
 *  `env` set, `argv` exactly as given (after `sudo`, for root), every word quoted so that it
 *  arrives as the one word it was, whatever it holds. ssh passes a command as one string. */
const commandLine = (argv: string[], options: ExecOptions, sudo: boolean, totalMs?: number) => {
  const vars = Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${value}`);
  const words = [...(sudo ? ["sudo"] : []), ...bounded(totalMs), "env", ...vars, ...argv];
  return `cd ${quote(options.cwd ?? "/")} && exec ${words.map(quote).join(" ")}`;
};
/** A command exec runs with a total (`timeoutMs`, `totalMs` here) is held to it in the VM too:
 *  ending the ssh on this side leaves the program in the VM running (measured on the M1, with
 *  no terminal), so a call made on a timer into a VM that is stuck would pile its programs up
 *  there. coreutils' `timeout`, in every VM's image: the whole second past the Mac's bound, so
 *  the Mac's says why first (and a 124 or 137 of its own reaches no caller then, which none
 *  reads apart from any other failure); TERM, then KILL five seconds on, to the command's
 *  process group, which is what it started. As root it runs under sudo, so that it may end what
 *  it runs. Its command reads stdin as before: it is in a group of its own, which matters only
 *  to a terminal, and these have none. A call with no total (streamed, held, attach) is meant
 *  to last as long as it is wanted. */
const bounded = (totalMs?: number) =>
  totalMs
    ? ["timeout", "--signal=TERM", "--kill-after=5", String(Math.ceil(totalMs / 1000) + 1)]
    : [];
/** What a session hands sshd in the VM, which runs it with the login user's shell and `-c`:
 *  commandLine, in a login shell (`exec "$SHELL" -l -c`), since the VMs' profiles hold what
 *  their commands rely on (sessionArgs). */
export const sessionLine = (
  argv: string[],
  options: ExecOptions,
  { sudo = false, totalMs }: { sudo?: boolean; totalMs?: number } = {},
) => `exec "$SHELL" -l -c ${quote(commandLine(argv, options, sudo, totalMs))}`;

declare namespace sessionLine {
  /** The line, run by a real `sh` as sshd's `-c` would, with SHELL a stand-in login shell that
   *  refuses anything but `-l` and notes that it was started: each word, each variable and the
   *  folder arrive as the one each was, and nothing in them is expanded or run (`<100k>` is one
   *  word of 100 KiB). A mistake here is a command run in a VM. The first row is the control: a
   *  plain word */
  export type Words = Table<
    typeof lineRan,
    [
      [
        args: [argv: ["printf", "%s\\0", "plain"]],
        expected: { said: ["plain"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["printf", "%s\\0", "two words", "a\tb"]],
        expected: { said: ["two words", "a\tb"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["printf", "%s\\0", 'it\'s "quoted"']],
        expected: { said: ['it\'s "quoted"']; code: 0; shell: true },
      ],
      [
        args: [argv: ["printf", "%s\\0", "$(echo injected)", "`echo injected`"]],
        expected: { said: ["$(echo injected)", "`echo injected`"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["printf", "%s\\0", "; echo injected", "&& echo injected"]],
        expected: { said: ["; echo injected", "&& echo injected"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["printf", "%s\\0", "line\necho injected"]],
        expected: { said: ["line\necho injected"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["printf", "%s\\0", "-n", "", "*", "~"]],
        expected: { said: ["-n", "", "*", "~"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["printenv", "K"], options: { env: { K: "a=b'c $(echo injected)" } }],
        expected: { said: ["a=b'c $(echo injected)\n"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["pwd"], options: { cwd: "<home>/it's $(echo x)" }],
        expected: { said: ["<home>/it's $(echo x)\n"]; code: 0; shell: true },
      ],
      [
        args: [argv: ["printf", "%s\\0", "café-日本", "<100k>"]],
        expected: { said: ["café-日本", "<100k>"]; code: 0; shell: true },
      ],
    ]
  >;
}

/** The one backend, and so the one place desolate is refused on a host that is neither a Mac
 *  nor Linux: its VMs are Lima's, on Apple's hypervisor (vz) or on QEMU with KVM, and every
 *  command that makes or starts one asks for this first (stack.ts, `backend`). */
export const limaBackend = (platform: string = process.platform): Backend => {
  if (platform !== "darwin" && platform !== "linux")
    refuse(
      `desolate runs on macOS and Linux only: its VMs are Lima's, on Apple's Virtualization framework or on QEMU with KVM, and this host is ${platform}`,
      "run desolate on a Mac with Apple silicon (M1 or later), or on Ubuntu 24.04 with KVM, with Lima 2.3 or newer",
    );
  const arch = os.arch() === "arm64" ? "aarch64" : "x86_64";
  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const out: NodeJS.ProcessEnv = { ...process.env, LIMA_HOME, ...extra };
    // Lima copies proxy variables into the guest; a desolate VM gets none of the host's.
    for (const key of [
      "http_proxy",
      "https_proxy",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "no_proxy",
      "NO_PROXY",
      "ftp_proxy",
      "FTP_PROXY",
      "all_proxy",
      "ALL_PROXY",
    ])
      delete out[key];
    return out;
  };
  const channels = channelsIn(LIMA_HOME, env);
  const lima = (
    args: string[],
    options: {
      timeoutMs?: number;
      signal?: AbortSignal;
      idleMs?: number;
      input?: string | Buffer;
      extraEnv?: Record<string, string>;
      stderrLines?: (line: string) => void;
    } = {},
  ) => {
    const done = run(LIMACTL, ["--tty=false", ...args], {
      env: env(options.extraEnv),
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      idleMs: options.idleMs,
      input: options.input,
      stderrLines: options.stderrLines,
    });
    // Every stop and delete ends with none of the VM's processes left (Linux: its jails).
    const end = ["stop", "delete"].includes(args[0]!) && confinement.endOf;
    return end ? done.finally(end(path.join(LIMA_HOME, args.at(-1)!))) : done;
  };
  const limaOk = async (args: string[], options: Parameters<typeof lima>[1] = {}) => {
    const result = await lima(args, options);
    if (result.code !== 0)
      throw new Error(
        because(
          `limactl ${args.slice(0, 3).join(" ")} failed (exit ${result.code})`,
          `limactl-${args[0]}`,
          result.stderr || result.stdout,
        ),
      );
    return result.stdout;
  };

  const yq = (value: unknown) => JSON.stringify(value);
  /** Lima forwards a guest's listeners onto the Mac by itself. Every one is refused, for TCP
   *  and UDP: on 0.0.0.0 (Lima published a guest's port 80 on *:80, measured) and on loopback:
   *  a workspace's 127.0.0.1 and ::1 listeners appeared on the Mac's 127.0.0.1, around
   *  desolate's forwarder, the per-workspace hostnames and the editor's gate (measured on the
   *  M1: the editor server's own port, 31580, among them). desolate's forwarder is the only way
   *  in. */
  const NO_FORWARDS = ["0.0.0.0", "127.0.0.1"].flatMap((guestIP) =>
    ["tcp", "udp"].map((proto) => ({ guestIP, guestPortRange: [1, 65535], proto, ignore: true })),
  );
  /** A VM's shares, as a yq assignment for `limactl clone --set` and `limactl edit --set`. */
  const mounts = (shares: VmSpec["shares"]) =>
    `.mounts = ${yq(shares.map((share) => ({ location: share.host, mountPoint: share.guest, writable: share.writable })))}`;
  /** The settings every desolate VM has, as yq assignments for `limactl clone --set`. */
  const settings = (spec: VmSpec, sshPort: number): string[] => [
    mounts(spec.shares),
    `.cpus = ${spec.cpus ?? 2}`,
    `.memory = ${yq(`${spec.memoryMiB ?? 2048}MiB`)}`,
    // A clone's disk can grow and never shrink (Lima refuses): every VM is cloned from the
    // base's BASE_DISK_GIB, so a size above it grows the disk and anything else is the base's.
    ...(spec.diskGiB && spec.diskGiB > BASE_DISK_GIB
      ? [`.disk = ${yq(`${spec.diskGiB}GiB`)}`]
      : []),
    `.ssh.localPort = ${sshPort}`,
    // No automatic forwards of guest ports onto the host: Lima publishes a guest's port 80
    // on every interface (measured). desolate's forwarder is the only way in.
    `.portForwards = ${yq(NO_FORWARDS)}`,
    // A second network would be a way around the proxy.
    `.networks = []`,
  ];

  /** Lima's own Ubuntu template (a dated image by digest, or the latest release with no
   *  digest once that one is gone), provisioned once by image/provision.sh; shares over
   *  virtiofs, whose read-only is the host's. */
  const baseYaml = (): string =>
    [
      "minimumLimaVersion: 2.0.0",
      "base:",
      "- template:_images/ubuntu-24.04",
      `vmType: ${confinement.vmType}`,
      `arch: ${arch}`,
      "mountType: virtiofs",
      "cpus: 2",
      "memory: 2GiB",
      `disk: ${BASE_DISK_GIB}GiB`,
      "containerd:\n  system: false\n  user: false",
      `portForwards: ${yq(NO_FORWARDS)}`,
      "networks: []",
      // On QEMU Lima's own resolver answers at a port of the host's loopback, which the root's
      // wall refuses (root/wall.sh): the guest asks slirp's, at 192.168.5.3:53, instead.
      ...(confinement.vmType === "qemu"
        ? ["hostResolver:\n  enabled: false", "dns:\n- 192.168.5.3"]
        : []),
      `mounts:\n- location: ${yq(RELEASE_DIR)}\n  mountPoint: /desolate/release\n  writable: false`,
    ].join("\n") + "\n";

  /** Where each share of a VM must be, read-only or read-write, as Apple's VM process will be
   *  allowed to open it: a share under desolate's home named from the home and its path,
   *  never by following the share itself (the root's user can swap it for a link at any
   *  moment, even between desolate's check and this line). The release, outside the home, is
   *  the Mac's own checkout. */
  const sharesAt = (m: Meta): { location: string; at: string; writable: boolean }[] => {
    const home = path.resolve(paths.home);
    return m.spec.shares.map((share) => {
      const relative = path.relative(home, path.resolve(share.host));
      const inHome = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
      return {
        location: share.host,
        at: inHome
          ? path.join(fs.realpathSync.native(home), relative)
          : fs.realpathSync.native(share.host),
        writable: share.writable,
      };
    });
  };
  /** A path in a sandbox profile's string. */
  const sbString = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  /** The sandbox profile a vz VM's host process starts under, and keeps for its whole life
   *  (decisions.md: measured on an M1).
   *
   *  SHARES. Apple's VM process opens a VM's shared folders by a sandbox extension that the
   *  configuring process (Lima's host process) issues for each: what that process may hand
   *  out, a VM gets, with everything under it. The root's user owns the folders workspaces
   *  and the git VM share, and could swap one for a link between desolate's check
   *  (shares.ts) and that moment. Measured on the M1 (Lima 2.3.0): a loop
   *  flipping a share won 3 of 4 starts, and one swap just after Lima's own checks won every
   *  time; the VM then read and wrote a folder of the Mac's, or read Lima's private key
   *  (`_config/user`, which opens root in every VM). So the process may issue an extension for
   *  nothing but this VM's shares, each at exactly its path and with exactly its access (a
   *  read-only share's is for reading). A swapped share is refused ("Failed to issue sandbox
   *  extension for file system device with directory ...") and the VM does not start; with no
   *  swap it starts as before. Measured beside two broader profiles that denied files by place
   *  (each had a hole a reviewer found: what Lima's process could read, a VM could be handed).
   *
   *  NETWORK, for a VM with no egress: outbound, unix sockets except the Mac's resolver; this
   *  VM's ssh forward; its link. */
  const profile = (m: Meta) => {
    const shares = sharesAt(m);
    const allowed = (writable: boolean) =>
      shares
        .filter((share) => share.writable === writable)
        .map((share) => `(literal ${sbString(share.at)})`);
    return (
      [
        "(version 1)",
        "(allow default)",
        ...(m.spec.egress === "none"
          ? [
              "(deny network-outbound)",
              "(allow network-outbound (remote unix-socket))",
              '(deny network-outbound (literal "/private/var/run/mDNSResponder"))',
              '(deny network-outbound (literal "/var/run/mDNSResponder"))',
              `(allow network-outbound (remote ip "localhost:${m.sshPort}"))`,
              `(allow network-outbound (remote ip "localhost:${m.linkPort}"))`,
            ]
          : []),
        "(deny file-issue-extension)",
        ...(allowed(false).length
          ? [
              `(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read") (require-any ${allowed(false).join(" ")})))`,
            ]
          : []),
        ...(allowed(true).length
          ? [
              `(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read-write") (require-any ${allowed(true).join(" ")})))`,
            ]
          : []),
      ].join("\n") + "\n"
    );
  };

  /** Root in the ROOT VM is reached by ssh as root, with Lima's key for this home (on the
   *  host only), on its own control socket: never through the VM's login user, which runs
   *  everything there that reads a domain's data and has no sudo (root/start.sh). */
  const rootSshArgs = (name: string, argv: string[], options: ExecOptions, totalMs?: number) => {
    const command = commandLine(argv, options, false, totalMs);
    return [
      "-F",
      path.join(LIMA_HOME, name, "ssh.config"),
      "-o",
      `ControlPath=${path.join(LIMA_HOME, name, "ssh-root.sock")}`,
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPersist=60",
      "-l",
      "root",
      `lima-${name}`,
      "--",
      command,
    ];
  };
  const rootReady = new Set<string>();
  /** Make sure root in a root VM takes this home's key. The first time (and after a boot
   *  that reset root's keys), the key is put there through the login user's sudo, which
   *  Lima's cloud-init gives it at boot and root/start.sh then takes away. */
  const ensureRootSsh = async (name: string) => {
    if (rootReady.has(name)) return;
    const probe = () =>
      run("ssh", rootSshArgs(name, ["true"], {}), { env: env(), timeoutMs: 60_000 });
    if ((await probe()).code !== 0) {
      const pub = fs.readFileSync(path.join(LIMA_HOME, "_config", "user.pub"), "utf8").trim();
      if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( \S+)?$/.test(pub))
        throw new Error(`${LIMA_HOME}/_config/user.pub is not the ed25519 key Lima makes`);
      const put = await run(
        "ssh",
        sessionArgs(name, [
          "sudo",
          "-n",
          "bash",
          "-c",
          "install -d -m 0700 -o root -g root /root/.ssh && cat >/root/.ssh/authorized_keys.new && chmod 0600 /root/.ssh/authorized_keys.new && mv /root/.ssh/authorized_keys.new /root/.ssh/authorized_keys",
        ]),
        { env: env(), input: pub + "\n", timeoutMs: 60_000 },
      );
      const again = put.code === 0 ? await probe() : put;
      if (again.code !== 0)
        throw new Error(
          because(
            `cannot reach root in ${name}: ssh as root was refused and its login user could not install the key. Only the first bootstrap can install that key (root/start.sh then takes the login user's sudo away for good), so ${LIMA_HOME}/_config/user.pub or root's authorized_keys in ${name} has changed since. Its keys are on its own disk: make it again (desolate destroy, then bootstrap) only after adding new deploy keys is acceptable. What was said`,
            "root-ssh",
            again.stderr || again.stdout,
          ),
        );
    }
    rootReady.add(name);
  };
  // By its name too: a record that cannot be read just now must not send root's command
  // through the login user's sudo, where that user's own PATH would run it.
  const isRootVm = (name: string) =>
    name === rootVmName(INSTANCE) || meta(name)?.spec.role === "root";

  /** A session in a VM as its login user (root by `sudo`, `options.root`): ssh with the
   *  configuration Lima writes for the VM, on Lima's own control connection (its ssh.config
   *  names it). Not `limactl shell`, a Go program that builds the same ssh and waits on it
   *  (measured on the M1, Lima 2.3.0: `limactl shell <vm> true` 77 ms and 87 MB at its peak;
   *  the same command over ssh 8 ms and 1.5 MB).
   *
   *  - The command runs in a login shell, `"$SHELL" -l -c`: the VMs' profiles hold what
   *    their commands rely on. The git VM's (git/provision.sh) sets GIT_NO_LAZY_FETCH, so
   *    that a fetch from a mirror or a root's clone, whose config is
   *    the root's user's, fetches nothing further; the root's (root/start.sh) gives its login
   *    user the root's git config. A person's `desolate exec` gets the shell a login gives.
   *  - `-T`: no terminal, unless `terminal` (a person's, for `attach`).
   *  - LogLevel=ERROR: ssh's own notices are not the command's output.
   *  - Nothing of this Mac's environment goes: ssh sends a variable only where SendEnv names
   *    it, which neither this nor Lima's ssh.config does, and with -F no other ssh
   *    configuration is read.
   *  - `name` comes checked: exec, spawn, attach and dial ask `named` first, and the rest pass
   *    names this backend made. */
  const sessionArgs = (
    name: string,
    argv: string[],
    options: ExecOptions = {},
    { terminal = false, totalMs }: { terminal?: boolean; totalMs?: number } = {},
  ): string[] => [
    "-F",
    path.join(LIMA_HOME, name, "ssh.config"),
    "-o",
    "LogLevel=ERROR",
    terminal ? "-t" : "-T",
    `lima-${name}`,
    "--",
    sessionLine(argv, options, { sudo: options.root === true, totalMs }),
  ];
  /** `name`, if it is one of this stack's VMs' names (`PREFIX`, then a VM's own part, as
   *  shared/names.ts and templates.ts make them): else a refusal, before it is used. */
  const named = (name: string) => {
    if (!new RegExp(`^${PREFIX}[a-z0-9][a-z0-9-]{0,39}$`).test(name))
      throw new Error(`refused a session in '${printable(name, 80)}': not a VM of this stack`);
    return name;
  };
  /** Why no session can be had in a VM now, or null: it is not running (`up`), or it is and
   *  Lima's ssh configuration for it is not there. Said as desolate says it, with what to do,
   *  where ssh would say only that it could not connect. A file of Lima's that `up` was read
   *  from, or that ssh reads, that is there and could not be opened is said so, in the
   *  system's words, and never as a VM not running or a file not there: with the Mac's file
   *  table full (ENFILE), a VM that ran was said to have no ssh configuration. (Looked at
   *  again here, for the words alone: the refusal is the same either way.) */
  const unreachable = (name: string, up: boolean): string | null => {
    for (const file of up ? ["ssh.config"] : ["ha.pid", `${confinement.vmType}.pid`])
      try {
        fs.closeSync(fs.openSync(path.join(LIMA_HOME, name, file), "r"));
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException;
        if (code !== "ENOENT")
          return `${name} could not be reached: this Mac could not open its ${file} (${message}): desolate doctor`;
        if (up)
          return `${name} is running, but Lima's ssh configuration for it (${path.join(LIMA_HOME, name, file)}) is not there: desolate doctor`;
      }
    if (!up) {
      const m = meta(name);
      const labels = m?.spec.labels ?? {};
      const fix =
        m?.spec.role === "workspace" && labels.domain && labels.workspace
          ? `desolate start ${labels.domain}/${labels.workspace}`
          : m?.spec.role === "git"
            ? "desolate git"
            : "desolate bootstrap";
      return `${labels.title ?? name} is not running; start it: ${fix}`;
    }
    return null;
  };

  /** Whether a running vz VM's Lima host process is under today's profile (`profile`, written
   *  by `start` just before it starts the process, which keeps the profile for its whole life).
   *  A VM started otherwise (by Lima itself) may be handed any folder its host process can
   *  open, until it starts again. macOS says whether the process is sandboxed at all
   *  (sandbox_check, asked through the system's python, which Homebrew's command line tools
   *  provide: a file's age alone was fooled by a profile an earlier start had left); and the
   *  profile is today's if it carries today's rule and was written before the process started.
   *  Undecided is not ok. */
  const startedConfined = async (name: string): Promise<boolean | null> => {
    try {
      const file = path.join(LIMA_HOME, name, "confine.sb");
      if (!fs.readFileSync(file, "utf8").includes("(deny file-issue-extension)")) return false;
      const pid = fs.readFileSync(path.join(LIMA_HOME, name, "ha.pid"), "utf8").trim();
      if (!/^[0-9]+$/.test(pid)) return false;
      const asked = await run("/usr/bin/python3", [
        "-c",
        "import ctypes, sys\nf = ctypes.CDLL('/usr/lib/libSystem.dylib').sandbox_check\nf.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]\nprint(f(int(sys.argv[1]), None, 0))",
        pid,
      ]);
      if (asked.code !== 0 || !/^[01]$/.test(asked.stdout.trim())) return null;
      if (asked.stdout.trim() !== "1") return false;
      const ps = await run("ps", ["-o", "lstart=", "-p", pid], {
        env: { ...process.env, LC_ALL: "C" },
      });
      const began = Date.parse(ps.stdout.trim());
      // (ps says the start to the second.)
      return Number.isFinite(began) && began + 1000 >= fs.statSync(file).mtimeMs;
    } catch {
      return false;
    }
  };

  const real = (p: string) => fs.realpathSync.native(p);
  const confinement: Confinement =
    platform === "darwin"
      ? {
          vmType: "vz",
          file: "confine.sb",
          written: profile,
          under: (file, start) => ["sandbox-exec", "-f", file, ...start],
          swapSays: "Failed to issue sandbox extension",
          // The Mac's loopback, where the sandbox allows this VM one port.
          // A loopback port is open to every process on the Mac, so the link opens with a token
          // that only this host and this VM are given (shared/link.ts), which `clone` makes.
          link: (m) => ({
            guest: `tcp:192.168.5.2:${m.linkPort}#${m.linkToken}`,
            hostPort: m.linkPort,
            token: m.linkToken,
          }),
          sshHolder: () => "ha.pid",
          lsof: "/usr/sbin/lsof",
          async needs() {
            const sandbox = await run("sandbox-exec", ["-n", "no-network", "true"]);
            return [
              {
                name: "sandbox-exec (cuts a workspace's egress from outside it)",
                ok: sandbox.code === 0,
                detail: sandbox.code === 0 ? "present" : "not usable on this macOS",
                fix: "desolate's vz backend needs macOS's sandbox-exec",
              },
              // Measured, by tests/probes/v3/phase0-mac-egress3.sh and on every T4 run
              // (tests/v3/t3/01-boundaries): docs/v3/decisions.md, section 4.3.
              {
                name: "vz: ICMP from a workspace",
                ok: true,
                detail:
                  "closed by the same confinement as TCP, UDP and DNS (measured on Lima 2.3.0: a confined guest's echo gets no reply; the unconfined control's does)",
              },
            ];
          },
          confined: startedConfined,
          said: {
            ok: "every running VM's host process may hand it only its own shares",
            loose:
              "started without the profile that lets it be handed only its own shares: until it starts again, a share swapped for a link could hand it any folder of this Mac's user",
            undecided:
              "macOS could not be asked whether a VM's host process is sandboxed (/usr/bin/python3 did not answer)",
            undecidedFix:
              "xcode-select --install (the command line tools, which give /usr/bin/python3), then desolate doctor",
            limaFix: "brew install lima, or brew upgrade lima",
          },
        }
      : {
          vmType: "qemu",
          file: "confine.json",
          written: (m) => {
            const socket = m.spec.sockets[0]?.host;
            if (socket) fs.mkdirSync(path.dirname(socket), { recursive: true });
            return confineJson({
              folder: real(path.join(LIMA_HOME, m.spec.name)),
              limaHome: real(LIMA_HOME),
              shares: sharesAt(m),
              net:
                m.spec.egress === "none"
                  ? {
                      ssh: m.sshPort,
                      link: m.linkPort,
                      socket:
                        socket && path.join(real(path.dirname(socket)), path.basename(socket)),
                    }
                  : undefined,
              ...hostPlaces(),
            });
          },
          base: () =>
            confineJson({
              folder: real(path.join(LIMA_HOME, BASE)),
              limaHome: real(LIMA_HOME),
              shares: [{ location: RELEASE_DIR, at: real(RELEASE_DIR), writable: false }],
              ...hostPlaces(),
              fills: true,
            }),
          under: (file, start) => [
            "/usr/bin/python3",
            "-I",
            HELPER,
            "launch",
            real(path.dirname(file)),
            "--",
            ...start,
          ],
          swapSays: "is not a directory reached without a link",
          // In the VM's own network namespace, which nothing but its own processes share: no
          // token is needed there, and the bridge carries it to the daemon's socket for it.
          link: (m) => ({ guest: `tcp:192.168.5.2:${m.linkPort}` }),
          // With no egress, the helper's bridge holds it, outside the VM's network namespace;
          // with egress, QEMU's own forward.
          sshHolder: (egress) => (egress === "none" ? "bridge.pid" : "qemu.pid"),
          sshPid: (pid, egress) => (egress === "none" ? pid : jailedPid(pid)),
          lsof: "/usr/bin/lsof",
          needs: linuxNeeds,
          endOf,
          confined: async (name) => runsConfined(path.join(LIMA_HOME, name)),
          said: {
            ok: "every running VM's QEMU runs in namespaces of its own, under desolate's rules",
            loose:
              "started without desolate's namespaces and rules: until it starts again, its QEMU and virtiofsd may open any file of this user's",
            undecided: "this host's /proc did not say what a VM's QEMU runs under",
            undecidedFix: "desolate doctor",
            limaFix:
              "install Lima's Linux release, 2.3 or newer, from https://github.com/lima-vm/lima/releases into /usr/local",
          },
        };
  const vmUp = (name: string) => processesUp(path.join(LIMA_HOME, name), confinement.vmType);
  const vmState = (name: string) => vmStatus(path.join(LIMA_HOME, name), confinement.vmType);

  /** Wait for every share to be mounted as the spec says; stop the VM and refuse if one
   *  is mounted the wrong way, or is still missing after a minute. One session, which waits
   *  in the VM (sharesWait: a minute of the VM's clock, which does not run while the Mac
   *  sleeps) and answers once they are there. Mounting is the guest's own first step after
   *  ssh answers (measured on the M1: under a second), so a share missing after a minute is
   *  not late. A session that fails is tried again within the minute. */
  const sharesReady = async (name: string, m: Meta) => {
    const guests = m.spec.shares.map((share) => share.guest);
    let last = { missing: guests, wrong: [] as string[] };
    for (const began = performance.now(); performance.now() - began <= 60_000;) {
      const left = Math.max(1, Math.ceil((60_000 - (performance.now() - began)) / 1000));
      const totalMs = (left + 10) * 1000;
      const mounts = await run(
        "ssh",
        sessionArgs(name, sharesWait(guests, "virtiofs", left), {}, { totalMs }),
        { env: env(), timeoutMs: totalMs },
      );
      if (mounts.code === 0) {
        last = unmounted(mounts.stdout, m.spec.shares);
        if (last.wrong.length + last.missing.length === 0) return;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    await lima(["stop", "-f", name], { timeoutMs: 120_000 });
    throw new Error(
      last.wrong.length > 0
        ? `${name} came up with a share mounted against its spec (${last.wrong.join("; ")}); it was stopped. This is a bug in desolate's ${confinement.vmType} backend.`
        : `${name} came up without its shares after a minute (${last.missing.join(", ")}); it was stopped. ${path.join(LIMA_HOME, name, "ha.stderr.log")} may say why.`,
    );
  };

  /** Every `ssh.known_hosts` in this Lima home, by VM folder: the keys the Mac accepts. */
  const knownHosts = (): Record<string, string> => {
    const known: Record<string, string> = {};
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(LIMA_HOME);
    } catch {
      return known;
    }
    for (const entry of entries)
      try {
        known[entry] = fs.readFileSync(path.join(LIMA_HOME, entry, "ssh.known_hosts"), "utf8");
      } catch {
        /* not a VM, or one Lima has never started */
      }
    return known;
  };
  /** The most a VM may print while it is given a key: a public key is under 200 bytes. What
   *  it prints past that ends the command, and is all a failure records of it. */
  const KEY_SAID_MOST = 4096;
  const knownFile = (name: string) => path.join(LIMA_HOME, name, "ssh.known_hosts");
  /** Make a VM's ssh.known_hosts accept `key` alone, under Lima's alias for it (Lima adds its
   *  address at its next start, from the first key in the file), by a rename. */
  const accept = (name: string, key: string) => {
    let now = "";
    try {
      now = fs.readFileSync(knownFile(name), "utf8");
    } catch {
      /* written below */
    }
    if (keysIn(now).join("\n") === key) return;
    fs.writeFileSync(`${knownFile(name)}.tmp`, `lima-${name} ${key}\n`, { mode: 0o600 });
    fs.renameSync(`${knownFile(name)}.tmp`, knownFile(name));
  };
  /** Change a VM's key record in its desolate.json (written by a rename, as all of it is). */
  const recordKey = (name: string, record: KeyRecord) => {
    const m = meta(name);
    if (!m) throw new Error(`${name} is not a VM desolate made`);
    writeJson(metaFile(name), { ...m, hostKey: record.hostKey, hostKeyNext: record.hostKeyNext });
  };
  /** Whether a VM is known by the key desolate gave it, and its ssh.known_hosts says so (a
   *  change done, though not yet confirmed by a later start, counts). The record, not the
   *  other folders' files, says whether it was given one: a VM whose source is gone (a
   *  template removed, a base made again) still has its key on its disk. */
  const keyRight = (name: string) => {
    const m = meta(name);
    if (!m?.hostKey || (m.hostKeyNext && m.hostKeyNext.next !== m.hostKey)) return false;
    try {
      return keysIn(fs.readFileSync(knownFile(name), "utf8")).join("\n") === m.hostKey;
    } catch {
      return false;
    }
  };
  /** Every key a file accepts, or desolate recorded, for any VM in this Lima home but `name`. */
  const keysElsewhere = (name: string) => {
    const keys = new Set<string>();
    for (const [other, text] of Object.entries(knownHosts()))
      if (other !== name) {
        for (const key of keysIn(text)) keys.add(key);
        const m = meta(other);
        for (const key of [m?.hostKey, m?.hostKeyNext?.was, m?.hostKeyNext?.next])
          if (key) keys.add(key);
      }
    return keys;
  };
  /** The port a VM's ssh.config has ssh reach it at on 127.0.0.1 (Lima writes it at each
   *  start), or null. */
  const sshPortOf = (name: string): number | null => {
    try {
      const config = fs.readFileSync(path.join(LIMA_HOME, name, "ssh.config"), "utf8");
      if (!/^\s*Hostname 127\.0\.0\.1\s*$/m.test(config)) return null;
      const port = Number(/^\s*Port (\d+)\s*$/m.exec(config)?.[1]);
      return Number.isInteger(port) ? port : null;
    } catch {
      return null;
    }
  };
  /** Why what answers at a VM's ssh port on this Mac may not be that VM, or null: it is that
   *  VM's own Lima process (ha.pid) listening on 127.0.0.1 at the port its ssh.config names.
   *  That process carries a connection only to its own VM, and holds the address and port for
   *  as long as it runs. Asked before a session whose other end the host key cannot tell
   *  (one the Mac knows by a key other VMs have). */
  const notItself = async (name: string): Promise<string | null> => {
    const port = sshPortOf(name);
    if (port === null) return `${name}'s ssh.config names no port on 127.0.0.1`;
    const egress = meta(name)?.spec.egress;
    const holder = confinement.sshHolder(egress);
    let pid = "";
    try {
      pid = fs.readFileSync(path.join(LIMA_HOME, name, holder), "utf8").trim();
      pid = confinement.sshPid?.(pid, egress) ?? pid;
    } catch {
      /* said below */
    }
    const listening = await run(confinement.lsof, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"]);
    return ownListener(listening.stdout, pid, port)
      ? null
      : `what listens at ${name}'s ssh port (127.0.0.1:${port}) is not its own Lima process (${pid || `no ${holder}`})`;
  };
  /** Lima's control connection to a VM, and root's in the root VM, take no more sessions
   *  (`-O stop`: the sessions they carry go on), and desolate's own connection for channels
   *  ends (its channels with it: the daemon opens it again at its next dial), so that the
   *  next of each connects anew and checks the host key as the VM's ssh.known_hosts says now.
   *  No master: nothing to stop. */
  const stopMasters = async (name: string) => {
    await channels.exit(name);
    for (const socket of ["ssh.sock", "ssh-root.sock"])
      await run(
        "ssh",
        [
          "-F",
          path.join(LIMA_HOME, name, "ssh.config"),
          "-o",
          `ControlPath=${path.join(LIMA_HOME, name, socket)}`,
          "-O",
          "stop",
          `lima-${name}`,
        ],
        { env: env(), timeoutMs: 30_000, maxBytes: KEY_SAID_MOST },
      );
  };
  /** A new connection to a VM as its login user, its host key checked strictly against
   *  `knownHosts` (the VM's own file unless said): `in` only if the VM holds that key's
   *  private half; `key` if ssh refused the key the VM showed; `other` for any other end. */
  const tryIn = async (name: string, knownHosts = knownFile(name)) => {
    const tried = await run(
      "ssh",
      [
        "-o",
        "ControlPath=none",
        "-o",
        `UserKnownHostsFile=${knownHosts}`,
        ...sessionArgs(name, ["true"]),
      ],
      { env: env(), timeoutMs: 30_000, maxBytes: KEY_SAID_MOST },
    );
    return tried.code === 0
      ? "in"
      : /Host key verification failed|IDENTIFICATION HAS CHANGED/.test(tried.stderr)
        ? "key"
        : "other";
  };
  const letIn = async (name: string) => (await tryIn(name)) === "in";
  /** Which of `keys`, each recorded by desolate for this VM, the VM proves it holds to a new
   *  connection (tried one by one, each in a file of its own); `neither` if ssh refused the
   *  key it showed against each; null if that could not be told. */
  const heldKey = async (name: string, keys: string[]): Promise<string | "neither" | null> => {
    const trial = `${knownFile(name)}.trial.tmp`;
    try {
      let refused = 0;
      for (const key of keys) {
        fs.writeFileSync(trial, `lima-${name} ${key}\n`, { mode: 0o600 });
        const tried = await tryIn(name, trial);
        if (tried === "in") return key;
        if (tried === "key") refused += 1;
      }
      return refused === keys.length ? "neither" : null;
    } finally {
      fs.rmSync(trial, { force: true });
    }
  };
  /** The keys desolate recorded for a VM, the likelier first, or none (never given one). */
  const keysOf = (record: KeyRecord): string[] => {
    const change = record.hostKeyNext;
    if (!change) return record.hostKey ? [record.hostKey] : [];
    return record.hostKey === change.next ? [change.next, change.was] : [change.was, change.next];
  };
  /** Said when a VM holds no key desolate recorded for it: what that means, and the way back. */
  const holdsNeither = (name: string) =>
    `${meta(name)?.spec.labels.title ?? name} holds no ssh host key desolate recorded for it (its disk may be from another moment than desolate's record, or something other than desolate changed its keys), and is not used. To take, once, the key it shows through its own Lima process and give it a new one at once: desolate host-key ${meta(name)?.spec.labels.title ?? name}`;
  /** Host keys of every type made by root in the VM, in a folder of their own beside sshd's
   *  (NEW_KEYS: the same file system, so that putting them in place is a rename), and the new
   *  ed25519 one printed. Every type: with none missing, cloud-init (which sees a new
   *  instance id at each boot: Lima gives one) makes none. */
  const NEW_KEYS = "/etc/ssh/.desolate-host-keys";
  const MAKE_KEYS = `set -eu\nrm -rf ${NEW_KEYS}\ninstall -d -m 0700 ${NEW_KEYS}\nmkdir -p ${NEW_KEYS}/etc/ssh\nssh-keygen -A -f ${NEW_KEYS} >/dev/null\nsync ${NEW_KEYS}/etc/ssh/ssh_host_*\ncat ${NEW_KEYS}/etc/ssh/ssh_host_ed25519_key.pub`;
  /** Those keys (already on the disk: MAKE_KEYS syncs each) put in place, each by a rename
   *  (so sshd never reads half a key, nor an empty one after a crash; it reads its keys
   *  afresh for each connection: no reload, measured), the folder synced so the renames
   *  last, and the key sshd now holds printed. Done again, it moves what is left and prints
   *  the same. */
  const PUT_KEYS = `set -eu\nfor key in ${NEW_KEYS}/etc/ssh/ssh_host_*; do if [ -e "$key" ]; then mv -f "$key" /etc/ssh/; fi; done\nrm -rf ${NEW_KEYS}\nsync /etc/ssh\nsync\ncat /etc/ssh/ssh_host_ed25519_key.pub`;
  const asRoot = (name: string, script: string) =>
    backend.exec(name, ["bash", "-c", script], {
      root: true,
      timeoutMs: 60_000,
      maxBytes: KEY_SAID_MOST,
    });
  const lastLine = (result: RunResult) => result.stdout.trim().split("\n").pop() ?? "";
  /** One change of a VM's key at a time, on this Mac: a start, and bootstrap meeting it. */
  const keyLock = (name: string) => path.join(paths.run, "host-keys", `${name}.lock`);

  /** The rest of a change whose new key `next` is recorded: the keys put in place in the VM
   *  (again, if they were), the Mac's file saying `next`, the old control connections stopped,
   *  a new connection checked against the file let in, and the change recorded as done (the
   *  old key kept beside it until a later start confirms it: `confirm`). */
  const finishKey = async (name: string, change: { was: string; next: string }) => {
    const next = change.next;
    const put = await asRoot(name, PUT_KEYS);
    if (put.code !== 0 || hostKeyOf(lastLine(put)) !== next)
      throw new Error(
        because(
          `${name} did not put the ssh host key desolate recorded for it in place`,
          "host-key",
          put.stderr || put.stdout,
        ),
      );
    accept(name, next);
    await stopMasters(name);
    if (!(await letIn(name)))
      throw new Error(
        `${name}'s new ssh host key was recorded, and a new connection checked against it was refused`,
      );
    recordKey(name, { hostKey: next, hostKeyNext: change });
  };
  /** Give a running VM an ssh host key of its own, made in it, and make it the only one the
   *  Mac accepts for it; or finish a change of it that was cut short, or set its file back to
   *  the key it was given. Under keyLock. What it did: `own`, `made` or `finished`.
   *
   *  The session that makes the key cannot be told from another VM's by its key (it is one
   *  other VMs have), so it is had only once `notItself` says the VM's own Lima process holds
   *  its port, and on a connection made after that (the masters stopped first). In a clone of
   *  the base at its first start, no project code has run. A clone of a template has its
   *  domain's project and environment on its disk from its first boot: what it prints stays
   *  within that domain, and so does any VM that has run project code. Whatever a VM prints is
   *  taken only as an ed25519 key that no other VM is known by, and recorded as done only once
   *  a new connection, its host key checked against it, is let in (so it holds that key's
   *  private half).
   *
   *  The new key is recorded as `hostKeyNext` before the VM puts it in place, so that a
   *  change cut short anywhere (a timeout, a dropped session, Ctrl-C, a crash) leaves a VM
   *  whose key is one of the two desolate recorded for it: `start` lets Lima in with
   *  whichever the VM proves it holds, and this then finishes the change or makes it again.
   *  Lima rewrites ssh.known_hosts at each start from the first key in it, and checks that
   *  the VM presents it (pkg/sshutil/hostkey.go, v2.3.0). `started`: just after a start of
   *  the VM, the only time a done change is confirmed (it outlived a boot). */
  const ownKey = async (name: string, started: boolean): Promise<"own" | "made" | "finished"> => {
    const why = await notItself(name);
    if (why) throw new Error(why);
    const m = meta(name);
    if (!m) throw new Error(`${name} is not a VM desolate made`);
    const change = m.hostKeyNext;
    const held = change ? await heldKey(name, keysOf(m)) : null;
    if (held === "neither") throw new Error(holdsNeither(name));
    const step = hostKeyStep(m, held);
    if (step === "refuse")
      throw new Error(`${name} could not be asked which ssh host key it holds: desolate doctor`);
    if (step === "own" || step === "confirm") {
      const key = m.hostKey!;
      accept(name, key);
      await stopMasters(name);
      const tried = await tryIn(name);
      if (tried === "key") throw new Error(holdsNeither(name));
      if (tried !== "in") throw new Error(`${name} could not be reached over ssh: desolate doctor`);
      if (step === "confirm" && started) recordKey(name, { hostKey: key });
      return "own";
    }
    if (step === "finish") {
      accept(name, change!.next);
      await stopMasters(name);
      await finishKey(name, change!);
      return "finished";
    }
    const was = change ? change.was : keysIn(fs.readFileSync(knownFile(name), "utf8"))[0];
    if (!was) throw new Error(`${name}'s ssh.known_hosts holds no key`);
    accept(name, was);
    await stopMasters(name);
    const made = await asRoot(name, MAKE_KEYS);
    const next = made.code === 0 ? hostKeyOf(lastLine(made)) : null;
    if (!next)
      throw new Error(
        because(
          `${name} did not make an ssh host key of its own`,
          "host-key",
          made.stderr || made.stdout,
        ),
      );
    if (next === was || keysElsewhere(name).has(next))
      throw new Error(`${name} answered with an ssh host key another VM is known by`);
    recordKey(name, { hostKeyNext: { was, next } });
    await finishKey(name, { was, next });
    return "made";
  };

  const backend: Backend = {
    kind: confinement.vmType,
    isolated: true,

    async check(): Promise<Check[]> {
      const checks: Check[] = [];
      const version = await run(LIMACTL, ["--version"], { env: env() });
      const number = /(\d+)\.(\d+)\.(\d+)/.exec(version.stdout);
      // vz needs 2.3: on 2.1.2 a confined guest's pings were answered and it was never
      // shown that nothing left the Mac; on 2.3.0 they are not (decisions.md, section 4.3).
      const [major, minor] = number ? [Number(number[1]), Number(number[2])] : [0, 0];
      const least = [2, 3];
      checks.push({
        name: "lima",
        ok:
          version.code === 0 &&
          number !== null &&
          (major > least[0]! || (major === least[0] && minor >= least[1]!)),
        detail: version.code === 0 ? version.stdout.trim() : "limactl was not found",
        fix:
          platform === "darwin"
            ? `brew ${version.code === 0 ? "upgrade" : "install"} lima (${least.join(".")} or newer)`
            : confinement.said.limaFix,
      });
      for (const override of ["default.yaml", "override.yaml"])
        if (fs.existsSync(path.join(LIMA_HOME, "_config", override)))
          checks.push({
            name: "lima overrides",
            ok: false,
            detail: `${LIMA_HOME}/_config/${override} would change every VM (it could add a network)`,
            fix: `remove ${LIMA_HOME}/_config/${override}`,
          });
      checks.push(...(await confinement.needs()));
      // macOS keeps a unix socket's path under 104 bytes, and Lima's ssh control socket (and
      // desolate's own, for root in the root VM) is under each VM's directory. The longest
      // is a workspace VM's (found on the M1, where a long home made Lima refuse to start).
      // So are desolate's sockets for a VM's channels (channelsDontFit).
      const longest = path.join(LIMA_HOME, `${PREFIX}0123456789`, "ssh-root.sock.0123456789012345");
      const channels = channelsDontFit(path.join(LIMA_HOME, `${PREFIX}0123456789`, "ch"));
      const fits = Buffer.byteLength(longest) <= SOCKET_PATH_MAX && !channels;
      checks.push({
        name: "socket paths fit",
        ok: fits,
        detail: fits
          ? `the longest fits in ${SOCKET_PATH_MAX} bytes`
          : (channels ??
            `the longest is ${Buffer.byteLength(longest)} bytes, over ${SOCKET_PATH_MAX}: ${LIMA_HOME}`),
        fix: "set DESOLATE_HOME to a shorter path (the default, ~/.desolate, fits unless your home's path is very long)",
      });
      // Every running VM may be handed only its own shares: one whose processes started
      // without its confinement keeps no such limit.
      const loose: string[] = [];
      let undecided = false;
      for (const vm of await backend.list())
        if (vm.status === "running") {
          const confined = await confinement.confined(vm.name);
          if (confined === null) undecided = true;
          else if (!confined) loose.push(vm.labels.title ?? vm.name);
        }
      checks.push({
        name: "VMs started confined",
        ok: loose.length === 0 && !undecided,
        detail: undecided
          ? confinement.said.undecided
          : loose.length === 0
            ? confinement.said.ok
            : `${loose.join(", ")} ${confinement.said.loose}`,
        fix: undecided
          ? confinement.said.undecidedFix
          : "restart each: desolate stop <domain>/<workspace> && desolate start <domain>/<workspace> (the root VM: desolate down, then desolate bootstrap)",
      });
      // Each VM whose processes are up is known by the key desolate gave it, and by no other
      // VM's (from desolate's record and from Lima's files). A stopped one is set right as it
      // starts (`start`), before any session of desolate's.
      const known = knownHosts();
      const shared = sharedHostKeys(known);
      const vms = await backend.list();
      const titled = (name: string) => vms.find((vm) => vm.name === name)?.labels.title ?? name;
      const wrong: string[] = [];
      let later = 0;
      let baseUp = false;
      for (const vm of vms) {
        const up = vmUp(vm.name);
        if (vm.name === BASE) {
          baseUp = up;
          continue;
        }
        const m: KeyRecord = meta(vm.name) ?? {};
        const title = titled(vm.name);
        const said = shared[vm.name]
          ? `${title} accepts the same ssh host key as ${shared[vm.name]!.map(titled).join(", ")}`
          : m.hostKeyNext && m.hostKeyNext.next !== m.hostKey
            ? `${title}'s change of ssh host key was cut short`
            : !m.hostKey
              ? `${title} has not been given an ssh host key of its own`
              : keysIn(known[vm.name] ?? "").join("\n") !== m.hostKey
                ? `${title}'s ssh.known_hosts does not say the key desolate gave it`
                : null;
        if (said && up) wrong.push(said);
        else if (said) later += 1;
      }
      checks.push({
        name: "VMs have ssh host keys of their own",
        ok: wrong.length === 0,
        detail:
          wrong.length > 0
            ? wrong.join("; ")
            : [
                "every running VM is known by the key desolate gave it alone",
                ...(later > 0 ? [`${later} stopped VM(s) are set right as they start`] : []),
                ...(baseUp
                  ? [
                      "the base VM is running, to be provisioned: it is reached only once its own Lima process holds its port",
                    ]
                  : []),
              ].join("; "),
        fix: "desolate bootstrap (it gives each running VM a key of its own, made in it); a VM that holds no key desolate recorded for it: desolate host-key <vm>",
      });
      const haveBase = fs.existsSync(path.join(LIMA_HOME, BASE, "lima.yaml"));
      const stamp = baseStamp();
      const current = haveBase && stamp === imageFingerprint();
      checks.push({
        name: "base image",
        ok: current,
        detail: !haveBase
          ? "no base VM yet"
          : current
            ? `the base VM ${BASE}, provisioned from this desolate's image (${stamp})`
            : `the base VM ${BASE} was provisioned from ${stamp ? `another image (${stamp})` : "an image older than image stamps"}; this desolate's is ${imageFingerprint()}`,
        fix: `desolate bootstrap${haveBase ? " (it provisions the base again, in place: minutes, once)" : ""}`,
      });
      return checks;
    },

    baseStale() {
      if (!fs.existsSync(path.join(LIMA_HOME, BASE, "lima.yaml"))) return null;
      const stamp = baseStamp();
      return stamp === imageFingerprint()
        ? null
        : `the base VM was provisioned from ${stamp ? `image ${stamp}` : "an unstamped image"}, and this desolate's is ${imageFingerprint()}`;
    },

    async ensureImage(log) {
      fs.mkdirSync(LIMA_HOME, { recursive: true });
      const fingerprint = imageFingerprint();
      const provision = async (what: string) => {
        // As root, in a VM every workspace has the host key of (they are cloned from it): what
        // answers is taken to be the base only if the base's own Lima process holds its port.
        const why = await notItself(BASE);
        if (why) return { code: 1, stdout: "", stderr: why };
        log(`provisioning it${what} (packages, node, docker, the editor server): several minutes`);
        // No timer (R4): it downloads packages over this Mac's link, however slow, and the
        // person at the terminal is the one waiting. It says each step as it starts it
        // (provision.sh's `==>` lines), so a wait is a wait on something named, and Ctrl-C
        // stops it: provision.sh is idempotent, and bootstrap runs it again.
        return runStreamed(
          "ssh",
          sessionArgs(BASE, ["bash", "/desolate/release/image/provision.sh"], {
            root: true,
            env: { DESOLATE_IMAGE_KIND: "vm", DESOLATE_IMAGE_FINGERPRINT: fingerprint },
          }),
          { env: env(), lines: (line) => provisionStep(line, log) },
        );
      };
      // What provision.sh said when it failed: its errors are on stderr, its steps on stdout.
      const provisionSaid = (result: RunResult) => `${result.stdout}\n${result.stderr}`;
      const file = path.join(LIMA_HOME, "base.yaml");
      /** The base VM's start (`create`: its first, from base.yaml), under its confinement
       *  where it has one (`base`), and as Lima starts it where not. */
      const startBase = async (create: boolean) => {
        const timeout = ["--timeout", boot().flag];
        if (!confinement.base)
          return limaOk(
            create ? ["start", `--name=${BASE}`, ...timeout, file] : ["start", BASE, ...timeout],
            { timeoutMs: boot().timeoutMs },
          );
        if (create) await limaOk(["create", `--name=${BASE}`, file]);
        const confined = path.join(LIMA_HOME, BASE, confinement.file);
        fs.writeFileSync(confined, confinement.base());
        const [command, ...rest] = confinement.under(confined, [
          LIMACTL,
          "--tty=false",
          "start",
          ...timeout,
          BASE,
        ]);
        const result = await run(command!, rest, { env: env(), timeoutMs: boot().timeoutMs });
        if (result.code !== 0)
          throw new Error(
            because(
              `could not start ${BASE} confined (exit ${result.code})`,
              "limactl-start",
              result.stderr || result.stdout,
            ),
          );
      };
      if (fs.existsSync(path.join(LIMA_HOME, BASE, "lima.yaml"))) {
        const stamp = baseStamp();
        if (stamp === fingerprint) return log(`base VM ${BASE} present, image ${fingerprint}`);
        // Older than this desolate (pins.env, a lock or provision.sh changed since it was
        // made): provisioned again in place. provision.sh is idempotent; what it installs
        // changes, nothing of the stack's lives in the base.
        log(
          `base VM ${BASE} was provisioned from ${stamp ? `image ${stamp}` : "an unstamped image"}; this desolate's is ${fingerprint}`,
        );
        await startBase(false);
        const again = await provision(" again");
        await limaOk(["stop", BASE], { timeoutMs: 300_000 });
        if (again.code !== 0)
          throw new Error(
            because(
              "provisioning the base VM again failed (it is left as it was, still older)",
              "provision-base",
              provisionSaid(again),
            ),
          );
        fs.writeFileSync(path.join(LIMA_HOME, BASE, STAMP), `${fingerprint}\n`);
        return;
      }
      // Boot Lima's Ubuntu image once, provision it with image/provision.sh, and stop it.
      // Every VM is then a copy-on-write clone.
      fs.writeFileSync(file, baseYaml());
      log("creating the base VM from Lima's pinned Ubuntu image (downloads it the first time)");
      await startBase(true);
      const provisioned = await provision("");
      if (provisioned.code !== 0) {
        await lima(["delete", "-f", BASE]);
        throw new Error(
          because("provisioning the base VM failed", "provision-base", provisionSaid(provisioned)),
        );
      }
      await limaOk(["stop", BASE], { timeoutMs: 300_000 });
      fs.writeFileSync(path.join(LIMA_HOME, BASE, STAMP), `${fingerprint}\n`);
    },

    async create(spec) {
      return backend.clone(BASE, spec);
    },

    async clone(from, spec) {
      sharesPlain(spec.shares);
      for (const share of spec.shares) fs.mkdirSync(share.host, { recursive: true });
      sharesPlain(spec.shares);
      for (const socket of spec.sockets)
        fs.mkdirSync(path.dirname(socket.host), { recursive: true });
      const m: Meta = {
        spec,
        sshPort: await freePort(),
        linkPort: await freePort(),
        linkToken: randomBytes(16).toString("hex"),
      };
      // Its ports are this stack's from now (hostPorts), not only once its own record is
      // written after the clone: the host daemon binds no port a VM of this stack is given.
      const held = path.join(LIMA_HOME, `${spec.name}.ports.json`);
      writeJson(held, { sshPort: m.sshPort, linkPort: m.linkPort });
      // The clone has `from`'s host keys on its disk, and its ssh.known_hosts and desolate.json
      // (Lima copies the folder), until its first start gives it its own (`start`): `m` has no
      // key record, and a record copied from `from` is not taken (`meta`). Its first session waits until
      // Lima's own process holds its port (`notItself`). A template, the one VM cloned from
      // besides the base, is not started again once it is (templates.ts): its key is on its
      // clones' disks.
      const args = [
        "clone",
        ...settings(spec, m.sshPort).flatMap((assignment) => ["--set", assignment]),
        from,
        spec.name,
      ];
      try {
        await limaOk(args, { timeoutMs: 600_000 });
        writeJson(metaFile(spec.name), m);
      } finally {
        fs.rmSync(held, { force: true });
      }
    },

    async start(name) {
      const m = meta(name);
      if (!m) throw new Error(`${name} is not a VM desolate made`);
      sharesPlain(m.spec.shares);
      const args = ["start", "--timeout", boot().flag, name];
      const file = path.join(LIMA_HOME, name, confinement.file);
      // After sharesPlain: it names each share where it must be.
      fs.writeFileSync(file, confinement.written(m));
      // Its key, from Lima's start to desolate's first session, is one change at a time.
      await withLock(
        keyLock(name),
        async () => {
          if ((await vmState(name)) !== "running") newLinkToken(name);
          // The file says what desolate recorded (a `limactl copy` rewrites it from what it
          // read before): the likelier key. While Lima waits for the VM, the file is made to
          // say whichever recorded key the VM proves it holds (Lima reads it at each try,
          // every 3 s, and refuses a key it does not say): a change cut short, or a record
          // ahead of the VM's disk, starts. A VM that holds none, said twice, is stopped, and
          // refused in words below, rather than waited on for Lima's ten minutes.
          const keys = keysOf(meta(name) ?? m);
          if (keys[0]) accept(name, keys[0]);
          let starting = true;
          let neither = 0;
          const found = (async () => {
            while (keys.length > 0 && starting && neither < 2) {
              await new Promise((resolve) => setTimeout(resolve, 1000));
              if (!starting || (await notItself(name)) !== null) continue;
              const held = await heldKey(name, keys);
              if (held === "neither") neither += 1;
              else if (held === null) neither = 0;
              else return accept(name, held);
            }
            if (neither >= 2) await lima(["stop", "-f", name], { timeoutMs: 120_000 });
          })().catch(() => {});
          // Lima's processes start under it and keep it for their whole life.
          const [command, ...rest] = confinement.under(file, [LIMACTL, "--tty=false", ...args]);
          const result = await run(command!, rest, { env: env(), timeoutMs: boot().timeoutMs });
          starting = false;
          await found;
          if (neither >= 2) throw new Error(holdsNeither(name));
          if (result.code !== 0)
            throw new Error(
              because(
                `could not start ${name} confined. If what follows says "${confinement.swapSays}", a share of it changed after desolate checked it: see desolate doctor, and ${path.join(LIMA_HOME, name, "ha.stderr.log")}. limactl said`,
                "limactl-start",
                result.stderr || result.stdout,
              ),
            );
          // Before any session of desolate's, and so before any project code runs in a clone
          // of the base. A clone has no record: it is given its own key, whoever else exists.
          if (!keyRight(name) || meta(name)?.hostKeyNext)
            await ownKey(name, true).catch(async (error: Error) => {
              await lima(["stop", "-f", name], { timeoutMs: 120_000 });
              throw new Error(`${name} was stopped: ${error.message}`);
            });
        },
        { signal: AbortSignal.timeout(boot().timeoutMs) },
      );
      await sharesReady(name, m);
    },

    async forgetHostKey(name) {
      const m = meta(named(name));
      if (!m) throw new Error(`${name} is not a VM desolate made`);
      // With no record and no ssh.known_hosts, Lima takes the key the VM shows at its port
      // once, at its next start (pkg/sshutil/hostkey.go: on its own listener, which it holds),
      // and that start gives the VM a new key at once, as at a first start: only once lsof
      // says the VM's own Lima process holds its port (`notItself`), else the VM is stopped
      // and refused.
      await withLock(
        keyLock(name),
        async () => {
          if (vmUp(name))
            throw new Error(`${m.spec.labels.title ?? name} is running: it must be stopped first`);
          recordKey(name, {});
          fs.rmSync(knownFile(name), { force: true });
        },
        { signal: AbortSignal.timeout(60_000) },
      );
    },

    async ownHostKeys(log) {
      for (const vm of await backend.list()) {
        // Every VM whose processes are up, as spawn and dial reach it, not only one that
        // answers: one that cannot be given its key is stopped.
        if (vm.name === BASE || !vmUp(vm.name) || keyRight(vm.name)) continue;
        const title = vm.labels.title ?? vm.name;
        try {
          const did = await withLock(keyLock(vm.name), () => ownKey(vm.name, false), {
            wait: false,
          });
          log(
            did === "own"
              ? `${title}: its ssh.known_hosts set back to the key desolate gave it`
              : `${title}: given an ssh host key of its own, made in it`,
          );
        } catch (error) {
          if ((error as { holder?: unknown }).holder) {
            log(`${title}: its key is being seen to by another desolate command`);
            continue;
          }
          await lima(["stop", "-f", vm.name], { timeoutMs: 120_000 });
          log(
            `${title} was stopped: ${printable((error as Error).message, 300)}. It is given a key of its own when it starts again.`,
          );
        }
      }
    },

    async stop(name) {
      await limaOk(["stop", name], { timeoutMs: 600_000 });
    },
    async resize(name, size) {
      const m = meta(name);
      if (!m) throw new Error(`${name} is not a VM desolate made`);
      // Lima's own edit of a stopped VM (measured on the M1: the guest has the new
      // memory at its next boot, and its root filesystem grows to a larger disk). A disk
      // never shrinks: Lima refuses, and the caller refuses first.
      const disk = Math.max(m.spec.diskGiB ?? BASE_DISK_GIB, BASE_DISK_GIB);
      await limaOk(
        [
          "edit",
          "--cpus",
          String(size.cpus),
          "--memory",
          String(size.memoryMiB / 1024),
          ...(size.diskGiB > disk ? ["--disk", String(size.diskGiB)] : []),
          name,
        ],
        { timeoutMs: 120_000 },
      );
      // Read again under the lock every writer of the record takes: a start beside this one
      // made its link token new meanwhile, and writing what was read before would undo it.
      await withLock(keyLock(name), async () => {
        const now = meta(name) ?? m;
        writeJson(metaFile(name), {
          ...now,
          spec: {
            ...now.spec,
            cpus: size.cpus,
            memoryMiB: size.memoryMiB,
            diskGiB: Math.max(size.diskGiB, disk),
          },
        });
      });
    },
    async reshare(spec) {
      const m = meta(spec.name);
      if (!m) throw new Error(`${spec.name} is not a VM desolate made`);
      // Lima's own edit of a stopped VM, as resize's; what it starts under is written from the
      // record at each start (start, above), so it names the new shares too.
      await limaOk(["edit", "--set", mounts(spec.shares), spec.name], { timeoutMs: 120_000 });
      // Under the lock every writer of the record takes (resize, above).
      await withLock(keyLock(spec.name), async () => {
        const now = meta(spec.name) ?? m;
        writeJson(metaFile(spec.name), { ...now, spec: { ...now.spec, shares: spec.shares } });
      });
    },
    async destroy(name) {
      await lima(["delete", "-f", name], { timeoutMs: 300_000 });
      fs.rmSync(path.join(LIMA_HOME, name), { recursive: true, force: true });
    },

    async info(name): Promise<VmInfo> {
      const m = meta(name);
      return {
        name,
        status: await vmState(name),
        labels: m ? { ...m.spec.labels, role: m.spec.role } : {},
      };
    },

    async list() {
      let names: string[] = [];
      try {
        names = fs
          .readdirSync(LIMA_HOME)
          .filter(
            (entry) =>
              entry.startsWith(PREFIX) && fs.existsSync(path.join(LIMA_HOME, entry, "lima.yaml")),
          );
      } catch {
        return [];
      }
      return Promise.all(names.sort().map((name) => backend.info(name)));
    },

    async exec(name, argv, options = {}): Promise<RunResult> {
      const why = unreachable(named(name), (await vmState(name)) === "running");
      if (why) return { code: 1, stdout: "", stderr: `${why}\n` };
      const asRoot = options.root === true && isRootVm(name);
      if (asRoot) await ensureRootSsh(name);
      // A long step a person waits on, or an archive: streamed, and under no timer (stream.ts),
      // here or in the VM.
      const streamed = Boolean(options.lines || options.stdoutTo || options.stdinFrom);
      const totalMs = streamed ? undefined : options.timeoutMs;
      const args = asRoot
        ? rootSshArgs(name, argv, options, totalMs)
        : sessionArgs(name, argv, options, { totalMs });
      if (streamed)
        return runStreamed("ssh", args, {
          env: env(),
          input: options.input,
          lines: options.lines,
          stdoutTo: options.stdoutTo,
          stdinFrom: options.stdinFrom,
        });
      return run("ssh", args, {
        env: env(),
        input: options.input,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
        idleMs: options.idleMs,
        maxBytes: options.maxBytes,
        stderrLines: options.stderrLines,
      });
    },

    spawn(name, argv, options = {}) {
      // (Asked by the VM's processes alone: a spawn is answered at once, and the socket's
      // answer is not. A host agent gone while its pid lives on leaves ssh to say so.) Refused,
      // it is a child that ended saying why, with no process; and so is an ssh that could not
      // start (started): a child, never an 'error' event, which unheard ends the daemon.
      const why = unreachable(named(name), vmUp(name));
      if (why) return ended(why, 1);
      // Root in the root VM: ssh as root with this home's key, as exec reaches it, never
      // through the login user. On exec's shared connection: a session held open (a review,
      // as long as a person reads a push) starves nothing there, where sshd allows a thousand
      // (root/start.sh), and this ssh is a client of it, so ending it ends its session alone.
      // Root's key is put there at bootstrap (ensureRootSsh); until then ssh is refused, and
      // the child fails saying so.
      if (options.root && isRootVm(name))
        return started("ssh", rootSshArgs(name, argv, options), {
          stdio: ["pipe", "pipe", "pipe"],
          env: env(),
        });
      return started("ssh", sessionArgs(name, argv, options), {
        stdio: ["pipe", "pipe", "pipe"],
        env: env(),
      });
    },

    async attach(name, argv, options = {}) {
      const why = unreachable(named(name), (await vmState(name)) === "running");
      if (why) {
        process.stderr.write(`desolate: ${why}\n`);
        return 1;
      }
      // A terminal for the VM's program when a person is at one, both ways (its prompt, its
      // line editing, Ctrl-C to the program in the VM); what it prints filtered (attach.ts).
      const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
      return attachFiltered(
        "ssh",
        sessionArgs(name, argv, { cwd: options.cwd }, { terminal }),
        env(),
      );
    },

    dial(name, target) {
      // A channel on desolate's own ssh connection to the VM (channel): sshd opens it itself,
      // so a connection starts no process in the VM or here (a session running socat would
      // start an ssh here and 4 processes in the root VM). Refused by the VM's processes alone,
      // as spawn is: a connection is answered at once.
      const why = unreachable(named(name), vmUp(name));
      if (why) throw new Error(why);
      socatAddress(target);
      return channels.dial(name, target);
    },

    release: (name, target) => channels.release(name, target),

    link(name) {
      const m = meta(name);
      if (!m) throw new Error(`${name} is not a VM desolate made`);
      return confinement.link(m);
    },

    hostPorts() {
      const ports = new Set<number>();
      let names: string[] = [];
      try {
        names = fs.readdirSync(LIMA_HOME);
      } catch {
        return ports;
      }
      for (const name of names) {
        // A VM being cloned: its ports, given out before its folder is there (`clone`). One
        // left by a desolate ended during a clone is nobody's, and goes: older than a clone
        // may take (10 minutes), or its VM's own record written (it names them from then on).
        let m: { sshPort: number; linkPort: number } | null = meta(name);
        if (name.endsWith(".ports.json")) {
          const file = path.join(LIMA_HOME, name);
          const vm = name.slice(0, -".ports.json".length);
          const stale =
            meta(vm) !== null ||
            Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 900_000;
          if (stale) fs.rmSync(file, { force: true });
          else m = readJson<{ sshPort: number; linkPort: number } | null>(file, null);
        }
        if (m)
          for (const port of [m.sshPort, m.linkPort]) if (Number.isInteger(port)) ports.add(port);
        // A VM desolate did not clone (the base) has its ssh port in Lima's own file.
        try {
          const port = /^\s*localPort:\s*(\d+)\s*$/m.exec(
            fs.readFileSync(path.join(LIMA_HOME, name, "lima.yaml"), "utf8"),
          )?.[1];
          if (port) ports.add(Number(port));
        } catch {
          /* not a VM */
        }
      }
      return ports;
    },

    async refreshSessions(name, force = false) {
      const same = force
        ? { code: 1 }
        : await run(
            "ssh",
            sessionArgs(name, ["bash", "-c", 'test "$(id -G)" = "$(id -G "$(id -un)")"']),
            { env: env(), timeoutMs: 60_000 },
          );
      if (same.code === 0) return;
      await run(
        "ssh",
        ["-F", path.join(LIMA_HOME, name, "ssh.config"), "-O", "exit", `lima-${name}`],
        { env: env(), timeoutMs: 30_000 },
      );
      // And desolate's own connection for channels, which logged in with the same groups (a
      // channel to a proxy's socket needs the proxies' group): the daemon finds it gone at its
      // next dial, and opens it again.
      await channels.exit(name);
    },
  };
  return backend;
};

declare namespace limaBackend {
  type Vz = Invoke<typeof limaBackend, [platform: "darwin"]>;
  type Qemu = Invoke<typeof limaBackend, [platform: "linux"]>;
  /** desolate runs on macOS and Linux: on any other host the one backend is refused, in words,
   *  before anything is asked of Lima (the controls: a Mac and Linux, which are not refused) */
  export type MacAndLinux = [
    Expect<
      Invoke<typeof refusalOf, [run: typeof limaBackend, args: [platform: "win32"]]>,
      "=",
      {
        message: "desolate runs on macOS and Linux only: its VMs are Lima's, on Apple's Virtualization framework or on QEMU with KVM, and this host is win32";
        fix: "run desolate on a Mac with Apple silicon (M1 or later), or on Ubuntu 24.04 with KVM, with Lima 2.3 or newer";
        code: 1;
      }
    >,
    Expect<
      Invoke<typeof refusalOf, [run: typeof limaBackend, args: [platform: "darwin"]]>,
      "=",
      null
    >,
    Expect<
      Invoke<typeof refusalOf, [run: typeof limaBackend, args: [platform: "linux"]]>,
      "=",
      null
    >,
  ];
  type Workspace = {
    name: "dsl-main-0123456789";
    role: "workspace";
    egress: "none";
    shares: [
      { host: "<home>/domains/acme/repos"; guest: "/workspaces"; writable: true },
      {
        host: "<home>/mirrors/acme/web.git";
        guest: "/desolate/mirrors/acme/web.git";
        writable: false;
      },
    ];
    sockets: [
      { host: "<home>/run/dsl-main-0123456789/proxy.sock"; guest: "/desolate/link/proxy.sock" },
    ];
    cpus: 4;
    memoryMiB: 8192;
    diskGiB: 60;
    labels: { title: "acme/w1" };
  };

  /** a VM is a clone of the base with its shares (read-only where the spec says), its size, its
   *  own ssh port, Lima's own forwarding refused on every address and protocol, and no network
   *  of Lima's that could go around the proxy */
  export type Clones = Expect<
    Invoke<typeof cloneCall, [backend: Vz, spec: Workspace]>,
    "=",
    [
      "--tty=false",
      "clone",
      "--set",
      '.mounts = [{"location":"<home>/domains/acme/repos","mountPoint":"/workspaces","writable":true},{"location":"<home>/mirrors/acme/web.git","mountPoint":"/desolate/mirrors/acme/web.git","writable":false}]',
      "--set",
      ".cpus = 4",
      "--set",
      '.memory = "8192MiB"',
      "--set",
      '.disk = "60GiB"',
      "--set",
      ".ssh.localPort = <ssh port>",
      "--set",
      '.portForwards = [{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"udp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"udp","ignore":true}]',
      "--set",
      ".networks = []",
      "dsl-main-base",
      "dsl-main-0123456789",
    ]
  >;
  /** a disk no larger than the base's is the base's (a clone can grow and never shrink), and
   *  what the spec leaves out is 2 CPUs and 2 GiB */
  export type KeepsTheBaseDisk = Expect<
    Invoke<
      typeof cloneCall,
      [
        backend: Vz,
        spec: {
          name: "dsl-main-small";
          role: "workspace";
          egress: "none";
          shares: [];
          sockets: [];
          diskGiB: 20;
          labels: {};
        },
      ]
    >,
    "=",
    [
      "--tty=false",
      "clone",
      "--set",
      ".mounts = []",
      "--set",
      ".cpus = 2",
      "--set",
      '.memory = "2048MiB"',
      "--set",
      ".ssh.localPort = <ssh port>",
      "--set",
      '.portForwards = [{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"udp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"udp","ignore":true}]',
      "--set",
      ".networks = []",
      "dsl-main-base",
      "dsl-main-small",
    ]
  >;

  /** Lima's pinned Ubuntu, virtiofs, the release read-only, no containerd, nothing forwarded */
  export type VzBase = Expect<
    Invoke<typeof baseYaml, [backend: Vz]>,
    "=",
    'minimumLimaVersion: 2.0.0\nbase:\n- template:_images/ubuntu-24.04\nvmType: vz\narch: <arch>\nmountType: virtiofs\ncpus: 2\nmemory: 2GiB\ndisk: 30GiB\ncontainerd:\n  system: false\n  user: false\nportForwards: [{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"udp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"udp","ignore":true}]\nnetworks: []\nmounts:\n- location: "<release>"\n  mountPoint: /desolate/release\n  writable: false\n'
  >;

  /** on Linux the same, on QEMU, but for Lima's driver and the guest's resolver (slirp's) */
  export type QemuBase = Expect<
    Invoke<typeof baseYaml, [backend: Qemu]>,
    "=",
    'minimumLimaVersion: 2.0.0\nbase:\n- template:_images/ubuntu-24.04\nvmType: qemu\narch: <arch>\nmountType: virtiofs\ncpus: 2\nmemory: 2GiB\ndisk: 30GiB\ncontainerd:\n  system: false\n  user: false\nportForwards: [{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"0.0.0.0","guestPortRange":[1,65535],"proto":"udp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"tcp","ignore":true},{"guestIP":"127.0.0.1","guestPortRange":[1,65535],"proto":"udp","ignore":true}]\nnetworks: []\nhostResolver:\n  enabled: false\ndns:\n- 192.168.5.3\nmounts:\n- location: "<release>"\n  mountPoint: /desolate/release\n  writable: false\n'
  >;

  /** the base VM, which runs provision.sh as root: on Linux created by Lima, then started under
   *  the helper as every VM is (a plain \`limactl start\` is never asked for), with egress, its
   *  release read-only, Lima's image cache, which it fills, and Lima's configuration folder
   *  (its keys in it read-only) the folders but its own Lima writes; on a Mac (the control)
   *  started by Lima as it is */
  export type BaseStarts = [
    Expect<
      Invoke<typeof baseStarts, [backend: Qemu]>,
      "=",
      'limactl --tty=false create --name=dsl-main-base <home>/lima/base.yaml\nstopped: could not start dsl-main-base confined (exit 1)\n{"vm":"<home>/lima/dsl-main-base","launcher":"/usr/local/libexec/desolate-ns","shares":[{"location":"<release>","path":"<release>","writable":false}],"hide":["<user home>","<home>"],"keep":["<home>/lima/_config/user","<home>/lima/_config/user.pub","<release>","/run/systemd/resolve"],"write":["<home>/lima/_config","<home>/cache/lima"],"env":{"HOME":"<user home>","LIMA_HOME":"<home>/lima","XDG_CACHE_HOME":"<home>/cache"},"net":null}'
    >,
    Expect<
      Invoke<typeof baseStarts, [backend: Vz]>,
      "=",
      "limactl --tty=false start --name=dsl-main-base --timeout <home>/lima/base.yaml\nlimactl --tty=false delete -f dsl-main-base\nstopped: provisioning the base VM failed"
    >,
  ];

  /** a VM with no egress starts under a profile that lets its host process reach two loopback
   *  ports, its ssh and its link, and unix sockets other than the Mac's resolver; and hand
   *  Apple's VM process no folder but its own shares, each at exactly its path and with exactly
   *  its access (the read-only one for reading): nothing else */
  export type Confined = Expect<
    Invoke<
      typeof confinement,
      [
        backend: Vz,
        spec: {
          name: "dsl-main-cut";
          role: "workspace";
          egress: "none";
          shares: [
            { host: "<home>/domains/acme/repos"; guest: "/workspaces"; writable: true },
            {
              host: "<home>/mirrors/acme/web.git";
              guest: "/desolate/mirrors/acme/web.git";
              writable: false;
            },
          ];
          sockets: [];
          labels: {};
        },
      ]
    >,
    "=",
    '(version 1)\n(allow default)\n(deny network-outbound)\n(allow network-outbound (remote unix-socket))\n(deny network-outbound (literal "/private/var/run/mDNSResponder"))\n(deny network-outbound (literal "/var/run/mDNSResponder"))\n(allow network-outbound (remote ip "localhost:<ssh port>"))\n(allow network-outbound (remote ip "localhost:<link port>"))\n(deny file-issue-extension)\n(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read") (require-any (literal "<home>/mirrors/acme/web.git"))))\n(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read-write") (require-any (literal "<home>/domains/acme/repos"))))\n'
  >;
  /** a VM with open egress (the root) is confined in what it is handed just the same, and
   *  nothing more: its network is its own */
  export type ConfinedFilesOnly = Expect<
    Invoke<
      typeof confinement,
      [
        backend: Vz,
        spec: {
          name: "dsl-main-root";
          role: "root";
          egress: "open";
          shares: [{ host: "<home>/domains"; guest: "/desolate/domains"; writable: true }];
          sockets: [];
          labels: {};
        },
      ]
    >,
    "=",
    '(version 1)\n(allow default)\n(deny file-issue-extension)\n(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read-write") (require-any (literal "<home>/domains"))))\n'
  >;

  /** on Linux, a workspace's processes are held to its own folder and shares, each with its
   *  access, in namespaces that hide both homes; its ssh port and its link cross into its own
   *  network namespace, the link to desolate's socket for it */
  export type LinuxConfined = Expect<
    Invoke<
      typeof confinement,
      [
        backend: Qemu,
        spec: {
          name: "dsl-main-cut";
          role: "workspace";
          egress: "none";
          shares: [
            { host: "<home>/domains/acme/repos"; guest: "/workspaces"; writable: true },
            {
              host: "<home>/mirrors/acme/web.git";
              guest: "/desolate/mirrors/acme/web.git";
              writable: false;
            },
          ];
          sockets: [
            { host: "<home>/run/dsl-main-cut/proxy.sock"; guest: "/desolate/link/proxy.sock" },
          ];
          labels: {};
        },
      ]
    >,
    "=",
    '{"vm":"<home>/lima/dsl-main-cut","launcher":"/usr/local/libexec/desolate-ns","shares":[{"location":"<home>/domains/acme/repos","path":"<home>/domains/acme/repos","writable":true},{"location":"<home>/mirrors/acme/web.git","path":"<home>/mirrors/acme/web.git","writable":false}],"hide":["<user home>","<home>"],"keep":["<home>/lima/_config/user","<home>/lima/_config/user.pub","<home>/cache/lima","<release>","<home>/run/dsl-main-cut"],"write":["<home>/lima/_config"],"env":{"HOME":"<user home>","LIMA_HOME":"<home>/lima","XDG_CACHE_HOME":"<home>/cache"},"net":{"ssh":<ssh port>,"link":<link port>,"socket":"<home>/run/dsl-main-cut/proxy.sock"}}'
  >;

  /** A session into a VM is ssh with Lima's configuration for it and one command line
   *  (sessionLine, whose Words rows show each kind of word arriving whole): \`ssh\` is the
   *  harness's stand-in, which writes down its arguments and runs the line in this machine's
   *  /bin/sh, so each row shows both the exact argv and what the line ran (printf prints each
   *  word it was given, ended by a NUL). A row for each way in: exec as the login user, as
   *  root by sudo, as root in the root VM, spawn, and attach with and without a terminal; the
   *  first is the control. */
  export type Sessions = Table<
    typeof sessionOf,
    [
      /** the control: a plain word arrives as it was, and the line ssh is given names no SendEnv or SetEnv: nothing of this Mac's environment goes */
      [
        args: [
          backend: Vz,
          call: "exec",
          name: "dsl-main-w1",
          argv: ["printf", "%s\\0", "plain"],
          options: {},
        ],
        expected: {
          ssh: [
            [
              "-F",
              "<home>/lima/dsl-main-w1/ssh.config",
              "-o",
              "LogLevel=ERROR",
              "-T",
              "lima-dsl-main-w1",
              "--",
              "exec \"$SHELL\" -l -c 'cd '\\''/'\\'' && exec '\\''env'\\'' '\\''printf'\\'' '\\''%s\\0'\\'' '\\''plain'\\'''",
            ],
          ];
          said: ["plain"];
          code: 0;
          stderr: "";
        },
      ],
      /** root in a workspace VM: by sudo, the command quoted the same */
      [
        args: [
          backend: Vz,
          call: "exec",
          name: "dsl-main-w1",
          argv: ["printf", "%s\\0", "as root"],
          options: { root: true },
        ],
        expected: {
          ssh: [
            [
              "-F",
              "<home>/lima/dsl-main-w1/ssh.config",
              "-o",
              "LogLevel=ERROR",
              "-T",
              "lima-dsl-main-w1",
              "--",
              "exec \"$SHELL\" -l -c 'cd '\\''/'\\'' && exec '\\''sudo'\\'' '\\''env'\\'' '\\''printf'\\'' '\\''%s\\0'\\'' '\\''as root'\\'''",
            ],
          ];
          said: ["as root"];
          code: 0;
          stderr: "";
        },
      ],
      /** root in the root VM: ssh as root on its own control socket (rootSshArgs), its key looked at first */
      [
        args: [
          backend: Vz,
          call: "exec",
          name: "dsl-main-root",
          argv: ["printf", "%s\\0", "as root"],
          options: { root: true },
        ],
        expected: {
          ssh: [
            [
              "-F",
              "<home>/lima/dsl-main-root/ssh.config",
              "-o",
              "ControlPath=<home>/lima/dsl-main-root/ssh-root.sock",
              "-o",
              "ControlMaster=auto",
              "-o",
              "ControlPersist=60",
              "-l",
              "root",
              "lima-dsl-main-root",
              "--",
              "cd '/' && exec 'env' 'true'",
            ],
            [
              "-F",
              "<home>/lima/dsl-main-root/ssh.config",
              "-o",
              "ControlPath=<home>/lima/dsl-main-root/ssh-root.sock",
              "-o",
              "ControlMaster=auto",
              "-o",
              "ControlPersist=60",
              "-l",
              "root",
              "lima-dsl-main-root",
              "--",
              "cd '/' && exec 'env' 'printf' '%s\\0' 'as root'",
            ],
          ];
          said: ["as root"];
          code: 0;
          stderr: "";
        },
      ],
      /** spawn: the same session, live */
      [
        args: [
          backend: Vz,
          call: "spawn",
          name: "dsl-main-w1",
          argv: ["printf", "%s\\0", "spawned"],
          options: {},
        ],
        expected: {
          ssh: [
            [
              "-F",
              "<home>/lima/dsl-main-w1/ssh.config",
              "-o",
              "LogLevel=ERROR",
              "-T",
              "lima-dsl-main-w1",
              "--",
              "exec \"$SHELL\" -l -c 'cd '\\''/'\\'' && exec '\\''env'\\'' '\\''printf'\\'' '\\''%s\\0'\\'' '\\''spawned'\\'''",
            ],
          ];
          said: ["spawned"];
          code: 0;
          stderr: "";
        },
      ],
      /** attach with no person at a terminal: no terminal asked for */
      [
        args: [backend: Vz, call: "attach", name: "dsl-main-w1", argv: ["true"], options: {}],
        expected: {
          ssh: [
            [
              "-F",
              "<home>/lima/dsl-main-w1/ssh.config",
              "-o",
              "LogLevel=ERROR",
              "-T",
              "lima-dsl-main-w1",
              "--",
              "exec \"$SHELL\" -l -c 'cd '\\''/'\\'' && exec '\\''env'\\'' '\\''true'\\'''",
            ],
          ];
          said: [];
          code: 0;
          stderr: "";
        },
      ],
      /** attach with a person at a terminal: one asked for (-t) */
      [
        args: [
          backend: Vz,
          call: "attach",
          name: "dsl-main-w1",
          argv: ["true"],
          options: { terminal: true },
        ],
        expected: {
          ssh: [
            [
              "-F",
              "<home>/lima/dsl-main-w1/ssh.config",
              "-o",
              "LogLevel=ERROR",
              "-t",
              "lima-dsl-main-w1",
              "--",
              "exec \"$SHELL\" -l -c 'cd '\\''/'\\'' && exec '\\''env'\\'' '\\''true'\\'''",
            ],
          ];
          said: [];
          code: 0;
          stderr: "";
        },
      ],
    ]
  >;
  /** exec with a total runs its command under `timeout` in the VM, a second past the Mac's
   *  bound (15 s: 16); the rows above, with none, do not */
  export type Bounded = Expect<
    Invoke<
      typeof sessionOf,
      [
        backend: Vz,
        call: "exec",
        name: "dsl-main-w1",
        argv: ["cat"],
        options: { timeoutMs: 15000; apart: true },
      ]
    >,
    "=",
    {
      ssh: [
        [
          "-F",
          "<home>/lima/dsl-main-w1/ssh.config",
          "-o",
          "LogLevel=ERROR",
          "-T",
          "lima-dsl-main-w1",
          "--",
          "exec \"$SHELL\" -l -c 'cd '\\''/'\\'' && exec '\\''timeout'\\'' '\\''--signal=TERM'\\'' '\\''--kill-after=5'\\'' '\\''16'\\'' '\\''env'\\'' '\\''cat'\\'''",
        ],
      ];
      said: [];
      code: 0;
      stderr: "";
    }
  >;
  /** what that line does in the VM once the Mac has let go of it (its ssh ended, the program
   *  left running there): one that sleeps past its bound is gone, ended by `timeout` with its
   *  124; one that finishes in time keeps its own exit code and reads its stdin, as without
   *  it; and the control, a program that leaves one behind, shows that one left would be
   *  seen. Run with this machine's own GNU `timeout`, as every VM has it: skipped where there
   *  is none (macOS has none of its own). */
  export type BoundInTheVm = SkipIfNotFound<
    "/usr/bin/timeout",
    Table<
      typeof alone,
      [
        [
          args: [
            backend: Vz,
            argv: ["sh", "-c", "cat; exit 3"],
            options: { timeoutMs: 15000; input: "from stdin" },
          ],
          expected: { code: 3; said: ["from stdin"]; left: false },
        ],
        [
          args: [
            backend: Vz,
            argv: ["sh", "-c", 'echo $$ > "$1"; exec sleep 30', "sh", "<pid>"],
            options: { timeoutMs: 100 },
          ],
          expected: { code: 124; said: []; left: false },
        ],
        [
          args: [
            backend: Vz,
            argv: ["sh", "-c", 'sleep 30 >/dev/null 2>&1 & echo $! > "$1"', "sh", "<pid>"],
            options: { timeoutMs: 100 },
          ],
          expected: { code: 0; said: []; left: true },
        ],
      ]
    >
  >;
  /** a VM that is not running is refused before any session starts (no ssh is started), in
   *  desolate's words with its fix, not Lima's or ssh's; the rows above, of a running VM, are
   *  the control */
  export type NotRunning = Table<
    typeof sessionOf,
    [
      /** exec: a failed command, saying so */
      [
        args: [
          backend: Vz,
          call: "exec",
          name: "dsl-main-w1",
          argv: ["true"],
          options: {},
          vm: "stopped",
        ],
        expected: {
          ssh: [];
          said: [];
          code: 1;
          stderr: "acme/w1 is not running; start it: desolate start acme/w1\n";
        },
      ],
      /** spawn: a child that ends saying so */
      [
        args: [
          backend: Vz,
          call: "spawn",
          name: "dsl-main-w1",
          argv: ["true"],
          options: {},
          vm: "stopped",
        ],
        expected: {
          ssh: [];
          said: [];
          code: 1;
          stderr: "acme/w1 is not running; start it: desolate start acme/w1\n";
        },
      ],
      /** spawn into a running VM, with an ssh that cannot be started (none on PATH): a child
       *  that ended saying why, never an 'error' event (which, unheard, ends the daemon); the
       *  control, "spawn: the same session, live", above */
      [
        args: [
          backend: Vz,
          call: "spawn",
          name: "dsl-main-w1",
          argv: ["true"],
          options: { sshMissing: true },
        ],
        expected: {
          ssh: [];
          said: [];
          code: 127;
          stderr: "spawn ssh ENOENT: no such file or directory\n";
        },
      ],
      /** attach: said to the person, as desolate says a refusal */
      [
        args: [
          backend: Vz,
          call: "attach",
          name: "dsl-main-w1",
          argv: ["true"],
          options: {},
          vm: "stopped",
        ],
        expected: {
          ssh: [];
          said: [];
          code: 1;
          stderr: "desolate: acme/w1 is not running; start it: desolate start acme/w1\n";
        },
      ],
      /** the root VM's fix is bootstrap */
      [
        args: [
          backend: Vz,
          call: "exec",
          name: "dsl-main-root",
          argv: ["true"],
          options: {},
          vm: "stopped",
        ],
        expected: {
          ssh: [];
          said: [];
          code: 1;
          stderr: "dsl-main-root is not running; start it: desolate bootstrap\n";
        },
      ],
      /** a VM that runs without Lima's ssh configuration is its own refusal */
      [
        args: [
          backend: Vz,
          call: "exec",
          name: "dsl-main-w1",
          argv: ["true"],
          options: {},
          vm: "no ssh.config",
        ],
        expected: {
          ssh: [];
          said: [];
          code: 1;
          stderr: "dsl-main-w1 is running, but Lima's ssh configuration for it (<home>/lima/dsl-main-w1/ssh.config) is not there: desolate doctor\n";
        },
      ],
      /** one that is there and could not be opened is said so, in the system's words (with the
       *  Mac's file table full, ENFILE): never "not there" (the row above, the control) */
      [
        args: [
          backend: Vz,
          call: "exec",
          name: "dsl-main-w1",
          argv: ["true"],
          options: {},
          vm: "ssh.config unreadable",
        ],
        expected: {
          ssh: [];
          said: [];
          code: 1;
          stderr: "dsl-main-w1 could not be reached: this Mac could not open its ssh.config (EACCES: permission denied, open '<home>/lima/dsl-main-w1/ssh.config'): desolate doctor\n";
        },
      ],
      /** nor is a VM whose pid files could not be opened said not to be running (the control:
       *  spawn into a stopped one, above) */
      [
        args: [
          backend: Vz,
          call: "spawn",
          name: "dsl-main-w1",
          argv: ["true"],
          options: {},
          vm: "pid files unreadable",
        ],
        expected: {
          ssh: [];
          said: [];
          code: 1;
          stderr: "dsl-main-w1 could not be reached: this Mac could not open its ha.pid (EACCES: permission denied, open '<home>/lima/dsl-main-w1/ha.pid'): desolate doctor\n";
        },
      ],
    ]
  >;
  /** dial's connections are channels on a master of desolate's own (here a stand-in ssh, with
   *  no VM), which is made again when it no longer answers as itself: its control socket gone
   *  while it lives, or it killed while the pid it gave is another live process's (this
   *  test's): each time the next connection is carried, on a new master, and the
   *  old one is ended. A VM let go while its first dial is on its way gets no master. The
   *  control: nothing happened, and the one master carries both. */
  export type ChannelsRecover = Configure<
    { timeout: 120_000 },
    Table<
      typeof channelsAfter,
      [
        [
          args: [what: "nothing"],
          expected: { first: "hi\nEOF-SEEN\n"; next: "hi\nEOF-SEEN\n"; left: 1 },
        ],
        [
          args: [what: "control socket removed"],
          expected: { first: "hi\nEOF-SEEN\n"; next: "hi\nEOF-SEEN\n"; left: 1 },
        ],
        [
          args: [what: "master killed, its pid another's"],
          expected: { first: "hi\nEOF-SEEN\n"; next: "hi\nEOF-SEEN\n"; left: 1 },
        ],
        [args: [what: "let go while dialling"], expected: { first: ""; next: ""; left: 0 }],
      ]
    >
  >;
  /** a check that fails for a reason of this Mac's (it hangs past its time, ssh cannot be
   *  started) fails that one connection and keeps the master, which carries the next; only a
   *  check ssh answered (another pid, no master on the socket) makes another. The control: a
   *  forward that fails while the master answers as itself keeps it */
  export type ChecksThatFail = Configure<
    { timeout: 120_000 },
    Table<
      typeof checkThatFails,
      [
        [
          args: [check: "as it is"],
          expected: { next: ""; sameMaster: true; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [check: "hang"],
          expected: { next: ""; sameMaster: true; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [check: "cannot spawn"],
          expected: { next: ""; sameMaster: true; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [check: "another pid"],
          expected: { next: "hi\nEOF-SEEN\n"; sameMaster: false; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [check: "no socket"],
          expected: { next: "hi\nEOF-SEEN\n"; sameMaster: false; carriesOn: "hi\nEOF-SEEN\n" },
        ],
      ]
    >
  >;
  /** ssh's answer about the connection's own socket or configuration is an answer: a control
   *  socket that is a folder, a folder this user cannot enter, the configuration or the whole
   *  folder gone. Each makes another master (its folder and configuration written again) and
   *  the next connection is carried. A master stopped, which answers nothing, is not known at
   *  each check (each waits its time out): the third makes another. The control: nothing
   *  changed, the master carries them all */
  export type StatesOfTheFolder = Configure<
    { timeout: 120_000 },
    Table<
      typeof afterState,
      [
        [
          args: [state: "as it is"],
          expected: { tries: ["hi\nEOF-SEEN\n"]; sameMaster: true; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [state: "control socket a folder"],
          expected: { tries: ["hi\nEOF-SEEN\n"]; sameMaster: false; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [state: "folder unenterable"],
          expected: { tries: ["hi\nEOF-SEEN\n"]; sameMaster: false; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [state: "config gone"],
          expected: { tries: ["hi\nEOF-SEEN\n"]; sameMaster: false; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [state: "folder gone"],
          expected: { tries: ["hi\nEOF-SEEN\n"]; sameMaster: false; carriesOn: "hi\nEOF-SEEN\n" },
        ],
        [
          args: [state: "master stopped"],
          expected: {
            tries: ["", "", "hi\nEOF-SEEN\n"];
            sameMaster: false;
            carriesOn: "hi\nEOF-SEEN\n";
          },
        ],
      ]
    >
  >;
  /** dial refuses by throwing, which the forwarder takes as a connection that closes */
  export type DialNotRunning = Throws<
    Invoke<
      typeof sessionOf,
      [backend: Vz, call: "dial", name: "dsl-main-w1", argv: ["8080"], options: {}, vm: "stopped"]
    >,
    "acme/w1 is not running; start it: desolate start acme/w1"
  >;
  /** a name is one of this stack's VMs' before it becomes a path or ssh's host: none that
   *  climbs out of Lima's home, names a folder in it, is an option, or is another stack's */
  export type NotAVmName = [
    Throws<
      Invoke<typeof sessionOf, [backend: Vz, call: "exec", name: "dsl-main-../x", argv: ["true"]]>,
      "refused a session in 'dsl-main-../x': not a VM of this stack"
    >,
    Throws<
      Invoke<typeof sessionOf, [backend: Vz, call: "spawn", name: "dsl-main-a/b", argv: ["true"]]>,
      "refused a session in 'dsl-main-a/b': not a VM of this stack"
    >,
    Throws<
      Invoke<
        typeof sessionOf,
        [backend: Vz, call: "dial", name: "-oProxyCommand=x", argv: ["8080"]]
      >,
      "refused a session in '-oProxyCommand=x': not a VM of this stack"
    >,
    Throws<
      Invoke<typeof sessionOf, [backend: Vz, call: "attach", name: "dsl-other-w1", argv: ["true"]]>,
      "refused a session in 'dsl-other-w1': not a VM of this stack"
    >,
  ];

  /** a VM is started only if desolate made it (its record is beside Lima's) */
  export type StartsOnlyItsOwn = Throws<
    Call<Vz, "start", [name: "dsl-main-someone-else"]>,
    "dsl-main-someone-else is not a VM desolate made"
  >;
  /** nor is a link given for one */
  export type LinksOnlyItsOwn = Throws<
    Call<Vz, "link", [name: "dsl-main-someone-else"]>,
    "dsl-main-someone-else is not a VM desolate made"
  >;
}
