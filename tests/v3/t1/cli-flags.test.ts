// T1. Every verb refuses a flag it does not know, as a usage error (exit 64), before it does
// anything: a misspelt flag (`--dryrun`, `--chekout`) is never quietly ignored or passed on.
// And the verbs and flags the help names (the CLI refuses a verb it does not name) are the ones
// completion offers. `--help` (or `-h`) on any verb prints its help and runs nothing: once,
// `desolate destroy --help` destroyed the stack. And `--version` names this checkout's commit.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const RELEASE = path.resolve(import.meta.dirname, "../../../release");
// The tests' stand-in for VMs, loaded as every test run loads it: no real VM is touched.
const FAKE = `--import=${pathToFileURL(path.resolve(import.meta.dirname, "../lib/fake-backend.ts")).href}`;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-flags-"));
after(() => fs.rmSync(home, { recursive: true, force: true }));
// A stack bootstrapped once (its config), and no VM: a verb that went past its flags would fail
// some other way (or take its time). Never bootstrapped, each would refuse before its flags.
fs.mkdirSync(path.join(home, "state"));
fs.writeFileSync(path.join(home, "state", "config.json"), "{}");
// A few at once: one at a time, they were 19 s of this file's 20.
const env = { PATH: process.env.PATH, HOME: home, DESOLATE_HOME: home, NODE_OPTIONS: FAKE };
const run = (...args: string[]) =>
  new Promise<{ status: unknown; stdout: string; stderr: string }>((resolve) =>
    execFile(
      path.join(RELEASE, "cli.sh"),
      args,
      { timeout: 20_000, env: { ...env, DESOLATE_INSTANCE: "flagtest" } },
      (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
    ),
  );

const completion = fs.readFileSync(path.join(RELEASE, "completion.bash"), "utf8");
const completionVerbs = () => /words="(bootstrap [^"]+)"/.exec(completion)![1]!.split(" ");
/** A word that is a flag: `--name`, not the `--` of `owner--repo` or of `-- <command>`. */
const flagsIn = (text: string) => new Set(text.match(/(?<![\w-])--[a-z][\w-]*/g) ?? []);
/** Each verb's flags, as the help names them on its lines (cli.ts's helpFor, read the same way). */
const helpFlags = (help: string) => {
  const flags = new Map<string, Set<string>>();
  let verbs: string[] = [];
  for (const line of help.split("\n")) {
    const named = /^  desolate ((?:[\w-]+ \| )*[\w-]+)/.exec(line);
    if (named) verbs = named[1]!.split(" | ");
    else if (!/^ {4,}\S/.test(line)) verbs = [];
    for (const verb of verbs)
      flags.set(verb, new Set([...(flags.get(verb) ?? []), ...flagsIn(line)]));
  }
  return flags;
};
/** Each verb's flags, as completion offers them: the flags in its arm of the case on the verb. */
const completionFlags = (verb: string) => {
  const cases = completion.slice(0, completion.search(/\n {8}esac\n/));
  const arm = cases
    .split(/\n(?= {12}[\w|-]+\)\s)/)
    .find((a) => /^ {12}([\w|-]+)\)/.exec(a)?.[1]!.split("|").includes(verb));
  return arm ? flagsIn(arm) : new Set<string>();
};

describe("T1 the CLI's flags", { concurrency: 4 }, () => {
  // (Verbs whose subcommand comes first are given one.)
  const lines: Record<string, string[]> = {
    domain: ["domain", "dev", "show"],
    root: ["root", "shell"],
    net: ["net", "log"],
    agent: ["agent", "list"],
    suede: ["suede", "changed", "a/b", "0".repeat(40)],
  };
  for (const verb of completionVerbs().filter((verb) => verb !== "help" && verb !== "completion"))
    it(`${verb}: an unknown flag is a usage error`, async () => {
      const result = await run(...(lines[verb] ?? [verb]), "--no-such-flag");
      assert.equal(
        result.status,
        64,
        `${verb} exited ${result.status}: ${result.stderr.slice(0, 300)}`,
      );
      assert.match(result.stderr, /no-such-flag/);
    });

  for (const verb of completionVerbs().filter((verb) => verb !== "help" && verb !== "completion"))
    it(`${verb} --help: the help, and nothing run`, async () => {
      const result = await run(...(lines[verb] ?? [verb]), "--help");
      assert.equal(
        result.status,
        0,
        `${verb} exited ${result.status}: ${result.stderr.slice(0, 300)}`,
      );
      assert.match(result.stdout, new RegExp(`desolate (?:[\\w-]+ \\| )*${verb}\\b`));
      assert.equal(result.stderr, "");
    });

  it("destroy --all --help leaves the stack's home; destroy --all, the control, does not", () => {
    const stack = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-help-"));
    after(() => fs.rmSync(stack, { recursive: true, force: true }));
    const marker = path.join(stack, "marker");
    fs.writeFileSync(marker, "");
    const env = {
      PATH: process.env.PATH,
      HOME: stack,
      DESOLATE_HOME: stack,
      DESOLATE_INSTANCE: "helptest",
      NODE_OPTIONS: FAKE,
    };
    const destroy = (...args: string[]) =>
      spawnSync(path.join(RELEASE, "cli.sh"), ["destroy", "--all", ...args], {
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
    for (const asked of ["--help", "-h"]) {
      const helped = destroy(asked);
      assert.equal(helped.status, 0, helped.stderr);
      assert.match(helped.stdout, /desolate destroy \[--all\]/);
      assert.ok(fs.existsSync(marker), `destroy --all ${asked} removed the stack's home`);
    }
    // The control: without --help it goes to work. It removes the home where the stand-in VMs'
    // Docker answers, and fails reaching it where there is none (a Mac without Colima running).
    const control = destroy();
    assert.ok(
      !fs.existsSync(marker) || (control.status !== 0 && /docker/.test(control.stderr)),
      `the control neither destroyed nor tried to: ${control.status} ${control.stderr.slice(0, 300)}`,
    );
  });

  it("completion offers the verbs the help names, and each verb's flags; the control, a drift, is seen", async () => {
    const help = (await run("help")).stdout;
    const named = helpFlags(help);
    assert.deepEqual([...named.keys()].sort(), [...completionVerbs()].sort());
    for (const [verb, flags] of named)
      assert.deepEqual([...completionFlags(verb)].sort(), [...flags].sort(), verb);
    // Control: a flag the help no longer names, still offered, is a difference.
    const without = helpFlags(help.replaceAll("--replace", "replace"));
    assert.notDeepEqual([...completionFlags("push")].sort(), [...without.get("push")!].sort());
    assert.ok(completionFlags("domain").has("--ttl") && !completionFlags("up").has("--ttl"));
  });

  it("--version and version name this checkout's commit, and whether release/ has changes", async () => {
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", RELEASE, ...args], { encoding: "utf8" }).stdout.trim();
    const changed = git("status", "--porcelain", "--", ".") !== "";
    for (const asked of ["--version", "version"]) {
      const result = await run(asked);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        `desolate ${git("rev-parse", "HEAD").slice(0, 12)} (${git("log", "-1", "--format=%cI")})${changed ? ", with local changes," : ""} from ${RELEASE}\n`,
      );
    }
  });

  it("version counts changes in release/ only, as a developer's checkout has it", async () => {
    const { versionOf } = await import("../../../release/host/bootstrap.ts");
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-version-"));
    after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        encoding: "utf8",
      });
    fs.mkdirSync(path.join(repo, "release"));
    fs.writeFileSync(path.join(repo, "release", "a.ts"), "1\n");
    fs.writeFileSync(path.join(repo, "notes.md"), "1\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "one");
    const head = git("rev-parse", "HEAD").stdout.trim().slice(0, 12);
    const dir = path.join(repo, "release");
    assert.match(versionOf(dir), new RegExp(`^desolate ${head} \\(.+\\) from ${dir}$`));
    fs.writeFileSync(path.join(repo, "notes.md"), "2\n");
    assert.doesNotMatch(versionOf(dir), /local changes/, "a change outside release/");
    // The control: a change inside it is said.
    fs.writeFileSync(path.join(repo, "release", "a.ts"), "2\n");
    assert.match(versionOf(dir), /, with local changes, from /);
  });

  it("a transcript's version line is the same on every run, in each shape; other lines are left", async () => {
    const { versionOf } = await import("../../../release/host/bootstrap.ts");
    const { versionScrubbed } = await import("../lib/harness.ts");
    const known = "desolate <id> (<time>)<changes> from <release>";
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-version scrub-"));
    after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const git = (...args: string[]) =>
      spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        encoding: "utf8",
      });
    const dir = path.join(repo, "release");
    // Not a checkout yet: git's reason, whatever this machine's git says, is one placeholder.
    fs.mkdirSync(dir);
    assert.equal(
      versionScrubbed(versionOf(dir)),
      "desolate, from <release>: which commit is not known (<why>)",
    );
    fs.writeFileSync(path.join(dir, "a.ts"), "1\n");
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "one");
    // As T4 has it: a detached commit, and a test's .actual file beside release/.
    git("checkout", "-q", "--detach");
    fs.writeFileSync(path.join(repo, "t.txt.actual"), "");
    const clean = versionOf(dir);
    fs.writeFileSync(path.join(dir, "a.ts"), "2\n");
    const dirty = versionOf(dir);
    assert.notEqual(clean, dirty);
    for (const line of [clean, dirty, (await run("--version")).stdout.trim()])
      assert.equal(
        versionScrubbed(`  ok   a check\n${line}\ndoctor: done.`),
        `  ok   a check\n${known}\ndoctor: done.`,
      );
    // Control: a line that is not the version line is not touched.
    for (const other of ["desolate: 0123456789ab (x) from y", "desolate 0123456789ab is up"])
      assert.equal(versionScrubbed(other), other);
    // And the transcripts hold it as the rule writes it.
    for (const file of fs.readdirSync(path.join(RELEASE, "../tests/v3/transcripts")))
      for (const line of fs
        .readFileSync(path.join(RELEASE, "../tests/v3/transcripts", file), "utf8")
        .split("\n")
        .filter((line) => /^desolate(?: <id>|,) /.test(line)))
        assert.equal(line, known, file);
  });

  it("-h after -- is the other program's, not desolate's", async () => {
    // `exec` with no stack fails reaching it: it went past its flags, and did not print help.
    const result = await run("exec", "acme/w1", "--", "ls", "-h");
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /desolate exec/);
  });
});
