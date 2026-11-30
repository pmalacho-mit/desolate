/// <reference types="node" />
// Development-time scaffolding for the library's own inline tests.
//
// The printer's stages need a `ts.Program` — something no type literal can
// spell. These helpers take *source text* instead and return what one stage
// makes of it, so an inline test stays a plain `Invoke<…>`:
//
//   export type Tuple = Expect<
//     Invoke<typeof printExpression, ['type Subject = [1, "a"];']>,
//     "=",
//     '[1, "a"]'
//   >;
//
// This is test-only code. Modules must import it *as a type only*, so that it
// is erased from any build and can only ever run through the generated tests.
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import ts from "@typescript/typescript6";
import { parseSync } from "vite";

// the library's own TypeScript, so a test's programs are read by the copy that reads them in the library
export { ts };

import {
  createEmitContext,
  emitTests,
  lowerTests,
  lowerAlias,
  lowerBody,
  lowerExpr,
  namespaces,
  printBody,
  printExpr,
  printTest,
  render,
} from "../vite-plugin/emit/index.mts";
import { minimalFor } from "../vite-plugin/minimal.mts";
import { expression, shorthand } from "../describe/shorthand.mts";
import { lookupFor } from "../describe/lookup.mts";
import { claimOf, fileDocs } from "../describe/model.mts";
import { behaviorDiff } from "../describe/diff.mts";
import { projectDocs, staleStubs } from "../describe/project.mts";
import type { Finding } from "../describe/lint.mts";

import type { EmitContext, EmitInput } from "../vite-plugin/emit/index.mts";

type Join<
  T extends readonly string[],
  Sep extends string = "",
> = T extends readonly [infer F extends string, ...infer R extends string[]]
  ? R extends []
    ? F
    : `${F}${Sep}${Join<R, Sep>}`
  : "";

const join = <T extends string[], Seperator extends string>(
  items: T,
  seperator: Seperator,
) => items.join(seperator) as Join<T, Seperator>;

export const importFromDsl = <T extends string[]>(...identifiers: T) =>
  `import type { ${join(identifiers, ", ")} } from "../dsl.import.meta.vitest.ts";\n` as const;

/** Prefixed to every snippet, so `Expect`, `Invoke` and friends resolve. */
export const DSL_IMPORT = importFromDsl(
  "Expect",
  "Invoke",
  "Construct",
  "Call",
  "Fixture",
  "Widen",
  "FromFile",
  "Env",
  "Snapshot",
  "Nothing",
  "Given",
  "ExpectGiven",
  "Throws",
  "Table",
  "Skip",
  "Only",
  "Todo",
  "Configure",
  "Mock",
  "Mocked",
  "SkipIfNotFound",
  "Caught",
  "Spy",
  "Calls",
  "FakeTimers",
  "AdvanceTimers",
  "StubEnv",
  "TempDir",
  "WriteFile",
  "Exists",
  "ListDir",
  "Repeat",
);

/**
 * Snippets name their namespace after whatever they are about, the way a test
 * file does. Nothing hides behind a root: a namespace is looked at for what its
 * exported aliases are, not for what it is called.
 */

/** The compiler options every test program is read with. */
export const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  // snippets are small and never touch the DOM; the default for ES2022 is
  // `lib.es2022.full.d.ts`, which drags in DOM, WebWorker and ScriptHost
  lib: ["lib.es2022.d.ts"],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
};

// One program for every snippet, grown as they arrive. A program per snippet
// would reload TypeScript's lib files each time; adding a file to the existing
// one lets it reuse everything it has already parsed.
//
// Snippets share a program, never a runtime: this is analysis only, and each
// snippet is its own module, so nothing crosses between them. The isolation a
// test gets comes from the module forking the plugin does, not from here.
const snippets = new Map<string, string>();
const named = new Map<string, string>();
let program: ts.Program | undefined;
let host: ts.CompilerHost | undefined;

/** A host that serves the snippets from memory and everything else from disk. */
function compilerHost(): ts.CompilerHost {
  if (host) return host;
  const base = ts.createCompilerHost(OPTIONS, true);
  const { getSourceFile, fileExists, readFile } = base;
  base.getSourceFile = (name, version, onError, shouldCreate) => {
    const text = snippets.get(name);
    return text === undefined
      ? getSourceFile.call(base, name, version, onError, shouldCreate)
      : ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true);
  };
  base.fileExists = (f) => snippets.has(f) || fileExists.call(base, f);
  base.readFile = (f) => snippets.get(f) ?? readFile.call(base, f);
  host = base;
  return base;
}

/** A one-file program over `code`, which any stage of the printer can be pointed at. */
export function inputFor(code: string): EmitInput {
  const text = DSL_IMPORT + code;
  let fileName = named.get(text);
  if (!fileName) {
    // beside this file, so a snippet reaches the DSL by the same relative path
    fileName = path.join(
      import.meta.dirname,
      `__snippet__.${createHash("sha256").update(text).digest("hex").slice(0, 12)}.ts`,
    );
    named.set(text, fileName);
    snippets.set(fileName, text);
    program = ts.createProgram(
      [...snippets.keys()],
      OPTIONS,
      compilerHost(),
      program,
    );
  }
  const source = program?.getSourceFile(fileName);
  if (!program || !source)
    throw new Error("bootstrap: the snippet did not load");
  return { program, source };
}

/** The declaration of `type <alias> = …`, wherever it sits in the snippet. */
export function aliasIn(code: string, alias: string): ts.TypeAliasDeclaration {
  const { source } = inputFor(code);
  let found: ts.TypeAliasDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isTypeAliasDeclaration(node) && node.name.text === alias)
      found = node;
    else ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  if (!found) throw new Error(`bootstrap: no type alias named ${alias}`);
  return found;
}

/** The right-hand side of `type <alias> = …`. */
export const typeIn = (code: string, alias = "Subject"): ts.TypeNode =>
  aliasIn(code, alias).type;

/** A fresh context over the snippet. */
export const contextFor = (code: string): EmitContext => {
  const { program, source } = inputFor(code);
  return createEmitContext(program, source);
};

// ── one helper per stage ───────────────────────────────────────────────────

/** What `type Subject = …` prints as, as an expression. */
export const printExpression = (code: string, alias = "Subject"): string =>
  printExpr(lowerExpr(contextFor(code), typeIn(code, alias)));

/** The problems lowering `type Subject = …` reports, as messages. */
export function expressionWarnings(code: string, alias = "Subject"): string[] {
  const cx = contextFor(code);
  lowerExpr(cx, typeIn(code, alias));
  return cx.warnings.map((w) => w.message);
}

/** The problems printing a whole file reports, as messages. */
export const moduleWarnings = (code: string, root?: string): string[] =>
  emitTests(inputFor(code), root).warnings.map((w) => w.message);

/** The statements `type Subject = …` compiles to, read as a Test node. */
export const printStatements = (code: string, alias = "Subject"): string[] =>
  printBody(lowerBody(contextFor(code), typeIn(code, alias), false))
    .flat()
    .map((l) => l.code);

/**
 * The `expect` statement alone, for tests about which matcher a condition
 * prints: what a test takes on beforehand is bound to locals, and those say
 * nothing about the matcher.
 */
export const printMatcher = (code: string, alias = "Subject"): string =>
  printStatements(code, alias).at(-1)!;

/** The generated test(s) for `export type <alias>`, as source. */
export const printAlias = (code: string, alias: string): string =>
  lowerAlias(contextFor(code), aliasIn(code, alias), pathOf(code, alias))
    .map((t) => printTest(t).code)
    .join("\n\n");

/** The namespace path an alias is written in, as written. */
function pathOf(code: string, alias: string): string[] {
  const { source } = inputFor(code);
  for (const { segs, body } of namespaces(source))
    for (const statement of body.statements)
      if (ts.isTypeAliasDeclaration(statement) && statement.name.text === alias)
        return segs;
  return [];
}

/** Every test name the file emits, in order. */
export const testNames = (code: string, root?: string): string[] =>
  emitTests(inputFor(code), root).tests.map((t) => t.name);

/** The generated module's preamble. */
export const printHeader = (code: string, root?: string): string[] =>
  emitTests(inputFor(code), root).header;

/**
 * `minimalFor` over a fixture that ships beside this harness, so the library's
 * own tests never reach for a file outside `release/`.
 */
export const minimalForFixture = (fixture: string, testName: string): string =>
  minimalFor(path.join(import.meta.dirname, "fixtures", fixture), testName);

// V8's module-goal parse of each `[name, code]`, in a Node that has the vm modules it needs
const V8_PARSE = `const vm = require("node:vm"); let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  const out = [];
  for (const [name, code] of JSON.parse(input))
    try { new vm.SourceTextModule(code); } catch (e) { out.push([name, e.message]); }
  process.stdout.write(JSON.stringify(out));
});`;

/**
 * The syntax errors in the tests the printer writes for `code`, each with the
 * test's name. Each test is parsed on its own, as a module (so `import.meta`
 * and imports are as in a test file, and one test's error does not hide
 * another's), twice: by oxc, the parser Vite transforms tests with, which says
 * where; and, its types stripped, by V8, which runs it, since oxc lets an
 * `await` in an arrow's parameter default pass. Both refuse an `await` in a
 * function that is not async, which TypeScript leaves to its checker. A parse
 * check only: it says nothing of types, nor of what a test does when it runs.
 * Printing that fails is reported too.
 */
export function syntaxErrorsIn(code: string): string[] {
  let printed: { name: string; text: string }[];
  try {
    const { header, tests } = emitTests(inputFor(code));
    printed = [
      { name: "(header)", text: header.join("\n") },
      ...tests.map((t) => ({ name: t.name, text: printTest(t).code })),
    ];
  } catch (error) {
    return [`printing failed: ${(error as Error).message}`];
  }
  return syntaxErrorsInPrinted(printed);
}

/** `syntaxErrorsIn` over printed tests: each `{ name, text }` parsed by oxc, then by V8. */
export function syntaxErrorsInPrinted(
  printed: { name: string; text: string }[],
): string[] {
  const failed = new Set<string>();
  const oxc = printed.flatMap(({ name, text }) =>
    parseSync(`${name}.ts`, text, { lang: "ts", sourceType: "module" }).errors.map(
      (e) => {
        failed.add(name);
        const at = e.labels?.[0]?.start ?? 0;
        const line = text.slice(0, at).split("\n").length - 1;
        return `${name}: ${e.message}: ${text.split("\n")[line]?.trim() ?? ""}`;
      },
    ),
  );
  const stripped = printed.map(({ name, text }) => [
    name,
    ts.transpileModule(text, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true,
      },
    }).outputText,
  ]);
  let v8: [name: string, message: string][];
  try {
    v8 = JSON.parse(
      execFileSync(
        process.execPath,
        ["--experimental-vm-modules", "--no-warnings", "-e", V8_PARSE],
        { input: JSON.stringify(stripped), encoding: "utf8" },
      ),
    ) as [string, string][];
  } catch (error) {
    // a parse that did not run found nothing: it is an error of the check's own
    return [...oxc, `V8's parse did not run: ${(error as Error).message}`];
  }
  // V8's for a test oxc has already said, the same error said less well, are left out
  return [
    ...oxc,
    ...v8
      .filter(([name]) => !failed.has(name))
      .map(([name, message]) => `${name}: ${message}`),
  ];
}

/** The whole generated module: preamble, then every test. */
export const printModule = (code: string, root?: string): string =>
  render(emitTests(inputFor(code), root)).code;

// ── shorthand ──────────────────────────────────────────────────────────────

/** `type Subject = …`, as the code the docs write it with. */
export const shorthandExpression = (code: string, alias = "Subject"): string => {
  const cx = contextFor(code);
  return expression(lowerExpr(cx, typeIn(code, alias)), {
    lookup: lookupFor(cx.checker, cx.source),
    notes: [],
  });
};

/** `export type <alias>`, in shorthand: its lines, for each test it makes. */
export const shorthandOf = (code: string, alias: string): string[][] => {
  const cx = contextFor(code);
  const lookup = lookupFor(cx.checker, cx.source);
  return lowerAlias(cx, aliasIn(code, alias), pathOf(code, alias)).map((t) =>
    shorthand(t, lookup),
  );
};

/** Whether `export type <alias>` shows what is refused or what is answered. */
export const claimKind = (code: string, alias: string) => {
  const cx = contextFor(code);
  return claimOf(
    lowerAlias(cx, aliasIn(code, alias), pathOf(code, alias))[0]!,
    "snippet.ts",
    lookupFor(cx.checker, cx.source),
  ).kind;
};

/** The docs model of a snippet. */
export const docsOf = (code: string) => {
  const input = inputFor(code);
  return fileDocs(input, lowerTests(input).tests, "snippet.ts");
};

/** A set of top-level names, as `subjectName` is handed them. */
export const valueNames = (names: string[]) =>
  new Map(names.map((n) => [n, true]));

/** The claims that differ between two versions of a snippet. */
export const diffOf = (before: string, after: string) =>
  behaviorDiff([docsOf(before)], [docsOf(after)]);

/** A snippet read as a whole project, its references and links included. */
export const projectOf = (code: string) => {
  const { program, source } = inputFor(code);
  return projectDocs({
    root: path.dirname(source.fileName),
    files: [source.fileName],
    program,
    // the program holds every snippet; only this one is the project
    scope: "files",
  });
};

/** The rule each finding broke, in order. */
export const ruleNames = (findings: Finding[]) => findings.map((f) => f.rule);

// ── time ───────────────────────────────────────────────────────────────────

/** `value`, after a timer of `ms`: an async call that waits on a timer, for fake time to run. */
export const later = (ms: number, value: string): Promise<string> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

/** A store of its own: `put` keeps a value after a real tick, and answers it; `read` is what it holds now. */
export const aStore = () => {
  const held: string[] = [];
  return {
    put: async (value: string) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      held.push(value);
      return value;
    },
    read: () => [...held],
  };
};

/** `value`, after a timer of `ms` set when it is made, as a thenable with no `catch` (a `PromiseLike`). */
export const aThenable = (ms: number, value: string): PromiseLike<string> => {
  const waiting: ((value: string) => void)[] = [];
  let done = false;
  setTimeout(() => {
    done = true;
    waiting.splice(0).forEach((ok) => ok(value));
  }, ms);
  return {
    then: (ok?: ((value: string) => unknown) | null) => {
      if (ok) done ? ok(value) : waiting.push(ok);
      return undefined as never;
    },
  };
};

/** A rejection with `message`, after a timer of `ms`. */
export const failsLater = async (ms: number, message: string): Promise<never> => {
  await later(ms, "");
  throw new Error(message);
};

/** The library's own folder, for a test that names one of its files. */
export const libraryRoot = () => path.dirname(import.meta.dirname);

/** A fixture's file with tests read as a whole project, every file in its folder in the program. */
export const projectAt = (file: string) => {
  const abs = path.join(import.meta.dirname, "fixtures", file);
  const root = path.dirname(abs);
  return projectDocs({
    root,
    files: [abs],
    program: ts.createProgram(ts.sys.readDirectory(root, [".ts"]), OPTIONS),
  });
};

/** The DSL's exports the stub this library writes for consumers lacks. */
export const templateStubGaps = () => {
  const library = path.dirname(import.meta.dirname);
  const program = ts.createProgram(
    [
      path.join(library, "templates/optional/nests.d.ts"),
      path.join(library, "dsl.import.meta.vitest.ts"),
    ],
    OPTIONS,
  );
  return staleStubs(program, library, library).flatMap((s) => s.missing);
};
