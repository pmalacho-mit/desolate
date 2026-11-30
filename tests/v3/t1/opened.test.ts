// T1. What a credential of desolate's may never be: an argument of a process on the Mac, where
// every macOS user reads every process's arguments (`ps -axo args`). `--open` (host/browser.ts)
// gives `open` the path of a file of the person's own, never the address; the approval page
// takes the code in it from a navigation that file makes (another site's, to the browser) and
// removes the file; a workspace's start (host/workspaces.ts) gives start.sh its link, token and
// all, on stdin. Each beside a control: a call with the address in its arguments shows it.
// And what was ever in a process list stops opening anything: a workspace's link token is new
// at each start of its VM, the pages' tokens at each `desolate bootstrap`.
//
// By hand, on a Mac with a second user: as that user, while the person runs each `--open`, a
// `desolate start` and a `desolate bootstrap`, watch every process's arguments:
//   while :; do ps -axww -o user=,args= | grep -E 'tkn=|signin=|#[0-9a-f]{32}|\.localhost:[0-9]+/\?' | grep -v grep; done
// Nothing may ever print: no `tkn=`, no `signin=`, no link `#<token>`, no address of desolate's
// with a query. (`open -a <browser> <path>/state/open/<name>.html` is what `--open` shows.)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createServer, request } from "node:http";
import type { Server } from "node:http";
import { connect, createServer as netServer } from "node:net";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-opened-"));
process.env.DESOLATE_HOME = home;
process.env.DESOLATE_EDITOR_PORT = "31597";
// A test run calls `open` through PATH (browser.ts): a stand-in for macOS's, first on PATH,
// writes down its arguments, one per line, and what the file it was given held when it ran.
// The browser is a folder of the person's own, as an application in /Applications is.
process.env.DESOLATE_TEST_RUN = "1";
const app = path.join(home, "Stand-in.app");
fs.mkdirSync(app, { mode: 0o755 });
process.env.DESOLATE_BROWSER = app;
const bin = path.join(home, "bin");
const said = path.join(home, "open-said");
fs.mkdirSync(bin);
// And for `sandbox-exec`, which a VM's start runs Lima under: it fails, as a boot that did not
// happen, after what the start does first.
fs.writeFileSync(path.join(bin, "sandbox-exec"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
// And for `limactl`: its `edit` (a resize) stands for a start beside it, which makes the VM's
// link token new while the edit runs.
fs.writeFileSync(
  path.join(bin, "limactl"),
  `#!/bin/bash\nif [[ " $* " == *" edit "* ]]; then node -e 'const fs = require("fs"); const f = process.argv[1]; const m = JSON.parse(fs.readFileSync(f, "utf8")); m.linkToken = "ef".repeat(16); fs.writeFileSync(f, JSON.stringify(m));' "$DESOLATE_HOME/lima/\${@: -1}/desolate.json"; fi\nexit 0\n`,
  { mode: 0o755 },
);
fs.writeFileSync(
  path.join(bin, "open"),
  `#!/bin/bash\nprintf '%s\\n' "$@" >>'${said}'\nfor a in "$@"; do [ -f "$a" ] && cat "$a" >>'${said}.page'; done\nexit 0\n`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;

const { browserApp, changeable, openInBrowser, openedPage } =
  await import("../../../release/host/browser.ts");
const { linkOnPort, signinReply } = await import("../../../release/host/daemon.ts");
const { codes } = await import("../../../release/host/signin.ts");
const { remakePages, retiredAt } = await import("../../../release/host/retired.ts");
const { approveToken } = await import("../../../release/host/approve-web.ts");
const { limaBackend } = await import("../../../release/host/vm/lima.ts");
const { accept, open } = await import("../../../release/shared/link.ts");
const realApp = fs.realpathSync(app);
const { handler: approvePage } = await import("../../../release/host/approve-web.ts");
const { handler: gitPage } = await import("../../../release/host/git-web.ts");
const { mint } = await import("../../../release/host/signin.ts");
const { startScript } = await import("../../../release/host/workspaces.ts");
const { sessionLine } = await import("../../../release/host/vm/lima.ts");

const APPROVE = "desolate-approve.localhost";
const GIT = "desolate-git.localhost";
const saidNow = () => (fs.existsSync(said) ? fs.readFileSync(said, "utf8") : "");
const pageNow = () =>
  fs.existsSync(`${said}.page`) ? fs.readFileSync(`${said}.page`, "utf8") : "";
const forget = () => fs.rmSync(said, { force: true }) ?? fs.rmSync(`${said}.page`, { force: true });

const servers: Server[] = [];
const serve = async (handle: Parameters<typeof createServer>[1]) => {
  const server = createServer(handle);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};
let approvePort = 0;
let gitPort = 0;
type Answer = { status: number; cookie: string; body: string };
const call = (port: number, host: string, url: string, headers: Record<string, string>) =>
  new Promise<Answer>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: url,
        headers: { host: `${host}:31597`, ...headers },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            cookie: String(res.headers["set-cookie"] ?? ""),
            body,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
/** Where a sign-in page sends the browser on (shared/page-key.ts). */
const nextOf = (body: string) =>
  /<meta name="desolate-next" content="([^"]*)">/.exec(body)?.[1]?.replace(/&amp;/g, "&");

// How each browser marks the navigation a file: page makes to the page (measured on this Mac
// for Chrome 157 and Firefox 158: Sec-Fetch-Site cross-site, no Origin, no Referer; Safari
// sends the same headers by the Fetch spec, and a browser with no fetch metadata sends none).
const fromFile = {
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
};
const SHAPES: [string, Record<string, string>][] = [
  ["Chrome or Firefox, from the file", fromFile],
  ["a browser that sends no fetch metadata", {}],
  ["the address typed, or given to open as before", { ...fromFile, "sec-fetch-site": "none" }],
];
const GIT_NEXT = `http://${GIT}:31597/?signin=${"9".repeat(48)}`;

before(async () => {
  // A page left by an `--open` whose code was never spent: the daemon's start removes it.
  fs.mkdirSync(path.dirname(openedPage("left")), { recursive: true });
  fs.writeFileSync(openedPage("left"), "left over");
  approvePort = await serve(approvePage({} as never, () => {}));
  gitPort = await serve(
    gitPage(
      () => assert.fail("no shell is asked for"),
      () => {},
    ),
  );
});
after(() => {
  for (const server of servers) server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("T1 --open gives open a file's path, never an address", () => {
  it("a page left by an --open before this daemon started is gone as it starts", () => {
    assert.equal(fs.existsSync(openedPage("left")), false);
  });

  it("open's arguments hold the browser's checked path and a file's; the address, its code and its query are only in the file (0600, in a folder of 0700)", async () => {
    forget();
    const code = mint("approve", GIT_NEXT);
    const url = `http://${APPROVE}:31597/?signin=${code}&repo=acme%2Fweb`;
    await openInBrowser(() => url);
    const args = saidNow().trimEnd().split("\n");
    assert.deepEqual(args, ["-a", realApp, openedPage(code)]);
    for (const part of [code, "signin", "?", "acme", APPROVE])
      assert.ok(!saidNow().includes(part), `not in open's arguments: ${part}`);
    assert.ok(
      !path.basename(openedPage(code)).includes(code),
      "its name is a digest, not the code",
    );
    assert.equal(fs.statSync(openedPage(code)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(openedPage(code))).mode & 0o777, 0o700);
    assert.equal(
      pageNow(),
      `<!doctype html><meta http-equiv="refresh" content="0;url=${url.replace(/&/g, "&amp;")}">\n`,
    );
    // Control: `open -a <browser> <address>` puts all of it in them, as the stand-in shows.
    forget();
    spawnSync("open", ["-a", realApp, url]);
    assert.ok(saidNow().includes(code), "the address as an argument carries the code");
  });

  it("an address with no code (the editor's, its token its own) goes by a file too; a newer one removes the older, and leaves sign-in pages alone", async () => {
    forget();
    const dir = path.dirname(openedPage(""));
    const editorFiles = () => fs.readdirSync(dir).filter((f) => f.startsWith("editor-"));
    const signin = mint("approve", GIT_NEXT);
    await openInBrowser(() => `http://${APPROVE}:31597/?signin=${signin}`);
    const token = "7".repeat(48);
    await openInBrowser(() => `http://web-one-editor-abc123.localhost:31597/?tkn=${token}`);
    assert.ok(!saidNow().includes(token));
    assert.ok(pageNow().includes(`?tkn=${token}`), "the token is in the file alone");
    const first = editorFiles();
    assert.equal(first.length, 1, "control: the first editor's file is there");
    await openInBrowser(
      () => `http://web-two-editor-def456.localhost:31597/?tkn=${"8".repeat(48)}`,
    );
    const second = editorFiles();
    assert.equal(second.length, 1);
    assert.notEqual(second[0], first[0], "the older editor's file is gone");
    assert.ok(fs.existsSync(openedPage(signin)), "a sign-in page waits for its code");
  });

  it("the browser by the path checked; one another user who is not an admin could have changed is refused, and no code is made for it", async () => {
    assert.equal(browserApp(app), realApp, "control: a folder of the person's own");
    assert.throws(
      () => browserApp("No Such Browser"),
      /\/Applications\/No Such Browser\.app is not there/,
    );
    const shaky = path.join(home, "Shaky.app");
    fs.mkdirSync(shaky);
    for (const [mode, why] of [
      [0o777, /may be changed by every user of this Mac/],
      [0o775, /may be changed by its group \(\d+\), which is not admin/],
    ] as const) {
      fs.chmodSync(shaky, mode);
      assert.throws(() => browserApp(shaky), why);
    }
    const open = path.join(home, "open-to-all");
    fs.mkdirSync(path.join(open, "In.app"), { recursive: true });
    fs.chmodSync(open, 0o777);
    assert.throws(
      () => browserApp(path.join(open, "In.app")),
      /open-to-all may be changed by every user/,
    );
    process.env.DESOLATE_BROWSER = shaky;
    let asked = false;
    await assert.rejects(
      openInBrowser(() => ((asked = true), "http://x.localhost/")),
      /may be changed/,
    );
    assert.equal(asked, false, "the address (and its code) is never asked for");
    process.env.DESOLATE_BROWSER = app;
  });
});

describe("T1 the approval page takes a code from a navigation a file made, and only a code", () => {
  for (const [shape, headers] of SHAPES)
    it(`${shape}: signed in, sent on, and the file removed as the code is spent`, async () => {
      const code = mint("approve", GIT_NEXT);
      await openInBrowser(() => `http://${APPROVE}:31597/?signin=${code}`);
      assert.ok(fs.existsSync(openedPage(code)), "control: the file is there before");
      const answer = await call(approvePort, APPROVE, `/?signin=${code}`, headers);
      assert.equal(answer.status, 200, answer.body);
      assert.match(
        answer.cookie,
        /^desolate_approve_[0-9a-f]{12}=[0-9a-f]{64}; HttpOnly; SameSite=Strict/,
      );
      assert.equal(nextOf(answer.body), GIT_NEXT);
      assert.equal(fs.existsSync(openedPage(code)), false, "removed when spent");
      const again = await call(approvePort, APPROVE, `/?signin=${code}`, headers);
      assert.equal(again.status, 403, "once");
      assert.equal(again.cookie, "");
    });

  it("another site's request, without this daemon's code or not as a page: nothing, and the code is not spent", async () => {
    const code = mint("approve", GIT_NEXT);
    const refusals: [string, string, Record<string, string>, number][] = [
      ["a guess, from a site", `/?signin=${"a".repeat(48)}`, fromFile, 403],
      ["a code of another length", `/?signin=${code.slice(1)}`, fromFile, 403],
      [
        "the code, in a frame",
        `/?signin=${code}`,
        { ...fromFile, "sec-fetch-dest": "iframe" },
        403,
      ],
      [
        "the code, by a site's fetch",
        `/?signin=${code}`,
        { ...fromFile, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
        403,
      ],
      [
        "the code, by a site's image",
        `/?signin=${code}`,
        { ...fromFile, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
        403,
      ],
      [
        "the code, from another origin",
        `/?signin=${code}`,
        { ...fromFile, origin: "http://evil.example" },
        403,
      ],
      ["the code, from an opaque origin", `/?signin=${code}`, { ...fromFile, origin: "null" }, 403],
      ["a token beside no code, from a site", `/?tkn=${"b".repeat(48)}`, fromFile, 403],
    ];
    for (const [what, url, headers, status] of refusals) {
      const answer = await call(approvePort, APPROVE, url, headers);
      assert.equal(answer.status, status, what);
      assert.equal(answer.cookie, "", what);
    }
    const otherName = await call(
      approvePort,
      "desolate-approve.localhost.evil.example",
      `/?signin=${code}`,
      fromFile,
    );
    assert.equal(otherName.status, 421);
    // Control: none of those spent it. The browser's own navigation still signs in.
    assert.equal((await call(approvePort, APPROVE, `/?signin=${code}`, fromFile)).status, 200);
  });

  it("git --open's chain ends on the git terminal, on its repository (signin.ts makes it)", async () => {
    const git = mint("git", "/?repo=acme%2Fweb");
    const there = await call(gitPort, GIT, `/?signin=${git}`, fromFile);
    assert.equal(there.status, 200);
    assert.match(there.cookie, /^desolate_git_/);
    assert.equal(nextOf(there.body), "/?repo=acme%2Fweb");
  });
});

describe("T1 what a process list ever showed opens nothing after the next start or bootstrap", () => {
  it("bootstrap makes the pages' tokens new: the approval page's token from before is refused after; control: it signed in before, and the new one does", async () => {
    const old = approveToken();
    assert.equal((await call(approvePort, APPROVE, `/?tkn=${old}`, {})).status, 200, "control");
    const retiring = retiredAt();
    assert.equal(remakePages(), true, "a token was there to make new");
    assert.equal(retiredAt(), retiring, "no retiring recorded: no editor's token is made again");
    assert.equal((await call(approvePort, APPROVE, `/?tkn=${old}`, {})).status, 403);
    const made = approveToken();
    assert.notEqual(made, old);
    assert.equal((await call(approvePort, APPROVE, `/?tkn=${made}`, {})).status, 200);
  });

  it("a VM's start makes its link token new: the guest with the token from before is refused by the host; control: before the start it linked, and reading it again changes nothing", async () => {
    const name = "dsl-x-acme-w1";
    const meta = path.join(home, "lima", name, "desolate.json");
    fs.mkdirSync(path.dirname(meta), { recursive: true });
    // A stopped VM, as Lima's files say; its boot (sandbox-exec, a stand-in that fails) comes
    // after the token is made new.
    fs.writeFileSync(path.join(home, "lima", name, "lima.yaml"), "");
    const before = "ab".repeat(16);
    fs.writeFileSync(
      meta,
      JSON.stringify({
        spec: { name, shares: [], sockets: [], egress: "open" },
        sshPort: 1,
        linkPort: 40123,
        linkToken: before,
      }),
    );
    const b = limaBackend("darwin");
    const linked = async (guestToken: string) => {
      const server = netServer();
      const hostToken = b.link(name).token!;
      const port = await new Promise<number>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
      );
      const host = new Promise<Buffer | null>((resolve) =>
        server.once("connection", (socket) => void accept(socket, hostToken, 2000).then(resolve)),
      );
      const guest = connect(port, "127.0.0.1");
      await new Promise((resolve) => guest.once("connect", resolve));
      const [guestSaid, hostSaid] = await Promise.all([open(guest, guestToken, 2000), host]);
      guest.destroy();
      server.close();
      return guestSaid && hostSaid !== null;
    };
    assert.equal(await linked(before), true, "control: the token of this run links");
    assert.equal(
      b.link(name).token,
      before,
      "reading it (a daemon restarted, a bootstrap) changes nothing",
    );
    await assert.rejects(b.start(name), /could not start/);
    const after = b.link(name).token!;
    assert.notEqual(after, before);
    assert.match(after, /^[0-9a-f]{32}$/);
    assert.equal(await linked(before), false, "the token from before the start");
    assert.equal(await linked(after), true, "control: the new one links");
    assert.equal(b.link(name).hostPort, 40123, "its port is the same");
  });

  it("a start asked of a VM that is running leaves its token as it is (its guest holds it)", async () => {
    const name = "dsl-x-acme-w2";
    const dir = path.join(home, "lima", name);
    fs.mkdirSync(dir, { recursive: true });
    const before = "cd".repeat(16);
    fs.writeFileSync(
      path.join(dir, "desolate.json"),
      JSON.stringify({
        spec: { name, shares: [], sockets: [], egress: "open" },
        sshPort: 1,
        linkPort: 40124,
        linkToken: before,
      }),
    );
    // Running, as Lima's files say: its host agent and driver alive, its socket answering.
    fs.writeFileSync(path.join(dir, "lima.yaml"), "");
    for (const pid of ["ha.pid", "vz.pid"])
      fs.writeFileSync(path.join(dir, pid), `${process.pid}\n`);
    const agent = netServer();
    await new Promise<void>((resolve) => agent.listen(path.join(dir, "ha.sock"), resolve));
    try {
      const b = limaBackend("darwin");
      await b.start(name).catch(() => {});
      assert.equal(b.link(name).token, before);
      // Control: stopped, the same start makes it new.
      agent.close();
      fs.rmSync(path.join(dir, "ha.pid"));
      await b.start(name).catch(() => {});
      assert.notEqual(b.link(name).token, before);
    } finally {
      agent.close();
    }
  });
});

describe("T1 a workspace's start gives start.sh its link on stdin", () => {
  it("the Mac's ssh line holds no link token; stdin holds the link; control: the link as an argument is in it", async () => {
    const token = "c0ffee".repeat(5) + "00";
    const link = `tcp:192.168.5.2:40123#${token}`;
    const made: { argv: string[]; options: Record<string, unknown> }[] = [];
    const recorder = {
      exec: async (_vm: string, argv: string[], options = {}) => {
        made.push({ argv, options });
        return { code: 0, stdout: "", stderr: "" };
      },
      link: () => ({ guest: link }),
    };
    await startScript(recorder, "dsl-x-acme-w1", 300_000);
    await startScript(recorder, "dsl-x-acme-w1", 300_000, "docker");
    for (const { argv, options } of made) {
      const line = sessionLine(argv, options, { sudo: true, totalMs: 300_000 });
      assert.ok(!line.includes(token), line);
      assert.ok(!line.includes("192.168.5.2"), line);
      assert.equal(options.input, `${link}\n`);
      assert.equal(options.root, true);
    }
    assert.equal(made[1]!.argv.at(-1), "docker");
    const asArgument = [...made[0]!.argv, link];
    assert.ok(
      sessionLine(asArgument, {}, { sudo: true }).includes(token),
      "control: the link as an argument",
    );
  });
});

describe("T1 the page file and its folder are the person's own, whatever was there", () => {
  it("a file or a link already at the page's path is not written through: the open fails, and what it points to is untouched", async () => {
    const code = mint("approve", GIT_NEXT);
    const elsewhere = path.join(home, "elsewhere.txt");
    fs.writeFileSync(elsewhere, "the person's own\n");
    fs.mkdirSync(path.dirname(openedPage(code)), { recursive: true });
    fs.symlinkSync(elsewhere, openedPage(code));
    await assert.rejects(
      openInBrowser(() => `http://${APPROVE}:31597/?signin=${code}`),
      /EEXIST/,
    );
    assert.equal(fs.readFileSync(elsewhere, "utf8"), "the person's own\n");
  });

  it("an open/ folder that is there already, wider, is put back to 0700", async () => {
    const dir = path.dirname(openedPage(""));
    fs.chmodSync(dir, 0o755);
    await openInBrowser(() => `http://${APPROVE}:31597/?signin=${mint("approve", GIT_NEXT)}`);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  });

  it("an application owned by a user who is not an admin is refused; control: root's, or the person's", () => {
    const nobody = Number(spawnSync("id", ["-u", "nobody"], { encoding: "utf8" }).stdout.trim());
    assert.ok(
      Number.isInteger(nobody) && nobody !== process.getuid!(),
      "a user who is not the person",
    );
    const dir = { mode: 0o40755, gid: 0 };
    assert.match(
      String(changeable("/Applications/X.app", { ...dir, uid: nobody })),
      /belongs to a user who is not an admin/,
    );
    assert.equal(changeable("/Applications/X.app", { ...dir, uid: 0 }), null);
    assert.equal(changeable("/Applications/X.app", { ...dir, uid: process.getuid!() }), null);
  });
});

describe("T1 the daemon's sign-in: a code only for a page the browser is sent to", () => {
  for (const [to, made, toldRoot] of [
    [undefined, 2, 1],
    ["approvals", 1, 0],
    ["git", 2, 0],
  ] as const)
    it(`${to ?? "ui"} --open: ${made} code(s) of the host's, and the root told of a dashboard code ${toldRoot} time(s)`, async () => {
      const set = codes();
      let minted = 0;
      const counting = {
        mint: (page: "approve" | "git", next: string) => (minted++, set.mint(page, next)),
      };
      let told = 0;
      const reply = await signinReply(
        { to, repo: "acme/web" },
        async () => void told++,
        31597,
        counting,
      );
      assert.equal(reply.ok, true);
      assert.equal(minted, made);
      assert.equal(told, toldRoot);
    });

  it("a root that refuses the dashboard's code: no link at all, and no code of the host's made", async () => {
    let minted = 0;
    const set = codes();
    const reply = await signinReply(
      {},
      async () => Promise.reject(new Error("root is down")),
      31597,
      {
        mint: (page: "approve" | "git", next: string) => (minted++, set.mint(page, next)),
      },
    );
    assert.deepEqual(reply, {
      ok: false,
      error: "the dashboard did not take its sign-in code (root is down)",
    });
    assert.equal(minted, 0);
  });
});

describe("T1 a link connection proven with a token carries nothing once that token is replaced", () => {
  const TOKEN_A = "1a".repeat(16);
  const TOKEN_B = "2b".repeat(16);
  const links: { close: () => void }[] = [];
  after(() => links.forEach((link) => link.close()));
  /** The daemon's link on a loopback port, carrying to an echo; the guest's end, as wsd's relay. */
  const linkWith = async (token: () => string) => {
    const port = linkOnPort(token, (client, rest) => {
      client.write(rest);
      client.pipe(client);
    });
    const at = await new Promise<number>((resolve) =>
      port.server.listen(0, "127.0.0.1", () =>
        resolve((port.server.address() as AddressInfo).port),
      ),
    );
    const guest = async (proof: string, beforeProof?: () => void) => {
      const socket = connect(at, "127.0.0.1");
      await new Promise((resolve) => socket.once("connect", resolve));
      if (beforeProof) socket.once("data", beforeProof);
      const proven = await open(socket, proof, 2000);
      return { socket, proven };
    };
    const sockets: import("node:net").Socket[] = [];
    const held = async (proof: string, beforeProof?: () => void) => {
      const g = await guest(proof, beforeProof);
      sockets.push(g.socket);
      return g;
    };
    // Whatever a test found, nothing it opened outlives it.
    const close = () => {
      for (const socket of sockets) socket.destroy();
      port.drop();
      port.server.close();
    };
    links.push({ close });
    return { port, guest: held, close };
  };
  const echoes = (socket: import("node:net").Socket) =>
    new Promise<string>((resolve) => {
      let got = "";
      socket.on("data", (chunk: Buffer) => (got += chunk.toString()));
      socket.once("close", () => resolve(got));
      socket.write("ping");
      setTimeout(() => resolve(got), 300);
    });

  it(
    "control: proven with the token of this run, it keeps carrying",
    { timeout: 10_000 },
    async () => {
      const link = await linkWith(() => TOKEN_A);
      const { socket, proven } = await link.guest(TOKEN_A);
      assert.equal(proven, true);
      assert.equal(await echoes(socket), "ping");
      assert.equal(await echoes(socket), "pingping".slice(4), "and again");
      socket.destroy();
      link.close();
    },
  );

  it(
    "the token made new and the link's connections dropped (a start, before its boot): the held socket is closed and a write on it carries nothing; a new one with the old token is refused",
    { timeout: 10_000 },
    async () => {
      let current = TOKEN_A;
      const link = await linkWith(() => current);
      const { socket, proven } = await link.guest(TOKEN_A);
      assert.equal(proven, true);
      // Carried first (the host has the proof): only then is the token made new.
      assert.equal(await echoes(socket), "ping", "control: carried before the change");
      current = TOKEN_B;
      link.port.drop();
      assert.equal(await echoes(socket), "");
      assert.equal((await link.guest(TOKEN_A)).proven, false);
      const fresh = await link.guest(TOKEN_B);
      assert.equal(fresh.proven, true, "control: the new token links");
      assert.equal(await echoes(fresh.socket), "ping");
      fresh.socket.destroy();
      link.close();
    },
  );

  it(
    "a handshake that straddles the change (begun with the old token, its proof arriving after) is refused",
    { timeout: 10_000 },
    async () => {
      let current = TOKEN_A;
      const link = await linkWith(() => current);
      // The host's answer arrives; the token is made new before the guest's proof is sent.
      const { socket, proven } = await link.guest(TOKEN_A, () => void (current = TOKEN_B));
      assert.equal(proven, true, "the guest proved, as far as it knows");
      assert.equal(await echoes(socket), "", "and the host carried nothing");
      link.close();
    },
  );
});

describe("T1 every writer of a VM's record reads it again under the one lock", () => {
  it("a resize beside a start keeps the token the start made, not the one it read before; and its own change", async () => {
    const name = "dsl-x-acme-w3";
    const dir = path.join(home, "lima", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "desolate.json"),
      JSON.stringify({
        spec: { name, shares: [], sockets: [], egress: "open", cpus: 2, memoryMiB: 2048 },
        sshPort: 1,
        linkPort: 40125,
        linkToken: "cd".repeat(16),
      }),
    );
    const b = limaBackend("darwin");
    await b.resize!(name, { cpus: 4, memoryMiB: 4096, diskGiB: 0 });
    const record = JSON.parse(fs.readFileSync(path.join(dir, "desolate.json"), "utf8")) as {
      linkToken: string;
      spec: { cpus: number };
    };
    assert.equal(record.linkToken, "ef".repeat(16), "the start's token stays");
    assert.equal(record.spec.cpus, 4, "control: the resize's own change is there");
  });
});
