// T1. The monitor (root/ui/monitor.js, host/monitor.ts): what a workspace wrote reaches the page
// as text, and the host samples only while a monitor page is open.
//
// The page is run on a small stand-in of the DOM whose elements have no markup at all: setting
// innerHTML (or any of its kind) throws, so a page that used it fails here. Each hostile string
// is then found whole, as a text node, beside a plain one (the control).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vm from "node:vm";
import { askOnce, monitor } from "../../../release/host/monitor.ts";
import { portsService } from "../../../release/workspace/wsd.ts";
import { Duplex } from "node:stream";
import * as net from "node:net";
import { shownCommand, shownEntry, shownInside } from "../../../release/shared/monitor.ts";

const SOURCE = path.resolve(import.meta.dirname, "../../../release/root/ui/monitor.js");

class Node {
  tag: string;
  className = "";
  children: (Node | string)[] = [];
  listeners: Record<string, (() => void)[]> = {};
  dataset: Record<string, string> = {};
  colSpan = 1;
  title = "";
  value = "";
  constructor(tag: string) {
    this.tag = tag;
  }
  append(...nodes: (Node | string)[]) {
    this.children.push(...nodes);
  }
  replaceChildren() {
    this.children = [];
  }
  addEventListener(kind: string, fn: () => void) {
    (this.listeners[kind] ??= []).push(fn);
  }
  get classList() {
    return {
      add: (c: string) => void (this.className = `${this.className} ${c}`.trim()),
      toggle: () => {},
    };
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(value: string) {
    this.children = [value];
  }
  /** Every text this element holds, each as it was given. */
  texts(): string[] {
    return this.children.flatMap((c) => (typeof c === "string" ? [c] : c.texts()));
  }
}
for (const markup of ["innerHTML", "outerHTML"])
  Object.defineProperty(Node.prototype, markup, {
    set: () => {
      throw new Error(`the page set ${markup}`);
    },
  });

const load = (hidden = true) => {
  const ids = new Map<string, Node>();
  const byId = (id: string) => ids.get(id) ?? ids.set(id, new Node(id)).get(id)!;
  const shown: (() => void)[] = [];
  const streams: { closed: boolean }[] = [];
  const document = {
    hidden,
    createElement: (tag: string) => new Node(tag),
    getElementById: byId,
    querySelector: (selector: string) => byId(selector),
    querySelectorAll: () => [],
    addEventListener: (kind: string, fn: () => void) =>
      void (kind === "visibilitychange" && shown.push(fn)),
    write: () => {
      throw new Error("the page wrote markup");
    },
  };
  const context: Record<string, unknown> = {
    document,
    window: { desolateKey: { headers: {}, query: "" } },
    EventSource: function (this: { closed: boolean; close: () => void }) {
      this.closed = false;
      this.close = () => void (this.closed = true);
      streams.push(this);
    },
    setTimeout,
    console,
  };
  vm.runInNewContext(`${fs.readFileSync(SOURCE, "utf8")}\nthis.arrived = arrived;`, context);
  const visibility = (now: boolean) => {
    document.hidden = now;
    for (const fn of shown) fn();
  };
  return { arrived: context.arrived as (said: unknown) => void, byId, streams, visibility };
};

const HOSTILE = ["<img src=x onerror=alert(1)>", "\u001b[2J", "x".repeat(3000)];

describe("T1 the monitor page: what a workspace wrote arrives as text", () => {
  // What the host and the root send, from what a workspace wrote: a process's command, and a
  // host its proxy logged, with markup, a terminal escape and a very long line in them.
  const inside = shownInside({
    memory: { usedKiB: 1024, totalKiB: 4096 },
    disk: { usedKiB: 1, totalKiB: 2 },
    processes: [
      { pid: 1, cpu: 1, rssKiB: 1, where: "vm", argv: ["plain-program"] },
      { pid: 2, cpu: 2, rssKiB: 2, where: "container", argv: HOSTILE },
    ],
    more: 0,
  });
  const entries = [
    shownEntry({
      time: "1",
      domain: "acme",
      workspace: "w1",
      host: "plain.example",
      port: 443,
      verdict: "allowed",
    }),
    shownEntry({
      time: "2",
      domain: "acme",
      workspace: "w1",
      host: HOSTILE.join(""),
      port: 443,
      verdict: "refused",
    }),
  ];
  const page = load();
  page.arrived({
    round: {
      at: "2026-12-21T00:00:00Z",
      everyMs: 3000,
      mac: { cpus: 10, memoryMiB: 65536, load: [1, 1, 1] },
      vms: [
        { vm: "dsl-main-a", domain: "acme", workspace: "w1", mac: { cpu: 5, rssKiB: 9 }, inside },
      ],
    },
    reset: true,
    log: entries,
  });

  it("the data the page is sent is the hostile text made printable and cut, not dropped", () => {
    assert.equal(
      inside.processes[1]!.command.startsWith("<img src=x onerror=alert(1)> ?[2J xxx"),
      true,
    );
    assert.equal([...inside.processes[1]!.command].length, 300);
    assert.equal(entries[1]!.host.startsWith("<img src=x onerror=alert(1)>?[2Jxxx"), true);
    assert.equal([...entries[1]!.host].length, 255);
  });

  it("a workspace's answer is taken to its first 40 processes, the rest not passed on", () => {
    const many = (n: number) =>
      shownInside({ processes: Array.from({ length: n }, (_, pid) => ({ pid, argv: ["x"] })) });
    assert.equal(many(41).processes.length, 40);
    assert.equal(many(40).processes.length, 40, "the control: forty are forty");
  });

  it("a host in the log is on the page as one text node, as sent; the plain one too (the control)", () => {
    const texts = page.byId("#log tbody").texts();
    assert.ok(texts.includes("plain.example"));
    assert.ok(texts.includes(entries[1]!.host), "the hostile host, whole, as text");
  });

  it("a process's command is on the page as one text node, as sent, once its row is opened", () => {
    const vms = page.byId("#vms tbody");
    assert.equal(
      vms.texts().includes(inside.processes[1]!.command),
      false,
      "not before it is opened",
    );
    const row = vms.children[0] as Node;
    for (const fn of row.listeners.click ?? []) fn();
    const texts = page.byId("#vms tbody").texts();
    assert.ok(texts.includes("plain-program"));
    assert.ok(texts.includes(inside.processes[1]!.command), "the hostile command, whole, as text");
  });

  it("masking a workspace's longest command takes no time, whatever it is made of", () => {
    // Each of these took seconds when a pattern backtracked over the whole argument (6.4 s for
    // 64 KiB of "a"); the control is the plain long command, which is shown.
    for (const unit of [
      "a",
      "?",
      "-",
      "a:",
      "a://",
      "a=",
      "a://a:",
      "authorization:",
      "a@",
      "%2B",
    ]) {
      const began = performance.now();
      shownCommand([unit.repeat(Math.ceil(65_000 / unit.length))]);
      assert.ok(performance.now() - began < 50, `${unit}: ${performance.now() - began} ms`);
    }
    assert.match(shownCommand(["x".repeat(4000)]), /^x{299}…$/);
  });

  it("the log's filter is of its domain and workspace, never its host (the control: its own)", () => {
    const filtered = load();
    filtered.arrived({
      reset: true,
      log: [
        shownEntry({
          time: "1",
          domain: "acme",
          workspace: "w1",
          host: "beta/w1",
          verdict: "allowed",
        }),
      ],
    });
    const filter = (value: string) => {
      for (const fn of filtered.byId("log-filter").listeners.input ?? [])
        (fn as (e: unknown) => void)({ target: { value } });
      return filtered.byId("#log tbody").texts().includes("beta/w1");
    };
    assert.equal(filter("beta/w1"), false);
    assert.equal(filter("acme/w1"), true);
  });

  it("the page's script has no way to set markup", () => {
    const source = fs.readFileSync(SOURCE, "utf8");
    for (const way of [
      "innerHTML",
      "outerHTML",
      "insertAdjacentHTML",
      "document.write",
      "DOMParser",
    ])
      assert.equal(source.includes(way), false, way);
  });
});

describe("T1 the host samples only while a monitor page is open", () => {
  const sampler = () => {
    const sent: unknown[] = [];
    const asked: string[] = [];
    const m = monitor({
      running: async () => [{ vm: "dsl-main-a", domain: "acme", workspace: "w1", asks: true }],
      ask: async (name) => (asked.push(name), { ok: true, processes: [], more: 0 }),
      mac: async () => new Map([["dsl-main-a", { cpu: 1, rssKiB: 2 }]]),
      send: async (round) => void sent.push(round),
      log: () => {},
      every: 30,
    });
    return { m, sent, asked };
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("nothing is asked or sent until it is wanted", async () => {
    const { sent, asked } = sampler();
    await wait(200);
    assert.deepEqual([sent.length, asked.length], [0, 0]);
  });

  it("wanted, a round at once and then every `every`; unwanted, none after (the control: rounds came)", async () => {
    const { m, sent, asked } = sampler();
    try {
      m.want(true);
      await wait(400);
      assert.ok(sent.length >= 3, `rounds while wanted: ${sent.length}`);
      assert.ok(asked.every((name) => name === "dsl-main-a"));
      m.want(false);
      const then = sent.length;
      const askedThen = asked.length;
      await wait(300);
      assert.equal(sent.length, then, "no round sent after it is no longer wanted");
      assert.equal(asked.length, askedThen, "and no workspace asked");
      m.want(true);
      await wait(200);
      assert.ok(sent.length > then, "wanted again, rounds again");
    } finally {
      m.want(false);
    }
  });
});

describe("T1 the monitor page holds its stream only while it is shown", () => {
  it("shown, one stream; hidden, it is closed; shown again, another (the control: it opened)", () => {
    const page = load(false);
    assert.equal(page.streams.length, 1);
    page.visibility(true);
    assert.deepEqual(
      page.streams.map((s) => s.closed),
      [true],
    );
    page.visibility(false);
    assert.deepEqual(
      page.streams.map((s) => s.closed),
      [true, false],
    );
  });
});

describe("T1 the root follows the proxy log only while a monitor page is open", async () => {
  // The root's directories, under a home of this test's own, before root/monitor.ts reads them.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-root-"));
  for (const [name, dir] of Object.entries({
    STATE: "state",
    DOMAINS: "domains",
    SYS: "sys",
    PROXIES: "proxies",
    RUN: "run",
  }))
    process.env[`DESOLATE_ROOT_${name}`] = path.join(home, dir);
  const log = path.join(home, "proxies", "out", "acme", "audit-1.log");
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const line = (host: string) =>
    `${JSON.stringify({ time: host, domain: "acme", host, verdict: "allowed" })}\n`;
  fs.writeFileSync(log, line("a.example"));
  const root = await import("../../../release/root/monitor.ts");
  const page = () => {
    const req = new EventEmitter();
    const said: string[] = [];
    const res = {
      writableLength: 0,
      destroyed: false,
      writeHead: () => {},
      write: (text: string) => void said.push(text),
      destroy: () => void (res.destroyed = true),
    };
    return {
      req,
      said,
      hosts: () => said.join("").match(/[a-z]\.example/g) ?? ([] as string[]),
      res,
    };
  };
  const until = async (test: () => boolean) => {
    for (let waited = 0; !test() && waited < 3000; waited += 50)
      await new Promise((r) => setTimeout(r, 50));
    return test();
  };
  let changed = 0;

  it("the first page follows, from the end of the log, and is sent what is written after", async () => {
    const first = page();
    root.monitorStream(first.req as never, first.res as never, {}, () => changed++);
    try {
      assert.deepEqual([root.monitorPages(), changed, root.following()], [1, 1, ["acme"]]);
      assert.ok(await until(() => first.hosts().includes("a.example")), "the tail");
      fs.appendFileSync(log, line("b.example"));
      assert.ok(await until(() => first.hosts().includes("b.example")), "a line written after");
      // A domain whose log cannot be watched now is tried again at the next round.
      const beta = path.join(home, "proxies", "out", "beta");
      fs.mkdirSync(beta, { mode: 0o000 });
      root.fromHost({});
      const unwatchable = !root.following().includes("beta");
      fs.chmodSync(beta, 0o755);
      root.fromHost({});
      assert.ok(unwatchable || process.getuid?.() === 0, "not watchable: not followed");
      assert.ok(root.following().includes("beta"), "watchable at the next round: followed");
    } finally {
      first.req.emit("close");
    }
    assert.deepEqual([root.monitorPages(), changed, root.following()], [0, 2, []]);
  });

  it("a page that stops reading is ended past 1 MiB unread (the control: one reading is kept)", () => {
    const [stalled, reading] = [page(), page()];
    const before = changed;
    root.monitorStream(stalled.req as never, stalled.res as never, {}, () => changed++);
    root.monitorStream(reading.req as never, reading.res as never, {}, () => changed++);
    try {
      stalled.res.writableLength = 1024 * 1024 + 1;
      root.fromHost({});
      assert.deepEqual(
        [stalled.res.destroyed, reading.res.destroyed, root.monitorPages()],
        [true, false, 1],
      );
    } finally {
      stalled.req.emit("close");
      reading.req.emit("close");
    }
    assert.deepEqual([root.monitorPages(), changed - before, root.following()], [0, 2, []]);
  });

  it("with none open, nothing is read; a page opened again reads the tail again", async () => {
    fs.appendFileSync(log, line("c.example"));
    const again = page();
    root.monitorStream(again.req as never, again.res as never, {}, () => changed++);
    try {
      assert.deepEqual(
        JSON.parse(again.said[0]!.slice(6)),
        { reset: true, log: [] },
        "nothing kept",
      );
      assert.ok(await until(() => again.hosts().includes("c.example")));
      assert.ok(again.hosts().includes("a.example"), "the tail, read again");
    } finally {
      again.req.emit("close");
      fs.rmSync(home, { recursive: true, force: true });
    }
    assert.equal(root.monitorPages(), 0);
  });
});

describe("T1 a round that never ends does not stop the rounds after it", () => {
  it("the first round's Mac numbers never come; it is given up, and rounds go on", async () => {
    let calls = 0;
    const sent: unknown[] = [];
    const m = monitor({
      running: async () => [],
      ask: async () => null,
      mac: () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve(new Map())),
      send: async (round) => void sent.push(round),
      log: () => {},
      every: 50,
    });
    try {
      m.want(true);
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.ok(sent.length >= 2, `rounds sent after the one that hung: ${sent.length}`);
    } finally {
      m.want(false);
    }
  });
});

describe("T1 the host's one question to a workspace's daemon", () => {
  it("reads its answer as text however its bytes are cut (a character across two chunks)", async () => {
    const bytes = Buffer.from('{"say":"café"}\n');
    const answer = await askOnce(() => {
      const stream = new Duplex({ read() {}, write: (_c, _e, done) => done() });
      setImmediate(() => {
        stream.push(bytes.subarray(0, 12));
        stream.push(bytes.subarray(12));
      });
      return stream;
    }, "processes");
    assert.deepEqual(answer, { say: "café" });
  });
});

describe("T1 a workspace's daemon whose processes question fails", () => {
  it("ends that connection and goes on (the control: the next question is answered)", async () => {
    let fail = true;
    const service = portsService(
      () => {},
      async () => ({}),
      4,
      () => {},
      async () => {
        if (fail) throw new Error("no /proc");
        return { ok: true };
      },
    );
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "wsd-"));
    const file = path.join(home, "wsd.sock");
    const server = net.createServer(service.connection).listen(file);
    const unhandled: unknown[] = [];
    const note = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", note);
    const ask = () =>
      new Promise<string>((resolve) => {
        let said = "";
        const client = net.connect(file, () => client.write('{"op":"processes"}\n'));
        client.on("data", (chunk) => (said += chunk));
        client.on("close", () => resolve(said));
        client.on("error", () => resolve(said));
      });
    try {
      assert.equal(await ask(), "");
      fail = false;
      assert.equal(await ask(), '{"ok":true}\n');
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", note);
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
