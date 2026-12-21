// T1. Every command the CLI dispatches has a schema (release/shared/commands.ts) that says what
// it is for: the help, the Commands page and the search know only the schemas, so a command
// without one could not be found. The CLI's commands are read from its own dispatch, not from
// the schemas: each word host/cli.ts, domains.ts (domainCommand) and settings.ts compare a
// command line's words with. The control: a dispatch with a word no schema has is seen.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vm from "node:vm";
import { COMMANDS, helpText, jsonSchema, type Command } from "../../../release/shared/commands.ts";
import {
  search,
  WRITTEN,
  writtenFrom,
  type Written,
} from "../../../release/shared/command-search.ts";

const HOST = path.resolve(import.meta.dirname, "../../../release/host");
const source = (file: string) => fs.readFileSync(path.join(HOST, file), "utf8");
/** Recipes now, refused with where the recipe is: not commands (cli.ts says so). */
const RECIPES = new Set(["task", "factory"]);

/** The [verb, word] pairs a dispatch compares a command line with: `verb === "x"` names a
 *  verb, and any other comparison (`rest[0] === "defaults"`, `action === "set"`) a word of the
 *  verb last named above it (of any of them, for a line that names several: `issues|issue`). */
const dispatched = (text: string, verb?: string): [string, string][] => {
  const pairs: [string, string][] = [];
  let at = verb ?? "";
  for (const line of text.split("\n")) {
    const verbs = [...line.matchAll(/\bverb === "([a-z][\w-]*)"/g)].map((m) => m[1]!);
    // A verb's block starts at main's own indent; a verb named inside one is still its.
    if (verbs.length && !verb && /^ {2}if \(/.test(line)) at = verbs.join("|");
    for (const v of verbs) if (!RECIPES.has(v)) pairs.push([v, v]);
    for (const m of line.matchAll(
      /\b(?:rest\[0\]|positionals\[0\]|second|action|sub) === "([a-z][\w-]*)"/g,
    ))
      pairs.push([at, m[1]!]);
  }
  return pairs;
};
const domainCommand = (() => {
  const text = source("domains.ts");
  return text.slice(
    text.indexOf("export const domainCommand"),
    text.indexOf("declare namespace domainCommand"),
  );
})();
const unschemed = (pairs: [string, string][]) =>
  pairs.filter(
    ([verb, word]) =>
      !COMMANDS.some(
        (c) =>
          verb.split("|").some((v) => c.verbs.includes(v)) &&
          (word === verb || c.parts.some((p) => "word" in p && p.word === word)),
      ),
  );

describe("T1 every command has a schema", () => {
  const pairs = [
    ...dispatched(source("cli.ts")),
    ...dispatched(domainCommand, "domain"),
    ...dispatched(source("settings.ts"), "settings"),
  ];

  it("each verb and word the CLI dispatches on is a schema's", () => {
    // Enough was read to mean something: the verbs, and the words under them.
    assert.ok(pairs.length > 60, `only ${pairs.length} words read from the dispatch`);
    for (const word of ["defaults", "dismiss", "publish", "attach", "recommend", "import", "unset"])
      assert.ok(
        pairs.some(([, w]) => w === word),
        `${word} was not read from the dispatch`,
      );
    assert.deepEqual(unschemed(pairs), []);
  });

  it("the control: a word no schema has is found", () => {
    const more = dispatched(
      `  if (verb === "frobnicate") {\n  if (verb === "editor" && rest[0] === "colours") {`,
    );
    assert.deepEqual(unschemed(more), [
      ["frobnicate", "frobnicate"],
      ["editor", "colours"],
    ]);
  });

  it("each schema says what it is for, in a summary and a description", () => {
    for (const c of COMMANDS) {
      assert.ok(c.summary.length >= 10, `${c.id}: no summary`);
      assert.ok(c.about.length >= 30 && /\.$/.test(c.about), `${c.id}: no description`);
      assert.equal(jsonSchema(c.id).description, c.about);
    }
    assert.equal(new Set(COMMANDS.map((c) => c.id)).size, COMMANDS.length, "an id twice");
  });

  it("the help fits 100 columns", () => {
    for (const line of helpText().split("\n")) assert.ok(line.length <= 100, line);
  });
});

describe("T1 each command's risks", () => {
  it("each schema carries its risks, at one of two levels, each a sentence", () => {
    for (const c of COMMANDS) {
      const risks = jsonSchema(c.id)["x-risks"];
      assert.ok(Array.isArray(risks), `${c.id}: no risks in its schema`);
      for (const risk of risks) {
        assert.ok(["cannot be undone", "know this"].includes(risk.level), `${c.id}: ${risk.level}`);
        assert.match(risk.text, /^[A-Z-].{19,}\.$/, `${c.id}: ${risk.text}`);
      }
    }
    // What the code deletes for good says so; what only reads says nothing (the control).
    const levels = (id: string) => COMMANDS.find((c) => c.id === id)!.risks.map((r) => r.level);
    for (const id of ["destroy", "rm domain", "rm workspace", "domain secret rm", "push"])
      assert.ok(levels(id).includes("cannot be undone"), id);
    for (const id of ["list", "review", "net log", "doctor", "domain secret list"])
      assert.deepEqual(levels(id), [], id);
  });
});

/** The commands whose written queries are not of their schema as it is now, and the written
 *  entries no command has. */
const stale = (commands: Command[], written: Written) => [
  ...commands.filter((c) => written[c.id]?.from !== writtenFrom(c)).map((c) => c.id),
  ...Object.keys(written).filter((id) => !commands.some((c) => c.id === id)),
];
const HELD_OUT = (
  JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, "command-search-held-out.json"), "utf8"),
  ) as { queries: [string, string[]][] }
).queries;
/** The share of the held-out queries whose answer a search finds in its first `top`. */
const heldOutRate = (find: (query: string, top: number) => string[], top: number) =>
  HELD_OUT.filter(([query, answers]) => find(query, top).some((id) => answers.includes(id)))
    .length / HELD_OUT.length;

describe("T1 what people would type to find each command", () => {
  it("each command's written queries were written from its schema as it is now", () => {
    assert.deepEqual(
      stale(COMMANDS, WRITTEN),
      [],
      "write these commands' queries again (release/shared/command-queries.json), with the new hash",
    );
    for (const c of COMMANDS) {
      const queries = WRITTEN[c.id]!.queries;
      assert.ok(queries.length >= 15 && queries.length <= 25, `${c.id}: ${queries.length}`);
      assert.equal(new Set(queries).size, queries.length, `${c.id}: a query twice`);
    }
  });

  it("the control: a schema changed since its queries were written, and an entry of no command, are listed", () => {
    const changed = COMMANDS.map((c) =>
      c.id === "push" ? { ...c, about: `${c.about} And more.` } : c,
    );
    assert.deepEqual(stale(changed, { ...WRITTEN, gone: { from: "0", queries: [] } }), [
      "push",
      "gone",
    ]);
  });

  it("the held-out queries are found: at least 80% first, 95% in the first 3", () => {
    // Written by a reviewer from the docs' how-tos alone, without the written queries or the
    // search in view; the search never reads that file. Measured as written: 32 of 40 first,
    // 38 of 40 in the first 3 (23 and 31 by the commands' words and descriptions alone).
    for (const [, answers] of HELD_OUT)
      for (const id of answers)
        assert.ok(
          COMMANDS.some((c) => c.id === id),
          id,
        );
    assert.equal(HELD_OUT.length, 40);
    assert.ok(heldOutRate(search, 1) >= 0.8, `top-1 ${heldOutRate(search, 1)}`);
    assert.ok(heldOutRate(search, 3) >= 0.95, `top-3 ${heldOutRate(search, 3)}`);
    // The control: a search that finds nothing is measured as finding nothing.
    assert.equal(
      heldOutRate(() => [], 3),
      0,
    );
    // What the search reads is the written queries' file, and only that.
    const reads = fs
      .readFileSync(path.join(HOST, "../shared/command-search.ts"), "utf8")
      .match(/readFileSync\([^;]*/g);
    assert.deepEqual(reads?.length, 1);
    assert.match(reads![0]!, /"\.\/command-queries\.json"/);
  });
});

describe("T1 the Commands page's script", () => {
  /** commands.js in a page of stand-ins: every element, event and request answers with another
   *  stand-in, and a request never ends, so the script loads and waits. */
  const page = (hash: string, line: () => Promise<unknown> = () => new Promise(() => {})) => {
    const anything: unknown = new Proxy(function () {}, {
      get: (_, key) =>
        key === Symbol.iterator
          ? [][Symbol.iterator]
          : key === Symbol.toPrimitive
            ? () => ""
            : anything,
      apply: () => anything,
      construct: () => anything as object,
    });
    const location = { hash };
    const context = vm.createContext({
      window: { desolateKey: { headers: {} }, addEventListener: () => {} },
      document: anything,
      location,
      // Only the line is answered: the schemas and the state never come.
      fetch: (url: string) => (url === "/commands/line" ? line() : new Promise(() => {})),
      CSS: { escape: (s: string) => s },
      Node: function Node() {},
      AbortController,
    });
    vm.runInContext(fs.readFileSync(path.join(HOST, "../root/ui/commands.js"), "utf8"), context);
    return (code: string) => vm.runInContext(code, context);
  };

  it("a command's risks are drawn above its form, each with its level in words; none, nothing", () => {
    // Elements that keep what is put in them, so what is drawn can be read back as text.
    const context = vm.createContext({
      window: { desolateKey: { headers: {} }, addEventListener: () => {} },
      location: { hash: "" },
      fetch: () => new Promise(() => {}),
      CSS: { escape: (s: string) => s },
      AbortController,
    });
    vm.runInContext(
      `class Node {
        constructor(tag, text) { this.tag = tag; this.text = text ?? ""; this.children = []; this.attrs = {}; }
        append(...nodes) { this.children.push(...nodes); }
        setAttribute(name, value) { this.attrs[name] = value; }
        addEventListener() {}
        focus() {}
        get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
      }
      var document = {
        createElement: (tag) => new Node(tag),
        createTextNode: (text) => new Node("#text", text),
        getElementById: () => new Node("div"),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
      };`,
      context,
    );
    vm.runInContext(fs.readFileSync(path.join(HOST, "../root/ui/commands.js"), "utf8"), context);
    const drawn = vm.runInContext(
      `const section = risksOf({ "x-risks": [
        { level: "cannot be undone", text: "Deletes it." },
        { level: "know this", text: "Others see it." },
      ] });
      ({ text: section.textContent, kinds: section.children[1].children.map((li) => li.className).join(", ") })`,
      context,
    );
    assert.equal(
      drawn.text,
      "Before you run itCannot be undone: Deletes it.Know this: Others see it.",
    );
    assert.equal(drawn.kinds, "risk undone, risk know");
    // The control: a command that risks nothing has nothing drawn.
    assert.equal(vm.runInContext(`risksOf({ "x-risks": [] })`, context), null);
  });

  it("an address edited by hand opens nothing and throws nothing; the control, a command's, opens it", () => {
    const run = page("#%");
    assert.equal(run("fromHash(); chosen"), null);
    // The control: with the schemas loaded, a command's address opens its form.
    const asked = page(`#${encodeURIComponent("domain secret copy --all")}`);
    asked(
      `schemas = [{ $id: "desolate:domain secret copy --all", "x-order": [], required: [], properties: {} }]`,
    );
    asked("fromHash()");
    assert.equal(asked("chosen && chosen.$id"), "desolate:domain secret copy --all");
  });

  it("as the form changes, the line shown before is taken away until the new one comes; a failed request leaves nothing to copy", async () => {
    const shown = `const output = { textContent: "desolate rm 'acme/w'", hidden: false };
      const needs = { textContent: "" };
      const copy = { disabled: false };
      chosen = { $id: "desolate:rm workspace" };
      const asked = showLine({ querySelectorAll: () => [] }, output, needs, copy);
      ({ asked, output, needs, copy })`;
    const waiting = page("")(shown);
    assert.deepEqual(
      [waiting.output.textContent, waiting.output.hidden, waiting.copy.disabled],
      ["", true, true],
    );
    // A request that fails, and one answered with what is not JSON (a 500's page).
    for (const fetch of [
      () => Promise.reject(new Error("the dashboard did not answer")),
      () =>
        Promise.resolve({ status: 500, json: () => Promise.reject(new SyntaxError("not JSON")) }),
    ]) {
      const failed = page("", fetch)(shown);
      await failed.asked;
      assert.deepEqual([failed.output.textContent, failed.copy.disabled], ["", true]);
      assert.notEqual(failed.needs.textContent, "");
    }
    // The control: an answer with a line shows it, to copy.
    const answered = page("", () =>
      Promise.resolve({
        status: 200,
        json: () => Promise.resolve({ line: "desolate rm 'acme/w'", missing: [] }),
      }),
    )(shown);
    await answered.asked;
    assert.deepEqual(
      [answered.output.textContent, answered.copy.disabled],
      ["desolate rm 'acme/w'", false],
    );
  });
});
