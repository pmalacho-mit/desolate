// T1. The monitor (root/ui/monitor.js, host/monitor.ts): what a workspace wrote reaches the page
// as text, and the host samples only while a monitor page is open.
//
// The page is run on a small stand-in of the DOM whose elements have no markup at all: setting
// innerHTML (or any of its kind) throws, so a page that used it fails here. Each hostile string
// is then found whole, as a text node, beside a plain one (the control).
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vm from "node:vm";
import { monitor } from "../../../release/host/monitor.ts";
import { shownEntry, shownInside } from "../../../release/shared/monitor.ts";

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

const load = () => {
  const ids = new Map<string, Node>();
  const byId = (id: string) => ids.get(id) ?? ids.set(id, new Node(id)).get(id)!;
  const document = {
    hidden: true,
    createElement: (tag: string) => new Node(tag),
    getElementById: byId,
    querySelector: (selector: string) => byId(selector),
    querySelectorAll: () => [],
    addEventListener: () => {},
    write: () => {
      throw new Error("the page wrote markup");
    },
  };
  const context: Record<string, unknown> = {
    document,
    window: { desolateKey: { headers: {}, query: "" } },
    EventSource: function () {},
    setTimeout,
    console,
  };
  vm.runInNewContext(`${fs.readFileSync(SOURCE, "utf8")}\nthis.arrived = arrived;`, context);
  return { arrived: context.arrived as (said: unknown) => void, byId };
};

const HOSTILE = ["<img src=x onerror=alert(1)>", "\u001b[2J", "x".repeat(10_000)];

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
