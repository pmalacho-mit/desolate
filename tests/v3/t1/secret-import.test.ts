// T1. `desolate domain <d> secret import` opens the .env it was named (host/domains.ts,
// envFile): inside a domain's files no link is followed, and a folder swapped for a link
// while the path is walked is noticed, not walked through. What the in-source tests cannot
// do is here: a swap made between two steps of the walk, a real swapper running beside it,
// and files the person may not read or write.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

// Under the temporary folder: on macOS /var/folders/..., itself reached through /var, a link.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-si-"));
// Where it really is: a fix names the folder the walk found, not the spelling it was given.
const found = (file: string) => file.replace(work, fs.realpathSync(work));
process.env.DESOLATE_HOME = path.join(work, "home");
const shares = path.join(work, "home", "domains");
const web = path.join(shares, "acme", "repos", "acme", "web");
const outside = path.join(work, "projects", "other");
const OUTSIDE = "OTHER=secret\n";
let envFile: typeof import("../../../release/host/domains.ts").envFile;

const tree = () => {
  fs.rmSync(path.join(shares, "acme"), { recursive: true, force: true });
  fs.mkdirSync(web, { recursive: true });
  fs.writeFileSync(path.join(web, ".env"), "A=sk-acme\n");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, ".env"), OUTSIDE);
  // What a workspace leaves beside its checkout: a link to a folder of the Mac's.
  fs.symlinkSync(outside, `${web}.l`);
};
const refusal = (f: () => unknown) => {
  try {
    f();
  } catch (error) {
    return error as { message: string; fix?: string };
  }
  assert.fail("not refused");
};

before(async () => {
  ({ envFile } = await import("../../../release/host/domains.ts"));
});
after(() => fs.rmSync(work, { recursive: true, force: true }));

describe("T1 secret import: the .env it was shown, inside the folder it was pointed at", () => {
  it("control: a .env in a checkout, and one under /tmp (on macOS a link), are read", () => {
    tree();
    assert.equal(envFile(path.join(web, ".env"), false, 100, shares).read(), "A=sk-acme\n");
    const tmp = path.join("/tmp", `desolate-si-${process.pid}.env`);
    fs.writeFileSync(tmp, "T=1\n");
    try {
      assert.deepEqual(
        [envFile(tmp, false, 100, shares).read(), envFile(tmp, false, 100, shares).domain],
        ["T=1\n", null],
      );
    } finally {
      fs.rmSync(tmp);
    }
  });

  // The walk is given a swap at the worst moment: just after it looked at a name and before
  // it used it. node's own fs functions are replaced for that (syncBuiltinESMExports makes
  // the module's `import * as fs` see it).
  const real = createRequire(import.meta.url)("node:fs") as typeof fs;
  const lstat = real.lstatSync;
  const swapAfterLooking = (name: string, swap: () => void) => {
    let armed = true;
    real.lstatSync = ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      const seen = lstat(file, options);
      if (armed && String(file) === name) ((armed = false), swap());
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
      swapAfterLooking("web", swapWeb);
      try {
        const e = refusal(() => envFile(path.join(web, ".env"), write, 100, shares));
        assert.match(
          e.message,
          /changed while it was being opened: something in the domain acme's workspaces/,
        );
        assert.match(e.fix!, /^desolate agent list acme /);
      } finally {
        restore();
      }
      assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUTSIDE);
      // The control: the same walk without the swap reads acme's own .env.
      tree();
      assert.equal(envFile(path.join(web, ".env"), write, 100, shares).read(), "A=sk-acme\n");
    });

  it("the .env swapped for a link after it was looked at is refused as changed", () => {
    tree();
    swapAfterLooking(".env", () => {
      fs.rmSync(path.join(web, ".env"));
      fs.symlinkSync(path.join(outside, ".env"), path.join(web, ".env"));
    });
    try {
      assert.match(
        refusal(() => envFile(path.join(web, ".env"), true, 100, shares)).message,
        /changed while it was being opened/,
      );
    } finally {
      restore();
    }
    assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUTSIDE);
  });

  it("the .env swapped for a FIFO after it was looked at is refused as changed, not waited on", () => {
    tree();
    swapAfterLooking(".env", () => {
      fs.rmSync(path.join(web, ".env"));
      execFileSync("mkfifo", [path.join(web, ".env")]);
    });
    try {
      assert.match(
        refusal(() => envFile(path.join(web, ".env"), false, 100, shares)).message,
        /changed while it was being opened/,
      );
    } finally {
      restore();
    }
  });

  it("with a swapper running beside it (four renames a round, as a workspace can), nothing outside is ever read or written", async () => {
    tree();
    // A folder of its own, so that the swapper's renames are each of a name it owns.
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
    for (let i = 0, end = Date.now() + 1000; Date.now() < end; i++) {
      let what: string;
      try {
        const env = envFile(path.join(web, ".env"), i % 2 === 1, 100, shares);
        what = env.read();
        if (i % 2 === 1) env.rewrite(what === OUTSIDE ? "OTHER=OVERWRITTEN\n" : what);
      } catch (error) {
        what = (error as Error).message.includes("reached through a link")
          ? "link"
          : (error as Error).message.includes("changed while")
            ? "changed"
            : "missing";
      }
      seen[what] = (seen[what] ?? 0) + 1;
    }
    await new Promise((done) => swapper.once("exit", done));
    assert.equal(seen[OUTSIDE], undefined, `read outside: ${JSON.stringify(seen)}`);
    assert.equal(fs.readFileSync(path.join(outside, ".env"), "utf8"), OUTSIDE, "written outside");
    // The control: the swapper was at work (refusals), and between its rounds the walk read.
    assert.ok(
      seen["A=sk-acme\n"]! > 0 && (seen.link ?? 0) + (seen.changed ?? 0) > 0,
      JSON.stringify(seen),
    );
  });

  it("what keeps a .env from being opened is said as it is, each with a command to look", () => {
    tree();
    const ro = path.join(web, "ro.env");
    fs.writeFileSync(ro, "R=1\n");
    fs.chmodSync(ro, 0o444);
    assert.equal(envFile(ro, false, 100, shares).read(), "R=1\n", "control: read, it may be");
    const { message, fix } = refusal(() => envFile(ro, true, 100, shares));
    assert.deepEqual(
      { message, fix },
      { message: `${ro} is not writable by you`, fix: `chmod u+rw ${found(ro)}` },
    );
    const unread = path.join(web, "none.env");
    fs.writeFileSync(unread, "R=1\n");
    fs.chmodSync(unread, 0o000);
    assert.match(
      refusal(() => envFile(unread, false, 100, shares)).message,
      /is not readable by you$/,
    );
    assert.match(
      refusal(() => envFile(path.join(web, "nope"), false, 100, shares)).message,
      /nope does not exist$/,
    );
    assert.match(
      refusal(() => envFile(path.join(web, ".env", "x"), false, 100, shares)).message,
      /is not in a folder: .*\.env is not one$/,
    );
  });

  it("a path in the fix is quoted for a shell: a space, or $(...), in a name stays a name", () => {
    tree();
    const odd = path.join(shares, "acme", "repos", "acme", "a b");
    fs.mkdirSync(odd);
    fs.symlinkSync(outside, path.join(odd, "$(id)"));
    assert.equal(
      refusal(() => envFile(path.join(odd, "$(id)", ".env"), false, 100, shares)).fix,
      `ls -l '${found(path.join(odd, "$(id)"))}'   (then import the .env by its own path, with no link in it)`,
    );
  });
});
