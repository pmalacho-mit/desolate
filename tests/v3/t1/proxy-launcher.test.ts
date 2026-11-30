// T1. The root's user's one sudo rule, as root/start.sh writes it: node, then root's copy of
// proxy/as-proxy.ts, then whatever words (which as-proxy.ts checks: its `launch` tests). sudo
// matches a rule's words as one string, so a word between node and the file would let a
// caller hand node an option (a script of its own); nothing may be there. And no environment
// passes, whatever the image's own sudoers says. The rule as start.sh prints it, run here in
// bash, is read against as-proxy.ts's own names for node and the file, and parsed by visudo.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { LAUNCHER, LINK_TOKEN, NODE, readLinkToken } from "../../../release/root/proxy/as-proxy.ts";

const START = path.resolve(import.meta.dirname, "../../../release/root/start.sh");
const VISUDO = ["/usr/sbin/visudo", "/usr/bin/visudo"].find((file) => fs.existsSync(file));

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-sudoers-"));
  try {
    fs.writeFileSync(path.join(dir, "rule"), text);
    return spawnSync(VISUDO!, ["-c", "-f", path.join(dir, "rule")], { stdio: "ignore" }).status;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe("T1 the root's user runs only as-proxy.ts as a domain's proxies' user", () => {
  it("the rule is node, the launcher's path and a wildcard, after a refusal of everything; no environment kept", () => {
    const [, defaults, never, proxies, ...more] = written();
    assert.equal(defaults, "Defaults:lima env_reset, !setenv");
    assert.equal(never, "lima ALL=(ALL) !ALL");
    assert.equal(proxies, `lima ALL=(%desolate-proxies) NOPASSWD: ${NODE} ${LAUNCHER} *`);
    assert.deepEqual(more, [], "nothing after it: in sudoers the last match wins");
    // The names it is read against are the ones the root's user calls (as-proxy.ts asProxy),
    // and the image's: node where provision.sh puts it, the file where start.sh copies it.
    assert.equal(NODE, "/usr/local/bin/node");
    assert.equal(LAUNCHER, "/opt/desolate/proxy-code/root/proxy/as-proxy.ts");
  });

  it(
    "visudo takes it (start.sh installs nothing it refuses); control: a broken rule is refused",
    { skip: VISUDO ? false : "no visudo on this machine" },
    () => {
      assert.equal(parses(written().join("\n") + "\n"), 0);
      assert.notEqual(parses("lima ALL=(%desolate-proxies NOPASSWD: ALL\n"), 0, "control");
    },
  );
});

describe("T1 a domain's proxies read its handoff token only from the file itself", () => {
  // The token's directory is the root's user's: it could name another file there, one the
  // proxies' user reads and it does not (the domain's secret values).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-token-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const token = "0123456789abcdef".repeat(4);
  const at = (name: string) => path.join(dir, name);
  fs.writeFileSync(at("values.json"), `{ "secrets": { "A-SECRET": { "value": "${token}" } } }\n`);
  fs.writeFileSync(at("bare-value"), `${token}\n`);

  it("a plain file with a token's shape is read (the control)", () => {
    fs.writeFileSync(at("link-token"), `${token}\n`);
    assert.equal(readLinkToken(at("link-token")), token);
  });
  it("a link, to a token or to the values, is not followed", () => {
    fs.symlinkSync(at("bare-value"), at("to-token"));
    fs.symlinkSync(at("values.json"), at("to-values"));
    assert.equal(readLinkToken(at("to-token")), "");
    assert.equal(readLinkToken(at("to-values")), "");
  });
  it("a second name of another file is not read", () => {
    fs.linkSync(at("bare-value"), at("hard"));
    assert.equal(readLinkToken(at("hard")), "");
  });
  it("a file that is not a token's shape is no token, its content not given back", () => {
    fs.writeFileSync(at("json"), fs.readFileSync(at("values.json")));
    fs.writeFileSync(at("big"), `${token}\n${" ".repeat(200)}`);
    assert.equal(readLinkToken(at("json")), "");
    assert.equal(readLinkToken(at("big")), "");
  });
  it("a FIFO or a directory is refused, without waiting on it", () => {
    assert.equal(spawnSync("mkfifo", [at("fifo")]).status, 0);
    fs.mkdirSync(at("dir"));
    const started = Date.now();
    assert.equal(readLinkToken(at("fifo")), "");
    assert.equal(readLinkToken(at("dir")), "");
    assert.ok(Date.now() - started < 1000);
  });
  it("secrets_addon.py's copy of the shape is LINK_TOKEN", () => {
    const addon = fs.readFileSync(
      path.resolve(path.dirname(START), "proxy/secrets_addon.py"),
      "utf8",
    );
    const copy = /re\.fullmatch\(r"([^"]+)", token\)/.exec(addon);
    assert.ok(copy, "the add-on checks the token with re.fullmatch");
    assert.equal(`^${copy[1]}$`, LINK_TOKEN.source);
  });
});
