// T1. What the root's ordinary user can make a domain's proxies' user run or read.
//
// Its one sudo rule, as root/start.sh writes it, names root's copy of proxy/as-proxy.ts by its
// path alone: sudo then admits any words, but only after that file, and the kernel starts the
// file by its first line. So a word of the caller's is never node's option or the program node
// runs. sudo matches a rule's words as ONE string, so a wildcard after the path would admit a
// single word holding the path, a space and `../` back to a script of the caller's, which node
// runs: the rule has no words, and no wildcard. Here: the rule as start.sh prints it, run in
// bash; the launcher run as the kernel runs it (its first line's node option, its path, then
// the words) with words that try to be a script or an option, beside the old shape, which
// does run one. And the files a proxies' user reads by name in the root's
// user's directory (the handoff token, in TypeScript and in the add-on), and the audit logs
// the root's user reads in the proxies' directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { LAUNCHER, LINK_TOKEN, NODE, readLinkToken } from "../../../release/root/proxy/as-proxy.ts";
import { auditLines } from "../../../release/root/proxy/audit.ts";

const ROOT_CODE = path.resolve(import.meta.dirname, "../../../release/root");
const START = path.join(ROOT_CODE, "start.sh");
const SOURCE = path.join(ROOT_CODE, "proxy", "as-proxy.ts");
const ADDON = path.join(ROOT_CODE, "proxy", "secrets_addon.py");
const VISUDO = ["/usr/sbin/visudo", "/usr/bin/visudo"].find((file) => fs.existsSync(file));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-launcher-"));
after(() => fs.rmSync(work, { recursive: true, force: true }));
const at = (name: string) => path.join(work, name);

/** What start.sh writes to /etc/sudoers.d/99-desolate for the user `lima`, line by line. */
const written = (): string[] => {
  const line = fs
    .readFileSync(START, "utf8")
    .split("\n")
    .find((each) => each.startsWith("printf '# desolate (root/start.sh)"));
  assert.ok(line, "start.sh writes the rule with one printf");
  const printed = spawnSync(
    "bash",
    ["--norc", "--noprofile", "-c", `USER_NAME=lima; ${line.split(" >/etc/sudoers.d/")[0]}`],
    { encoding: "utf8" },
  );
  assert.equal(printed.status, 0, printed.stderr);
  return printed.stdout.split("\n").filter(Boolean);
};

/** Whether a sudoers file parses, by visudo itself. */
const parses = (text: string) => {
  fs.writeFileSync(at("rule"), text);
  return spawnSync(VISUDO!, ["-c", "-f", at("rule")], { stdio: "ignore" }).status;
};

describe("T1 the root's user runs only as-proxy.ts as a domain's proxies' user", () => {
  it("the rule names the launcher's path alone, no word or wildcard, after a refusal of everything; no environment kept", () => {
    const [, defaults, never, proxies, ...more] = written();
    assert.equal(defaults, "Defaults:lima env_reset, !setenv");
    assert.equal(never, "lima ALL=(ALL) !ALL");
    const command = proxies!.split("NOPASSWD: ")[1];
    assert.equal(proxies, `lima ALL=(%desolate-proxies) NOPASSWD: ${command}`);
    assert.equal(command, LAUNCHER);
    assert.doesNotMatch(command!, /[*?[\s]/, "no wildcard, and no word after the path");
    assert.deepEqual(more, [], "nothing after it: in sudoers the last match wins");
    // As the root's user calls it (as-proxy.ts asProxy), and as start.sh copies it.
    assert.equal(LAUNCHER, "/opt/desolate/proxy-code/root/proxy/as-proxy.ts");
  });

  it("the launcher starts by its first line: node, one fixed option; and it may be run", () => {
    const first = fs.readFileSync(SOURCE, "utf8").split("\n")[0];
    assert.equal(first, `#!${NODE} --disable-warning=ExperimentalWarning`);
    assert.equal(NODE, "/usr/local/bin/node");
    const mode = spawnSync("git", ["ls-files", "-s", SOURCE], { encoding: "utf8" }).stdout;
    assert.match(mode, /^100755 /, "executable in git, so root's copy is (start.sh chmods it too)");
  });

  it(
    "visudo takes it (start.sh installs nothing it refuses); control: a broken rule is refused",
    { skip: VISUDO ? false : "no visudo on this machine" },
    () => {
      assert.equal(parses(written().join("\n") + "\n"), 0);
      assert.notEqual(parses("lima ALL=(%desolate-proxies NOPASSWD: ALL\n"), 0, "control");
    },
  );

  describe("no word is a script node runs, or node's option", () => {
    const marker = at("ran");
    const planted = at("planted.cjs");
    fs.writeFileSync(planted, `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    // The reviewer's word: the launcher's path, a space, and `..` back to the planted script.
    const back = `${SOURCE} x/${path.relative(`${SOURCE} x`, planted)}`;
    const option = fs.readFileSync(SOURCE, "utf8").split("\n")[0]!.split(" ")[1]!;
    /** The launcher as the kernel starts it from its first line, with these words after it. */
    const launched = (words: string[]) =>
      spawnSync(process.execPath, [option, SOURCE, ...words], {
        encoding: "utf8",
        timeout: 30_000,
      });

    it("control: as the old rule let the words land, node runs the planted script", () => {
      fs.rmSync(marker, { force: true });
      spawnSync(process.execPath, [back], { encoding: "utf8", timeout: 30_000 });
      assert.equal(fs.existsSync(marker), true, "the old shape ran it");
    });
    for (const words of [
      [back],
      [back, "check", "acme"],
      ["--require", planted, "check", "acme"],
      ["--import", planted],
      ["--", planted],
      [planted],
      [""],
      ["check", "acme", planted],
    ])
      it(`${JSON.stringify(words.map((w) => w.replace(work, "<tmp>")))}: words for launch, refused there`, () => {
        fs.rmSync(marker, { force: true });
        const ran = launched(words);
        assert.equal(ran.status, 2, ran.stderr);
        assert.match(ran.stderr, /^as-proxy\.ts: /);
        assert.equal(fs.existsSync(marker), false, "the planted script never ran");
      });
  });
});

describe("T1 a domain's proxies read its handoff token only from the file itself", () => {
  // The token's directory is the root's user's: it could name another file there, one the
  // proxies' user reads and it does not (the domain's secret values).
  const token = "0123456789abcdef".repeat(4);
  fs.writeFileSync(at("values.json"), `{ "secrets": { "A-SECRET": { "value": "${token}" } } }\n`);
  fs.writeFileSync(at("bare-value"), `${token}\n`);
  /** secrets_addon.py's own _read_token, out of the add-on's source (which needs mitmproxy). */
  const python = (file: string) => {
    const ran = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        "import ast, json, os, re, stat, sys\nsource = open(sys.argv[1]).read()\nfn = next(n for n in ast.parse(source).body if isinstance(n, ast.FunctionDef) and n.name == '_read_token')\nnames = {'os': os, 're': re, 'stat': stat, 'TOKEN_PATH': sys.argv[2]}\nexec(compile(ast.Module([fn], []), sys.argv[1], 'exec'), names)\nprint(json.dumps(names['_read_token']()))",
        ADDON,
        file,
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout) as string;
  };
  /** What the proxy and the add-on each read at `name`. */
  const read = (name: string) => [readLinkToken(at(name)), python(at(name))];

  it("a plain file with a token's shape is read, by both (the control)", () => {
    fs.writeFileSync(at("link-token"), `${token}\n`);
    assert.deepEqual(read("link-token"), [token, token]);
  });
  it("a link, to a token or to the values, is not followed", () => {
    fs.symlinkSync(at("bare-value"), at("to-token"));
    fs.symlinkSync(at("values.json"), at("to-values"));
    assert.deepEqual(read("to-token"), ["", ""]);
    assert.deepEqual(read("to-values"), ["", ""]);
  });
  it("a second name of another file is not read", () => {
    fs.linkSync(at("bare-value"), at("hard"));
    assert.deepEqual(read("hard"), ["", ""]);
  });
  it("a file that is not a token's shape is no token, its content not given back", () => {
    fs.writeFileSync(at("json"), fs.readFileSync(at("values.json")));
    fs.writeFileSync(at("big"), `${token}\n${" ".repeat(200)}`);
    assert.deepEqual(read("json"), ["", ""]);
    assert.deepEqual(read("big"), ["", ""]);
  });
  it("a FIFO, a directory or an endless device is refused, without waiting on it", () => {
    assert.equal(spawnSync("mkfifo", [at("fifo")]).status, 0);
    fs.mkdirSync(at("dir"));
    fs.symlinkSync("/dev/zero", at("zero"));
    const started = Date.now();
    for (const name of ["fifo", "dir", "zero"]) assert.deepEqual(read(name), ["", ""], name);
    assert.equal(python("/dev/zero"), "");
    assert.equal(readLinkToken("/dev/zero"), "");
    assert.ok(Date.now() - started < 5000);
  });
  it("the add-on's shape is LINK_TOKEN", () => {
    const copy = /re\.fullmatch\(r"([^"]+)", token\)/.exec(fs.readFileSync(ADDON, "utf8"));
    assert.ok(copy, "the add-on checks the token with re.fullmatch");
    assert.equal(`^${copy[1]}$`, LINK_TOKEN.source);
  });
});

describe("T1 the root's user reads a domain's audit log only from plain files there", () => {
  // out/<domain> is the domain's proxies': a name there could be a link to a file of the
  // root's user's own, or a FIFO that would hold the read.
  const dir = at("out");
  fs.mkdirSync(dir);
  fs.writeFileSync(at("elsewhere.log"), `{"host":"elsewhere.example"}\n`);
  const lines = async () => {
    const all: unknown[] = [];
    for await (const entry of auditLines(dir)) all.push(entry);
    return all;
  };

  it("a plain log is read (the control); a link and a FIFO beside it are not, nor waited on", async () => {
    fs.writeFileSync(path.join(dir, "audit-3.log"), `{"host":"here.example"}\n`);
    fs.symlinkSync(at("elsewhere.log"), path.join(dir, "audit-1.log"));
    assert.equal(spawnSync("mkfifo", [path.join(dir, "audit-2.log")]).status, 0);
    const started = Date.now();
    assert.deepEqual(await lines(), [{ host: "here.example" }]);
    assert.ok(Date.now() - started < 5000);
  });
});
