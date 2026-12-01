// T1. The approval page's script (host/approve-ui/approve.js) as it runs, on cards made from
// approve.html's own templates: what a later answer may change on a card drawn before, and what
// it may not. A small document stands in for the browser's: elements, classes, text, and the
// templates parsed from the page itself, so a card here has the page's own parts.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vm from "node:vm";

const RELEASE = path.resolve(import.meta.dirname, "../../../release");
const source = (file: string) => fs.readFileSync(path.join(RELEASE, file), "utf8");

/** An element: its tag, classes, text or children, `hidden`, and the attributes set on it. */
class El {
  className = "";
  children: El[] = [];
  parent: El | null = null;
  text = "";
  hidden = false;
  disabled = false;
  tabIndex = 0;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  content?: El;
  tagName: string;
  constructor(tagName: string) {
    this.tagName = tagName;
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const set = (all: string[]) => (this.className = [...new Set(all)].join(" "));
    return {
      contains: (c: string) => names().includes(c),
      add: (...c: string[]) => set([...names(), ...c]),
      remove: (...c: string[]) => set(names().filter((n) => !c.includes(n))),
      toggle: (c: string, on?: boolean) =>
        (on ?? !names().includes(c)) ? set([...names(), c]) : set(names().filter((n) => n !== c)),
    };
  }
  // Markup written to any element fails the test: the page sets what it shows as text.
  set innerHTML(_: string) {
    assert.fail(`markup written to a ${this.tagName}`);
  }
  set outerHTML(_: string) {
    assert.fail(`markup written over a ${this.tagName}`);
  }
  insertAdjacentHTML() {
    assert.fail(`markup put beside a ${this.tagName}`);
  }
  get textContent(): string {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this.text;
  }
  set textContent(value: string) {
    this.children = [];
    this.text = String(value);
  }
  get firstElementChild(): El | null {
    return this.children.find((c) => c.tagName !== "#text") ?? null;
  }
  append(...nodes: (El | string)[]) {
    for (const node of nodes) {
      const el = typeof node === "string" ? Object.assign(new El("#text"), { text: node }) : node;
      if (el.tagName === "#fragment") this.append(...el.children);
      else {
        el.parent = this;
        this.children.push(el);
      }
    }
  }
  prepend(...nodes: El[]) {
    const after = this.children;
    this.children = [];
    this.append(...nodes);
    this.children.push(...after);
  }
  replaceChildren(...nodes: El[]) {
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  cloneNode(): El {
    const copy = Object.assign(new El(this.tagName), {
      className: this.className,
      text: this.text,
      hidden: this.hidden,
      attributes: new Map(this.attributes),
    });
    copy.append(...this.children.map((c) => c.cloneNode()));
    return copy;
  }
  matchesOne(compound: string) {
    const [, tag, rest] = /^([a-z0-9]*)(.*)$/.exec(compound)!;
    const classes = rest!.split(".").filter(Boolean);
    return (!tag || tag === this.tagName) && classes.every((c) => this.classList.contains(c));
  }
  all(): El[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  querySelectorAll(selector: string): El[] {
    const parts = selector.trim().split(/\s+/);
    const last = parts.pop()!;
    return this.all().filter((el) => {
      if (!el.matchesOne(last)) return false;
      let at = el.parent;
      for (const part of [...parts].reverse()) {
        while (at && !at.matchesOne(part)) at = at.parent;
        if (!at) return false;
        at = at.parent;
      }
      return true;
    });
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  addEventListener() {}
  focus() {}
  scrollIntoView() {}
  matches() {
    return false;
  }
  contains() {
    return false;
  }
  getBoundingClientRect() {
    return { height: 0 };
  }
}

/** A template of approve.html, parsed: tags, their class, `hidden`, and text. */
const template = (id: string): El => {
  const html = new RegExp(`<template id="${id}">([\\s\\S]*?)</template>`).exec(
    source("host/approve-ui/approve.html"),
  )![1]!;
  const root = new El("#fragment");
  let at = root;
  for (const [token, close, tag, attrs] of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|[^<]+/g)) {
    if (!tag) {
      if (token.trim()) at.append(token);
    } else if (close) at = at.parent!;
    else {
      const el = new El(tag);
      el.className = /class="([^"]*)"/.exec(attrs!)?.[1] ?? "";
      el.hidden = /\shidden(\s|$|>)/.test(attrs!);
      at.append(el);
      if (tag !== "input") at = el;
    }
  }
  return Object.assign(new El("template"), { content: root });
};

/** The page's script, loaded as the browser loads it (shown-text.js first), with time in the
 *  test's hands; what the tests need of it handed out. */
const load = () => {
  let now = 10_000;
  const byId = new Map<string, El>([
    ["card", template("card")],
    ["issue-card", template("issue-card")],
  ]);
  const document = {
    title: "",
    body: new El("body"),
    documentElement: new El("html"),
    visibilityState: "visible",
    activeElement: null,
    hasFocus: () => true,
    addEventListener: () => {},
    createElement: (tag: string) => new El(tag),
    createTextNode: (text: string) => Object.assign(new El("#text"), { text }),
    createDocumentFragment: () => new El("#fragment"),
    getElementById: (id: string) => byId.get(id) ?? byId.set(id, new El("div")).get(id)!,
    querySelector: (selector: string) =>
      byId.get(selector) ?? byId.set(selector, new El("div")).get(selector)!,
  };
  const context: Record<string, unknown> = {
    document,
    window: {
      desolateKey: { headers: {} },
      addEventListener: () => {},
    },
    location: { pathname: "/", hash: "", search: "", origin: "http://desolate-approve.localhost" },
    history: { replaceState: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    ResizeObserver: class {
      observe() {}
    },
    DesolateHighlight: { paint: () => [] },
    fetch: () => new Promise(() => {}),
    setInterval: () => 0,
    setTimeout: () => 0,
    performance: { now: () => now },
    URLSearchParams,
    console,
  };
  context.window = Object.assign(context.window as object, { top: context.window });
  vm.runInNewContext(
    `${source("shared/ui/shown-text.js")}\n${source("host/approve-ui/approve.js")}\nthis.page = { render, cards, heard, setRecords: (r) => { records = r; } };`,
    context,
  );
  const page = context.page as {
    render: (pending: unknown[], issues: unknown[]) => void;
    cards: Map<string, Card>;
  };
  return { page, later: (ms: number) => (now += ms), now: () => now };
};
type Card = {
  element: El;
  changedAt: number;
  done: boolean;
  arms: { kind: string; armedAt: number }[];
};

const push = (
  from: unknown,
  review: unknown = { working: { phase: "starting", seconds: 0 } },
  token = "t".repeat(64),
) => ({
  nonce: "1".repeat(32),
  repo: "acme/widgets",
  branch: "fix",
  commit: "a".repeat(40),
  onto: null,
  from,
  token,
  review,
});
const lineOf = (card: Card) => card.element.querySelector(".from")!;
const PREFIX = "The root's offers of this branch at this commit when this card was drawn: ";
const SUFFIX = " (each workspace as its domain names it). Not part of what you approve.";

describe("T1 the approval page's line of the root's offers", () => {
  it("says the root's list, one, two, many and a domain alone, as text alone; none, or no list, is no line", () => {
    const shown = (from: unknown) => {
      const { page } = load();
      page.render([push(from)], []);
      const line = lineOf(page.cards.get("t".repeat(64))!);
      assert.deepEqual([...line.attributes], [], "no attribute carries the names");
      assert.equal(line.className, "from", "nor its class");
      assert.equal((line as unknown as { title?: string }).title, undefined, "nor a title");
      return line.hidden ? null : line.textContent;
    };
    assert.equal(shown({ names: ["acme/w1"], more: 0 }), `${PREFIX}acme/w1${SUFFIX}`);
    assert.equal(
      shown({ names: ["acme/w1", "beta/w2"], more: 0 }),
      `${PREFIX}acme/w1 and beta/w2${SUFFIX}`,
    );
    assert.equal(
      shown({ names: ["a/x", "b/y", "c/z"], more: 1234 }),
      `${PREFIX}a/x, b/y, c/z and 1,234 more${SUFFIX}`,
    );
    assert.equal(shown({ names: ["acme"], more: 0 }), `${PREFIX}acme${SUFFIX}`);
    for (const none of [null, undefined, { names: [], more: 0 }, "acme/w1", { names: "acme/w1" }])
      assert.equal(shown(none), null, JSON.stringify(none));
  });

  it("is drawn once: a later answer with other offers changes nothing on the card and stirs nothing; the control, a changed account, stirs", () => {
    for (const first of [{ names: ["acme/w1"], more: 0 }, null]) {
      const { page, later, now } = load();
      page.render([push(first)], []);
      const card = page.cards.get("t".repeat(64))!;
      const drawn = [lineOf(card).hidden, lineOf(card).textContent];
      later(5000);
      card.arms[0]!.armedAt = now();
      const changedAt = card.changedAt;
      for (const from of [{ names: ["evil/w9"], more: 0 }, { names: ["acme"], more: 9 }, null]) {
        page.render([push(from)], []);
        assert.deepEqual([lineOf(card).hidden, lineOf(card).textContent], drawn);
        assert.equal(card.changedAt, changedAt, "not stirred");
        assert.equal(card.arms[0]!.armedAt, now(), "still armed");
      }
      // Decided, then listed again with other offers: as it was.
      card.done = true;
      page.render([push({ names: ["evil/w9"], more: 0 })], []);
      assert.deepEqual([lineOf(card).hidden, lineOf(card).textContent], drawn);
      card.done = false;
      // The control: the account changed, in the same answer as other offers.
      later(1000);
      page.render([push({ names: ["evil/w9"], more: 0 }, { error: "it failed" })], []);
      assert.equal(card.changedAt, now(), "a changed account stirs the card");
      assert.equal(card.arms[0]!.armedAt, 0, "and disarms it");
      assert.deepEqual([lineOf(card).hidden, lineOf(card).textContent], drawn);
    }
  });

  it("a new card's arrival draws its own line, and no other card's again", () => {
    const { page, later } = load();
    page.render([push({ names: ["acme/w1"], more: 0 })], []);
    const first = page.cards.get("t".repeat(64))!;
    later(5000);
    page.render(
      [
        push({ names: ["evil/w9"], more: 0 }),
        push({ names: ["beta/w2"], more: 0 }, undefined, "u".repeat(64)),
      ],
      [],
    );
    assert.equal(lineOf(first).textContent, `${PREFIX}acme/w1${SUFFIX}`);
    assert.equal(lineOf(page.cards.get("u".repeat(64))!).textContent, `${PREFIX}beta/w2${SUFFIX}`);
  });

  it("an issue's card keeps its own line of who offered it", () => {
    const { page } = load();
    const issue = {
      id: "mh0abc12-0123abcd",
      domain: "dev",
      workspace: "w1",
      repo: "acme/widgets",
      title: "t",
      body: "",
      labels: [],
      token: "i".repeat(64),
    };
    page.render([], [issue]);
    assert.match(
      lineOf(page.cards.get(issue.token)!).textContent,
      /^The root says: offered by dev\/w1\. /,
    );
  });
});
