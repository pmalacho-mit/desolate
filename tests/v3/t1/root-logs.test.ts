// T1. The root VM's disk cannot be filled by its logs, nor left running proxies by its own
// bookkeeping: a domain's repeated refusals cost rootd's log a few lines, every log is held to
// a bound by what writes it (kept.sh log), and a workspace's proxy is started once and only
// while a record names it (root/proxy/manage.ts). (The same on a real root VM: T2 01-root,
// 05-egress, 07-secrets, 24-requests.)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const KEPT = path.join(ROOT, "release/root/kept.sh");
// Short: a proxy's socket is in it, and a socket's path is at most 104 bytes on macOS.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "rl-"));
// layout.ts and as-proxy.ts read these when they are first imported.
process.env.DESOLATE_ROOT_STATE = path.join(work, "s");
process.env.DESOLATE_ROOT_DOMAINS = path.join(work, "d");
process.env.DESOLATE_ROOT_PROXIES = path.join(work, "p");
process.env.DESOLATE_PROXY_CODE = path.join(work, "code");
const { taken, runsEnded } = await import("../../../release/root/rootd.ts");
const { asProxy, proxyUserOf } = await import("../../../release/root/proxy/as-proxy.ts");
const manage = await import("../../../release/root/proxy/manage.ts");

/** What rootd logs while `work` runs, and once its runs are ended. */
const logged = async (work: () => Promise<void> | void) => {
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((text: string) => lines.push(text) > 0) as typeof process.stderr.write;
  try {
    await work();
    runsEnded();
  } finally {
    process.stderr.write = write;
  }
  return { lines, bytes: lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0) };
};
const repliesOf = (domain: string) => {
  const dir = path.join(work, "d", domain, "inbox", "replies");
  fs.mkdirSync(dir, { recursive: true });
  return () => fs.readdirSync(dir).filter((name) => name.endsWith(".json")).length;
};
const until = async (done: () => boolean, what: string, ms = 10_000) => {
  for (const end = Date.now() + ms; !done(); await new Promise((r) => setTimeout(r, 25)))
    if (Date.now() > end) assert.fail(`waited ${ms} ms for ${what}`);
};

describe("T1 a domain's refusals in rootd's log", () => {
  it("2,000 junk requests through the real handler: the first is said, then their count", async () => {
    repliesOf("acme");
    const { lines, bytes } = await logged(() => {
      for (let i = 0; i < 2000; i++) taken("acme", [], `j${i}.json`, {});
    });
    assert.equal(lines.length, 2, lines.join(""));
    assert.match(lines[0]!, /acme +-> refused: not a request\n$/);
    assert.match(lines[1]!, /acme: and 1999 more like it\n$/);
    // Measured: 125 bytes; a line each, as before, was 2,000 lines and 130,000 bytes.
    assert.ok(bytes < 300, `${bytes} bytes`);
  });

  it("two kinds of junk in turn are not a line each: past four kinds a run is counted", async () => {
    const replies = repliesOf("beta");
    const { lines } = await logged(async () => {
      for (let i = 0; i < 1000; i++)
        taken("beta", [], `k${i}.json`, i % 2 ? { op: "spawn" } : { op: "offer" });
      await until(() => replies() === 1000, "beta's thousand answers");
    });
    assert.equal(lines.length, 5, lines.join(""));
    assert.match(lines.at(-1)!, /beta: and 996 more refused, of these kinds or others\n$/);
  });

  it("each domain's first refusal is said, whatever another floods (the control: a line each)", async () => {
    const { lines } = await logged(() => {
      for (let d = 0; d < 200; d++) {
        repliesOf(`c${d}`);
        taken(`c${d}`, [], "one.json", {});
      }
    });
    assert.equal(lines.length, 200);
  });
});

describe("T1 kept.sh log: every log on the root VM's disk is held to its bound", () => {
  const MOST = 16 * 1024 * 1024;
  /** `bytes` of 100-byte lines through `kept.sh log <file> cat`, and the log once its
   *  writer has ended (its last line is there). */
  const flood = async (bytes: number) => {
    const log = path.join(work, `flood-${bytes}.log`);
    const line = `${"x".repeat(90)} ${String(bytes).padStart(8, "0")}\n`;
    const last = `the last line of ${bytes}\n`;
    const input = Buffer.from(line.repeat(Math.floor(bytes / line.length)) + last);
    const run = spawnSync("bash", [KEPT, "log", log, "cat"], {
      input,
      stdio: ["pipe", "pipe", "pipe"],
    });
    assert.equal(run.status, 0, String(run.stderr));
    // The writer ends after cat does: its last line is the sign.
    await until(
      () => fs.existsSync(log) && fs.readFileSync(log, "utf8").endsWith(last),
      "the last line",
    );
    const size = (name: string) => (fs.existsSync(name) ? fs.statSync(name).size : 0);
    return {
      input,
      log,
      now: size(log),
      before: size(`${log}.1`),
      mode: fs.statSync(log).mode & 0o777,
    };
  };

  // The size is checked between two runs of one dd, each at most 64 reads of 64 KiB.
  const BOUND = MOST + 64 * 65536;
  it("50 MiB into it keeps at most twice 20 MiB: the newest, and the file before it", async () => {
    const { input, now, before, mode } = await flood(50 * 1024 * 1024);
    assert.ok(input.length > 2 * BOUND);
    assert.ok(now <= BOUND && before <= BOUND, `${now} and ${before}`);
    assert.ok(now > 0 && before >= MOST);
    // Read by root only, and by the group it was made in (start.sh's root logs: 0640).
    assert.equal(mode, 0o640);
  });

  it("under its bound, every byte is kept as it came (the control)", async () => {
    const { input, log, before } = await flood(1024 * 1024);
    assert.equal(before, 0);
    assert.ok(fs.readFileSync(log).equals(input));
  });

  /** What is in the log half a second after the service wrote its first line, and after its
   *  second, a second later: `writer` is the shell words its output goes through. */
  const asItComes = async (log: string, writer: string) => {
    const service = "echo one; sleep 1; echo two; sleep 1";
    const run = spawn("bash", ["-c", `{ ${service}; } ${writer}`, "_", log], { stdio: "ignore" });
    const at = (ms: number) =>
      new Promise<string>((resolve) =>
        setTimeout(() => resolve(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : ""), ms),
      );
    const seen = [await at(500), await at(1000)];
    await new Promise((resolve) => run.on("exit", resolve));
    return seen;
  };

  // GNU dd (the root VM's) copies each read as soon as it is read when bs= is given; BSD dd
  // (macOS's) gathers short reads into one block until its count of reads ends. So this runs
  // only where dd is GNU's, and says it was skipped elsewhere: T2 01-root runs the same
  // check on the root VM's own dd.
  const gnuDd = spawnSync("dd", ["--version"]).status === 0;
  it("each line is in the log as soon as the service wrote it, before its next", async (t) => {
    if (!gnuDd)
      return t.skip("this dd is not GNU's: BSD dd holds short reads (T2 01-root checks it)");
    const log = path.join(work, "as-it-comes.log");
    assert.deepEqual(await asItComes(log, `| bash ${KEPT} log "$1" cat`), ["one\n", "one\ntwo\n"]);
  });

  it("the control: through head -c (the writer before), a line waits for head to end", async () => {
    // BSD head (this Mac's) holds its output as GNU head (the root VM's) does, so this shows
    // the test would see a writer that holds a line; it cannot show GNU dd's own behaviour,
    // which T2 01-root does.
    const log = path.join(work, "held.log");
    assert.deepEqual(
      await asItComes(log, `| { head -c 16777216 | tee -a "$1" | wc -c >/dev/null; }`),
      ["", ""],
    );
  });
});

describe("T1 a workspace's proxy: one per record, and none without one", () => {
  // Stand-ins: `sudo` runs the launcher's verbs as this user (a proxy is node on the fake
  // proxy.ts, waited for, as sudo waits; stop is the launcher's pkill), `id` says acme's
  // proxies' user is this one and beta's another, and proxy.ts listens on its socket.
  const bin = path.join(work, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(work, "code/root/proxy"), { recursive: true });
  for (const domain of ["acme", "beta"])
    fs.mkdirSync(path.join(work, "p/out", domain), { recursive: true });
  fs.writeFileSync(
    path.join(bin, "sudo"),
    `#!/bin/bash
shift 3; verb=$2 domain=$3; shift 3
case $verb in
  proxy) node "$DESOLATE_PROXY_CODE/root/proxy/proxy.ts" "$DESOLATE_ROOT_PROXIES/out/$domain/$1.sock" "$domain" "$2" & wait $! ;;
  stop) [ "$1" = orphans ] || exec pkill -TERM -P "$1"
    # The launcher's own plan, as this user: the stand-in's user is the one running the test.
    exec node "$(dirname "$0")/orphans.ts" "$domain" ;;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(bin, "id"),
    `#!/bin/bash
case "$2" in ${proxyUserOf("acme")}) echo ${process.getuid!()} ;; ${proxyUserOf("beta")}) echo ${process.getuid!() + 1} ;; *) exit 1 ;; esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(work, "code/root/proxy/proxy.ts"),
    `const fs = process.getBuiltinModule("node:fs");
fs.rmSync(process.argv[2], { force: true });
process.getBuiltinModule("node:net").createServer((c) => c.end()).listen(process.argv[2]);
process.on("SIGTERM", () => process.exit(0));
`,
  );
  fs.writeFileSync(
    path.join(bin, "orphans.ts"),
    `import { spawnSync } from "node:child_process";
const { launch, proxyUserOf } = await import(${JSON.stringify(path.join(ROOT, "release/root/proxy/as-proxy.ts"))});
const plan = launch(["stop", process.argv[2], "orphans"], proxyUserOf(process.argv[2]));
const args = plan.args.map((word, i) => (plan.args[i - 1] === "-u" ? String(process.getuid()) : word));
process.exit(spawnSync(args[0], args.slice(1), { stdio: "inherit" }).status ?? 1);
`,
  );
  process.env.PATH = `${bin}:${process.env.PATH}`;
  /** The stand-in proxies running now, by their sockets' VM. */
  const running = () =>
    spawnSync("ps", ["-e", "-ww", "-o", "pid=,args="], { encoding: "utf8" })
      .stdout.split("\n")
      .filter((line) => line.includes(`${work}/code/root/proxy/proxy.ts`))
      .map((line) => ({
        pid: Number(line.trim().split(" ")[0]),
        vm: /\/([a-z0-9-]+)\.sock/.exec(line)![1]!,
      }));
  const ppidOf = (pid: number) =>
    Number(spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
  const vms = () =>
    running()
      .map((p) => p.vm)
      .sort();
  const records = () => fs.readdirSync(path.join(work, "s/proxy/running")).sort();
  after(() => running().forEach((p) => process.kill(p.pid, "SIGKILL")));

  it("two starts of one workspace's proxy at once: one proxy, one record, one socket", async () => {
    const [a, b] = await Promise.all([
      manage.start("dsl-t-1", "acme", "w1"),
      manage.start("dsl-t-1", "acme", "w1"),
    ]);
    assert.deepEqual(a, b);
    assert.deepEqual(vms(), ["dsl-t-1"]);
    assert.deepEqual(records(), ["dsl-t-1.json"]);
  });

  it("and from four processes at once (the CLI channel, and the root's one-shot callers)", async () => {
    const MANAGE = path.join(ROOT, "release/root/proxy/manage.ts");
    const said = await Promise.all(
      Array.from(
        { length: 4 },
        () =>
          new Promise<string>((resolve) => {
            const child = spawn(
              process.execPath,
              [
                "--disable-warning=ExperimentalWarning",
                "--input-type=module",
                "-e",
                `const m = await import(${JSON.stringify(MANAGE)}); console.log((await m.start("dsl-t-5", "acme", "w5")).socket);`,
              ],
              { stdio: ["ignore", "pipe", "inherit"] },
            );
            let out = "";
            child.stdout.on("data", (chunk) => (out += chunk));
            child.on("exit", () => resolve(out.trim()));
          }),
      ),
    );
    assert.equal(new Set(said).size, 1, said.join(" "));
    assert.deepEqual(vms(), ["dsl-t-1", "dsl-t-5"]);
    assert.deepEqual(records(), ["dsl-t-1.json", "dsl-t-5.json"]);
  });

  it("another workspace's start is a proxy of its own (the control: the count sees a second)", async () => {
    await manage.start("dsl-t-2", "acme", "w2");
    assert.deepEqual(vms(), ["dsl-t-1", "dsl-t-2", "dsl-t-5"]);
    assert.deepEqual(records(), ["dsl-t-1.json", "dsl-t-2.json", "dsl-t-5.json"]);
  });

  it("a start stops the domain's proxy no record names, leaves the recorded ones and another domain's, and drops a record whose proxy is gone", async () => {
    const stray = spawn("sudo", asProxy("acme", "proxy", ["dsl-t-9", "w9", "64"]), {
      detached: true,
      stdio: "ignore",
    });
    stray.unref();
    await until(() => vms().includes("dsl-t-9"), "the stray proxy");
    fs.writeFileSync(
      path.join(work, "s/proxy/running/dsl-t-8.json"),
      JSON.stringify({ pid: 999_999, socket: "x" }),
    );
    // beta's proxies' user is another: its start leaves acme's stray running.
    await manage.start("dsl-u-1", "beta", "w1");
    assert.ok(vms().includes("dsl-t-9"), "beta's start stopped acme's proxy");
    await manage.start("dsl-t-3", "acme", "w3");
    await until(() => !vms().includes("dsl-t-9"), "the stray to be stopped");
    assert.deepEqual(vms(), ["dsl-t-1", "dsl-t-2", "dsl-t-3", "dsl-t-5", "dsl-u-1"]);
    assert.deepEqual(records(), [
      "dsl-t-1.json",
      "dsl-t-2.json",
      "dsl-t-3.json",
      "dsl-t-5.json",
      "dsl-u-1.json",
    ]);
  });

  it("a proxy whose sudo has gone (parent 1) is stopped by the launcher; another domain's is not", async () => {
    // As the launcher starts one, word for word; then its parent ends, and it is the init's.
    const orphan = (domain: string, vm: string) =>
      spawnSync("bash", [
        "-c",
        'exec -a /usr/local/bin/node node --disable-warning=ExperimentalWarning "$1" "$2" "$3" w >/dev/null 2>&1 &',
        "_",
        path.join(work, "code/root/proxy/proxy.ts"),
        path.join(work, "p/out", domain, `${vm}.sock`),
        domain,
      ]);
    orphan("acme", "dsl-t-7");
    orphan("beta", "dsl-u-7");
    await until(() => vms().includes("dsl-t-7") && vms().includes("dsl-u-7"), "the orphans");
    assert.ok(running().every((p) => p.vm !== "dsl-t-7" || ppidOf(p.pid) === 1));
    await manage.start("dsl-t-4", "acme", "w4");
    await until(() => !vms().includes("dsl-t-7"), "acme's orphan to be stopped");
    // The recorded ones (the control), and beta's orphan, which is not acme's to stop.
    assert.deepEqual(vms(), [
      "dsl-t-1",
      "dsl-t-2",
      "dsl-t-3",
      "dsl-t-4",
      "dsl-t-5",
      "dsl-u-1",
      "dsl-u-7",
    ]);
  });
});
