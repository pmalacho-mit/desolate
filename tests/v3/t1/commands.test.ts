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
import { COMMANDS, helpText, jsonSchema } from "../../../release/shared/commands.ts";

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
