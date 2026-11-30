// T1. What the end-to-end harness (lib/harness.ts) keeps of a stack whose suite failed, and
// the rule that a suite fails once: its transcript is not compared after a failed test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { KEPT_BYTES, KEPT_STACKS, logsToKeep, olderKept } from "../lib/harness.ts";

const HARNESS = pathToFileURL(path.join(import.meta.dirname, "..", "lib", "harness.ts")).href;

describe("T1 a failed stack's kept logs", () => {
  it("the Mac's logs and the named logs of this stack's VMs, each its last KEPT_BYTES, never another stack's", () => {
    const kept = logsToKeep(
      "/w/home",
      "tab",
      ["logs/daemon.log", "logs/failures/x-root-start.txt"],
      ["dsl-tab-root", "dsl-tab-0123456789", "dsl-tabc-root", "dsl-forge-tab", ""],
    );
    assert.deepEqual(
      kept.filter((log) => !log.vm),
      ["daemon.log", "failures/x-root-start.txt"].map((name) => ({
        vm: "",
        file: `/w/home/logs/${name}`,
        as: `logs/${name}`,
        argv: ["tail", "-c", "1048576", `/w/home/logs/${name}`],
      })),
    );
    assert.equal(KEPT_BYTES, 1 << 20);
    // Of the VMs, only this stack's: not one of an instance whose name begins the same way,
    // and not the forge's container.
    assert.deepEqual(
      [...new Set(kept.map((log) => log.vm))],
      ["", "dsl-tab-root", "dsl-tab-0123456789"],
    );
    const root = kept.filter((log) => log.vm === "dsl-tab-root");
    assert.ok(root.some((log) => log.file === "/var/lib/desolate/rootd.log"));
    assert.ok(root.some((log) => log.file === "/var/lib/desolate-root/keyring.log"));
    for (const log of kept.filter((l) => l.vm)) {
      // Named files only, never a directory: beside them are the keyring's keys
      // (/var/lib/desolate-root/keyring/) and the proxies' CA (/var/lib/desolate-proxies/).
      assert.match(log.file, /^\/var\/lib\/desolate(-root)?\/[a-z/]+\.log$/);
      assert.doesNotMatch(log.file, /keyring\/|desolate-proxies/);
      assert.equal(log.as, path.join(log.vm, log.file));
      assert.deepEqual(log.argv, ["tail", "-c", `${KEPT_BYTES}`, log.file]);
    }
  });

  it("the newest KEPT_STACKS folders stay; one more and the oldest goes (by time, not by the order they are listed)", () => {
    const names = Array.from(
      { length: KEPT_STACKS + 1 },
      (_, i) => `2026-11-${String(10 + i).padStart(2, "0")}T00-00-00-000Z-root-t${i}`,
    );
    assert.deepEqual(olderKept([...names].reverse()), [names[0]]);
    // The control: as many as are kept, and none goes.
    assert.deepEqual(olderKept(names.slice(1)), []);
  });
});

/** A suite run with the harness's hooks: a first test that fails or passes, then the transcript
 *  compared with `text` (the reviewed one is "reviewed\n"). Its output, exit code, and folder. */
const { NODE_TEST_CONTEXT: _, ...outside } = process.env;
const suite = (first: "fails" | "passes", text: string, env: NodeJS.ProcessEnv = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kept-logs-"));
  const file = path.join(dir, "t.txt");
  fs.writeFileSync(file, "reviewed\n");
  fs.writeFileSync(
    path.join(dir, "suite.test.mjs"),
    `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareTranscript, moved } from ${JSON.stringify(HARNESS)};
moved.set("/gone/home/logs", "/kept/t/logs");
describe("a suite", () => {
  it("first", () => { ${first === "fails" ? 'assert.fail("see /gone/home/logs/daemon.log")' : ""} });
  it("the transcript reads as reviewed", () => compareTranscript(${JSON.stringify(file)}, ${JSON.stringify(text)}));
});
`,
  );
  const ran = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=spec", path.join(dir, "suite.test.mjs")],
    // (Not as a child of this run: node would take it for one of its files and run nothing.)
    {
      encoding: "utf8",
      env: { ...outside, UPDATE_TRANSCRIPTS: "", ...env },
    },
  );
  return { said: ran.stdout + ran.stderr, code: ran.status, file };
};

describe("T1 a failed suite fails once", () => {
  it("after a failed test the transcript is not compared, and says so in one line; the suite is red either way", () => {
    const { said, code, file } = suite("fails", "changed\n");
    assert.notEqual(code, 0);
    assert.match(said, /^ℹ fail 1$/m);
    assert.match(
      said,
      /﹣ the transcript reads as reviewed .*# not compared: a test above failed$/m,
    );
    assert.doesNotMatch(said, /transcript of 't' changed/);
    assert.equal(fs.existsSync(`${file}.actual`), false, "no .actual to accept by mistake");
    // Nor is the short transcript written as reviewed when the run updates transcripts.
    const updating = suite("fails", "changed\n", { UPDATE_TRANSCRIPTS: "1" });
    assert.equal(fs.readFileSync(updating.file, "utf8"), "reviewed\n");
  });

  it("the control: after tests that passed, a changed transcript fails as it always has, and the same one passes", () => {
    const { said, code, file } = suite("passes", "changed\n");
    assert.notEqual(code, 0);
    assert.match(said, /^ℹ fail 1$/m);
    assert.match(said, /the transcript of 't' changed/);
    assert.equal(fs.readFileSync(`${file}.actual`, "utf8"), "changed\n");
    const same = suite("passes", "reviewed\n");
    assert.equal(same.code, 0, same.said);
    assert.match(same.said, /^ℹ pass 2$/m);
  });

  it("a failed test's message names where teardown keeps the log it names, not the stack's own path", () => {
    const { said } = suite("fails", "reviewed\n");
    assert.match(said, /see \/kept\/t\/logs\/daemon\.log/);
    assert.doesNotMatch(said, /\/gone\//);
    // The control: a test that passes is left alone (it has no message), and nothing is moved
    // in a suite that passed: the rewrite is only of a failed test's error.
    assert.doesNotMatch(suite("passes", "reviewed\n").said, /\/kept\//);
  });
});

describe("T1 a stack whose suite's before failed keeps its logs", () => {
  /** A suite shaped as the end-to-end ones are: the stack made in `before`, torn down in
   *  `after`, which says whether teardown would keep its logs. */
  const run = (before: string, test: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kept-logs-"));
    fs.writeFileSync(
      path.join(dir, "suite.test.mjs"),
      `import { after, before, describe, it } from "node:test";
import { keepsLogs } from ${JSON.stringify(HARNESS)};
let keeping;
describe("a suite", () => {
  before(() => { keeping = keepsLogs(); ${before} });
  after(() => console.log("keeps logs: " + keeping()));
  it("one", () => { ${test} });
  it("two", () => {});
});
`,
    );
    const ran = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=spec", path.join(dir, "suite.test.mjs")],
      {
        encoding: "utf8",
        env: outside,
      },
    );
    return ran.stdout + ran.stderr;
  };

  it("a before that throws after the stack is made: its after runs, and the logs are kept", () => {
    const said = run('throw new Error("the stack did not come up");', "");
    assert.match(said, /keeps logs: true/);
    assert.match(said, /^ℹ cancelled 2$/m, "its tests were cancelled, and ran no afterEach");
  });

  it("the controls: a suite that passes keeps nothing; one whose test fails keeps them", () => {
    assert.match(run("", ""), /keeps logs: false/);
    assert.match(run("", 'throw new Error("no")'), /keeps logs: true/);
  });
});
