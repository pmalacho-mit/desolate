// The end-to-end harness (move-to-vms.md section 13). Every test starts from `desolate
// bootstrap` on an empty home, never from a state set up by hand, so bootstrapping is itself
// tested every time. It drives desolate the way a person does, through the CLI, and records
// every command's output as a transcript and every step's wall-clock time.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");
const CLI = path.join(REPO_ROOT, "release", "cli.sh");
const FAKE_BACKEND = path.join(HERE, "fake-backend.ts");
const FORGE_SRC = path.join(REPO_ROOT, "tests", "v3", "forge");
const TRANSCRIPTS = path.join(REPO_ROOT, "tests", "v3", "transcripts");
/** Where a failed stack's logs outlive it, each file its last KEPT_BYTES: the newest KEPT_STACKS,
 *  more than a tier has suites, so a run in which every suite failed keeps them all. */
export const KEPT_LOGS = path.join(os.tmpdir(), "desolate-kept-logs");
export const [KEPT_STACKS, KEPT_BYTES] = [30, 1 << 20];
/** Those of `kept` to remove: all but the newest KEPT_STACKS (their names begin with the time). */
export const olderKept = (kept: string[]) => kept.sort().slice(0, -KEPT_STACKS);

// What this file's tests have done (a suite is a file, in a process of its own). Node 22.23
// tells an afterEach whether its test passed; a skipped test runs none. `moved`: a failed
// stack's paths and where teardown keeps them, so that an error naming one names the copy.
const failed: string[] = [];
export const moved = new Map<string, string>();
const toSay: string[] = [];
let [running, started] = [undefined as TestContext | undefined, 0];
beforeEach((t) => void ((running = t as TestContext), started++));
/** Whether a stack made now keeps its logs at teardown: a test of this file failed, or none
 *  started while it lived (its suite's `before` threw: its tests are cancelled, which runs no
 *  afterEach, and its `after` still runs). A suite all of whose tests are skipped would keep
 *  them too; none is written so. (The transcript's rule is `failed` alone.) */
export const keepsLogs =
  (at = started) =>
  () =>
    failed.length > 0 || started === at;
afterEach((context) => {
  const t = context as TestContext;
  if (t.passed) return;
  failed.push(t.name);
  const error = (t.error?.cause ?? t.error) as Error | null;
  for (const [from, to] of error ? moved : []) {
    error!.message = error!.message.replaceAll(from, to);
    error!.stack = error!.stack?.replaceAll(from, to);
  }
});
// (After the file's last test, where it is read: a line written at teardown comes first.)
after((t) => toSay.forEach((line) => t.diagnostic(line)));

/** What a failed stack's teardown keeps of its logs: each one's last KEPT_BYTES, read on the
 *  Mac (`macLogs`, under its home: the daemon's, and what refusals kept) or as root in one of
 *  the stack's VMs, and where in the kept folder (`as`). In a VM, named logs only:
 *  beside them are the keyring's keys and the proxies' CA. (A VM without one of them, as a
 *  workspace has no rootd.log and the git VM writes none, gives nothing for it.) */
/** Which desolate printed a transcript (doctor's first line, `desolate version`): its commit,
 *  that commit's time, whether release/ had changes then, and where it ran from all change
 *  with each commit and edit, and a line that changes on every run would be updated unread.
 *  What stays is that the line is printed, its words, and which of its two shapes it is:
 *  the commit known, or not and why (git's reason, which is the machine's). */
export const versionScrubbed = (text: string) =>
  text
    .replace(
      /^desolate [0-9a-f]{12} \([^)\n]*\)(?:, with local changes,|, its local changes not known,)? from .+$/gm,
      "desolate <id> (<time>)<changes> from <release>",
    )
    .replace(
      /^desolate, from .+: which commit is not known \(.*\)$/gm,
      "desolate, from <release>: which commit is not known (<why>)",
    );

export const logsToKeep = (home: string, instance: string, macLogs: string[], vms: string[]) =>
  [
    ...macLogs.map((as) => ({ vm: "", file: path.join(home, as), as })),
    ...vms
      .filter((vm) => vm.startsWith(`dsl-${instance}-`))
      .flatMap((vm) => VM_LOGS.map((file) => ({ vm, file, as: path.join(vm, file) }))),
  ].map((log) => ({ ...log, argv: ["tail", "-c", `${KEPT_BYTES}`, log.file] }));
const VM_LOGS = ["rootd", "stated", "rootctl", "proxy/proxy", "wsd", "dockerd"]
  .map((name) => `/var/lib/desolate/${name}.log`)
  .concat(["keyring", "pusher", "reviewer"].map((name) => `/var/lib/desolate-root/${name}.log`));

// What a command typed by hand needs to reach a kept stack: its DESOLATE_* variables; on T2
// NODE_OPTIONS, which loads the fake backend (a fake stack refuses a CLI without it,
// host/stack.ts), and in a workspace DOCKER_HOST (run.sh's, where the fake VMs are);
// GIT_CONFIG_GLOBAL, the identity its commits were made as; LIMA_HOME, for limactl.
const KEPT_VARIABLES = /^(DESOLATE_\w+|NODE_OPTIONS|DOCKER_HOST|GIT_CONFIG_GLOBAL|LIMA_HOME)$/;
/** Compare `text` with the reviewed transcript `file` (UPDATE_TRANSCRIPTS=1 rewrites it). Not
 *  after a failed test of this file: its steps stopped short, and the difference would be a
 *  second failure naming the first. The file is red either way. */
export const compareTranscript = (file: string, text: string) => {
  if (failed.length > 0) return running!.skip("not compared: a test above failed");
  if (process.env.UPDATE_TRANSCRIPTS === "1" || !fs.existsSync(file))
    return fs.writeFileSync(file, text);
  if (fs.readFileSync(file, "utf8") !== text) {
    fs.writeFileSync(`${file}.actual`, text);
    throw new Error(
      `the transcript of '${path.basename(file, ".txt")}' changed. A changed message is a reviewed change: diff ${file} ${file}.actual, and if it is right, run with UPDATE_TRANSCRIPTS=1.`,
    );
  }
};

export type Result = { code: number; stdout: string; stderr: string; ms: number };
export type Stack = {
  tier: "T2" | "T4";
  backend: "fake" | "vz" | "qemu";
  instance: string;
  home: string;
  work: string;
  env: NodeJS.ProcessEnv;
  /** Run the CLI; the command, its output and exit code go into the transcript. */
  desolate: (...args: string[]) => Result;
  /** The same, its output's lines recorded sorted: for output whose order is not the
   *  command's own (a log two processes write at once). */
  unordered: (...args: string[]) => Result;
  /** Run the CLI as a person at a terminal would: on a pseudo-terminal, typing `answer` when
   *  the output shows `wait`. Recorded in the transcript. */
  person: (wait: string, answer: string, ...args: string[]) => Result;
  /** Run the CLI without recording (polling, set-up noise). */
  quiet: (...args: string[]) => Result;
  /** Run a command in the root VM as its unprivileged user (or as root). */
  inRoot: (argv: string[], options?: { root?: boolean; input?: string }) => Result;
  inVm: (vm: string, argv: string[], options?: { root?: boolean; input?: string }) => Result;
  forge: (...args: string[]) => string;
  /** Make a repository on the forge from a local seed directory the callback fills. */
  seed: (repo: string, fill: (dir: string) => void) => void;
  step: (name: string) => void;
  timings: { step: string; ms: number }[];
  /** Compare the transcript with the reviewed one (UPDATE_TRANSCRIPTS=1 rewrites it). */
  checkTranscript: (name: string) => void;
  destroy: () => void;
};

/** The most one command of a test may take. None takes near it; one that hung once (a CLI
 *  call behind a push a failed test left waiting) took 14 minutes of a run before the test
 *  went on, and said nothing of where. */
const COMMAND_MOST_MS = 10 * 60_000;
const sh = (
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {},
): Result => {
  const started = Date.now();
  const result = spawnSync(command, args, {
    env: options.env ?? process.env,
    input: options.input,
    cwd: options.cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: COMMAND_MOST_MS,
    killSignal: "SIGKILL",
  });
  const hung = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr:
      (result.stderr ?? "") +
      (hung
        ? `\n[the test stopped it: still running after ${COMMAND_MOST_MS / 60_000} min: ${path.basename(command)} ${args.slice(0, 4).join(" ")}]`
        : ""),
    ms: Date.now() - started,
  };
};

export const git = (dir: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      "user.name=seed",
      "-c",
      "user.email=seed@example.invalid",
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    { encoding: "utf8" },
  );

/** What was said of a domain's outbox from now on, by whichever fetch took what it held: a
 *  `git fetch` of the test's (`output`), or one of the root's own, each of which says what
 *  the domain's fetch said in its service's log (root/offers.ts fetchDomain): rootd's import
 *  as a domain writes, the state service's count of a workspace's commits, an offer. The
 *  first to look takes it, so a test cannot know which: this waits, up to 20 s, for
 *  `expected` in any. A command that failed says how, so an empty answer is never silent. */
export const outboxSaid = (stack: Stack) => {
  const logs = ["rootd", "stated", "rootctl"].map((name) => `/var/lib/desolate/${name}.log`);
  // (A log not made yet has no lines: all of it is new.)
  const from = logs.map((log) => {
    const counted = stack.inRoot(["bash", "-c", `wc -l < ${log}`]);
    return counted.code === 0 ? Number(counted.stdout.trim()) + 1 : 1;
  });
  const tails = logs.map((log, i) => `tail -n +${from[i]} ${log} 2>/dev/null`).join("; ");
  const told = (r: Result) => r.stdout + (r.code ? `\n[exit ${r.code}] ${r.stderr}` : r.stderr);
  return (output: Result, expected: RegExp) => {
    let said = told(output);
    for (const end = Date.now() + 20_000; !expected.test(said) && Date.now() < end;) {
      const tail = stack.inRoot(["bash", "-c", `sleep 0.25; ${tails}; true`]);
      said =
        told(output) + (tail.code ? `\n[the root's logs could not be read] ` : "") + told(tail);
    }
    return said;
  };
};

/** T2: the fake backend. T4: the product backend, vz on a Mac and qemu on Linux. */
export const backendOfTier = (): "fake" | "vz" | "qemu" =>
  process.env.DESOLATE_TIER !== "T4" ? "fake" : process.platform === "darwin" ? "vz" : "qemu";

export const newStack = (label: string): Stack => {
  const backend = backendOfTier();
  const instance = `t${Math.random().toString(36).slice(2, 8)}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `desolate-${label}-`));
  fs.chmodSync(work, 0o755);
  const home = path.join(work, "home");
  const forgeState = path.join(work, "forge-state");
  const seeds = path.join(work, "seeds");
  for (const dir of [forgeState, seeds]) fs.mkdirSync(dir, { recursive: true });
  const forgeName = `dsl-forge-${instance}`;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const kept = path.join(KEPT_LOGS, `${stamp}-${label}-${instance}`);
  const keeping = keepsLogs();
  if (process.env.DESOLATE_KEEP !== "1")
    moved.set(path.join(home, "logs"), path.join(kept, "logs"));

  // The forge: a container of the base image, on the default bridge, where the root reaches it.
  // On a Mac (T4) the container's bridge is inside Docker's own VM, which a vz VM cannot
  // reach: the forge publishes its two ports on the Mac's loopback instead, and is named
  // by the address a Lima VM reaches the Mac's loopback at. On Linux too, so that the root
  // VM meets the forge where it does on a Mac, behind the same wall (root/wall.sh).
  const published = backend !== "fake";
  const freePort = () =>
    Number(
      execFileSync(
        process.execPath,
        [
          "-e",
          "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})",
        ],
        { encoding: "utf8" },
      ).trim(),
    );
  const [sshPort, lfsPort] = published ? [freePort(), freePort()] : [22, 8080];
  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--name",
      forgeName,
      "--label",
      `desolate.forge=${instance}`,
      // (Its stand-in for the internet answers on 80 and 443, the only ports a workspace may
      // leave by, so those are published as they are.)
      ...(published
        ? [
            "-p",
            `127.0.0.1:${sshPort}:${sshPort}`,
            "-p",
            `127.0.0.1:${lfsPort}:${lfsPort}`,
            "-p",
            "127.0.0.1:80:80",
            "-p",
            "127.0.0.1:443:443",
          ]
        : []),
      "-v",
      `${FORGE_SRC}:/forge:ro`,
      "-v",
      `${forgeState}:/forge-state`,
      "-v",
      `${seeds}:/seeds:ro`,
      process.env.DESOLATE_FAKE_IMAGE ?? "desolate/base:latest",
      "sleep",
      "infinity",
    ],
    { stdio: "ignore" },
  );
  const ip = published
    ? "192.168.5.2"
    : execFileSync(
        "docker",
        ["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", forgeName],
        { encoding: "utf8" },
      ).trim();
  execFileSync("docker", [
    "exec",
    "-d",
    forgeName,
    "bash",
    "/forge/serve.sh",
    "/forge-state",
    ip,
    String(sshPort),
    String(lfsPort),
  ]);
  for (let waited = 0; !fs.existsSync(path.join(forgeState, "sshd.pid")); waited += 100) {
    if (waited > 20_000) throw new Error("the stand-in forge did not start");
    spawnSync("sleep", ["0.1"]);
  }
  const admin = path.join(work, "forge-admin");
  const gitIdentity = (dir: string) => {
    const file = path.join(dir, "gitconfig");
    fs.writeFileSync(file, "[user]\n\tname = A Person\n\temail = person@example.invalid\n");
    return file;
  };
  fs.writeFileSync(
    admin,
    `#!/bin/sh\nexec docker exec -e FORGE_STATE=/forge-state ${forgeName} node --disable-warning=ExperimentalWarning /forge/admin.ts "$@"\n`,
    { mode: 0o755 },
  );

  // A free port, asked of the system (it hands out one nobody holds), unless the test run is
  // given one (DESOLATE_TEST_EDITOR_PORT). Not DESOLATE_EDITOR_PORT: that is the person's own
  // stack's, set in their shell when two stacks share a Mac, and a test stack on it collided
  // with the stack it was set for (2026-11-17).
  const editorPort =
    process.env.DESOLATE_TEST_EDITOR_PORT ??
    execFileSync(
      process.execPath,
      [
        "-e",
        "const s = require('net').createServer().listen(0, '127.0.0.1', () => { process.stdout.write(String(s.address().port)); s.close(); })",
      ],
      { encoding: "utf8" },
    ).trim();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DESOLATE_HOME: home,
    DESOLATE_INSTANCE: instance,
    // The fake backend is not in release/: each command loads it (lib/fake-backend.ts).
    ...(backend === "fake" ? { NODE_OPTIONS: `--import=${pathToFileURL(FAKE_BACKEND).href}` } : {}),
    DESOLATE_TEST_RUN: "1",
    // Beside a real stack, and beside other test stacks: the editors on a port of this
    // stack's own (doctor fails a daemon that could not take its port).
    DESOLATE_EDITOR_PORT: editorPort,
    DESOLATE_FORGE_ADMIN: admin,
    DESOLATE_FORGE_SPEC: `stand-in:ssh://git@${ip}:${sshPort}`,
    // On vz the forge, and the upstream the egress tests use, are on the Mac's loopback,
    // which the root is walled off from but for what the host names (root/wall.sh).
    ...(published ? { DESOLATE_TEST_GATEWAY_PORTS: [lfsPort, 80, 443].join(",") } : {}),
    DESOLATE_FORGE_KNOWN_HOSTS: path.join(forgeState, "known_hosts"),
    LIMA_HOME: path.join(home, "lima"),
    NO_COLOR: "1",
    // The person's git identity, as `up` reads it from the Mac: the same on every machine
    // that runs the tests, so what `up` says about it does not depend on whose Mac it is.
    GIT_CONFIG_GLOBAL: gitIdentity(work),
    // What doctor notes of this Mac's ports depends on the Mac: not in the transcripts.
    DESOLATE_DOCTOR_PORTS: "none",
  };
  const transcript: string[] = [];
  const timings: { step: string; ms: number }[] = [];
  let stepName = "";
  let stepStarted = Date.now();
  const scrub = (text: string) =>
    versionScrubbed(text)
      .split(home)
      .join("<home>")
      .split(work)
      .join("<work>")
      .split(REPO_ROOT)
      .join("<repo>")
      .split(instance)
      .join("<instance>")
      .split(`${ip}:${sshPort}`)
      .join(`${ip}:22`)
      .split(ip)
      .join("<forge>")
      // A line drawn in place and drawn over (a carriage return, erase to the end, new text:
      // the reviewer's progress in a terminal) is not a message that stays: a person sees
      // what the line held last, and how many were drawn is the machine's pace.
      .replace(/(?:\r\x1b\[K[^\r\n]*)+(?=\r\x1b\[K)/g, "")
      .replace(/\r\x1b\[K/g, "")
      // With no terminal, the reviewer's progress is a line each time it says something: how
      // many, and their counts, are the machine's pace too. That it was shown is the message.
      .replace(
        /(?:^desolate's reviewer: [^\n]*\n)+/gm,
        "desolate's reviewer: <what it is doing, as it goes>\n",
      )
      .replace(/ssh-ed25519 [A-Za-z0-9+/=]+/g, "ssh-ed25519 <key>")
      .replace(/tkn=[0-9a-f]{48}/g, "tkn=<token>")
      .replace(/docker daemon: docker \d+\.\d+\.\d+/g, "docker daemon: docker <version>")
      // (The image's fingerprint changes with any edit to what provisions it, a comment too:
      // the transcript is of the message, not of the image.)
      .replace(/(desolate's image \()[0-9a-f]{16}(\))/g, "$1<image>$2")
      .replace(/\b[0-9a-f]{40}\b/g, "<commit>")
      .replace(/\b[0-9a-f]{64}\b/g, "<oid>")
      .replace(/sha256:[0-9a-f]{12}|\b[0-9a-f]{12}\b/g, "<id>")
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
      // (With an offset, as git's iso-strict dates are: a squash's, in the terminal.)
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d/g, "<time>")
      .replace(/\b\d+(\.\d+)? ?(ms|s)\b/g, "<duration>")
      .replace(/dsl-<instance>-[0-9a-f]{10}/g, "dsl-<instance>-<vm>")
      .replace(/-[0-9a-f]{6}\.localhost/g, "-<hex>.localhost")
      // Each stack's port is its own; the transcripts say the one they were reviewed with.
      .replace(new RegExp(`(\\.localhost|127\\.0\\.0\\.1):${editorPort}\\b`, "g"), "$1:31591")
      // A workspace's default size comes from the machine running the tests.
      .replace(/\(this Mac: \d+ cores, \d+ GB\)/g, "(this Mac: <cores> cores, <memory> GB)")
      .replace(/\d+ CPUs?, \d+ (GiB|MiB) memory, \d+ GiB disk/g, "<size>")
      // The same, as `desolate list` says it.
      .replace(/\(\d+ CPUs?, \d+ (GiB|MiB)\)/g, "(<size>)")
      // How many of the Mac's file slots its VMs hold, and which holds the most, is the Mac's.
      .replace(/^(  ok   the Mac's file slots: .*)$/gm, (line) =>
        line.replace(/\d+/g, "<n>").replace(/the most, [^:]+:/, "the most, <vm>:"),
      );
  // Root in the root VM is reached as the host reaches it (host/vm/lima.ts): ssh as root
  // with Lima's key. Its login user has no sudo there.
  const quote = (arg: string) => `'${arg.replace(/'/g, "'\\''")}'`;
  const rootSsh = (vm: string, argv: string[], input: string) =>
    sh(
      "ssh",
      [
        "-F",
        path.join(home, "lima", vm, "ssh.config"),
        "-o",
        "ControlPath=none",
        "-l",
        "root",
        `lima-${vm}`,
        "--",
        `cd / && exec ${argv.map(quote).join(" ")}`,
      ],
      { env, input },
    );
  const vmExec = (vm: string, argv: string[], options: { root?: boolean; input?: string } = {}) =>
    backend === "fake"
      ? sh(
          "docker",
          [
            "exec",
            "-i",
            "-u",
            options.root ? "0:0" : "desolate",
            "-e",
            `HOME=${options.root ? "/root" : "/home/desolate"}`,
            vm,
            ...argv,
          ],
          { input: options.input ?? "" },
        )
      : options.root && vm === `dsl-${instance}-root`
        ? rootSsh(vm, argv, options.input ?? "")
        : sh(
            process.env.DESOLATE_LIMACTL ?? "limactl",
            [
              "--tty=false",
              "shell",
              "--workdir",
              "/",
              vm,
              ...(options.root ? ["sudo"] : []),
              ...argv,
            ],
            { env, input: options.input ?? "" },
          );

  const stack: Stack = {
    tier: backend === "fake" ? "T2" : "T4",
    backend,
    instance,
    home,
    work,
    env,
    timings,
    desolate: (...args) => {
      const result = sh(CLI, args, { env });
      transcript.push(
        scrub(`$ desolate ${args.join(" ")}`),
        ...scrub(result.stdout + result.stderr)
          .trimEnd()
          .split("\n")
          .filter((line) => line.length > 0),
        `[exit ${result.code}]`,
        "",
      );
      return result;
    },
    unordered: (...args) => {
      const result = sh(CLI, args, { env });
      transcript.push(
        scrub(`$ desolate ${args.join(" ")}    # its lines sorted: two processes write them`),
        ...scrub(result.stdout + result.stderr)
          .trimEnd()
          .split("\n")
          .filter((line) => line.length > 0)
          .sort(),
        `[exit ${result.code}]`,
        "",
      );
      return result;
    },
    person: (wait, answer, ...args) => {
      const result = sh(
        "python3",
        [path.join(HERE, "person.py"), wait, answer, "--", CLI, ...args],
        { env },
      );
      transcript.push(
        scrub(`$ desolate ${args.join(" ")}    # at a terminal; the person types: ${answer}`),
        ...scrub(result.stdout + result.stderr)
          .trimEnd()
          .split("\n")
          .filter((line) => line.length > 0),
        `[exit ${result.code}]`,
        "",
      );
      return result;
    },
    quiet: (...args) => sh(CLI, args, { env }),
    inRoot: (argv, options) => vmExec(`dsl-${instance}-root`, argv, options),
    inVm: vmExec,
    forge: (...args) => execFileSync(admin, args, { encoding: "utf8" }),
    seed: (repo, fill) => {
      const dir = path.join(seeds, repo.replace("/", "--"));
      fs.mkdirSync(dir, { recursive: true });
      git(dir, "init", "--quiet", "-b", "main");
      fill(dir);
      execFileSync(admin, ["create-repo", repo, `/seeds/${path.basename(dir)}`], {
        stdio: "ignore",
      });
    },
    step: (name) => {
      if (stepName) timings.push({ step: stepName, ms: Date.now() - stepStarted });
      stepName = name;
      stepStarted = Date.now();
      transcript.push(`## ${name}`, "");
    },
    // A Linux host's T4 says what Linux's doctor and start say: a transcript of its own.
    checkTranscript: (name) =>
      compareTranscript(
        path.join(TRANSCRIPTS, `${name}${backend === "qemu" ? ".linux" : ""}.txt`),
        `${transcript.join("\n").trimEnd()}\n`,
      ),
    destroy: () => {
      if (stepName) timings.push({ step: stepName, ms: Date.now() - stepStarted });
      if (process.env.DESOLATE_KEEP === "1") {
        // For debugging a failure by hand: leave the stack up and say how to reach it.
        const vars = Object.entries(env).filter(([key]) => KEPT_VARIABLES.test(key));
        const end = `# afterwards: release/cli.sh destroy --all; docker rm -f -v ${forgeName}\n`;
        const lines = vars.map(([key, value]) => `export ${key}=${quote(value ?? "")}\n`);
        return fs.writeFileSync("/tmp/desolate-kept.env", lines.join("") + end);
      }
      if (keeping()) {
        const vms =
          backend === "fake"
            ? sh("docker", ["ps", "--format", "{{.Names}}"])
            : sh(process.env.DESOLATE_LIMACTL ?? "limactl", ["list", "-q"], { env });
        const logs = path.join(home, "logs");
        const mac = (fs.existsSync(logs) ? fs.readdirSync(logs, { recursive: true }) : []).map(
          (name) => path.join("logs", `${name}`),
        );
        fs.mkdirSync(kept, { recursive: true });
        for (const { vm, argv, as } of logsToKeep(home, instance, mac, vms.stdout.split("\n"))) {
          const read = vm ? vmExec(vm, argv, { root: true }) : sh(argv[0]!, argv.slice(1));
          if (read.code !== 0) continue;
          fs.mkdirSync(path.dirname(path.join(kept, as)), { recursive: true });
          fs.writeFileSync(path.join(kept, as), read.stdout);
        }
        for (const old of olderKept(fs.readdirSync(KEPT_LOGS)))
          fs.rmSync(path.join(KEPT_LOGS, old), { recursive: true, force: true });
        toSay.push(
          `logs of the failed stack: ${kept} (each log's last ${KEPT_BYTES >> 20} MiB; the newest ${KEPT_STACKS} stacks' are kept in ${KEPT_LOGS})`,
        );
      }
      sh(CLI, ["destroy", "--all"], { env });
      spawnSync("docker", ["rm", "-f", "-v", forgeName], { stdio: "ignore" });
      // Files the forge's root wrote are not ours to delete directly.
      spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${work}:/w`,
          process.env.DESOLATE_FAKE_IMAGE ?? "desolate/base:latest",
          "bash",
          "-c",
          "rm -rf /w/* /w/.[!.]* 2>/dev/null; true",
        ],
        { stdio: "ignore" },
      );
      fs.rmSync(work, { recursive: true, force: true });
      const report = process.env.DESOLATE_TIMINGS;
      if (report)
        fs.appendFileSync(report, timings.map((t) => `${label}\t${t.step}\t${t.ms}\n`).join(""));
    },
  };
  return stack;
};

/** Let a domain's workspaces reach the stand-in forge's private address, which no command
 *  does: added, as root, to the rules its proxies read (root/proxy/proxy.ts `internal`). */
export const forgeReachable = (stack: Stack, domain: string) => {
  const file = `/var/lib/desolate-proxies/domains/${domain}/policy.json`;
  const now = stack.inRoot(["cat", file], { root: true });
  const forge = stack.env.DESOLATE_FORGE_SPEC!.replace(/^.*@/, "").replace(/:\d+$/, "");
  const rules = JSON.stringify({ ...JSON.parse(now.code ? "{}" : now.stdout), internal: [forge] });
  // Owned as its directory is (root/proxy-user.sh): the root's user still rewrites it.
  const put =
    'umask 027; cat > "$1.new" && chown --reference="${1%/*}" "$1.new" && mv "$1.new" "$1"';
  const wrote = stack.inRoot(["bash", "-c", put, "-", file], { root: true, input: rules });
  if (wrote.code) throw new Error(`the forge's address could not be allowed: ${wrote.stderr}`);
};

/** bootstrap with the stand-in forge: the first command of every end-to-end test. */
export const bootstrap = (stack: Stack) =>
  stack.desolate(
    "bootstrap",
    "--forge",
    stack.env.DESOLATE_FORGE_SPEC!,
    "--forge-known-hosts",
    stack.env.DESOLATE_FORGE_KNOWN_HOSTS!,
  );
