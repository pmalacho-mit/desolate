// T1. A .env imported (host/env-import.ts, host/envfile.ts, the secrets page's script). Two
// rules. Desolate writes only lines it has read: every line is a blank, a comment, or an
// entry read whole, and anything else (or what readers disagree on) refuses the import, by
// line and key, never by value. And a key desolate cannot place (a token that writes as the
// person, a secret-looking key with no known host) is left out of the workspace's .env unless
// the person chooses, where keeping it in clear text is the word `clear`: `value`, the word
// that once kept it by default, is not taken from a page, a flag, a prompt or remembered
// state. Each case is tried beside a key kept as a value and one made a secret.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vm from "node:vm";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-left-out-"));
process.env.DESOLATE_HOME = path.join(work, "home");
const { describePlan, ENV_MAX, importEnv, parseChoose } =
  await import("../../../release/host/env-import.ts");
const { parseEnv, planEnv, rewriteEnv } = await import("../../../release/host/envfile.ts");
const { envFile } = await import("../../../release/host/domains.ts");

const token = (n: number) => `ghp_${String(n).repeat(36)}`;
const T = token(9);
const OPENAI = `sk-proj-${"q".repeat(32)}`;
const CONTROL = `OPENAI_API_KEY=${OPENAI}\nPORT=3000\n`;

let domain = 0;
/** One import into a fresh domain (or `into`): the .env, what reached the store, what was
 *  remembered, and what the plan says; or the refusal. */
const run = async (
  env: string,
  choices: string[] = [],
  { into, inPlace }: { into?: string; inPlace?: boolean } = {},
) => {
  const d = into ?? `d${++domain}`;
  const stored: string[] = [];
  const ops = {
    set: async (_: string, s: { value: string }) => (stored.push(s.value), []),
    list: async () => [],
  };
  const state = () => {
    const file = path.join(work, "home", "state", "env-import", `${d}.json`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  };
  try {
    const done = await importEnv(ops as never, d, env, choices.map(parseChoose), inPlace);
    const said = describePlan(done.rows).join("\n");
    return { ...done, stored, remembered: state(), said, domain: d, refused: null };
  } catch (error) {
    const e = error as { message: string; fix?: string; code?: number };
    if (typeof e.fix !== "string") throw error;
    return { env: "", rows: [], stored, remembered: state(), said: "", domain: d, refused: e };
  }
};
type Run = Awaited<ReturnType<typeof run>>;
const nowhere = (got: Run, value: string, what: string) => {
  for (const [where, seen] of [
    ["the workspace's .env", got.env],
    ["the store", got.stored.join("\n")],
    ["what is remembered", got.remembered],
    ["the plan", got.said],
    ["the refusal", got.refused ? `${got.refused.message} ${got.refused.fix}` : ""],
  ] as const)
    assert.ok(!seen.includes(value), `${what}: its value is in ${where}`);
};
const controls = (got: Run) => {
  assert.match(got.env, /^PORT=3000$/m, "the control: a value stays");
  assert.match(got.env, /^OPENAI_API_KEY=OPENAI-API-KEY$/m, "the control: a secret is named");
  assert.ok(got.stored.includes(OPENAI), "the control: the secret's value went to the store");
};

// Readable, and left out: each way of writing a key that desolate reads.
const LEFT: [what: string, text: string, value: string, key: string][] = [
  ["plain", `GITHUB_TOKEN=${token(1)}`, token(1), "GITHUB_TOKEN"],
  ["exported, double quotes", `export GH_TOKEN="${token(2)}"`, token(2), "GH_TOKEN"],
  ["single quotes", `NPM_TOKEN='npm_${"3".repeat(36)}'`, "3".repeat(36), "NPM_TOKEN"],
  [
    "back quotes",
    "STRIPE_SECRET_KEY=`sk_live_" + "4".repeat(30) + "`",
    "4".repeat(30),
    "STRIPE_SECRET_KEY",
  ],
  [
    "a trailing comment",
    `MY_SERVICE_SECRET=s5-value # was ${token(5)}`,
    token(5),
    "MY_SERVICE_SECRET",
  ],
  [
    "over lines",
    `MY_SERVICE_TOKEN="-----BEGIN\n${token(6)}\n-----END" # key`,
    token(6),
    "MY_SERVICE_TOKEN",
  ],
  ["lone carriage returns", `A=1\rGITHUB_TOKEN=${T}\rB=2`, T, "GITHUB_TOKEN"],
  ["CRLF", `GITHUB_TOKEN=${T}\r\nB=2`, T, "GITHUB_TOKEN"],
  [
    "keys named as an object's own",
    `__proto__=${T}\nconstructor=${T}\ntoString=${T}`,
    T,
    "toString",
  ],
  [
    "a secret's value over two lines",
    `OPENAI_API_KEY2="sk-proj-${"a".repeat(30)}\\n"`,
    "a".repeat(30),
    "OPENAI_API_KEY2",
  ],
];
// Comments that hold a secret: left out as a comment naming the key.
const COMMENTED: [what: string, text: string, value: string][] = [
  ["a commented-out token", `#GITHUB_TOKEN=${T}`, T],
  ["an old key, kept as a comment", `# OLD_KEY=sk-proj-${"o".repeat(30)}`, "o".repeat(30)],
  ["a token in a value's comment", `DEBUG=1 # GITHUB_TOKEN=${T}`, T],
];
// Not read whole, or read differently by readers: the import is refused.
const REFUSED: [what: string, text: string, line: number, key: string | null][] = [
  ["the colon form", `GITHUB_TOKEN: ${T}`, 1, "GITHUB_TOKEN"],
  ["a set key then the colon form", `GITHUB_TOKEN=x\nGITHUB_TOKEN: ${T}`, 2, "GITHUB_TOKEN"],
  ["a hyphen in the key", `GITHUB-TOKEN=${T}`, 1, "GITHUB-TOKEN"],
  ["a digit first", `1GITHUB_TOKEN=${T}`, 1, "1GITHUB_TOKEN"],
  ["the key alone, = on the next line", `GITHUB_TOKEN\n=${T}`, 1, null],
  ["empty, then a quoted value", `GITHUB_TOKEN=\n"${T}"`, 2, null],
  ["empty, then single quotes", `GITHUB_TOKEN=\n'${T}'`, 2, null],
  ["spaced, then back quotes", `GITHUB_TOKEN =\n  \`${T}\``, 2, null],
  ["export on a line of its own", `export\nGITHUB_TOKEN=${T}`, 1, null],
  ["a line separator", `PORT=3000 GITHUB_TOKEN=${T}`, 1, null],
  ["a NUL", `PORT=1\u0000GITHUB_TOKEN=${T}`, 1, null],
  ["a full-width =", `GITHUB_TOKEN＝${T}`, 1, null],
  ["text after the closing quote", `GITHUB_TOKEN="${T}" trailing`, 1, "GITHUB_TOKEN"],
  ["a backslash before a single quote", `NOTE='a\\'\n${T}'`, 1, "NOTE"],
  ["two backslashes before a double quote", `NOTE="a\\\\"\nGITHUB_TOKEN=${T}"`, 1, "NOTE"],
  [
    "text after a multi-line value",
    `MY_SERVICE_TOKEN="-----BEGIN\n${T}\n-----END" x`,
    3,
    "MY_SERVICE_TOKEN",
  ],
  ["a # with no space before it", `GITHUB_TOKEN=${T}#c`, 1, "GITHUB_TOKEN"],
  ["a quote never closed", `DEPLOY_TOKEN="${T}`, 1, "DEPLOY_TOKEN"],
  ["a byte-order mark inside the file", `\uFEFFGITHUB_TOKEN=${T}`, 1, null],
];

describe("T1 a .env imported: what desolate cannot place is left out, value and all", () => {
  for (const [what, text, value, key] of LEFT)
    it(`left out, as a comment naming it: ${what}`, async () => {
      const got = await run(`# keys\n${text}\n${CONTROL}`);
      assert.equal(got.refused, null);
      nowhere(got, value, what);
      assert.match(got.env, new RegExp(`^# ${key} left out by desolate, undecided: `, "m"));
      assert.ok(
        got.rows.some((r) => r.key === key && r.kind === "ask"),
        `${key} is in the plan`,
      );
      assert.match(got.said, new RegExp(`^ {2}out\\? {4}${key}: `, "m"));
      controls(got);
    });

  for (const [what, text, value] of COMMENTED)
    it(`a comment that holds a secret is left out: ${what}`, async () => {
      const got = await run(`${text}\n${CONTROL}`);
      nowhere(got, value, what);
      controls(got);
      // The control: a comment that is prose stays as it was.
      assert.match((await run(`# a note\n${CONTROL}`)).env, /^# a note$/m);
    });

  for (const [what, text, line, key] of REFUSED)
    it(`refused, by line${key ? " and key" : ""}, never by value: ${what}`, async () => {
      const got = await run(`${CONTROL}${text}\n`);
      assert.ok(got.refused, `${what}: imported`);
      const at = CONTROL.split("\n").length - 1 + line;
      assert.ok(
        got.refused.message.startsWith(`line ${at}${key ? ` (${key})` : ""} of the .env `),
        got.refused.message,
      );
      assert.equal(got.refused.code, 64);
      nowhere(got, T.slice(4, 20), what);
      assert.deepEqual(got.stored, [], "nothing is set when the file is refused");
    });
  it("a key set twice: its earlier line, never read, is left out; a byte-order mark first is read", async () => {
    const twice = await run(`UPSTREAM_TOKEN=${token(8)}\nUPSTREAM_TOKEN=\n${CONTROL}`);
    nowhere(twice, token(8), "set twice");
    assert.match(
      twice.env,
      /^# UPSTREAM_TOKEN left out by desolate: set again below\nUPSTREAM_TOKEN=$/m,
    );
    controls(twice);
    const bom = await run(`\uFEFFGITHUB_TOKEN=${T}\n${CONTROL}`);
    nowhere(bom, T, "a byte-order mark");
    controls(bom);
  });
  it("the control for the refusals: the same file without the line imports", async () => {
    controls(await run(CONTROL));
  });

  it("rewriteEnv leaves out a key with no row, or a kind it does not know, beside one kept", () => {
    const lines = parseEnv(`GITHUB_TOKEN=${T}\nMINE=${T}\nPORT=3000`);
    const rows = planEnv(lines).map((r) =>
      r.key === "MINE" ? { ...r, kind: "valu" as never } : r,
    );
    const { env, unchosen } = rewriteEnv(
      lines,
      rows.filter((r) => r.key !== "GITHUB_TOKEN"),
    );
    assert.ok(!env.includes(T), env);
    assert.deepEqual(unchosen, ["GITHUB_TOKEN", "MINE"]);
    assert.match(env, /^PORT=3000$/m, "the control");
  });

  it("imported again, the .env it gave, or the same file a second time: the same .env", async () => {
    const text = `${LEFT.map(([, t]) => t).join("\n")}\n${CONTROL}`;
    const first = await run(text);
    assert.equal((await run(first.env, [], { into: first.domain })).env, first.env);
    assert.equal((await run(text, [], { into: first.domain })).env, first.env);
  });
});

describe("T1 keeping it in clear text is the word clear, and value is not taken for it", () => {
  const text = `GITHUB_TOKEN=${token(1)}\n${CONTROL}`;
  it("--choose value or local for such a key is refused with the three choices", async () => {
    for (const word of ["value", "local"]) {
      const got = await run(text, [`GITHUB_TOKEN=${word}`]);
      assert.match(got.refused!.message, /choose secret, clear or out$/);
      assert.equal(got.stored.length, 0);
    }
    // On a key desolate placed itself, value still keeps it as written (the control).
    assert.match((await run(text, ["OPENAI_API_KEY=value"])).env, /^OPENAI_API_KEY=sk-proj-/m);
  });

  it("value remembered for such a key (the old default) asks again; clear keeps it, remembered", async () => {
    const d = "upgraded";
    fs.mkdirSync(path.join(work, "home", "state", "env-import"), { recursive: true });
    fs.writeFileSync(
      path.join(work, "home", "state", "env-import", `${d}.json`),
      JSON.stringify({ GITHUB_TOKEN: { kind: "value" }, PORT: { kind: "value" } }),
    );
    const again = await run(text, [], { into: d });
    nowhere(again, token(1), "remembered value");
    assert.ok(again.rows.some((r) => r.key === "GITHUB_TOKEN" && r.kind === "ask"));
    const clear = await run(text, ["GITHUB_TOKEN=clear"], { into: d });
    assert.match(clear.env, new RegExp(`^GITHUB_TOKEN=${token(1)}$`, "m"), "chosen, it stays");
    assert.match(clear.remembered, /"GITHUB_TOKEN": \{\n\s+"kind": "clear"/);
    assert.match(
      (await run(text, [], { into: d })).env,
      new RegExp(`^GITHUB_TOKEN=${token(1)}$`, "m"),
    );
  });

  it("out chosen for an undecided key is not remembered; two choices for one key are refused", async () => {
    const got = await run(text, ["GITHUB_TOKEN=out"]);
    assert.equal(got.remembered, "", "the page's default is no choice to remember");
    assert.match(got.env, /^# GITHUB_TOKEN left out by desolate, as you chose$/m);
    const twice = await run(text, ["GITHUB_TOKEN=out", "GITHUB_TOKEN=clear"]);
    assert.equal(twice.refused?.message, "GITHUB_TOKEN is chosen twice");
  });

  it("--in-place: a key left out undecided refuses before anything is set; out, chosen, goes ahead", async () => {
    const refused = await run(text, [], { inPlace: true });
    assert.match(
      refused.refused!.message,
      /^--in-place would overwrite the \.env without .*: GITHUB_TOKEN$/,
    );
    assert.deepEqual(refused.stored, []);
    const file = path.join(work, "project.env");
    fs.writeFileSync(file, text);
    const opened = envFile(file, true, ENV_MAX, path.join(work, "home", "domains"));
    const done = await run(opened.read(), ["GITHUB_TOKEN=out"], { inPlace: true });
    opened.rewrite(done.env);
    const now = fs.readFileSync(file, "utf8");
    assert.ok(!now.includes(token(1)));
    assert.match(now, /^# GITHUB_TOKEN left out by desolate, as you chose$/m);
    assert.match(now, /^PORT=3000$/m, "the control");
  });
});

describe("T1 the secrets page: a key desolate could not place is sent as out unless changed", () => {
  // Just enough of the DOM for the page's script to load, plan and import.
  class El {
    children: El[] = [];
    text = "";
    value = "";
    selected = false;
    onclick: (() => Promise<void>) | null = null;
    [key: string]: unknown;
    tag: string;
    constructor(tag: string) {
      this.tag = tag;
    }
    get textContent(): string {
      return this.text + this.children.map((c) => c.textContent).join("");
    }
    set textContent(v: string) {
      this.text = v;
      this.children = [];
    }
    append(...nodes: (El | string)[]) {
      for (const n of nodes)
        this.children.push(typeof n === "string" ? Object.assign(new El("#"), { text: n }) : n);
    }
    replaceChildren(...nodes: El[]) {
      this.children = [];
      this.append(...nodes);
    }
    get firstChild() {
      return this.children[0];
    }
    get classList() {
      return { toggle() {}, add() {} };
    }
    setAttribute() {}
    addEventListener() {}
    scrollIntoView() {}
  }
  const select = () => {
    const node = new El("select");
    Object.defineProperty(node, "value", {
      get: () => (node.children.find((o) => o.selected) ?? node.children[0])?.value,
    });
    return node;
  };
  const all = (node: El, tag: string): El[] => [
    ...(node.tag === tag ? [node] : []),
    ...node.children.flatMap((c) => all(c, tag)),
  ];

  it("its select offers secret, clear text and left out, and is left out; a placed key offers value (the control)", async () => {
    const ids: Record<string, El> = {};
    const sent: { choices?: { key: string; kind: string }[] }[] = [];
    const context = {
      document: {
        getElementById: (id: string) => (ids[id] ??= new El("div")),
        createElement: (tag: string) => (tag === "select" ? select() : new El(tag)),
      },
      window: { desolateKey: { headers: {} } },
      location: { search: "?domain=acme" },
      history: { replaceState() {} },
      URLSearchParams,
      fetch: async (_: string, init?: { body: string }) => {
        if (init) sent.push(JSON.parse(init.body));
        return {
          ok: true,
          status: 200,
          json: async () => ({ domains: ["acme"], secrets: [], rows: [], env: "" }),
        };
      },
    };
    const page = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../release/host/approve-ui/secrets.js"),
      "utf8",
    );
    vm.runInNewContext(
      `${page}\nthis.plan = (rows) => { planned = { text: "T", rows }; showPlan(rows); };`,
      context,
    );
    const rows = planEnv(parseEnv(`GITHUB_TOKEN=${T}\nPORT=3000`));
    (context as unknown as { plan: (rows: unknown) => void }).plan(rows);
    const [asked, placed] = all(ids["plan-out"]!, "select");
    assert.deepEqual(
      asked!.children.map((o) => o.value),
      ["secret", "clear", "out"],
    );
    assert.equal(asked!.value, "out");
    assert.deepEqual(
      placed!.children.map((o) => o.value),
      ["secret", "value", "local", "out"],
    );
    assert.equal(placed!.value, "value");
    await all(ids["plan-out"]!, "button")[0]!.onclick!();
    assert.deepEqual(
      sent.at(-1)!.choices!.map((c) => [c.key, c.kind]),
      [
        ["GITHUB_TOKEN", "out"],
        ["PORT", "value"],
      ],
    );
  });
});
