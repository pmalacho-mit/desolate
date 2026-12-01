// T1. `desolate domain <d> secret import` opens the .env it was named (host/domains.ts,
// envFile): inside a domain's files no link is followed, and a folder swapped for a link
// while the path is walked is noticed, not walked through. What the in-source tests cannot
// do is here: a swap made between two steps of the walk, a real swapper running beside it,
// the working directory the walk leaves, files the person may not read or write, sockets,
// and fixes run as printed.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

// Under the temporary folder: on macOS /var/folders/..., itself reached through /var, a link.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-si-"));
// Where it really is: a fix names the folder the walk found, not the spelling it was given.
const found = (file: string) => file.replace(work, fs.realpathSync(work));
process.env.DESOLATE_HOME = path.join(work, "home");
const shares = path.join(work, "home", "domains");
const acme = path.join(shares, "acme", "repos", "acme");
const web = path.join(acme, "web");
const api = path.join(acme, "api");
const outside = path.join(work, "projects", "other");
const OUTSIDE = "OTHER=secret\n";
let envFile: typeof import("../../../release/host/domains.ts").envFile;

const tree = () => {
  fs.rmSync(path.join(shares, "acme"), { recursive: true, force: true });
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, ".env"), "A=sk-acme\n");
  fs.mkdirSync(api, { recursive: true });
  fs.writeFileSync(path.join(api, ".env"), "K=sk-api\n");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, ".env"), OUTSIDE);
  // What a workspace leaves beside its checkout: a link to a folder of the Mac's.
  fs.symlinkSync(outside, `${web}.l`);
};

type Said = { message: string; fix: string; code: number };
/** The import, run from inside the checkout (`from`, where a person may well run it): what
 *  it answered, or its refusal. Whichever, the process is in / afterwards, a folder no VM can
 *  choose; any error that is not a refusal fails the test. */
const imported = (
  file: string,
  write = false,
  most = 100,
  from: string | null = web,
): { text: string } | { refused: Said } => {
  try {
    if (from) process.chdir(from);
  } catch {
    /* swapped away just now: the walk does not need it */
  }
  try {
    const env = envFile(file, write, most, shares);
    const text = env.read();
    if (write) env.rewrite(text === OUTSIDE ? "OTHER=OVERWRITTEN\n" : text);
    return { text };
  } catch (error) {
    const e = error as Partial<Said>;
    if (typeof e.fix !== "string" || typeof e.code !== "number") throw error;
    return { refused: { message: String(e.message), fix: e.fix, code: e.code } };
  } finally {
    assert.equal(process.cwd(), "/", "the walk ends in /");
  }
};
const refused = (file: string, write = false, most = 100): Said => {
  const answer = imported(file, write, most);
  assert.ok("refused" in answer, `not refused: ${JSON.stringify(answer)}`);
  return answer.refused;
};

before(async () => {
  ({ envFile } = await import("../../../release/host/domains.ts"));
});
after(() => {
  process.chdir(os.tmpdir());
  fs.rmSync(work, { recursive: true, force: true });
});

describe("T1 secret import: the .env it was shown, inside the folder it was pointed at", () => {
  it("control: a .env in a checkout, and one under /tmp (on macOS a link), are read", () => {
    tree();
    assert.deepEqual(imported(path.join(web, ".env")), { text: "A=sk-acme\n" });
    const tmp = path.join("/tmp", `desolate-si-${process.pid}.env`);
    fs.writeFileSync(tmp, "T=1\n");
    try {
      assert.deepEqual(imported(tmp), { text: "T=1\n" });
      assert.equal(envFile(tmp, false, 100, shares).domain, null);
    } finally {
      fs.rmSync(tmp);
    }
  });

  // The walk is given a change at the worst moment: just after it looked at a name and before
  // it used it. node's own fs functions are replaced for that (syncBuiltinESMExports makes
  // the module's `import * as fs` see it).
  const real = createRequire(import.meta.url)("node:fs") as typeof fs;
  const lstat = real.lstatSync;
  const afterLooking = (name: string, change: () => void) => {
    let armed = true;
    real.lstatSync = ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      const seen = lstat(file, options);
      if (armed && String(file) === name) ((armed = false), change());
      return seen;
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
  };
  const restore = () => ((real.lstatSync = lstat), syncBuiltinESMExports());
  const swapWeb = () => {
    fs.renameSync(web, `${web}.d`);
    fs.renameSync(`${web}.l`, web);
  };

  for (const write of [false, true])
    it(`a folder swapped for a link after it was looked at is refused as changed, not walked through (${write ? "--in-place" : "read"})`, () => {
      tree();
      afterLooking("web", swapWeb);
      try {
        const said = refused(path.join(web, ".env"), write);
        assert.match(
          said.message,
          /changed while it was being opened: something in the domain acme's workspaces/,
        );
        assert.equal(said.fix, "desolate agent list acme");
      } finally {
        restore();
      }
      assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUTSIDE);
      // The control: the same walk without the swap reads acme's own .env.
      tree();
      assert.deepEqual(imported(path.join(web, ".env"), write), { text: "A=sk-acme\n" });
    });

  for (const [what, swap] of [
    ["a link", () => fs.symlinkSync(path.join(outside, ".env"), path.join(web, ".env"))],
    ["a FIFO (not waited on)", () => execFileSync("mkfifo", [path.join(web, ".env")])],
    ["a folder (--in-place)", () => fs.mkdirSync(path.join(web, ".env"))],
  ] as const)
    it(`the .env swapped for ${what} after it was looked at is refused as changed`, (t) => {
      // A FIFO is told from the .env only by its inode number, and Linux (ext4) gives the
      // removed .env's number to the FIFO made next (measured), where APFS does not.
      if (what.startsWith("a FIFO") && process.platform !== "darwin")
        return t.skip("envFile runs on the Mac: Linux gives the FIFO the removed .env's inode");
      tree();
      afterLooking(".env", () => (fs.rmSync(path.join(web, ".env")), swap()));
      try {
        assert.match(
          refused(path.join(web, ".env"), true).message,
          /changed while it was being opened/,
        );
      } finally {
        restore();
      }
      assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUTSIDE);
    });

  for (const [what, change] of [
    ["swapped for a link outside every share", swapWeb],
    ["moved away", () => fs.renameSync(web, `${web}.moved`)],
  ] as const)
    it(`the folder the import was run from, ${what} during the walk: the answer stands, and the process is in / afterwards`, () => {
      tree();
      afterLooking("api", change);
      try {
        assert.deepEqual(imported(path.join(api, ".env")), { text: "K=sk-api\n" });
      } finally {
        restore();
      }
    });

  it("with a swapper running beside it (four renames a round, as a workspace can), nothing outside is ever read or written, every answer is a read or a refusal, and the walk ends in /", async () => {
    tree();
    // It renames the folder the import is run from and walks through: web <-> web.l.
    const swapper = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"); const [d, l, n] = process.argv.slice(1);
         process.stdout.write("ready\\n");
         for (const end = Date.now() + 1500; Date.now() < end; ) {
           try { fs.renameSync(n, d); fs.renameSync(l, n); fs.renameSync(n, l); fs.renameSync(d, n); } catch {}
         }`,
        `${web}.d`,
        `${web}.l`,
        web,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise((ready) => swapper.stdout.once("data", ready));
    const seen: Record<string, number> = {};
    const named = [
      /is reached through a link in a domain's files/,
      /changed while it was being opened/,
      /is not there: .* does not exist$/,
      /does not exist$/,
      /is not in a folder: /,
    ];
    for (let i = 0, end = Date.now() + 1000; Date.now() < end; i++) {
      // Any error but a refusal fails here, in `imported`.
      // A quarter of them run from inside the folder being swapped, as a person might.
      const answer = imported(
        path.join(i % 4 ? web : api, ".env"),
        i % 2 === 1,
        100,
        i % 4 ? null : web,
      );
      const what =
        "text" in answer
          ? answer.text
          : (named.find((n) => n.test(answer.refused.message))?.source ??
            `unnamed: ${answer.refused.message}`);
      seen[what] = (seen[what] ?? 0) + 1;
    }
    await new Promise((done) => swapper.once("exit", done));
    assert.equal(seen[OUTSIDE] ?? 0, 0, `read outside: ${JSON.stringify(seen)}`);
    assert.equal(seen["OTHER=OVERWRITTEN\n"] ?? 0, 0, `written outside: ${JSON.stringify(seen)}`);
    assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUTSIDE, "written outside");
    for (const what of Object.keys(seen))
      assert.ok(
        ["A=sk-acme\n", "K=sk-api\n"].includes(what) || named.some((n) => n.source === what),
        `an answer that is neither a read nor a named refusal: ${what}`,
      );
    // The control: the swapper was at work (refusals), and between its rounds the walk read.
    assert.ok((seen["A=sk-acme\n"] ?? 0) > 0 && Object.keys(seen).length > 2, JSON.stringify(seen));
  });

  it("what keeps a .env from being opened is said as it is, each with one command to look", async () => {
    tree();
    // Inside a share: a fix by the file's full name would be walked again through folders a
    // workspace can re-point, so the person is shown it, and fixes it from inside.
    const ro = path.join(web, "ro.env");
    fs.writeFileSync(ro, "R=1\n");
    fs.chmodSync(ro, 0o444);
    assert.deepEqual(imported(ro), { text: "R=1\n" }, "control: read, it may be");
    assert.deepEqual(refused(ro, true), {
      message: `${ro} cannot be written by you: change its mode from inside its folder, or import a copy`,
      fix: `ls -l ${found(ro)}`,
      code: 1,
    });
    // Outside the shares the person's own chmod is the fix.
    fs.mkdirSync(path.join(work, "mine"), { recursive: true });
    const wo = path.join(work, "mine", "wo.env");
    fs.writeFileSync(wo, "W=1\n");
    fs.chmodSync(wo, 0o200);
    assert.deepEqual(refused(wo), {
      message: `${wo} cannot be read by you`,
      fix: `chmod u+r ${found(wo)}`,
      code: 1,
    });
    assert.match(refused(wo, true).message, /cannot be read by you$/);
    const none = path.join(web, "none.env");
    fs.writeFileSync(none, "R=1\n");
    fs.chmodSync(none, 0o000);
    assert.match(refused(none).message, /cannot be read by you: change its mode/);
    assert.match(refused(path.join(web, "nope")).message, /nope does not exist$/);
    assert.match(
      refused(path.join(web, ".env", "x")).message,
      /is not in a folder: .*\.env is a file$/,
    );
    assert.match(
      refused(path.join(web, "gone", ".env")).message,
      /is not there: .*gone does not exist$/,
    );
    // What is at the name, under --in-place too: a folder, a socket.
    fs.mkdirSync(path.join(web, "dir.env"));
    assert.match(
      refused(path.join(web, "dir.env"), true).message,
      /is not a plain file: it is a folder$/,
    );
    const socket = net.createServer();
    process.chdir(web); // a socket's path is short; this one is made from inside its folder
    await new Promise<void>((done) => socket.listen("sock.env", done));
    try {
      assert.match(
        refused(path.join(web, "sock.env"), true).message,
        /is not a plain file: it is a socket$/,
      );
    } finally {
      socket.close();
    }
    assert.match(refused("/").message, /^\/ is not a plain file: it is a folder$/);
    const long = path.join(web, "y".repeat(256), ".env");
    assert.match(refused(long).message, /has a name on its way longer than this Mac allows/);
  });

  it("every fix runs as printed: one command, its paths quoted (a space, a quote, $(...) stay names), and a path past PATH_MAX gone into a part at a time", () => {
    tree();
    const odd = path.join(acme, "a b'c", "$(touch PWNED)");
    fs.mkdirSync(odd, { recursive: true });
    fs.symlinkSync(outside, path.join(odd, "lnk"));
    fs.writeFileSync(path.join(odd, ".env"), "O=1\n");
    fs.symlinkSync(".env", path.join(odd, "at-name.env"));
    let deep = path.join(odd, "deep");
    for (let i = 0; i < 6; i++) deep = path.join(deep, "x".repeat(200));
    // (Made from inside, a part at a time: the whole path is too long for one call.)
    const parts = path.relative(odd, deep).split(path.sep);
    process.chdir(odd);
    for (const part of parts) (fs.mkdirSync(part), process.chdir(part));
    fs.chmodSync(path.join(odd, ".env"), 0o200);
    const fixes = [
      refused(path.join(odd, "lnk", ".env")).fix,
      refused(path.join(odd, "at-name.env")).fix,
      refused(path.join(odd, "missing")).fix,
      refused(path.join(odd, ".env")).fix,
      refused(path.join(deep, ".env")).fix,
    ];
    assert.ok(path.join(deep, ".env").length > 1024, "deeper than PATH_MAX");
    assert.match(fixes[4]!, /^cd .* && cd .* && ls -la \.$/);
    for (const fix of fixes) {
      const ran = spawnSync("/bin/sh", ["-c", fix], { cwd: "/", encoding: "utf8" });
      assert.equal(ran.status, 0, `${fix}\n${ran.stderr}`);
    }
    assert.equal(fs.existsSync("/PWNED") || fs.existsSync(path.join(odd, "PWNED")), false);
    // (rm walks a part at a time, as node's rmSync does not.)
    execFileSync("rm", ["-rf", "deep"], { cwd: odd });
  });
});
