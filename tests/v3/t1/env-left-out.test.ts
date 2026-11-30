// T1. A .env imported (host/env-import.ts, host/envfile.ts, the secrets page's script). The
// .env's own text is written back at one place, behind one judge (envfile.ts `held`: a
// secret's shape anywhere, or a line that reads as a secret's KEY=value): a value it finds a
// secret in makes its key one desolate asks about, left out unless the person chooses, and a
// comment it finds one in is left out. Every line is a blank, a comment, or an entry read
// whole; anything else, or what readers disagree on, refuses the import, by line and key,
// never by value. Keeping an asked key in clear text is the word `clear`, said at each import;
// `value` is not taken for it. Everything left out is in the plan. Each case is tried beside a
// key kept as a value and one made a secret.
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
const O2 = `sk-proj-${"w".repeat(32)}`;
const CONTROL = `OPENAI_API_KEY=${OPENAI}\nPORT=3000\n`;
const stateOf = (d: string) => path.join(work, "home", "state", "env-import", `${d}.json`);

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
  const state = () => (fs.existsSync(stateOf(d)) ? fs.readFileSync(stateOf(d), "utf8") : "");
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
  assert.equal(got.refused, null, got.refused?.message ?? "");
  assert.match(got.env, /^PORT=3000$/m, "the control: a value stays");
  assert.match(got.env, /^OPENAI_API_KEY=OPENAI-API-KEY$/m, "the control: a secret is named");
  assert.ok(got.stored.includes(OPENAI), "the control: the secret's value went to the store");
};

// A key that is read, and left out undecided: each way of writing one, and each value the
// judge finds a secret in (anywhere in it, over all its lines).
const LEFT: [what: string, text: string, value: string, key: string][] = [
  ["plain", `GITHUB_TOKEN=${token(1)}`, token(1), "GITHUB_TOKEN"],
  ["exported, double quotes", `export GH_TOKEN="${token(2)}"`, token(2), "GH_TOKEN"],
  ["single quotes", `NPM_TOKEN='npm_${"3".repeat(36)}'`, "3".repeat(36), "NPM_TOKEN"],
  [
    "back quotes",
    `STRIPE_SECRET_KEY=\`sk_live_${"4".repeat(30)}\``,
    "4".repeat(30),
    "STRIPE_SECRET_KEY",
  ],
  [
    "its own comment",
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
  ["a secret's value over two lines", `OPENAI_API_KEY2="${O2}\\n"`, O2.slice(8), "OPENAI_API_KEY2"],
  [
    "a token in a URL",
    `GIT_REMOTE_URL=https://x-access-token:${T}@github.com/o/r.git`,
    T,
    "GIT_REMOTE_URL",
  ],
  ["a key in JSON", `APP_CONFIG='{"openai":"${O2}"}'`, O2, "APP_CONFIG"],
  ["a key after a word", `NOTE="key ${O2}"`, O2, "NOTE"],
  ["a line of a value that reads as an entry", `NOTE="hello\nOPENAI_API_KEY=${O2}\n"`, O2, "NOTE"],
  [
    "a value whose lines read as entries",
    `APP_NAME='My app\nGITHUB_TOKEN=${T}\nGREETING=it'`,
    T,
    "APP_NAME",
  ],
  [
    "a name-only secret on a value's line",
    `NOTE='x\nMY_SERVICE_SECRET=s3cr3t-value-77\n'`,
    "s3cr3t-value-77",
    "NOTE",
  ],
  [
    "a Slack webhook",
    "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T0/B0/XyZ123",
    "XyZ123",
    "SLACK_WEBHOOK_URL",
  ],
  [
    "a private key in JSON",
    `CREDS_JSON='{"private_key":"-----BEGIN PRIVATE KEY-----\\nMIIE7\\n"}'`,
    "MIIE7",
    "CREDS_JSON",
  ],
];
// Comments, whole or after a value, that hold a secret: each left out, and a row of the plan.
const COMMENTED: [what: string, text: string, value: string][] = [
  ["commented out", `#GITHUB_TOKEN=${T}`, T],
  ["an editor's second #", `# # OPENAI_API_KEY=${O2}`, O2],
  ["##", `## GITHUB_TOKEN=${T}`, T],
  ["a colon", `#GITHUB_TOKEN: ${T}`, T],
  ["a list mark", `# - GITHUB_TOKEN=${T}`, T],
  ["a hyphen in the key", `#GITHUB-TOKEN=${T}`, T],
  ["quoted, then #", `#MY_VAR="${T}"#old`, T],
  ["two entries", `# PORT=3000 GITHUB_TOKEN=${T}`, T],
  ["prose", `# old token ${T}`, T],
  ["a name-only secret", "# MY_SERVICE_SECRET=s3cr3t-value-123", "s3cr3t-value-123"],
  ["a list mark, name only", "# * - MY_SERVICE_SECRET=s3cr3t-value-456", "s3cr3t-value-456"],
  ["after a value", `DEBUG=1 # ${T}`, T],
  ["after a value, ##", `DEBUG=1 ## GITHUB_TOKEN=${T}`, T],
  ["after a value, two entries", `DEBUG=1 # PORT=3000 GITHUB_TOKEN=${T}`, T],
  ["after a secret", `OPENAI_KEY_2=${O2} # was sk-proj-${"e".repeat(32)}`, "e".repeat(32)],
];
// Not read whole, or read differently by readers: the import is refused.
const REFUSED: [what: string, text: string, line: number, key: string | null][] = [
  ["the colon form", `GITHUB_TOKEN: ${T}`, 1, "GITHUB_TOKEN"],
  ["a set key then the colon form", `GITHUB_TOKEN=x\nGITHUB_TOKEN: ${T}`, 2, "GITHUB_TOKEN"],
  ["a hyphen in the key", `GITHUB-TOKEN=${T}`, 1, "GITHUB-TOKEN"],
  ["a digit first", `1GITHUB_TOKEN=${T}`, 1, "1GITHUB_TOKEN"],
  ["the key alone, = on the next line", `GITHUB_TOKEN\n=${T}`, 1, null],
  ["empty, then a quoted value", `GITHUB_TOKEN=\n"${T}"`, 2, null],
  ["spaced, then back quotes", `GITHUB_TOKEN =\n  \`${T}\``, 2, null],
  ["export on a line of its own", `export\nGITHUB_TOKEN=${T}`, 1, null],
  ["a line separator", `PORT=3000 GITHUB_TOKEN=${T}`, 1, null],
  ["a NUL", `PORT=1\u0000GITHUB_TOKEN=${T}`, 1, null],
  ["a control character on a value's later line", `NOTE="a\n\u0007${T}"`, 2, "NOTE"],
  ["text after the closing quote", `GITHUB_TOKEN="${T}" trailing`, 1, "GITHUB_TOKEN"],
  ["a backslash before a single quote", `NOTE='a\\'\n${T}'`, 1, "NOTE"],
  ["two backslashes before a double quote", `NOTE="a\\\\"\nGITHUB_TOKEN=${T}"`, 1, "NOTE"],
  [
    "text after a multi-line value",
    `MY_SERVICE_TOKEN="-----BEGIN\n${T}\n-----END" x`,
    3,
    "MY_SERVICE_TOKEN",
  ],
  ["back quotes over lines", `NOTE=\`hello\nOPENAI_API_KEY=${O2}\n\``, 1, "NOTE"],
  ["a # with no space before it", `GITHUB_TOKEN=${T}#c`, 1, "GITHUB_TOKEN"],
  ["a quote never closed", `DEPLOY_TOKEN="${T}`, 1, "DEPLOY_TOKEN"],
  ["a byte-order mark inside the file", `﻿GITHUB_TOKEN=${T}`, 1, null],
  ["a key that is a token", `sk_live_${"7".repeat(24)}=1`, 1, null],
];

describe("T1 a .env imported: what the judge finds a secret in is left out, and in the plan", () => {
  for (const [what, text, value, key] of LEFT)
    it(`a key left out, undecided, as a comment naming it: ${what}`, async () => {
      const got = await run(`# keys\n${text}\n${CONTROL}`);
      controls(got);
      nowhere(got, value, what);
      assert.match(got.env, new RegExp(`^# ${key} left out by desolate, undecided: `, "m"));
      assert.ok(
        got.rows.some((r) => r.key === key && r.kind === "ask"),
        `${key} is in the plan`,
      );
      assert.match(got.said, new RegExp(`^ {2}out\\? {4}${key}: `, "m"));
    });

  for (const [what, text, value] of COMMENTED)
    it(`a comment that holds a secret is left out, and a row of the plan: ${what}`, async () => {
      const got = await run(`${CONTROL}${text}\n`);
      controls(got);
      nowhere(got, value, what);
      assert.match(
        got.said,
        /^ {2}out\? {4}line 3: a comment that holds [^\n]*: edit that line by hand to keep it$/m,
        "a line is edited by hand: no --choose is offered for it",
      );
      // The controls: a comment that is prose, and a placeholder (no digit), stay as written,
      // and do not stop --in-place.
      const kept = await run(`# a note\n# API_KEY=changeme\n${CONTROL}`, [], { inPlace: true });
      assert.match(kept.env, /^# a note\n# API_KEY=changeme$/m);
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
      nowhere(got, "7".repeat(24), what);
      assert.deepEqual(got.stored, [], "nothing is set when the file is refused");
    });
  it("the controls for the refusals: the file without the line, an empty value and its comment, and a byte-order mark first, are read", async () => {
    controls(await run(CONTROL));
    controls(await run(`EMPTY= # a note\n${CONTROL}`));
    controls(await run(`﻿${CONTROL}`));
  });

  it("a key set twice: its earlier line, never read, is left out, and in the plan", async () => {
    const twice = await run(`UPSTREAM_TOKEN=${token(8)}\nUPSTREAM_TOKEN=\n${CONTROL}`);
    controls(twice);
    nowhere(twice, token(8), "set twice");
    assert.match(
      twice.said,
      /^ {2}out\? {4}line 1: an earlier line of UPSTREAM_TOKEN, set again below/m,
    );
  });

  it("rewriteEnv leaves out a key with no row, or a kind it does not know, beside one kept", () => {
    const lines = parseEnv(`GITHUB_TOKEN=${T}\nMINE=${T}\nPORT=3000`);
    const rows = planEnv(lines).map((r) =>
      r.key === "MINE" ? { ...r, kind: "valu" as never } : r,
    );
    const { env } = rewriteEnv(
      lines,
      rows.filter((r) => r.key !== "GITHUB_TOKEN"),
    );
    assert.ok(!env.includes(T), env);
    assert.match(env, /^PORT=3000$/m, "the control");
  });

  it("the size is checked before the text is read", async () => {
    const got = await run(`A="${"\n".repeat(70_000)}`);
    assert.match(got.refused!.message, /^a \.env of at most 64 KiB/);
  });

  it("the text is linear to read: an unclosed quote over 200,000 lines is refused in well under a second", () => {
    const started = Date.now();
    assert.throws(() => parseEnv(`A="${"\n".repeat(200_000)}`), /never closes/);
    assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
  });

  it("imported again, the .env it gave, or the same file a second time: the same .env", async () => {
    const text = `${LEFT.map(([, t]) => t).join("\n")}\n${COMMENTED.map(([, t]) => t).join("\n")}\n${CONTROL}`;
    const first = await run(text);
    controls(first);
    assert.equal((await run(first.env, [], { into: first.domain })).env, first.env);
    assert.equal((await run(text, [], { into: first.domain })).env, first.env);
  });
});

describe("T1 keeping it in clear text is the word clear, said each time; value is not taken for it", () => {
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

  it("clear keeps it for this import only; what was remembered (value, clear, broken) asks again", async () => {
    const clear = await run(text, ["GITHUB_TOKEN=clear"]);
    assert.match(clear.env, new RegExp(`^GITHUB_TOKEN=${token(1)}$`, "m"), "chosen, it stays");
    assert.equal(clear.remembered, "", "clear is not remembered");
    nowhere(await run(text, [], { into: clear.domain }), token(1), "the next import");
    for (const state of [
      { GITHUB_TOKEN: { kind: "value" }, PORT: { kind: "local" } },
      { GITHUB_TOKEN: { kind: "clear" } },
      { GITHUB_TOKEN: { kind: "secret" }, OPENAI_API_KEY: { kind: "secret" } },
      null,
      [],
    ]) {
      const d = `old${++domain}`;
      fs.mkdirSync(path.dirname(stateOf(d)), { recursive: true });
      fs.writeFileSync(stateOf(d), JSON.stringify(state));
      const got = await run(text, [], { into: d });
      controls(got);
      nowhere(got, token(1), JSON.stringify(state));
      assert.ok(got.rows.some((r) => r.key === "GITHUB_TOKEN" && r.kind === "ask"));
    }
  });

  it("out chosen for an undecided key is not remembered; two choices for one key are refused", async () => {
    const got = await run(text, ["GITHUB_TOKEN=out"]);
    assert.equal(got.remembered, "", "the page's default is no choice to remember");
    assert.match(got.env, /^# GITHUB_TOKEN left out by desolate, as you chose$/m);
    const twice = await run(text, ["GITHUB_TOKEN=out", "GITHUB_TOKEN=clear"]);
    assert.equal(twice.refused?.message, "GITHUB_TOKEN is chosen twice");
  });

  it("--in-place: a key or a line left out undecided refuses before anything is set, with what to do for each; out, chosen, goes ahead", async () => {
    const refused = await run(`${text}#OLD=${T}\n`, [], { inPlace: true });
    assert.match(
      refused.refused!.message,
      /: GITHUB_TOKEN; line 4 \(a comment that holds a GitHub token\)$/,
    );
    assert.equal(
      refused.refused!.fix,
      "choose for GITHUB_TOKEN (--choose KEY=secret:<host>, KEY=clear or KEY=out); edit line 4 of the file by hand; or use --print-env instead of --in-place",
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
    // A key undecided, a line left out (a comment that holds a token), a key placed.
    const lines = parseEnv(`GITHUB_TOKEN=${T}\n# old ${T}\nPORT=3000`);
    const rows = [...planEnv(lines), ...rewriteEnv(lines, planEnv(lines)).left];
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
    assert.equal(
      all(ids["plan-out"]!, "select").length,
      2,
      "a line left out has nothing to choose",
    );
    assert.match(
      ids["plan-out"]!.textContent,
      /a comment that holds a GitHub token: left out of the workspace.s \.env/,
    );
    assert.deepEqual(
      sent.at(-1)!.choices!.map((c) => [c.key, c.kind]),
      [
        ["GITHUB_TOKEN", "out"],
        ["PORT", "value"],
      ],
    );
  });
});
