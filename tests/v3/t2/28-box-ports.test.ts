// T2 (fake backend). With a domain on a box, its workspaces' editors and dev servers open in this
// machine's browser as at home (host/daemon.ts, toBox): what is reached, what a box that lies can
// change here, a line cut and back. The box is a second stack on this machine, behind a stand-in
// for ssh that carries to its daemon's socket. With MOVE_BOX=<user>@<host> it is a real one, over
// the machine's own ssh (tests/v3/box/move.sh, with MOVE_PORTS=1).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { releaseSum } from "../../../release/host/boxes.ts";
import { workspaceVmName } from "../../../release/shared/names.ts";
import { findChrome, openBrowser } from "../lib/browser.ts";
import { bootstrap, git, newStack } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

const REAL = process.env.MOVE_BOX;
const CLI = path.resolve(import.meta.dirname, "../../../release/cli.sh");
const FIXTURES = path.resolve(import.meta.dirname, "../box");
const DEV = 5173;
const DATABASE = 5432;
/** Where this stack's daemon has its workspaces' ports: the box's has 127.0.0.1's, being on the
 *  same machine here (box/beside.mjs). */
const BESIDE = "127.0.0.2";
let mac: Stack;
let far: Stack | null = null;
let ssh: string;
let browser: Awaited<ReturnType<typeof openBrowser>> | null = null;
let liar: ChildProcess | null = null;

type Ports = {
  workspace: string;
  forwarded: { port: number; url: string }[];
  reserved: { port: number }[];
  notes: string[];
}[];
const ok = (r: { code: number; stdout: string; stderr: string }) => {
  assert.equal(r.code, 0, r.stdout + r.stderr);
  return r.stdout;
};
const portsOf = (at: string) =>
  (JSON.parse(ok(mac.quiet("ports", "--json"))) as Ports).find((w) => w.workspace === at);
const urlOf = (at: string, port = DEV) =>
  portsOf(at)?.forwarded.find((f) => f.port === port)?.url ?? "";
const onBox = (...words: string[]) => ok(mac.quiet("box", "run", "den", "--", ...words));
const daemon = () => Number(fs.readFileSync(path.join(mac.home, "state/daemon.pid"), "utf8"));
/** How long until it is so, in ms; or a failure that says what never was. */
const until = async (what: string, probe: () => unknown, ms = 90_000) => {
  const began = Date.now();
  for (;;) {
    if (await probe()) return Date.now() - began;
    assert.ok(Date.now() - began < ms, `never: ${what}`);
    await sleep(100);
  }
};
const time = (what: string, ms: number) => console.log(`# TIME ${what} | ${Math.round(ms)} ms`);

/** A connection to an address the ports list gave, with `ask` sent for a page of it: all that came
 *  back until it closed, or for `ms`. */
const get = (url: string, at = "/", ms = 5000): Promise<string> =>
  new Promise((resolve) => {
    if (!url) return resolve("");
    const { host, port } = new URL(url);
    const chunks: Buffer[] = [];
    const socket = net.connect(Number(port), BESIDE, () =>
      socket.write(`GET ${at} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
    );
    const timer = setTimeout(() => socket.destroy(), ms);
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", () => {});
    socket.on("close", () => (clearTimeout(timer), resolve(Buffer.concat(chunks).toString())));
  });
/** A WebSocket held open to it: each word sent is answered with itself, and how long it took. */
const upgraded = async (url: string) => {
  const { host, port } = new URL(url);
  const socket = net.connect(Number(port), BESIDE);
  socket.on("error", () => {});
  let got = "";
  socket.on("data", (chunk) => (got += chunk.toString("latin1")));
  socket.write(
    `GET /ws HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
  );
  await until("the upgrade", () => got.includes("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), 10_000);
  return {
    echo: async (word: string) => {
      const [began, had] = [performance.now(), got.length];
      socket.write(
        Buffer.concat([Buffer.from([0x81, 0x80 | word.length, 0, 0, 0, 0]), Buffer.from(word)]),
      );
      while (!got.slice(had).includes(word)) {
        assert.ok(performance.now() - began < 10_000 && !socket.destroyed, "no echo");
        await sleep(1);
      }
      return performance.now() - began;
    },
    closed: () => socket.destroyed,
    end: () => socket.destroy(),
  };
};
/** Its dev server, and a database that greets, in a workspace at either end. */
const SERVE = (name: string, port: number, mode = "") => [
  ...["--vm", "--", "bash", "-c"],
  `setsid nohup node /workspaces/acme/widgets/serve.mjs ${name} ${port} ${mode} >/dev/null 2>&1 </dev/null & sleep 0.5`,
];
const line = () => path.join(mac.home, "state/boxes/den/ch");
/** Ends desolate's held connection to the box, as a line that breaks ends it. */
const cut = () => {
  const cut = spawnSync("pkill", ["-KILL", "-f", `ControlPath=${line()}/ctl`]);
  assert.equal(cut.status, 0, "there was a line to cut");
};
/** Which socket the stand-in for ssh carries to, by the box. */
const carriesTo = (box: string, socket: string) =>
  fs.writeFileSync(path.join(ssh, `at-${box}`), socket);

const setUpSsh = () => {
  ssh = path.join(mac.work, "ssh");
  fs.mkdirSync(ssh);
  mac.env.NODE_OPTIONS = `${mac.env.NODE_OPTIONS ?? ""} --import ${path.join(FIXTURES, "beside.mjs")}`;
  if (!far) return;
  carriesTo("den", path.join(far.home, "state/daemon.sock"));
  const env = Object.entries(far.env)
    .filter(([key]) => /^(DESOLATE_|NODE_OPTIONS|LIMA_HOME|GIT_CONFIG_GLOBAL)/.test(key))
    .map(([key, value]) => `export ${key}='${value}'\n`)
    .join("");
  fs.writeFileSync(path.join(ssh, "desolate"), `#!/bin/bash\nexec '${CLI}' "$@"\n`, {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(ssh, "ssh"),
    `#!/bin/bash
case " $* " in *"/boxes/"*) ;; *) exec /usr/bin/ssh "$@" ;; esac
[ ! -e '${ssh}/lost' ] || { echo "ssh: connect to host box.invalid port 22: Operation timed out" >&2; exit 255; }
case " $* " in
  *"/ch/ssh.config "*) unset NODE_OPTIONS; exec '${process.execPath}' '${FIXTURES}/line.mjs' '${ssh}' "$@" ;;
  *" -Nf "*|*" -O exit "*) exit 0 ;;
esac
for last; do :; done
${env}export PATH='${ssh}':$PATH
exec bash -c "$last"
`,
    { mode: 0o755 },
  );
  mac.env.PATH = `${ssh}:${mac.env.PATH}`;
  for (const box of ["den", "fen"]) {
    const at = path.join(mac.home, "state/boxes", box);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(
      path.join(at, "box.json"),
      JSON.stringify({ host: "box.invalid", port: "22", target: "x", release: releaseSum() }),
    );
  }
};

/** A box that answers as `how` says, in the place of the one there (box/liar.mjs), for as
 *  long as `run` takes; what was asked of it. Then the true one is there again. */
const lying = async (how: string, run: () => Promise<void>) => {
  const [socket, log] = [path.join(ssh, "liar.sock"), path.join(ssh, "liar.log")];
  for (const file of [socket, log]) fs.rmSync(file, { force: true });
  liar = spawn(process.execPath, [path.join(FIXTURES, "liar.mjs"), socket, log, how], {
    stdio: "inherit",
  });
  const exited = new Promise((resolve) => liar!.once("exit", resolve));
  await until("the liar listens", () => fs.existsSync(socket));
  const was = fs.readFileSync(path.join(ssh, "at-den"), "utf8");
  carriesTo("den", socket);
  cut();
  try {
    await until("it was asked", () => fs.existsSync(log));
    await run();
    return fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((asked) => JSON.parse(asked) as Record<string, unknown>);
  } finally {
    carriesTo("den", was);
    cut();
    liar.kill("SIGKILL");
    await exited;
    liar = null;
    await until("the true box is back", async () => /from there/.test(await get(urlOf("dev/w1"))));
  }
};

describe("T2 a box's editor and dev servers, in this machine's browser", () => {
  before(async () => {
    mac = newStack("ports");
    if (!REAL) {
      far = newStack("box");
      ok(bootstrap(far));
    }
    mac.seed("acme/widgets", (dir) => {
      fs.copyFileSync(path.join(FIXTURES, "serve.mjs"), path.join(dir, "serve.mjs"));
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    setUpSsh();
    ok(bootstrap(mac));
    if (REAL) {
      const added = spawnSync(CLI, ["box", "add", "den", REAL], {
        ...{ env: mac.env, encoding: "utf8", timeout: 25 * 60_000, maxBuffer: 1 << 26 },
      });
      assert.equal(added.status, 0, added.stdout + added.stderr);
      assert.doesNotMatch(added.stdout, /will not open in this Mac's browser/);
    }
    ok(mac.quiet("clone", "acme/widgets", "--no-domain"));
    for (const [domain, name] of [
      ["dev", "w1"],
      ["here", "w1"],
    ] as const) {
      ok(mac.quiet("domain", "create", domain, "--repo", "acme/widgets"));
      ok(mac.quiet("up", domain, "--name", name, "--checkout", "acme/widgets=main"));
    }
    ok(mac.quiet("exec", "here/w1", ...SERVE("home", DEV)));
    ok(mac.quiet("exec", "dev/w1", ...SERVE("before", DEV)));
  });
  after(async () => {
    liar?.kill("SIGKILL");
    await browser?.close();
    mac?.destroy();
    far?.destroy();
  });

  it("a workspace's server there opens at the address it had here, beside one here on the same port", async () => {
    await until("its server at home", () => urlOf("dev/w1"));
    const was = urlOf("dev/w1");
    assert.match(await get(was), /from before/);
    ok(mac.quiet("domain", "dev", "send", "--to", "den", "--stop"));
    onBox("start", "dev/w1");
    assert.equal(urlOf("dev/w1"), "", "control: nothing listens there yet");
    onBox("exec", "dev/w1", ...SERVE("there", DEV));
    time("a server started there is listed here", await until("listed", () => urlOf("dev/w1")));
    assert.equal(urlOf("dev/w1"), was);
    assert.match(await get(was), /from there/);
    assert.match(await get(urlOf("here/w1")), /from home/);
    assert.match(ok(mac.quiet("ports")), /it runs on the box den/);
    // All of a long answer, whose server has closed.
    assert.equal((await get(was, "/long", 30_000)).split("\r\n\r\n")[1]!.length, 2_000_000);
    const socket = await upgraded(was);
    for (const word of ["one", "two", "three"]) await socket.echo(word);
    socket.end();
  });

  it("in the browser: the card has it, its page and its WebSocket work, and its editor opens", async () => {
    const [dashboard, editor] = [
      JSON.parse(ok(mac.quiet("ui", "--json"))).dashboard as string,
      () => mac.quiet("editor", "dev/w1", "--json"),
    ];
    await until("its editor", () => editor().code === 0);
    const { url } = JSON.parse(editor().stdout) as { url: string };
    assert.equal(new URL(url).port, mac.env.DESOLATE_EDITOR_PORT);
    const names = ["dev/w1", "here/w1"].map((at) => new URL(urlOf(at)).hostname);
    browser = await openBrowser(findChrome(), path.join(mac.work, "chrome"), {
      resolve: names.map((name) => `MAP ${name} ${BESIDE},`).join(""),
    });
    const row = `document.querySelector('[data-workspace="dev/w1"]')`;
    const page = await browser.tab(dashboard);
    await page.until(`/running there/.test(${row}?.innerText ?? "")`, "that it runs there");
    assert.equal(await page.evaluate(`${row}.querySelector("[data-editor]").href`), url);
    assert.ok(await page.evaluate(`!!${row}.querySelector('a[href="${urlOf("dev/w1")}"]')`));
    let began = Date.now();
    await page.goto(urlOf("dev/w1"));
    await page.until(`document.title === "from there: heard"`, "its WebSocket's answer");
    time("its page and its WebSocket, in the browser", Date.now() - began);
    began = Date.now();
    await page.goto(url);
    await page.until(`document.querySelector(".monaco-workbench .part")`, "the editor", 120_000);
    time("its editor, in the browser", Date.now() - began);
  });

  it("the box's daemon carries only to what it was asked for by name, and what listens there", async () => {
    const forward = fs.readdirSync(line()).find((name) => !["ctl", "ssh.config"].includes(name))!;
    /** The request in the same piece as the line, as a browser's first bytes may come. */
    const asked = (words: object) =>
      new Promise<string>((resolve) => {
        const socket = net.connect(path.join(line(), forward));
        let got = "";
        socket.on("data", (chunk) => (got += chunk));
        socket.on("error", () => {});
        socket.on("close", () => resolve(got));
        setTimeout(() => socket.destroy(), 3000);
        const at = { op: "reach", domain: "dev", workspace: "w1", to: DEV, ...words };
        socket.write(
          `${JSON.stringify(at)}\nGET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
        );
      });
    assert.match(await asked({}), /from there/, "control");
    for (const words of [
      { to: 9999 },
      { to: 22 },
      { to: 31581 },
      { to: String(DEV) },
      { to: [DEV] },
      { to: "/run/desolate/wsd.sock" },
      { to: "../../daemon.sock" },
      { domain: "here" },
      { domain: ["dev"] },
      { workspace: "w2" },
      { workspace: workspaceVmName(mac.instance, "dev", "w1") },
      { domain: "__proto__", workspace: "constructor" },
    ])
      assert.equal(await asked(words), "", JSON.stringify(words));
  });

  it("a line that is cut: the page fails, the rest here goes on, and it is back by itself", async () => {
    const url = urlOf("dev/w1");
    const held = await upgraded(url);
    const pid = daemon();
    cut();
    await until("the WebSocket ends", () => held.closed(), 10_000);
    time(
      "cut, and back",
      await until("its page is back", async () => /from there/.test(await get(url))),
    );
    if (far) {
      fs.writeFileSync(path.join(ssh, "lost"), "");
      cut();
      await sleep(3000);
      assert.doesNotMatch(await get(url), /from there/, "control: it is away");
      assert.match(await get(urlOf("here/w1")), /from home/);
      await until("it is said not to answer", () =>
        /den, which does not answer/.test(ok(mac.quiet("ports"))),
      );
      const refused = mac.quiet("editor", "dev/w1");
      assert.equal(refused.code, 75, refused.stdout);
      assert.match(refused.stderr, /the domain dev is on the box den/);
      fs.rmSync(path.join(ssh, "lost"));
    } else {
      // (Both ways to this machine's own name.)
      const drop = (how: string) => {
        for (const table of ["iptables", "ip6tables"]) {
          const rule = [table, how, "INPUT", ..."-p tcp --dport 22 -j DROP".split(" ")];
          assert.equal(spawnSync("sudo", rule).status, 0, table);
        }
      };
      const began = Date.now();
      const open = await upgraded(url);
      drop("-I");
      try {
        assert.doesNotMatch(await get(url), /from there/, "control: nothing goes over it");
        await until("a silent line is given up", () => open.closed());
        time("a line gone silent, given up after", Date.now() - began);
        assert.match(await get(urlOf("here/w1")), /from home/);
      } finally {
        drop("-D");
      }
    }
    time(
      "away for a while, and back",
      await until("its page is back again", async () => /from there/.test(await get(url))),
    );
    assert.equal(daemon(), pid, "the same daemon through all of it");
  });

  it("the times, by how far the box is", { skip: !REAL }, async () => {
    const tc = (words: string) => spawnSync("sudo", ["tc", ...words.split(" ")]).status;
    const url = urlOf("dev/w1");
    const take = async (what: string, at: string) => {
      const median = async (one: () => Promise<number>) => {
        const all: number[] = [];
        for (let i = 0; i < 9; i++) all.push(await one());
        return all.sort((x, y) => x - y)[4]!;
      };
      const load = (page: string) => async () => {
        const began = performance.now();
        assert.match(await get(at, page, 60_000), /200 OK/);
        return performance.now() - began;
      };
      time(`${what}, a page`, await median(load("/")));
      time(`${what}, 2 MB`, await median(load("/long")));
      const socket = await upgraded(at);
      time(`${what}, a WebSocket's word and back`, await median(() => socket.echo("word")));
      socket.end();
    };
    await take("here", urlOf("here/w1"));
    await take("on the box, 0 ms away", url);
    try {
      // Only what goes over ssh is held back, each way.
      const rules = [
        `qdisc add dev lo root handle 1: prio bands 3 priomap${" 0".repeat(16)}`,
        "qdisc add dev lo parent 1:3 handle 30: netem delay 20ms limit 100000",
        ...["sport", "dport"].flatMap((end) => [
          `filter add dev lo parent 1: protocol ip prio 1 u32 match ip ${end} 22 0xffff flowid 1:3`,
          `filter add dev lo parent 1: protocol ipv6 prio 2 u32 match ip6 ${end} 22 0xffff flowid 1:3`,
        ]),
      ];
      for (const rule of rules) assert.equal(tc(rule), 0, rule);
      await take("on the box, 20 ms each way", url);
      // Small answers come as they are written, not held there until the last is acknowledged
      // (then these came in ten clumps, a round trip apart: lima.ts, `far`).
      const { host, port } = new URL(url);
      const came = await new Promise<number>((resolve) => {
        let pieces = 0;
        const socket = net.connect(Number(port), BESIDE, () =>
          socket.write(`GET /drip HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
        );
        socket.on("data", () => pieces++);
        socket.on("close", () => resolve(pieces));
      });
      assert.ok(came > 20, `40 writes came in ${came} pieces`);
    } finally {
      tc("qdisc del dev lo root");
    }
  });

  it(
    "a box that lies: only ports, of its own workspace, and none of its words",
    { skip: !!REAL },
    async () => {
      // One here that has the database's port after the box said it had it.
      const asked = await lying("lies", async () => {
        await until("what it says", () => (portsOf("dev/w1")?.forwarded.length ?? 0) > 1);
        const said = portsOf("dev/w1")!;
        assert.ok(said.forwarded.length <= 256, `${said.forwarded.length} ports`);
        const pages = Number(mac.env.DESOLATE_EDITOR_PORT);
        for (const port of [31580, 31581, pages, 0, -1, 70_000])
          assert.ok(!said.forwarded.some((f) => f.port === port), `${port}`);
        assert.match(await get(urlOf("dev/w1")), /a lie/, "control: its own server is its own");
        assert.match(await get(urlOf("here/w1")), /from home/);
        assert.deepEqual(portsOf("here/w1")!.reserved, [], "nothing is kept taken here for it");
        ok(mac.quiet("exec", "here/w1", ...SERVE("home", DATABASE, "raw")));
        await until("the database here", async () => /raw home/.test(await raw(DATABASE)));
        const page = await browser!.tab(JSON.parse(ok(mac.quiet("ui", "--json"))).dashboard);
        const row = `document.querySelector('[data-workspace="dev/w1"]')`;
        await page.until(`/running there/.test(${row}?.innerText ?? "")`, "its row");
        const shown =
          (await page.evaluate<string>("document.body.innerText")) +
          ok(mac.quiet("ports")) +
          ok(mac.quiet("ports", "--json")) +
          ok(mac.quiet("status"));
        assert.doesNotMatch(shown, /LIE|\x1b/);
      });
      for (const { op, domain, workspace } of asked)
        assert.deepEqual([op, domain, workspace], ["reach", "dev", "w1"]);
    },
  );

  it(
    "a box that floods, hangs, or answers garbage holds up nothing here",
    { skip: !!REAL },
    async () => {
      const rss = () =>
        Number(spawnSync("ps", ["-o", "rss=", "-p", String(daemon())]).stdout.toString()) / 1024;
      const pid = daemon();
      for (const how of ["flood", "endless", "hang", "garbage", "close"]) {
        const before = rss();
        await lying(how, async () => {
          for (let i = 0; i < 20; i++) {
            const began = Date.now();
            assert.match(await get(urlOf("here/w1")), /from home/, how);
            assert.ok(Date.now() - began < 4000, `${how}: ${Date.now() - began} ms`);
            await sleep(200);
          }
          const grown = Math.round(rss() - before);
          console.log(`# TIME ${how}: the daemon grew by | ${grown} MB`);
          assert.ok(grown < 200, `${how}: ${grown} MB more`);
        });
        assert.equal(daemon(), pid, `${how}: the same daemon`);
      }
    },
  );

  it("two boxes: each is asked only of the domain that is on it", { skip: !!REAL }, async () => {
    const note = path.join(mac.home, "state/moved/here.json");
    const [socket, log] = [path.join(ssh, "fen.sock"), path.join(ssh, "fen.log")];
    const other = spawn(process.execPath, [path.join(FIXTURES, "liar.mjs"), socket, log, "lies"]);
    try {
      await until("the other box", () => fs.existsSync(socket));
      carriesTo("fen", socket);
      ok(mac.quiet("stop", "here/w1"));
      fs.writeFileSync(note, '{"away":"fen"}');
      await until("its server", async () => /a lie/.test(await get(urlOf("here/w1"))));
      assert.match(await get(urlOf("dev/w1")), /from there/);
      const asked = fs.readFileSync(log, "utf8").trim().split("\n");
      for (const line of asked) assert.equal(JSON.parse(line).domain, "here");
    } finally {
      fs.rmSync(note, { force: true });
      other.kill("SIGKILL");
    }
    await until("gone with its note", () => urlOf("here/w1") === "", 10_000);
    ok(mac.quiet("start", "here/w1"));
    ok(mac.quiet("exec", "here/w1", ...SERVE("home", DEV)));
    await until("here again", async () => /from home/.test(await get(urlOf("here/w1"))));
  });

  it(
    "a domain that leaves a box which goes on: what was open to it ends, another's there does not",
    { skip: !!REAL },
    async () => {
      const note = path.join(mac.home, "state/moved/here.json");
      ok(mac.quiet("stop", "here/w1"));
      try {
        await lying("lies", async () => {
          fs.writeFileSync(note, '{"away":"den"}');
          const [theirs, others] = await Promise.all(
            ["here/w1", "dev/w1"].map(async (at) => {
              await until(`the port of ${at}`, () => urlOf(at, 20001));
              const { host, port } = new URL(urlOf(at, 20001));
              const socket = net.connect(Number(port), BESIDE, () =>
                socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`),
              );
              socket.on("error", () => {});
              let got = "";
              socket.on("data", (chunk) => (got += chunk));
              await until(`an answer that does not end, of ${at}`, () => got.endsWith("held"));
              return socket;
            }),
          );
          fs.rmSync(note);
          await until("it ends", () => theirs!.destroyed, 5000);
          assert.ok(!others!.destroyed, "control: the other domain's is as it was");
          others!.destroy();
          assert.equal(urlOf("here/w1", 20001), "");
        });
      } finally {
        fs.rmSync(note, { force: true });
      }
      ok(mac.quiet("start", "here/w1"));
      ok(mac.quiet("exec", "here/w1", ...SERVE("home", DEV)));
      await until("here again", async () => /from home/.test(await get(urlOf("here/w1"))));
    },
  );

  it(
    "a box that restarted is said to have, and is started from the page; a workspace only stopped there is not",
    { skip: !!REAL },
    async () => {
      const page = await browser!.tab(JSON.parse(ok(mac.quiet("ui", "--json"))).dashboard);
      const card = `(document.querySelector('[data-domain="dev"]')?.innerText ?? "")`;
      const was = fs.readFileSync(path.join(ssh, "at-den"), "utf8");
      // Reached, and nothing behind its daemon's socket, as after a restart.
      carriesTo("den", path.join(ssh, "nobody.sock"));
      cut();
      try {
        await page.until(
          `/desolate is not running there/.test(${card})`,
          "the card says so",
          90_000,
        );
        const said = await page.evaluate<string>(card);
        assert.match(said, /Start a workspace, below/);
        assert.match(said, /stopped there/);
        assert.match(
          ok(mac.quiet("ports")),
          /not running \(it was restarted\?\): desolate start dev\/w1/,
        );
      } finally {
        carriesTo("den", was);
        cut();
      }
      await page.until(`/^running there/m.test(${card})`, "it runs there again", 90_000);
      assert.doesNotMatch(await page.evaluate<string>(card), /desolate is not running/);
      const act = (what: string) => `[data-workspace="dev/w1"] [data-action="workspace.${what}"]`;
      await page.click(act("stop"));
      await page.until(`/^stopped there/m.test(${card})`, "that it is stopped", 90_000);
      assert.doesNotMatch(await page.evaluate<string>(card), /desolate is not running/);
      await page.click(act("start"));
      // (Sooner than it is next looked at, by itself: half a minute.)
      await page.until(`document.querySelector('${act("stop")}')`, "that it runs", 25_000);
      const states = `[...document.querySelectorAll("#activity-list > li")].filter((li) => /desolate (start|stop) dev\\/w1/.test(li.innerText)).map((li) => li.dataset.actionState).join()`;
      await page.until(`${states} === "done,done"`, "that both are said to be done", 25_000);
      onBox("exec", "dev/w1", ...SERVE("there", DEV));
      await until("it is back", async () => /from there/.test(await get(urlOf("dev/w1"))));
    },
  );

  it("brought home, what was open to the box ends, and the address is this machine's again", async () => {
    const url = urlOf("dev/w1");
    const held = await upgraded(url);
    ok(mac.quiet("domain", "dev", "bring", "--stop"));
    await until("the WebSocket ends", () => held.closed(), 5000);
    assert.equal(urlOf("dev/w1"), "");
    await until("the line is let go", () => !fs.existsSync(path.join(line(), "ctl")), 10_000);
    ok(mac.quiet("start", "dev/w1"));
    ok(mac.quiet("exec", "dev/w1", ...SERVE("after", DEV)));
    await until("its server at home", async () => /from after/.test(await get(url)));
  });
});

/** What a server that speaks first says at a port of this stack's. */
const raw = (port: number) =>
  new Promise<string>((resolve) => {
    const socket = net.connect(port, BESIDE);
    socket.once("data", (chunk) => (resolve(String(chunk)), socket.destroy()));
    socket.on("error", () => resolve(""));
    socket.on("close", () => resolve(""));
    setTimeout(() => socket.destroy(), 3000);
  });
