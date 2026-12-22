// bootstrap, doctor, destroy (section 13.1).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { refuse } from "../shared/exit.ts";
import { formatBytes } from "../shared/limits.ts";
import { run, waitFor } from "../shared/run.ts";
import { printable } from "../shared/text.ts";
import * as approver from "./approver.ts";
import {
  editorPortError,
  ensureDaemon,
  PIDFILE,
  signedOut,
  stateRoom,
  stopForwarder,
  ui,
} from "./daemon-client.ts";
import { because, lastFailure } from "./failures.ts";
import { INSTANCE, paths, RELEASE_DIR, guest } from "./paths.ts";
import {
  backend,
  config,
  ensureHome,
  pinForge,
  ROOT_VM,
  rootctl,
  rootctlBrief,
  rootSpec,
  saveConfig,
} from "./stack.ts";
import type { Config, ForgeConfig } from "./stack.ts";
import { LIMA_HOME, provisionStep } from "./vm/lima.ts";
import type { Check } from "./vm/types.ts";
import type { Expect, Invoke, Table, TempDir } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { refusalOf } from "../.harness/refusal.ts";
import { remakePages } from "./retired.ts";
import { sharedFolderRefusal } from "./install-folder.ts";

type Out = (line: string) => void;

const githubForge = (): ForgeConfig => ({
  kind: "github",
  ssh: { user: "git", host: "github.com", port: 22 },
  knownHosts: fs.readFileSync(path.join(RELEASE_DIR, "root", "github_known_hosts"), "utf8"),
});

/** `--forge stand-in:ssh://git@host:port --forge-known-hosts <file>`: a local git server
 *  standing in for GitHub, so no test needs the real one (section 13.2). */
export const parseForge = (
  spec: string | undefined,
  knownHostsFile: string | undefined,
): ForgeConfig => {
  if (!spec || spec === "github") return githubForge();
  const match = /^stand-in:ssh:\/\/([a-z_][a-z0-9_-]*)@([A-Za-z0-9.-]+):(\d+)$/.exec(spec);
  if (!match)
    refuse(
      `--forge '${spec}' is not understood`,
      "use --forge github, or --forge stand-in:ssh://git@<host>:<port> --forge-known-hosts <file>",
    );
  if (!knownHostsFile || !fs.existsSync(knownHostsFile))
    refuse(
      "a stand-in forge needs its host key",
      "pass --forge-known-hosts <file> (known_hosts lines for the forge)",
    );
  return {
    kind: "stand-in",
    ssh: { user: match![1]!, host: match![2]!, port: Number(match![3]) },
    knownHosts: fs.readFileSync(knownHostsFile!, "utf8"),
  };
};

declare namespace parseForge {
  /** GitHub unless a stand-in is named; a stand-in is an ssh address and the host key to pin */
  export type Forges = [
    Expect<
      Invoke<typeof parseForge, [spec: undefined, knownHostsFile: undefined]>,
      "matches",
      { kind: "github"; ssh: { user: "git"; host: "github.com"; port: 22 } }
    >,
    Expect<
      Invoke<
        typeof parseForge,
        [
          spec: "stand-in:ssh://git@192.168.5.2:2222",
          knownHostsFile: "release/root/github_known_hosts",
        ]
      >,
      "matches",
      { kind: "stand-in"; ssh: { user: "git"; host: "192.168.5.2"; port: 2222 } }
    >,
  ];
  /** the user and the host become words of ssh's command line: nothing that could be an option */
  export type Refuses = Table<
    typeof refusalOf,
    [
      [
        args: [
          run: typeof parseForge,
          args: [
            spec: "stand-in:ssh://-oProxyCommand=sh@forge:22",
            knownHostsFile: "release/root/github_known_hosts",
          ],
        ],
        expected: {
          message: "--forge 'stand-in:ssh://-oProxyCommand=sh@forge:22' is not understood";
          fix: "use --forge github, or --forge stand-in:ssh://git@<host>:<port> --forge-known-hosts <file>";
          code: 1;
        },
      ],
      [
        args: [
          run: typeof parseForge,
          args: [
            spec: "stand-in:ssh://git@forge;id:22",
            knownHostsFile: "release/root/github_known_hosts",
          ],
        ],
        condition: "matches",
        expected: { message: "--forge 'stand-in:ssh://git@forge;id:22' is not understood" },
      ],
      [
        args: [run: typeof parseForge, args: [spec: "gitlab", knownHostsFile: undefined]],
        condition: "matches",
        expected: { message: "--forge 'gitlab' is not understood" },
      ],
      /** a stand-in whose host key is not given is not trusted on first use */
      [
        args: [
          run: typeof parseForge,
          args: [spec: "stand-in:ssh://git@192.168.5.2:2222", knownHostsFile: undefined],
        ],
        expected: {
          message: "a stand-in forge needs its host key";
          fix: "pass --forge-known-hosts <file> (known_hosts lines for the forge)";
          code: 1;
        },
      ],
    ]
  >;
}

const startRootServices = async () => {
  // The root's settings, as the person stored them on the Mac, before what reads them starts.
  const { passInward } = await import("./settings.ts");
  await passInward(ROOT_VM, "root");
  const uid = process.getuid!();
  const result = await backend().exec(
    ROOT_VM,
    ["bash", `${guest.release}/root/start.sh`, String(uid)],
    { root: true, timeoutMs: 120_000 },
  );
  // start.sh changes the root's user's groups (out of any that could become root): what the
  // host runs as that user next must have the groups it now has.
  if (result.code === 0)
    await backend().refreshSessions?.(ROOT_VM, result.stdout.includes("desolate: sessions raised"));
  if (result.code !== 0)
    refuse(
      because("the root's services did not start", "root-start", result.stderr || result.stdout),
      "desolate doctor; the root's own logs are in /var/lib/desolate-root and /var/lib/desolate (desolate root shell)",
    );
};

/** Give the root the approver's PUBLIC key, and the dashboard's credential, both as root:
 *  files the root VM's ordinary users cannot replace (the credential is theirs to read: the
 *  state service runs as one). Returns whether the key changed. */
const installApprover = async (): Promise<boolean> => {
  const pem = approver.publicKey();
  if (!pem) refuse("this stack has no approver key", "desolate bootstrap");
  // The dashboard's credential (the person's browser gets it from `desolate ui`'s address),
  // new at every bootstrap (retired.ts): given to the root first, and kept on the Mac only
  // once the root has it, so a failure leaves the old one in both places, and taken.
  const uiToken = randomBytes(24).toString("hex");
  // The host's token for the state service is retired (it asks on its own socket): removed.
  fs.rmSync(path.join(paths.state, "host-token"), { force: true });
  const put =
    'put() { new=$(cat); if [ "$new" = "$(cat "$1" 2>/dev/null)" ]; then echo same; else printf "%s\\n" "$new" >"$1.new" && chown "root:$3" "$1.new" && chmod "$2" "$1.new" && mv "$1.new" "$1" && echo changed; fi; }; install -d -m 0755 -o root -g root /etc/desolate; ';
  const group = `$(id -gn "$(getent passwd ${process.getuid!()} | cut -d: -f1)")`;
  const installed = async (file: string, mode: string, input: string) => {
    const result = await backend().exec(ROOT_VM, ["bash", "-c", `${put}put ${file} ${mode}`], {
      root: true,
      input,
      timeoutMs: 60_000,
    });
    if (result.code !== 0)
      refuse(
        because(
          "the host's keys were not installed in the root, and the pages' tokens were not made new: the old ones are still the ones taken",
          "root-keys",
          result.stderr || result.stdout,
        ),
        "desolate bootstrap again; desolate doctor",
      );
    return result.stdout.trim() === "changed";
  };
  const key = await installed("/etc/desolate/approver.pub", "0644 root", pem!.trim());
  await installed("/etc/desolate/ui-token", `0640 ${group}`, uiToken);
  const file = path.join(paths.state, "ui-token");
  fs.writeFileSync(`${file}.new`, `${uiToken}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
  // Only now, with the root holding it, is a dashboard token made after a retiring served.
  (await import("./retired.ts")).dashboardMade();
  // The dashboard's credential is new at every bootstrap: only the key is a change.
  return key;
};

/** From a clean machine to a working stack. Idempotent: run twice, the second run changes
 *  nothing and says so. */
export const bootstrap = async (
  options: { forge?: string; forgeKnownHosts?: string },
  out: Out,
) => {
  const shared = sharedFolderRefusal();
  if (shared) refuse(shared.why, shared.fix);
  const changed: string[] = [];
  const step = (did: boolean, text: string) => {
    out(`${did ? "  + " : "  = "}${text}`);
    if (did) changed.push(text);
  };
  // The backend this host runs, as it names itself (vz on a Mac, qemu on Linux, or the
  // tests' fake): backend() asks backendKind first, which refuses a fake that is not loaded.
  const kind = backend().kind;
  out(
    `desolate bootstrap: backend ${kind}${kind === "fake" ? " (NOT ISOLATED: containers standing in for VMs; tests only)" : ""}, instance ${INSTANCE}`,
  );

  const fresh = !fs.existsSync(paths.state);
  ensureHome();
  step(fresh, `home ${paths.home}`);
  // Part of a key archive a stopped destroy left goes now, whatever stops this bootstrap.
  (await import("./carry.ts")).dropPartial();

  const b = backend();
  // A VM made before each was given an ssh host key of its own at its first start is given
  // one here while it runs (a stopped one, as it starts). Once every stack has bootstrapped on
  // this, nothing is left for it to do, and it can go.
  await b.ownHostKeys?.((line) => out(`    ${line}`));
  const missing = (await b.check()).filter((check) => !check.ok && check.name !== "base image");
  if (missing.length > 0)
    refuse(
      `the ${kind} backend is missing: ${missing.map((c) => `${c.name} (${c.detail})`).join("; ")}`,
      missing
        .map((c) => c.fix)
        .filter(Boolean)
        .join("; "),
    );

  const before = (await b.check()).find((check) => check.name === "base image")?.ok ?? false;
  await b.ensureImage((line) => out(`    ${line}`));
  step(!before, "base image");

  const existing = config();
  const forge = options.forge
    ? parseForge(options.forge, options.forgeKnownHosts)
    : (existing?.forge ?? parseForge(undefined, undefined));
  const next: Config = { backend: kind, forge };
  const configChanged = JSON.stringify(existing) !== JSON.stringify(next);
  if (configChanged) saveConfig(next);
  step(
    configChanged,
    `config: backend ${kind}, forge ${forge.kind} (${forge.ssh.host}:${forge.ssh.port})`,
  );

  // The approver is made before anything that could push exists.
  step(
    approver.init((line) => out(`    ${line}`)),
    "approver: the key that approves pushes, held on this host",
  );

  const info = await b.info(ROOT_VM);
  if (info.status === "missing") await b.create(rootSpec());
  step(info.status === "missing", `root VM ${ROOT_VM} created`);
  if (info.status !== "running") {
    // Its size, as its settings say now (`desolate settings set root.memoryMiB`).
    const { sizeBeforeStart } = await import("./settings.ts");
    await sizeBeforeStart(ROOT_VM, "root");
    await b.start(ROOT_VM);
  }
  step(info.status !== "running", "root VM running");

  const wasUp = await rootctlBrief("ping").then(
    (r) => r.keyring,
    () => false,
  );
  // The root does not reach the Mac's loopback or private addresses (root/wall.sh), set
  // before its services start. In a test run only: a stand-in forge on the Mac's loopback or
  // a private address is let through. On a real VM a wall that cannot be set stops here, and
  // from then on stops start.sh too.
  {
    const testing = process.env.DESOLATE_TEST_RUN === "1";
    const standIn = forge.kind === "stand-in" && testing ? forge.ssh.host : null;
    const ports = [
      ...(standIn === "192.168.5.2" ? [forge.ssh.port] : []),
      ...(testing
        ? (process.env.DESOLATE_TEST_GATEWAY_PORTS ?? "").split(",").filter(Boolean)
        : []),
    ].map(String);
    const hosts =
      standIn && standIn !== "192.168.5.2" && /^\d+\.\d+\.\d+\.\d+$/.test(standIn)
        ? ["--allow-host", standIn]
        : [];
    const walled = await backend().exec(
      ROOT_VM,
      [
        "bash",
        `${guest.release}/root/wall.sh`,
        "set",
        ...(backend().isolated ? ["--required"] : []),
        ...hosts,
        ...ports,
      ],
      { root: true, timeoutMs: 60_000 },
    );
    if (walled.code !== 0 && backend().isolated)
      refuse(
        because(
          "the root VM could not be walled off from the Mac's loopback",
          "root-wall",
          walled.stderr || walled.stdout,
        ),
        "desolate doctor",
      );
  }
  // A root provisioned from an older image than this desolate's (pins.env, a lock or
  // provision.sh changed since): provisioned again, in place, so what is on its disk (keys,
  // secrets) stays. Its services then start again on what it now has.
  if (b.kind !== "fake") {
    const { imageFingerprint, stampOf } = await import("./image.ts");
    const info = await b.exec(ROOT_VM, ["cat", "/opt/desolate/image-info"], { timeoutMs: 30_000 });
    const stamp = stampOf(info.stdout);
    const fingerprint = imageFingerprint();
    if (stamp !== fingerprint) {
      out(
        `    the root VM was provisioned from ${stamp ? `image ${stamp}` : "an unstamped image"}; this desolate's is ${fingerprint}: provisioning it again, in place (minutes)`,
      );
      // No timer (R4): apt and npm download over this Mac's link, however slow, and the
      // person at the terminal is the one waiting. Each step is said as it starts
      // (provision.sh's `==>` lines); Ctrl-C stops it, and provision.sh is idempotent.
      const again = await b.exec(
        ROOT_VM,
        [
          "env",
          "DESOLATE_IMAGE_KIND=vm",
          `DESOLATE_IMAGE_FINGERPRINT=${fingerprint}`,
          "bash",
          `${guest.release}/image/provision.sh`,
        ],
        { root: true, lines: (line) => provisionStep(line, (said) => out(`    ${said}`)) },
      );
      if (again.code !== 0)
        refuse(
          because(
            "provisioning the root VM again failed",
            "provision-root",
            `${again.stdout}\n${again.stderr}`,
          ),
          "desolate bootstrap again (provision.sh is idempotent); desolate doctor",
        );
      await b.exec(ROOT_VM, ["rm", "-f", "/var/lib/desolate-root/code"], {
        root: true,
        timeoutMs: 30_000,
      });
      step(true, `root VM provisioned again: image ${fingerprint}`);
    }
  }
  const waitKeyring = async () => {
    const up = await waitFor(() => rootctlBrief("ping").then((r) => r.keyring), 30_000, 500);
    if (!up) refuse("the root's keyring did not come up", "desolate doctor");
  };
  // Always: start.sh leaves alone what is running, and starts what a newer desolate added.
  await startRootServices();
  await waitKeyring();
  step(!wasUp, "root services: keyring");
  // What a `destroy` kept of the root before (carry.ts): into this root, if it is new.
  {
    const { restoreRootState } = await import("./carry.ts");
    const held = await rootctl("keys.list", {}, { quiet: true });
    if (await restoreRootState(out, held.length > 0)) {
      await startRootServices();
      await waitKeyring();
      changed.push("root state put back");
    }
  }
  if (configChanged || !wasUp) await rootctl("forge.set", { forge }, { quiet: true });
  // Every time: the pusher's copy is root's, and the host's word (stack.ts, pinForge).
  await pinForge(forge);
  // Every time: the pages' tokens made new (retired.ts says why), never an editor's. The
  // dashboard's on the root, then on the Mac (installApprover), then the approval page's and
  // the git terminal's; what a browser holds open on them is ended; and only then is it said.
  // Not a step: it is done at every bootstrap, and the stack is otherwise as it was.
  step(await installApprover(), "root: the approver's public key and the dashboard's credential");
  remakePages();
  // The host daemon carries the dashboard, and tells the root's state service what only
  // the host knows.
  await ensureDaemon();
  await signedOut();
  // (Said on every bootstrap but a stack's first, when no browser can have signed in yet.)
  if (!fresh)
    out(
      "  = the pages' tokens are made new at every bootstrap, which signs your browsers out of them: desolate ui --open (or approve --web --open, git --open); a running workspace's editor keeps its sign-in until the workspace is next started",
    );
  const { reconnectRunning } = await import("./workspaces.ts");
  const { count, wereUp } = await reconnectRunning();
  if (count > 0) out(`  = running workspaces: ${count}, each with its proxy and link`);
  // Named, not started: starting each would take its memory on this Mac unasked.
  if (wereUp.length > 0)
    out(
      `  these were running before, and are stopped now: ${wereUp.join(", ")}. Start them with: ${wereUp.map((w) => `desolate start ${w}`).join("; ")}`,
    );
  out(`  dashboard    ${(await ui()).dashboard}   (and: desolate ui)`);
  {
    // What a new workspace gets, from this Mac (shared/size.ts): said, so it is never hidden.
    const { stackDefaults } = await import("./workspaces.ts");
    const { describe } = await import("../shared/size.ts");
    const os = await import("node:os");
    out(
      `  workspaces   ${describe(stackDefaults())} each by default (this Mac: ${os.cpus().length} cores, ${Math.round(os.totalmem() / 1024 ** 3)} GB); per domain: desolate domain <d> size, per workspace: desolate up --cpus --memory --disk`,
    );
  }

  out(
    changed.length === 0
      ? "bootstrap: nothing changed; the stack was already up."
      : `bootstrap: ${changed.length} step(s) done.`,
  );
  const failed = await doctor(out);
  if (failed > 0)
    refuse(
      `bootstrap finished, but doctor found ${failed} problem(s)`,
      "fix what doctor names, then run `desolate bootstrap` again",
    );
};

/** Checks, with v2 preflight's false-pass discipline: a check that could not be asked is a
 *  failure, never a pass, and every failure names the command that fixes it. Returns how
 *  many failed. */
/** Doctor's line for the root's records: the domains and workspaces the root lists that this
 *  Mac does not take, by name, and where their records are. */
export const recordsCheck = (listed: {
  domains: { slug: string; unformed?: string[] }[];
  unformed: string[];
}): Check => {
  const named = [
    ...listed.unformed.map((slug) => `the domain ${slug}`),
    ...listed.domains.flatMap((d) => (d.unformed ?? []).map((w) => `${d.slug}/${w}`)),
  ];
  return {
    name: "the root's records are in a form this Mac takes",
    ok: named.length === 0,
    detail: named.length ? `not: ${named.join(", ")}` : `${listed.domains.length} domain(s)`,
    fix: `ls ${paths.domains}/*/workspaces   (each record the root keeps, on this Mac: one that is not in desolate's form was not written by it)`,
  };
};

declare namespace recordsCheck {
  /** every record taken is a pass; one left out is named, with its domain (the control first) */
  export type Names = Table<
    typeof recordsCheck,
    [
      [
        args: [listed: { domains: [{ slug: "acme" }]; unformed: [] }],
        condition: "matches",
        expected: { ok: true; detail: "1 domain(s)" },
      ],
      [
        args: [listed: { domains: [{ slug: "acme"; unformed: ["w?1"] }]; unformed: ["old"] }],
        condition: "matches",
        expected: { ok: false; detail: "not: the domain old, acme/w?1" },
      ],
    ]
  >;
}

/** Doctor's line for the Mac's file slots (kern.maxvnodes). A vz VM's process keeps a Mac
 *  file open for each shared file or folder its Linux side has cached; with all of the Mac's
 *  taken, nothing on it can open a file (ENFILE), and the host daemon died of it. One
 *  workspace VM held 139,047 of 263,168 after an agent's night in a checkout with many git
 *  worktrees and node_modules. From this user's lsof of its VM processes (`lsof`: -Fpn lines,
 *  each process's VM known by the disk it holds in this home's Lima folder, `lima`; null: no
 *  answer) and kern.maxvnodes (`most`). Past half, held by this home's VMs together, it fails,
 *  naming the one that holds the most (by its workspace, from `workspaces`). */
export const fileSlotsCheck = (
  lsof: string | null,
  most: string | null,
  lima: string,
  workspaces: Record<string, string>,
): Check => {
  const name = "the Mac's file slots";
  const max = Number(most?.trim() || NaN);
  if (lsof === null || !Number.isSafeInteger(max) || max <= 0)
    return { name, ok: false, detail: "could not be asked (lsof, sysctl)", fix: "desolate doctor" };
  const files = new Map<string, number>();
  const vmOf = new Map<string, string>();
  let pid = "";
  for (const line of lsof.split("\n")) {
    // A VM's process holds its disk: <lima>/<vm>/disk.
    const vm =
      line.startsWith(`n${lima}/`) && line.endsWith("/disk") && line.slice(lima.length + 2, -5);
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("f")) files.set(pid, (files.get(pid) ?? 0) + 1);
    else if (vm && !vm.includes("/")) vmOf.set(pid, vm);
  }
  const held = [...vmOf].map(([p, vm]) => ({ vm, count: files.get(p) ?? 0 }));
  const total = held.reduce((sum, h) => sum + h.count, 0);
  const top = held.sort((a, b) => b.count - a.count)[0];
  const of = `of the Mac's ${max} (kern.maxvnodes)`;
  if (!top) return { name, ok: true, detail: `this home's VMs hold none ${of}` };
  const which = workspaces[top.vm] ?? top.vm;
  if (total * 2 <= max)
    return {
      name,
      ok: true,
      detail: `this home's VMs hold ${total} ${of}; the most, ${which}: ${top.count}`,
    };
  return {
    name,
    ok: false,
    detail: `this home's VMs hold ${total} ${of}, past half; the most, ${which}: ${top.count}. A VM keeps a Mac file open for each shared file or folder it has read, and with all of them taken nothing on the Mac can open a file`,
    fix: workspaces[top.vm]
      ? `desolate stop ${which}, then desolate start ${which}: a VM started again holds none of them`
      : "desolate down, then desolate bootstrap: VMs started again hold none of them",
  };
};

declare namespace fileSlotsCheck {
  /** past half of the Mac's slots (8 here), held by this home's VMs together, fails, naming
   *  the workspace that holds the most and the stop and start that let them go; at half it
   *  passes (the control); a VM of another Lima folder (colima's) is not counted, nor a
   *  process holding no disk of this home's; no answer is a failure, never a pass */
  export type Judged = Table<
    typeof fileSlotsCheck,
    [
      [
        args: [
          lsof: "p1\nf0\nn/h/lima/dsl-main-w1/disk\nf1\nn/x\nf2\nn/y\np2\nf0\nn/h/lima/dsl-main-root/disk\n",
          most: "8\n",
          lima: "/h/lima",
          workspaces: { "dsl-main-w1": "acme/w1" },
        ],
        expected: {
          name: "the Mac's file slots";
          ok: true;
          detail: "this home's VMs hold 4 of the Mac's 8 (kern.maxvnodes); the most, acme/w1: 3";
        },
      ],
      [
        args: [
          lsof: "p1\nf0\nn/h/lima/dsl-main-w1/disk\nf1\nn/x\nf2\nn/y\np2\nf0\nn/h/lima/dsl-main-root/disk\nf1\nn/z\n",
          most: "8\n",
          lima: "/h/lima",
          workspaces: { "dsl-main-w1": "acme/w1" },
        ],
        expected: {
          name: "the Mac's file slots";
          ok: false;
          detail: "this home's VMs hold 5 of the Mac's 8 (kern.maxvnodes), past half; the most, acme/w1: 3. A VM keeps a Mac file open for each shared file or folder it has read, and with all of them taken nothing on the Mac can open a file";
          fix: "desolate stop acme/w1, then desolate start acme/w1: a VM started again holds none of them";
        },
      ],
      [
        args: [
          lsof: "p1\nf0\nn/h/lima/dsl-main-root/disk\nf1\nn/x\nf2\nn/y\nf3\nn/z\nf4\nn/w\np2\nf0\nn/u/.colima/_lima/colima/disk\nf1\nn/v\np3\nf0\nn/h/lima/dsl-main-w1/diffdisk\n",
          most: "8",
          lima: "/h/lima",
          workspaces: {},
        ],
        expected: {
          name: "the Mac's file slots";
          ok: false;
          detail: "this home's VMs hold 5 of the Mac's 8 (kern.maxvnodes), past half; the most, dsl-main-root: 5. A VM keeps a Mac file open for each shared file or folder it has read, and with all of them taken nothing on the Mac can open a file";
          fix: "desolate down, then desolate bootstrap: VMs started again hold none of them";
        },
      ],
      [
        args: [lsof: "", most: "263168\n", lima: "/h/lima", workspaces: {}],
        expected: {
          name: "the Mac's file slots";
          ok: true;
          detail: "this home's VMs hold none of the Mac's 263168 (kern.maxvnodes)";
        },
      ],
      [
        args: [lsof: null, most: "263168\n", lima: "/h/lima", workspaces: {}],
        condition: "matches",
        expected: { ok: false; detail: "could not be asked (lsof, sysctl)" },
      ],
      [
        args: [lsof: "", most: "", lima: "/h/lima", workspaces: {}],
        condition: "matches",
        expected: { ok: false; detail: "could not be asked (lsof, sysctl)" },
      ],
    ]
  >;
}

/** Which desolate this is: the commit of the checkout `dir` is in, and whether `dir` has
 *  changes not committed. For a person, `dir` is a checkout of the `release` branch; for a
 *  developer, the `release/` folder of the repository, whose other folders are not counted.
 *  Read from the disk by git (desolate's own checkout, not a domain's: P4 is about those). */
export const versionOf = (dir = RELEASE_DIR): string => {
  const git = (...args: string[]) =>
    spawnSync("git", ["--no-optional-locks", "-C", dir, ...args], {
      encoding: "utf8",
      timeout: 10_000,
    });
  const log = git("log", "-1", "--format=%H %cI");
  const [commit, date] = (log.stdout ?? "").trim().split(" ");
  // Why not, in git's words: not a repository, or one git will not read as this user (a
  // share owned by another, "dubious ownership"), or no git at all.
  if (!commit)
    return `desolate, from ${dir}: which commit is not known (${log.error ? "git was not found" : printable(log.stderr.trim().split("\n")[0] || "git said nothing", 200)})`;
  const { status, stdout } = git("status", "--porcelain", "--", ".");
  const changes = status
    ? ", its local changes not known,"
    : stdout.trim() && ", with local changes,";
  return `desolate ${commit.slice(0, 12)} (${date})${changes} from ${dir}`;
};

declare namespace versionOf {
  /** a folder that is not a checkout says so, in git's words: no commit is made up (a
   *  checkout's is in T1, tests/v3/t1/cli-flags.test.ts) */
  export type NotACheckout = Expect<
    Invoke<typeof versionOf, [dir: TempDir<{ "x.ts": "" }>]>,
    "includes",
    ": which commit is not known (fatal: not a git repository"
  >;
}

export const doctor = async (out: Out, json = false): Promise<number> => {
  const checks: Check[] = [];
  const b = backend();
  const kind = b.kind;
  const version = versionOf();
  // What bootstrap writes once it has a backend (cli.ts refuses other commands without it).
  checks.push({
    name: "home",
    ok: config() !== null,
    detail: config() !== null ? paths.home : `${paths.home}: desolate was never bootstrapped here`,
    fix: "desolate bootstrap",
  });
  const shared = sharedFolderRefusal();
  checks.push({
    name: "the install folder holds no credential",
    ok: shared === null,
    detail: shared?.why ?? `${RELEASE_DIR}, shared read-only into every VM`,
    fix: shared?.fix,
  });
  checks.push({
    name: "backend gives isolation",
    ok: b.isolated || process.env.DESOLATE_TEST_RUN === "1",
    detail: b.isolated
      ? kind
      : `${kind}: containers stand in for VMs. NOTHING here is isolated${process.env.DESOLATE_TEST_RUN === "1" ? " (allowed: DESOLATE_TEST_RUN=1)" : ""}`,
    fix: "use the real backend: `desolate destroy --all`, then `desolate bootstrap`",
  });
  try {
    checks.push(...(await b.check()));
  } catch (error) {
    checks.push({
      name: "backend",
      ok: false,
      detail: `could not be checked: ${String(error)}`,
      fix: "desolate bootstrap",
    });
  }
  let rootUp = false;
  try {
    rootUp = (await b.info(ROOT_VM)).status === "running";
    checks.push({
      name: "root VM running",
      ok: rootUp,
      detail: ROOT_VM,
      fix: "desolate bootstrap",
    });
  } catch (error) {
    checks.push({
      name: "root VM running",
      ok: false,
      detail: `could not be asked: ${String(error)}`,
      fix: "desolate bootstrap",
    });
  }
  let asked: Check[] | null = null;
  if (rootUp)
    try {
      asked = await rootctlBrief("doctor");
    } catch {
      asked = null;
    }
  // The approver: this host holds it, and the root must have been given the same key.
  const pem = approver.publicKey();
  checks.push({
    name: "approver",
    ok: pem !== null,
    detail: pem ? "pushes are approved on this host" : "this stack has no approver key",
    fix: "desolate bootstrap",
  });
  if (asked && pem) {
    const installed = asked.find((check) => check.name === "root: approver key installed");
    // Compared as the root stores it: the PEM text and one newline.
    if (installed?.ok && installed.detail !== `sha256 ${approver.fingerprint(pem.trim() + "\n")}`)
      Object.assign(installed, {
        ok: false,
        detail: "the root holds a different approver key than this host's",
        fix: "desolate bootstrap",
      });
  }
  // What only the root can say. If it cannot be asked, that is a failure, said once: a probe
  // that did not run is not a probe that found nothing (P6).
  if (asked) checks.push(...asked);
  else
    checks.push({
      name: "root: its own checks (the keyring, the keys, the pusher, the reviewer, ...)",
      ok: false,
      detail: "not run: the root does not answer",
      fix: "desolate bootstrap",
    });
  // The root's records this Mac does not take (replies.ts): each named, as it may be printed.
  if (rootUp) {
    const listed = await rootctlBrief("domain.list").catch(() => null);
    if (listed) checks.push(recordsCheck(listed));
  }
  // The code the root runs is this desolate's: its share of the release is this folder. A
  // VM keeps the folder it was made with, so a stack made from another checkout (moved, or
  // a second clone) runs that one's code whatever this one says.
  if (rootUp) {
    const { codeFiles, differing } = await import("./image.ts");
    const sums = await b
      .exec(
        ROOT_VM,
        [
          "bash",
          "-c",
          'cd "$1" && shift && sha256sum -- "$@" 2>/dev/null; true',
          "_",
          guest.release,
          ...codeFiles(),
        ],
        { timeoutMs: 60_000 },
      )
      .catch(() => null);
    const off = sums ? differing(sums.stdout) : null;
    checks.push({
      name: "root: runs this desolate's code",
      ok: off !== null && off.length === 0,
      detail:
        off === null
          ? "could not be asked"
          : off.length === 0
            ? `its share of the release is ${RELEASE_DIR}`
            : `${off.length} file(s) differ from ${RELEASE_DIR} (${off.slice(0, 3).join(", ")}${off.length > 3 ? ", ..." : ""}): its VMs were made from another checkout of desolate`,
      fix: "run desolate from the checkout the stack was made from; or, to move it to this one: desolate destroy (it keeps keys, secrets and clones), then desolate bootstrap from here",
    });
  }
  // The editors' and dashboard's port is the daemon's, not another program's (another stack's
  // daemon, say): if it is not, every address printed opens someone else's server.
  {
    const { editorHostPort } = await import("../shared/names.ts");
    const port = editorHostPort();
    const error = await editorPortError().catch(() => null);
    checks.push({
      name: "host daemon holds its port",
      ok: error === "",
      detail:
        error === null
          ? "the host daemon does not answer"
          : error === ""
            ? `127.0.0.1:${port}: the dashboard, the editors and the approval page`
            : `${error}: every address this stack prints would open that program, not this stack's daemon`,
      fix:
        error === null
          ? "desolate bootstrap"
          : `stop what holds port ${port}, or give this stack another: desolate settings set editor.port <port>, desolate down, then desolate bootstrap`,
    });
  }
  // The Mac's file slots, from this user's lsof of its VM processes (Apple's VirtualMachine
  // service, one a VM) and the Mac's most: doctor alone asks, since lsof over a VM that holds
  // a hundred thousand files takes seconds. (The fake backend's VMs are containers.)
  if (b.kind === "vz") {
    const [lsof, most] = await Promise.all([
      run(
        "lsof",
        ["-nFpn", "-a", "-u", String(process.getuid!()), "-c", "com.apple.Virtualization"],
        { timeoutMs: 60_000 },
      ),
      run("sysctl", ["-n", "kern.maxvnodes"], { timeoutMs: 10_000 }),
    ]);
    const workspaces = Object.fromEntries(
      (await b.list().catch(() => []))
        .filter((vm) => vm.labels.domain && vm.labels.workspace)
        .map((vm) => [vm.name, `${vm.labels.domain}/${vm.labels.workspace}`]),
    );
    // (lsof ends 1, saying nothing, when no such process runs.)
    const said = lsof.code === 0 || (lsof.code === 1 && !lsof.stdout) ? lsof.stdout : null;
    checks.push(fileSlotsCheck(said, most.code === 0 ? most.stdout : null, LIMA_HOME, workspaces));
  }
  // The Mac's loopback, from the root's own user, asked by trying: a listener of doctor's own
  // on the Mac's 127.0.0.1 (so the port certainly answers there), tried at both addresses
  // Lima's network maps to the Mac; and the wall itself, as root.
  if (rootUp && b.isolated) {
    const server = createServer((socket) => socket.end("mac\n"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const tried = await b.exec(
        ROOT_VM,
        [
          "bash",
          "-c",
          `for a in 192.168.5.2 192.168.5.3; do timeout 4 bash -c "</dev/tcp/$a/${port}" 2>/dev/null && echo "$a REACHED" || echo "$a refused"; done`,
        ],
        { timeoutMs: 30_000 },
      );
      const wall = await b.exec(ROOT_VM, ["nft", "list", "table", "inet", "desolate_wall"], {
        root: true,
        timeoutMs: 30_000,
      });
      const reached = tried.stdout
        .split("\n")
        .filter((line) => line.endsWith("REACHED"))
        .map((line) => line.split(" ")[0]);
      const ok =
        tried.code === 0 && reached.length === 0 && /192\.168\.5\.0\/24 reject/.test(wall.stdout);
      checks.push({
        name: "root: the Mac's loopback is walled off",
        ok,
        detail: ok
          ? `the root's own user cannot reach a port that answers on the Mac's 127.0.0.1, at 192.168.5.2 or .3`
          : reached.length
            ? `the root's own user reached the Mac's 127.0.0.1 at ${reached.join(", ")}`
            : "the root VM's wall is not set",
        fix: "desolate bootstrap",
      });
    } finally {
      server.close();
    }
  }

  const failed = checks.filter((check) => !check.ok);
  // Not a check (nothing of desolate's is wrong): ports a dev server often uses that a program
  // on this Mac holds, where a workspace's server would not be forwarded (held-ports.ts).
  const { heldPorts, portsToCheck } = await import("./held-ports.ts");
  const held = await heldPorts(portsToCheck(), PIDFILE);
  // Not a check either: where the whole text of the last failure is, of those a refusal
  // showed the end of (failures.ts).
  const last = lastFailure();
  // Nor this: how near the root's state is to what this host reads of it (daemon.ts), said
  // when past half of it.
  const room = await stateRoom();
  if (json)
    out(
      JSON.stringify(
        {
          ok: failed.length === 0,
          version,
          backend: kind,
          isolated: b.isolated,
          checks,
          heldOnMac: held,
          lastFailure: last?.file ?? null,
          stateRoom: room,
        },
        null,
        2,
      ),
    );
  else {
    out(version);
    for (const check of checks)
      out(
        `  ${check.ok ? "ok  " : "FAIL"} ${printable(check.name, Infinity)}: ${printable(check.detail, Infinity)}${check.ok || !check.fix ? "" : `\n         fix: ${printable(check.fix, Infinity)}`}`,
      );
    out(
      failed.length === 0
        ? "doctor: all checks passed."
        : `doctor: ${failed.length} of ${checks.length} checks FAILED.`,
    );
    for (const h of held)
      out(
        `note: port ${h.port} on this Mac is held (${h.by}): a workspace's server on ${h.port} is not forwarded, and its address on ${h.port} reaches that program. Serve what you open on another port.`,
      );
    if (last)
      out(
        `note: the whole text of the last failure shown cut is ${last.file} (${last.of} kept, newest last, in ${path.dirname(last.file)})`,
      );
    if (room && room.largest * 2 > room.most)
      out(
        `note: the root's state has been ${formatBytes(room.largest)}, of the ${formatBytes(room.most)} this host reads of it: past that, desolate events and the dashboard's actions stop`,
      );
  }
  return failed.length;
};

/** Stop everything, keep everything: every workspace VM, the host daemon, the root VM. The
 *  way back is `desolate bootstrap`, then `desolate start` for each workspace wanted. */
export const down = async (out: Out) => {
  const b = backend();
  const vms = await b.list();
  for (const vm of vms.filter((v) => v.name !== ROOT_VM && v.status === "running")) {
    out(`  - stopping ${vm.labels.title ?? vm.name}`);
    await b.stop(vm.name);
    if (vm.labels.domain && vm.labels.workspace)
      await rootctl(
        "workspace.state",
        { domain: vm.labels.domain, name: vm.labels.workspace, state: "stopped" },
        { quiet: true },
      ).catch(() => {});
  }
  await stopForwarder();
  if (vms.some((v) => v.name === ROOT_VM && v.status === "running")) {
    out("  - stopping the root VM");
    await b.stop(ROOT_VM);
  }
  out(
    "down: nothing of this stack is running; nothing was removed. To come back: desolate bootstrap, then desolate start <domain>/<workspace>.",
  );
};

/** Put the machine back as it was. With --all the home goes too. Returns what is left that
 *  should not be (an empty list is the passing answer; the test asserts it). */
export const destroy = async (options: { all: boolean }, out: Out): Promise<string[]> => {
  const b = backend();
  // Without --all the home stays, and so must what the root holds that is not in it
  // (carry.ts). A root whose state could not be kept is not removed.
  if (!options.all) {
    const { keepRootState } = await import("./carry.ts");
    try {
      await keepRootState(out);
    } catch (error) {
      refuse(
        `nothing was removed: ${(error as Error).message}`,
        "desolate doctor; to remove everything anyway, home and keys included: desolate destroy --all",
      );
    }
  }
  await stopForwarder();
  for (const vm of await b.list()) {
    out(`  - VM ${vm.name}${vm.labels.title ? ` (${vm.labels.title})` : ""}`);
    await b.destroy(vm.name);
  }
  if (options.all) {
    fs.rmSync(paths.home, { recursive: true, force: true });
    out(`  - ${paths.home}`);
  } else {
    fs.rmSync(paths.run, { recursive: true, force: true });
  }
  const left: string[] = [];
  for (const vm of await b.list()) left.push(`VM ${vm.name}`);
  if (options.all && fs.existsSync(paths.home)) left.push(paths.home);
  out(
    left.length === 0
      ? "destroy: nothing of this stack is left."
      : `destroy: STILL PRESENT: ${left.join(", ")}`,
  );
  return left;
};
