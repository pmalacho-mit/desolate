// Harness for in-source tests of a domain's offers (root/offers.ts): several processes of the
// root changing them at once, as rootd, the state service, the CLI channel and a push do.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { formatApproval } from "../shared/approval.ts";
import { onTestFinished } from "./vitest.ts";
import { fileURLToPath } from "node:url";

const OFFERS_TS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "root",
  "offers.ts",
);
const NODE = ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e"];

/** `takers` times `each` offers of the domain `acme`, then `takers` processes at once each
 *  withdrawing `each` of them: through offers.ts (`locked`), or, the control, by reading
 *  offers.json and writing it back with no lock, as every writer did before. They start
 *  together (each waits for a file). Answers how many offers are left: none, when no change was lost. */
export const withdrawnAtOnce = async (takers: number, each: number, locked: boolean) => {
  const file = path.join(process.env.DESOLATE_ROOT_DOMAINS!, "acme", "offers.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const all = Array.from({ length: takers * each }, (_, n) => ({
    domain: "acme",
    repo: "acme/app",
    branch: `b${Math.floor(n / each)}-${n % each}`,
    commit: "0".repeat(40),
    workspace: "",
    lfs: 0,
    at: "",
  }));
  fs.writeFileSync(file, JSON.stringify(all));
  const go = `${file}.go`;
  fs.rmSync(go, { force: true });
  const code = `
    import * as fs from "node:fs";
    import { withdraw } from ${JSON.stringify(OFFERS_TS)};
    const [taker, each, locked, file, go] = JSON.parse(process.argv[1]);
    process.stdout.write("ready\\n");
    while (!fs.existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 5));
    for (let i = 0; i < each; i++) {
      const branch = "b" + taker + "-" + i;
      if (locked) await withdraw("acme", "acme/app", branch);
      else {
        const kept = JSON.parse(fs.readFileSync(file, "utf8")).filter((o) => o.branch !== branch);
        fs.writeFileSync(file + ".tmp" + taker, JSON.stringify(kept));
        fs.renameSync(file + ".tmp" + taker, file);
      }
    }`;
  const started = Array.from({ length: takers }, (_, taker) => {
    const child = spawn(
      process.execPath,
      [...NODE, code, JSON.stringify([taker, each, locked, file, go])],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    // (A test that timed out left them writing into the next test's root.)
    onTestFinished(() => void child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    return {
      ready: new Promise<void>((resolve) => child.stdout.once("data", () => resolve())),
      ended: new Promise<void>((resolve, reject) =>
        child.on("close", (status) =>
          status === 0 ? resolve() : reject(new Error(`a taker failed (${status}): ${stderr}`)),
        ),
      ),
    };
  });
  await Promise.race([
    Promise.all(started.map((taker) => taker.ready)),
    ...started.map((taker) => taker.ended),
  ]);
  fs.writeFileSync(go, "");
  await Promise.all(started.map((taker) => taker.ended));
  return (JSON.parse(fs.readFileSync(file, "utf8")) as unknown[]).length;
};

/** A domain's offers, of acme/app: each a branch at a commit, from its workspace w1, and the
 *  base it names, if it names one. */
export const offered = (
  domain: string,
  offers: [branch: string, commit: string, base?: string][],
) => {
  const file = path.join(process.env.DESOLATE_ROOT_DOMAINS!, domain, "offers.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = "2026-11-16T12:00:00.000Z";
  const repo = "acme/app";
  fs.writeFileSync(
    file,
    JSON.stringify(
      offers.map(([branch, commit, base]) => ({
        domain,
        repo,
        branch,
        commit,
        workspace: "w1",
        lfs: 0,
        at,
        ...(base ? { base } : {}),
      })),
    ),
  );
};

/** The root clone of acme/app (where `Mock<"./layout.ts", typeof mirrorsAndClonesHere>` puts
 *  it), holding three commits made the same way each time, so their ids are always these:
 *  a (2c83d89d0b5e), b on a (e9a7226230fa), s on a beside b (5e5c3a3bfbb8), c on b (c6a024330e80). */
export const aCloneOfAcmeApp = () => {
  const dir = path.join(process.env.DESOLATE_HOME!, "root-vm", "clones", "acme", "app");
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-11-16T12:00:00Z",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_COMMITTER_DATE: "2026-11-16T12:00:00Z",
  };
  const sh = (args: string[], input = "") =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env, input }).trim();
  sh(["init", "-q", "--object-format=sha1", "-b", "main"]);
  const tree = sh(["mktree"]);
  const a = sh(["commit-tree", tree, "-m", "a"]);
  const b = sh(["commit-tree", tree, "-p", a, "-m", "b"]);
  const s = sh(["commit-tree", tree, "-p", a, "-m", "s"]);
  const c = sh(["commit-tree", tree, "-p", b, "-m", "c"]);
  // And its mirror, empty: what the remote's branches were, as the root last fetched them.
  const mirror = path.join(process.env.DESOLATE_HOME!, "root-vm", "mirrors", "acme", "app.git");
  fs.mkdirSync(mirror, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", mirror], { env });
  return { a, b, s, c };
};

/** That clone's remotes, each as git lists it (`remote.<name>.url <url>`), sorted. */
export const remotesOfAcmeApp = () => {
  const dir = path.join(process.env.DESOLATE_HOME!, "root-vm", "clones", "acme", "app");
  const listed = spawnSync("git", ["-C", dir, "config", "--get-regexp", "^remote\\..*\\.url$"], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  return listed.stdout.split("\n").filter(Boolean).sort();
};

/** git replace, in that clone: b's parent is s, for anything that reads replacements. */
export const bGraftedOnS = () => {
  const dir = path.join(process.env.DESOLATE_HOME!, "root-vm", "clones", "acme", "app");
  execFileSync(
    "git",
    [
      "-C",
      dir,
      "replace",
      "--graft",
      "e9a7226230fa87012e3b560af804587d2acddd4b",
      "5e5c3a3bfbb8d98659033947215f87d96f5f0ea4",
    ],
    { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
  );
};

/** keyring-client.ts whose keyring approves each push the moment it is asked for, as asked:
 *  the commit, an approval id and a pack, said on the held connection.
 *  @standsIn release/root/keyring-client.ts hold
 *  @realIn T2 04-offers and 09-ui, a push approved on the host */
export const keyringApproves = async (
  importOriginal: () => Promise<typeof import("../root/keyring-client.ts")>,
) => {
  const real = await importOriginal();
  const hold: typeof real.hold = async (_socket, request, told = () => {}) => {
    fs.mkdirSync(path.join(process.env.DESOLATE_ROOT_STATE!, "approvals"), { recursive: true });
    const message = formatApproval({
      repo: String(request.repo),
      branch: String(request.ref),
      commit: String(request.commit),
      onto: typeof request.onto === "string" ? request.onto : null,
      nonce: "0".repeat(32),
    });
    told({ approved: { id: "approval-1", commit: request.commit, pack: "e".repeat(64) } });
    return {
      answer: { ok: true, message },
      told,
      ended: new Promise(() => {}),
      release: async () => {},
    };
  };
  return { ...real, hold };
};

/** review-client.ts whose reviewer takes every push it is sent.
 *  @standsIn release/root/review-client.ts submitForReview
 *  @realIn T2 04-offers */
export const reviewerTakes = async (
  importOriginal: () => Promise<typeof import("../root/review-client.ts")>,
) => ({ ...(await importOriginal()), submitForReview: async () => null });

/** send.ts whose pusher says the forge took every push.
 *  @standsIn release/root/send.ts send
 *  @realIn T2 04-offers */
export const forgeTakes = async (
  importOriginal: () => Promise<typeof import("../root/send.ts")>,
) => ({ ...(await importOriginal()), send: async () => null });

/** Waits, up to 20 s, for the dashboard to say a push it started was pushed (its action's line
 *  "pushed ...", in the root's log of it: the last thing it does), and answers that line. */
export const dashboardPushDone = async () => {
  const logs = path.join(process.env.DESOLATE_ROOT_STATE!, "actions");
  for (const until = Date.now() + 20_000; Date.now() < until;) {
    for (const name of fs.existsSync(logs) ? fs.readdirSync(logs) : []) {
      const line = /^pushed .*$/m.exec(fs.readFileSync(path.join(logs, name), "utf8"));
      if (line) return line[0];
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return "no word";
};

/** outbox.ts with the domain `dev` holding acme/app's fix at b (aCloneOfAcmeApp), as its
 *  workspaces wrote it out.
 *  @standsIn release/root/outbox.ts branchesOf
 *  @realIn T2 04-offers */
export const devHasFixAtB = async (
  importOriginal: () => Promise<typeof import("../root/outbox.ts")>,
) => {
  const real = await importOriginal();
  const branchesOf: typeof real.branchesOf = (slug, repos) =>
    slug === "dev" && repos.includes("acme/app")
      ? [{ repo: "acme/app", branch: "fix", commit: "e9a7226230fa87012e3b560af804587d2acddd4b" }]
      : [];
  return { ...real, branchesOf };
};
