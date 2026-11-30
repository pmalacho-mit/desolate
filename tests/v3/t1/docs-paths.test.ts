// T1. The maintainer documents point at what is there: every link between them leads to a
// file of this repository, and every path the map of the code (developing-desolate.md, "A
// map of the code") names is one. A file moved or deleted then fails here, not in the hands
// of someone new reading the map.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const FILES = spawnSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
  .stdout.split("\n")
  .filter(Boolean);
const GUIDE = "release/docs/developing-desolate.md";
const DOCS = [
  "AGENTS.md",
  "README.md",
  "tests/v3/README.md",
  "release/README.md",
  "release/AGENTS.md",
  ...FILES.filter((f) => /^release\/docs\/[^/]+\.md$/.test(f)),
];

/** A Markdown text's links to files beside it: not to a site, and without their `#part`. */
const linksOf = (text: string) =>
  [...text.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((m) => m[1]!.split("#")[0]!)
    .filter((link) => link !== "" && !/^[a-z]+:/.test(link));

/** The section of the guide that is the map. */
const mapOf = (text: string) => text.split(/^## A map of the code$/m)[1]!.split(/^## /m)[0]!;

/** The paths a text names in backticks: a word with a slash, or with a file's extension. A
 *  path inside a VM (`/var/...`), on the Mac (`~/...`) or with a part to fill in is not one. */
const pathsIn = (text: string) =>
  [...text.matchAll(/`([^`\s]+)`/g)]
    .map((m) => m[1]!)
    .filter((p) => /^[\w.][\w./-]*$/.test(p) && (p.includes("/") || /\.(ts|js|py|sh)$/.test(p)));

/** Whether this repository has `name`: a path from its root or from `release/`, or a file or
 *  folder of that name under a folder the map has named it beside. */
const has = (name: string) =>
  FILES.some(
    (f) =>
      f === name ||
      f === `release/${name}` ||
      f.endsWith(`/${name}`) ||
      (name.endsWith("/") && (f.startsWith(name) || f.includes(`/${name}`))),
  );

describe("T1 the maintainer documents point at what is there", () => {
  it("every link between them leads to a file here, and a link to none is found", () => {
    const links = DOCS.flatMap((doc) =>
      linksOf(fs.readFileSync(path.join(ROOT, doc), "utf8")).map((link) => ({ doc, link })),
    );
    const missing = ({ doc, link }: { doc: string; link: string }) =>
      !fs.existsSync(path.join(ROOT, path.dirname(doc), link));
    assert.ok(links.length > 50, `the documents link ${links.length} times`);
    assert.deepEqual(links.filter(missing), []);
    // The control: a link to a file that is gone is found; one to a site is not read.
    const gone = linksOf("[a](no-such.md#part) [b](https://example.com/x.md) [c](AGENTS.md)");
    assert.deepEqual(gone.map((link) => ({ doc: "AGENTS.md", link })).filter(missing), [
      { doc: "AGENTS.md", link: "no-such.md" },
    ]);
  });

  it("every path the map of the code names is here, and a name that is not is found", () => {
    const named = pathsIn(mapOf(fs.readFileSync(path.join(ROOT, GUIDE), "utf8")));
    assert.ok(named.length > 80, `the map names ${named.length} paths`);
    assert.deepEqual(
      named.filter((name) => !has(name)),
      [],
    );
    // The control: the same check, on a map whose one name has gone, finds it.
    const gone = pathsIn("`host/daemon.ts`, `host/no-such-file.ts`, `root/ui/`");
    assert.deepEqual(
      gone.filter((name) => !has(name)),
      ["host/no-such-file.ts"],
    );
  });
});
