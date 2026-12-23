// The backend of a Linux box: each VM is Lima (its QEMU driver) inside a systemd system unit,
// started by name by the ordinary user `desolate`. What holds the three things the interface
// demands (P5) is the unit, root's file, installed once by host/box/setup.sh: its network
// namespace, its read-only bind mounts, a user of its own for each VM (host/box/hold.conf and the
// units say the rest). Nothing written here can widen one.
//
// A unit's name is all desolate may say to systemd, so what a VM may see is fixed by numbers: a
// domain is given one of the box's places (`places`), and each of its VMs one of that place's
// (`create`). desolate reads nothing of a VM's but its out/, where no link is followed
// (host/box/ready.sh); whether it runs is systemd's word, never Lima's files.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { refuse } from "../../shared/exit.ts";
import { readJson, writeJson } from "../../shared/json.ts";
import { withLock } from "../../shared/lock.ts";
import { isSlug, repoId, rootVmName } from "../../shared/names.ts";
import { ended, run, sleep, started } from "../../shared/run.ts";
import { valueOf } from "../../shared/settings.ts";
import { because } from "../failures.ts";
import { imageFingerprint } from "../image.ts";
import { guest, INSTANCE, paths, RELEASE_DIR } from "../paths.ts";
import { attachFiltered } from "./attach.ts";
import {
  BASE_DISK_GIB,
  BOOT_MINUTES,
  channelsIn,
  commandLine,
  provisionStep,
  sessionLine,
  sharesWait,
  unmounted,
} from "./lima.ts";
import { runStreamed } from "./stream.ts";
import { GUEST_USER, socatAddress } from "./types.ts";
import type { Backend, Check, ExecOptions, VmSpec } from "./types.ts";
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

const S = "/srv/desolate";
/** desolate's views of what is in S: its domains and clones as its own files, and the VMs'
 *  folders with no link followed. */
const MINE = "/run/desolate/mine";
const UNITS = "/etc/systemd/system";
const LIB = "/usr/local/libexec/desolate";
const SHARE = "/usr/local/share/desolate";
const BOX = path.join(RELEASE_DIR, "host", "box");
/** The setup, as a person runs it: never the box's copy, which desolate's user can write. */
const SETUP = "sudo bash host/box/setup.sh, from a copy of desolate's release that is yours";
const BASE = `dsl-${INSTANCE}-base`;
const BASE_IMAGE = `${S}/vm/base/image/base.img`;
const STAMP = path.join(paths.state, "box-base-image");
const VMS = path.join(paths.state, "vms");
const KEY = path.join(paths.state, "box-key");
/** Each VM's ssh configuration and the sockets of its connections. */
const SSH = path.join(paths.home, "ssh");

/** What desolate records of a VM: its spec, and its place (`03-07`, `root`, `base`). */
type Placed = { spec: VmSpec; place: string };

/** The unit that runs the VM of a place. */
const unitOf = (place: string) =>
  `desolate-${/^\d\d-\d\d$/.test(place) ? `ws-${place.replace("-", "@")}` : place}.service`;

declare namespace unitOf {
  export type Names = Table<
    typeof unitOf,
    [
      [args: [place: "03-07"], expected: "desolate-ws-03@07.service"],
      [args: [place: "root"], expected: "desolate-root.service"],
    ]
  >;
}

/** The first of the numbered folders `there` that nothing in `taken` has, or null. */
const free = (there: string[], taken: string[]) =>
  there.filter((n) => /^\d\d(-\d\d)?$/.test(n) && !taken.includes(n)).sort()[0] ?? null;

declare namespace free {
  /** the lowest; none left is null, never a number setup did not make */
  export type Picks = Table<
    typeof free,
    [
      [args: [there: ["02", "01", "03"], taken: ["01"]], expected: "02"],
      [args: [there: ["01-01", "root"], taken: ["01-01"]], expected: null],
    ]
  >;
}

/** A VM's shares: each a folder its unit has at /shares/<from> (only its own domain's: the unit
 *  sees to that), at the path the same thing has in a VM on a Mac. The root VM's domains are
 *  beside where its code looks for them: box/places.sh puts each there by its name. */
const sharesOf = (place: string): { from: string; guest: string; writable: boolean }[] => [
  { from: "release", guest: guest.release, writable: false },
  ...(place === "base"
    ? []
    : place === "root"
      ? [
          { from: "clones", guest: guest.rootClones, writable: true },
          { from: "domains", guest: "/desolate/places", writable: true },
        ]
      : [
          { from: "repos", guest: guest.workspaces, writable: true },
          { from: "outbox", guest: guest.outbox, writable: true },
          { from: "inbox", guest: guest.inbox, writable: false },
          { from: "cache", guest: guest.cache, writable: true },
          { from: "mirrors", guest: guest.mirrors, writable: false },
        ]),
];

/** A VM's lima.yaml, a setting a line (JSON is YAML). `uid`: its unit's user's, which its own
 *  user is given too: its virtiofsd is that user, so a file of any other would be refused. The
 *  base's disk has that user under the base's number: it goes at the VM's first boot, before
 *  cloud-init makes the VM's own (bootcmd comes before users), so nothing has run as it. */
export const limaYaml = (spec: VmSpec, place: string, uid: number, key: string): string => {
  const setting = {
    minimumLimaVersion: "2.0.0",
    vmType: "qemu",
    arch: "x86_64",
    mountType: "virtiofs",
    ...(place === "base" ? {} : { images: [{ location: "/base/base.img", arch: "x86_64" }] }),
    cpus: spec.cpus ?? 2,
    memory: `${spec.memoryMiB ?? 2048}MiB`,
    disk: `${Math.max(spec.diskGiB ?? 0, BASE_DISK_GIB)}GiB`,
    containerd: { system: false, user: false },
    ssh: { localPort: 22022 },
    user: { name: GUEST_USER, uid },
    // The guest asks the unit's own resolvers itself: Lima's, on a port of the gateway, would
    // be behind the root VM's wall (root/wall.sh).
    hostResolver: { enabled: false },
    networks: [],
    portForwards: ["0.0.0.0", "127.0.0.1"].map((guestIP) => ({
      guestIP,
      guestPortRange: [1, 65535],
      proto: "any",
      ignore: true,
    })),
    mounts: sharesOf(place).map((share) => ({
      location: `/shares/${share.from}`,
      mountPoint: share.guest,
      writable: share.writable,
    })),
    provision: [
      {
        mode: "boot",
        script: `was=$(id -u ${GUEST_USER} 2>/dev/null || echo ${uid})\n[ "$was" = ${uid} ] || userdel -rf ${GUEST_USER}\n`,
      },
      {
        // desolate's key, for its sessions as the VM's user and as root.
        mode: "system",
        script: `#!/bin/sh\nset -eu\nfor who in root ${GUEST_USER}; do\n  at=$(getent passwd $who | cut -d: -f6)/.ssh\n  install -d -m 0700 -o $who -g $who "$at"\n  grep -qxF '${key}' "$at/authorized_keys" 2>/dev/null || echo '${key}' >>"$at/authorized_keys"\n  chown $who:$who "$at/authorized_keys"\n  chmod 0600 "$at/authorized_keys"\ndone\n`,
      },
    ],
  };
  return Object.entries(setting)
    .map(([name, value]) => `${name}: ${JSON.stringify(value)}\n`)
    .join("");
};

declare namespace limaYaml {
  type Spec = {
    name: "dsl-main-ddb30a57cc";
    role: "workspace";
    egress: "none";
    shares: [];
    sockets: [];
    labels: {};
  };
  /** a workspace's: its user's number is its unit's, and what the root VM alone writes (the inbox,
   *  the mirrors) is read-only; the paths in it are a Mac's */
  export type Workspace = Expect<
    Invoke<typeof limaYaml, [spec: Spec, place: "03-07", uid: 49307, key: "ssh-ed25519 AAAA"]>,
    "includes",
    'mounts: [{"location":"/shares/release","mountPoint":"/desolate/release","writable":false},{"location":"/shares/repos","mountPoint":"/workspaces","writable":true},{"location":"/shares/outbox","mountPoint":"/desolate/outbox","writable":true},{"location":"/shares/inbox","mountPoint":"/desolate/inbox","writable":false},{"location":"/shares/cache","mountPoint":"/desolate/cache","writable":true},{"location":"/shares/mirrors","mountPoint":"/desolate/mirrors","writable":false}]'
  >;
}

/** ssh to a VM: through the socket its unit left in out/, which names the VM, being in a folder
 *  no other VM's user can write. So its host key says nothing more, and is not looked at. */
const sshConfig = (name: string, place: string) =>
  [
    `Host lima-${name}`,
    `  User ${GUEST_USER}`,
    `  ProxyCommand socat - UNIX-CONNECT:${MINE}/vm/${place}/out/ssh.sock`,
    `  IdentityFile ${KEY}`,
    "  IdentitiesOnly yes",
    "  PreferredAuthentications publickey",
    "  BatchMode yes",
    "  StrictHostKeyChecking no",
    "  UserKnownHostsFile /dev/null",
    "  GlobalKnownHostsFile none",
    "  ConnectTimeout 20",
    "  ServerAliveInterval 15",
    "  ServerAliveCountMax 4",
    "",
  ].join("\n");

const recordFile = (name: string) => path.join(VMS, `${name}.json`);
const recordOf = (name: string) => readJson<Placed | null>(recordFile(name), null);
const known = (name: string) =>
  recordOf(name) ??
  refuse(`there is no VM ${name} on this machine`, "desolate list; desolate bootstrap");
const records = (): Placed[] =>
  (fs.existsSync(VMS) ? fs.readdirSync(VMS) : [])
    .sort()
    .map((file) => recordOf(file.slice(0, -".json".length)))
    .filter((r) => r !== null);

/** A domain's number: the link its folder is, which is the only record of it. */
const numberOf = (domain: string): string | null => {
  try {
    const to = fs.readlinkSync(paths.domain(domain));
    return new RegExp(`^${MINE}/domains/(\\d\\d)$`).exec(to)?.[1] ?? null;
  } catch {
    return null;
  }
};
const domainsHere = () =>
  (fs.existsSync(paths.domains) ? fs.readdirSync(paths.domains) : []).filter(numberOf);

/** One change of the places at a time, on this machine. */
const placing = <T>(step: () => Promise<T> | T) =>
  withLock(path.join(paths.state, "places.lock"), async () => step());

/** A unit's processes are there: systemd's own folder for them. (No process is asked: the
 *  daemon looks at every VM each pass of its loop.) */
const running = (place: string) => fs.existsSync(`/sys/fs/cgroup/desolate.slice/${unitOf(place)}`);

const systemctl = async (verb: "start" | "stop", place: string) => {
  const did = await run("systemctl", ["--no-ask-password", verb, unitOf(place)]);
  if (did.code !== 0)
    throw new Error(because(`systemctl ${verb} ${unitOf(place)}`, "systemctl", did.stderr));
};
const LOG = (place: string) => `sudo journalctl -u ${unitOf(place)}`;

const uidOf = (place: string) => {
  const user = `dsl-${place.replace("-", "")}`;
  const line = new RegExp(`^${user}:[^:]*:(\\d+):`, "m").exec(
    fs.readFileSync("/etc/passwd", "utf8"),
  );
  return line ? Number(line[1]) : refuse(`this machine has no user ${user}`, SETUP);
};

/** Whether this process may write in `at`, or a file is there that is not root's alone. */
const loose = (at: string) => {
  const stat = fs.lstatSync(at);
  return stat.uid !== 0 || (stat.mode & 0o022) !== 0;
};

export const systemdBackend = (): Backend => {
  const args = (
    name: string,
    argv: string[],
    options: ExecOptions = {},
    { terminal = false, totalMs }: { terminal?: boolean; totalMs?: number } = {},
  ) => [
    ...["-F", path.join(SSH, name, "ssh.config"), "-o", "LogLevel=ERROR", terminal ? "-t" : "-T"],
    ...(options.root ? ["-l", "root"] : []),
    ...[`lima-${name}`, "--"],
    options.root
      ? commandLine(argv, options, false, totalMs)
      : sessionLine(argv, options, { totalMs }),
  ];
  const channels = channelsIn(
    SSH,
    () => process.env,
    10_000,
    async (name) => sshConfig(name, known(name).place),
  );
  const down = (name: string): string | null => {
    const vm = recordOf(name);
    if (vm && running(vm.place)) return null;
    const { domain, workspace, title } = vm?.spec.labels ?? {};
    return `${title ?? name} is not running; start it: ${domain && workspace ? `desolate start ${domain}/${workspace}` : "desolate bootstrap"}`;
  };

  /** Domains' places, shown to (or taken from) the root's code in the root VM, if it is up. */
  const show = async (verb: "on" | "off", domains: string[]) => {
    const root = rootVmName(INSTANCE);
    if (domains.length === 0 || down(root)) return;
    const did = await backend.exec(
      root,
      ["bash", `${guest.release}/host/box/places.sh`, verb].concat(
        domains.map((d) => `${d}=${numberOf(d)}`),
      ),
      { root: true, timeoutMs: 120_000 },
    );
    if (did.code !== 0)
      throw new Error(because("the root VM could not be shown the domains", "places", did.stderr));
  };

  /** A VM's record and the files that go with it, made. */
  const record = (vm: Placed) => {
    const { name } = vm.spec;
    writeJson(recordFile(name), vm);
    const dir = path.join(SSH, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, "ssh.config"),
      `${sshConfig(name, vm.place)}  ControlMaster auto\n  ControlPersist 60\n  ControlPath ${dir}/%r.sock\n`,
      { mode: 0o600 },
    );
    if (vm.spec.role !== "workspace") return;
    // The daemon makes a workspace's link where it does on a Mac: that is the unit's /link.
    fs.mkdirSync(paths.run, { recursive: true });
    fs.rmSync(paths.link(name), { recursive: true, force: true });
    fs.symlinkSync(`${S}/vm/${vm.place}/link`, paths.link(name));
  };

  const key = () => {
    if (!fs.existsSync(KEY))
      spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "desolate", "-f", KEY]);
    return fs.readFileSync(`${KEY}.pub`, "utf8").trim();
  };

  /** Why the last base image is not this desolate's, or null. */
  const stale = () => {
    const stamp = fs.existsSync(STAMP) ? fs.readFileSync(STAMP, "utf8").trim() : null;
    if (stamp === imageFingerprint()) return null;
    return `the base VM was provisioned from ${stamp ? `image ${stamp}` : "an unstamped image"}, and this desolate's is ${imageFingerprint()}`;
  };
  const imageMade = () => fs.statSync(BASE_IMAGE, { throwIfNoEntry: false })?.ino ?? null;

  const backend: Backend = {
    kind: "systemd",
    isolated: true,

    async check(): Promise<Check[]> {
      const checks: Check[] = [];
      const add = (name: string, wrong: string | null | undefined, ok: string, fix = SETUP) =>
        checks.push({ name, ok: !wrong, detail: wrong || ok, fix });
      const [D, V] = (readText(path.join(SHARE, "places")) ?? "").split(" ").map(Number);
      if (!D || !V) {
        add("setup", "this machine was not set up for desolate's VMs", "");
        return checks;
      }
      const numbers = (n: number) =>
        [...Array(n).keys()].map((i) => String(i + 1).padStart(2, "0"));
      // What setup.sh installed, against what this release has. (This user cannot read the rule:
      // what it allows is asked, below.) A name it allows with no unit file would be anything at
      // all, run as root, from systemd 257 on.
      const installed: [string, string][] = [
        ["hold.conf", `${UNITS}/desolate-.service.d/10-hold.conf`],
        ...["desolate-root", "desolate-base", "dsl-ready"].map((u): [string, string] => [
          `${u}.service`,
          `${UNITS}/${u}.service`,
        ]),
        ...numbers(D).map((d): [string, string] => [
          "desolate-ws@.service",
          `${UNITS}/desolate-ws-${d}@.service`,
        ]),
        ...["ready.sh", "run-vm.sh", "virtiofsd.sh"].map((f): [string, string] => [
          f,
          `${LIB}/${f}`,
        ]),
      ];
      const off = installed.filter(
        ([ours, there]) => readText(there) !== readText(path.join(BOX, ours)) || loose(there),
      );
      add(
        "the units are this desolate's",
        off.length > 0
          ? `${off[0]![1]} is not what this desolate installs${off.length > 1 ? `, nor are ${off.length - 1} more` : ""}`
          : null,
        `${D} domains, ${V} VMs of each: every name desolate may start has its unit`,
      );
      // Beyond the numbers, asked by trying: neither name has a user, so nothing could run.
      const beyond = [`${D + 1}@01`, `01@${V + 1}`].map((n) => n.replace(/\b\d\b/, "0$&"));
      const allowed = [];
      for (const n of [...beyond.map((b) => `desolate-ws-${b}.service`), "dsl-ready.service"]) {
        const asked = await run("systemctl", ["--no-ask-password", "start", n], {
          env: { ...process.env, LC_ALL: "C" },
        });
        if (!/access denied|authentication required/i.test(asked.stderr)) allowed.push(n);
      }
      add(
        "desolate may start its VMs and nothing else",
        allowed.length > 0 ? `it was not refused: ${allowed.join(", ")}` : null,
        `refused: ${beyond.join(", ")} and dsl-ready.service`,
      );
      const others = process.getgroups!().filter((g) => g !== process.getgid!());
      add(
        "desolate is an ordinary user",
        others.length > 0 ? `it is in other groups: ${others.join(", ")}` : null,
        "in no group but its own",
        "sudo gpasswd -d desolate <group>, for each",
      );
      const places = fs.existsSync(`${S}/vm`) ? fs.readdirSync(`${S}/vm`) : [];
      const domains = fs.existsSync(`${MINE}/domains`) ? fs.readdirSync(`${MINE}/domains`) : [];
      const open = [
        ...[S, `${S}/vm`, ...places.map((p) => `${S}/vm/${p}`)].filter(loose),
        ...["", ...domains].map((d) => path.join(MINE, "domains", d)).filter(writable),
      ];
      add(
        "the folders above every share are root's",
        domains.length === 0
          ? "desolate's view of them is not there"
          : open.length > 0
            ? `someone but root could put a link in: ${open.slice(0, 3).join(", ")}`
            : null,
        `${places.length} VMs' and ${domains.length} domains'`,
      );
      // Some machines' images leave these open to all, which makes every user of them root.
      const found = await run(
        "find",
        "/usr /opt /etc -xdev ( -type f -o -type d ) -perm -0002 -print -quit".split(" "),
      );
      add(
        "this machine's programs are root's",
        found.stdout.trim() ? `anyone can write ${found.stdout.trim()}` : null,
        "nothing in /usr, /opt or /etc is writable by everyone",
        "sudo chmod -R o-w /usr /opt /etc",
      );
      const versions = await Promise.all(
        [
          ["systemctl", "--version"],
          ["/usr/local/lib/desolate/lima/bin/limactl", "--version"],
          ["qemu-system-x86_64", "--version"],
          ["/usr/libexec/virtiofsd", "--version"],
        ].map(async ([command, flag]) => (await run(command!, [flag!])).stdout.split("\n")[0]),
      );
      add(
        "hypervisor",
        !fs.existsSync("/dev/kvm")
          ? "/dev/kvm is not there: VMs here would be computed, many times slower"
          : versions.includes("")
            ? "a program of setup's is missing"
            : null,
        versions.join("; "),
        `turn on virtualization for this machine; ${SETUP}`,
      );
      add(
        "base image",
        imageMade() === null ? "no base VM yet" : stale(),
        `the base VM, provisioned from this desolate's image (${imageFingerprint()})`,
        "desolate bootstrap (it provisions the base: minutes, once)",
      );
      return checks;
    },

    baseStale: () => (imageMade() === null ? null : stale()),

    async ensureImage(log) {
      if (imageMade() !== null && !stale()) return log(`base VM present, ${imageFingerprint()}`);
      if (!recordOf(BASE))
        record({
          place: "base",
          spec: {
            ...{ name: BASE, role: "root", egress: "open", shares: [], sockets: [] },
            labels: {},
          },
        });
      const before = imageMade();
      log("booting the base VM, from Lima's pinned Ubuntu image (downloads it the first time)");
      await backend.start(BASE);
      log("provisioning it (packages, node, docker, the editor server): several minutes");
      // (Under no timer: lima.ts, ensureImage.)
      const did = await runStreamed(
        "ssh",
        args(BASE, ["bash", `${guest.release}/image/provision.sh`], {
          root: true,
          env: { DESOLATE_IMAGE_KIND: "vm", DESOLATE_IMAGE_FINGERPRINT: imageFingerprint() },
        }),
        { lines: (line) => provisionStep(line, log) },
      );
      log("stopping it, and keeping its disk as what every VM is made from");
      await backend.stop(BASE);
      if (did.code !== 0)
        throw new Error(
          because(
            "provisioning the base VM failed (desolate bootstrap goes on from there)",
            "provision-base",
            `${did.stdout}\n${did.stderr}`,
          ),
        );
      if (imageMade() === before)
        refuse("the base VM stopped, and its disk did not become the image", LOG("base"));
      fs.writeFileSync(STAMP, `${imageFingerprint()}\n`);
    },

    async create(spec) {
      if (spec.role === "git")
        refuse(
          "there is no git VM on a box: it holds no key, and nothing is pushed from it",
          "use the git terminal on your Mac",
        );
      if (spec.role === "root") return record({ spec, place: "root" });
      const domain = spec.labels.domain ?? "";
      const n = numberOf(domain) ?? refuse(`the domain ${domain} has no place here`, SETUP);
      await placing(() => {
        const place = free(
          fs.readdirSync(`${S}/vm`).filter((p) => p.startsWith(`${n}-`)),
          records().map((r) => r.place),
        );
        if (!place)
          refuse(
            `every VM this machine has room for in the domain ${domain} is taken`,
            `desolate rm ${domain}/<workspace>; or set the machine up for more: ${SETUP}`,
          );
        record({ spec, place });
      });
    },
    async clone() {
      refuse("a box makes no VM from a template", "desolate settings set workspace.templates off");
    },

    async start(name) {
      const { spec, place } = known(name);
      const conf = `${S}/vm/${place}/conf/lima.yaml`;
      const images =
        place === "base"
          ? fs.readFileSync(
              "/usr/local/lib/desolate/lima/share/lima/templates/_images/ubuntu-24.04.yaml",
              "utf8",
            )
          : "";
      fs.writeFileSync(`${conf}.new`, limaYaml(spec, place, uidOf(place), key()) + images);
      fs.renameSync(`${conf}.new`, conf);
      await systemctl("start", place);
      const shares = sharesOf(place);
      const until = performance.now() + valueOf(BOOT_MINUTES) * 60_000;
      const wait = ["bash", "-c", "until [ -e /run/lima-boot-done ]; do sleep 0.5; done"];
      // Its ssh, once Lima's own steps in the guest are done (desolate's key is the last).
      while (
        (await run("ssh", args(name, wait, { root: true }), { timeoutMs: 60_000 })).code !== 0
      ) {
        if (!running(place)) refuse(`${name} stopped as it started`, `see why: ${LOG(place)}`);
        if (performance.now() > until) {
          await backend.stop(name);
          refuse(`${name} did not come up in ${valueOf(BOOT_MINUTES)} minutes`, LOG(place));
        }
        await sleep(1000);
      }
      const guests = shares.map((share) => share.guest);
      const mounts = await run("ssh", args(name, sharesWait(guests, "virtiofs", 60)), {
        timeoutMs: 90_000,
      });
      const { missing, wrong } = unmounted(mounts.stdout, shares);
      if (missing.length + wrong.length > 0) {
        await backend.stop(name);
        refuse(
          `${name} came up without its shares as they should be, and was stopped: ${[...missing, ...wrong].join("; ")}`,
          LOG(place),
        );
      }
      if (place === "root") await show("on", domainsHere());
    },

    async stop(name) {
      const { place } = known(name);
      channels.release(name);
      await systemctl("stop", place);
      while (running(place)) await sleep(100);
    },

    async resize(name, size) {
      const vm = known(name);
      const diskGiB = Math.max(size.diskGiB, vm.spec.diskGiB ?? 0);
      // Lima has it from the file `start` writes: more disk too, which never shrinks.
      writeJson(recordFile(name), { ...vm, spec: { ...vm.spec, ...size, diskGiB } });
    },
    // (A workspace's shares are its domain's folders, whatever repositories are in them.)
    async reshare(spec) {
      writeJson(recordFile(spec.name), { ...known(spec.name), spec });
    },

    async destroy(name) {
      const vm = recordOf(name);
      if (!vm) return;
      const { place } = vm;
      if (running(place)) await backend.stop(name);
      // What it leaves is its own user's: its unit, started with no lima.yaml, empties the place
      // (box/run-vm.sh). Its record goes last, so that no other VM has the place before.
      fs.rmSync(`${S}/vm/${place}/conf/lima.yaml`, { force: true });
      await systemctl("start", place);
      while (running(place)) await sleep(100);
      if (!fs.lstatSync(`${MINE}/vm/${place}/out/emptied`, { throwIfNoEntry: false }))
        refuse(`what ${name} left on this machine was not all removed`, LOG(place));
      fs.rmSync(path.join(SSH, name), { recursive: true, force: true });
      fs.rmSync(paths.link(name), { force: true });
      fs.rmSync(recordFile(name), { force: true });
    },

    async info(name) {
      const vm = recordOf(name);
      return {
        name,
        status: !vm ? "missing" : running(vm.place) ? "running" : "stopped",
        labels: vm ? { ...vm.spec.labels, role: vm.spec.role } : {},
      };
    },
    list: () => Promise.all(records().map((vm) => backend.info(vm.spec.name))),

    async exec(name, argv, options = {}) {
      const why = down(name);
      if (why) return { code: 1, stdout: "", stderr: `${why}\n` };
      if (options.lines || options.stdoutTo || options.stdinFrom)
        return runStreamed("ssh", args(name, argv, options), options);
      const { root: _root, env: _env, cwd: _cwd, ...how } = options;
      return run("ssh", args(name, argv, options, { totalMs: options.timeoutMs }), how);
    },
    spawn(name, argv, options = {}) {
      const why = down(name);
      if (why) return ended(why, 1);
      return started("ssh", args(name, argv, options), { stdio: ["pipe", "pipe", "pipe"] });
    },
    async attach(name, argv, options = {}) {
      const why = down(name);
      if (why) {
        process.stderr.write(`desolate: ${why}\n`);
        return 1;
      }
      const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
      return attachFiltered("ssh", args(name, argv, options, { terminal }));
    },
    dial(name, target) {
      const why = down(name);
      if (why) throw new Error(why);
      socatAddress(target);
      return channels.dial(name, target);
    },
    release: (name, target) => channels.release(name, target),
    // The guest's gateway is its unit's own loopback, where run-vm.sh carries this port to the
    // socket the daemon listens on, in a folder of this VM's alone: no token.
    link: () => ({ guest: "tcp:192.168.5.2:22023" }),
    async refreshSessions(name) {
      for (const as of [GUEST_USER, "root"])
        await run("ssh", [
          ...["-F", path.join(SSH, name, "ssh.config"), "-l", as, "-O", "exit", `lima-${name}`],
        ]);
      await channels.exit(name);
    },
    guestUid: (name) => uidOf(known(name).place),

    places: {
      async give(domain) {
        // (A name that is none is the root's to refuse, in its words.)
        if (!isSlug(domain) || numberOf(domain)) return;
        await placing(() => {
          const n =
            free(
              fs.readdirSync(`${MINE}/domains`),
              domainsHere().map((d) => numberOf(d)!),
            ) ??
            refuse(
              "every domain this machine has room for is taken",
              `desolate rm <domain>; or set the machine up for more: ${SETUP}`,
            );
          fs.symlinkSync(`${MINE}/domains/${n}`, paths.domain(domain));
        });
        await show("on", [domain]);
      },
      async repo(domain, repo) {
        const mirror = (d: string) => path.join(paths.domain(d), "mirrors", `${repoId(repo)}.git`);
        const other = domainsHere().find((d) => d !== domain && fs.existsSync(mirror(d)));
        if (other)
          refuse(
            `${repoId(repo)} is in the domain ${other}, and on a box a repository is in one domain at most`,
            `desolate rm ${other}, if it is done there`,
          );
        if (!fs.existsSync(mirror(domain)))
          refuse(
            `there is no mirror of ${repoId(repo)} in the domain ${domain}, and a box asks no forge for one`,
            "clone it on your Mac: a repository comes here with its domain",
          );
        await show("on", [domain]);
      },
      async take(domain) {
        const n = numberOf(domain);
        if (!n) return;
        await show("off", [domain]);
        for (const folder of ["repos", "outbox", "inbox", "cache", "mirrors", "root"])
          for (const entry of fs.readdirSync(`${MINE}/domains/${n}/${folder}`))
            fs.rmSync(`${MINE}/domains/${n}/${folder}/${entry}`, { recursive: true, force: true });
        fs.unlinkSync(paths.domain(domain));
      },
    },
  };
  return backend;
};

const readText = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const writable = (dir: string) => {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};
