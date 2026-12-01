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
    "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T0ABC/B0DEF/XyZ1234567890abcdEF",
    "XyZ1234567890abcdEF",
    "SLACK_WEBHOOK_URL",
  ],
  [
    "a token after a line of an app's own value (local)",
    `DATABASE_URL="postgres://u:p@h/db\nGITHUB_TOKEN=${T}"`,
    T,
    "DATABASE_URL",
  ],
  [
    "a token percent-encoded in a URL",
    `CALLBACK_URL=https://x.example/cb?state=1%26token%3D${T}`,
    T,
    "CALLBACK_URL",
  ],
  [
    "a value read one way and written another",
    'MY_TOKEN="\\pk_live_abcd1234"',
    "abcd1234",
    "MY_TOKEN",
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
  ["a hyphen in the key, name only", "# MY-API-KEY=abcd1234efgh5678", "abcd1234efgh5678"],
  ["a colon, hyphens, name only", "# STRIPE-SECRET-KEY: abcd1234efgh5678", "abcd1234efgh5678"],
  ["letters only, but long", "# MY_API_KEY=correct-horse-battery-staple", "correct-horse-battery"],
];
// Not read whole, or read differently by readers: the import is refused, by line (and key,
// for an entry read), never by value. Each with its fix, and the text after following it as
// written (steps: each refused differently from the last, the last imported).
const N = "\u00a0";
const REFUSED: [
  what: string,
  text: string,
  line: number,
  key: string | null,
  fix: string,
  steps: string[],
][] = [
  [
    "the colon form",
    `GITHUB_TOKEN: ${T}`,
    1,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN=${T}`],
  ],
  [
    "a set key then the colon form",
    `GITHUB_TOKEN=x\nGITHUB_TOKEN: ${T}`,
    2,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN=x\nGITHUB_TOKEN=${T}`],
  ],
  [
    "a hyphen in the key",
    `MY-API-KEY=${T}`,
    1,
    null,
    "write it as KEY=value, or take the line out",
    [`MY_API_KEY=${T}`],
  ],
  [
    "a digit first",
    `1GITHUB_TOKEN=${T}`,
    1,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN=${T}`],
  ],
  [
    "what looks like a key is a value",
    "550E8400-E29B-41D4-A716-446655440000: x",
    1,
    null,
    "write it as KEY=value, or take the line out",
    [""],
  ],
  [
    "the key alone, = on the next line",
    `GITHUB_TOKEN\n=${T}`,
    1,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN=${T}`],
  ],
  [
    "empty, then a quoted value",
    `GITHUB_TOKEN=\n"${T}"`,
    2,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN="${T}"`],
  ],
  [
    "spaced, then back quotes",
    `GITHUB_TOKEN =\n  \`${T}\``,
    2,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN = \`${T}\``],
  ],
  [
    "export on a line of its own",
    `export\nGITHUB_TOKEN=${T}`,
    1,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN=${T}`],
  ],
  [
    "a byte-order mark inside the file",
    `\uFEFFGITHUB_TOKEN=${T}`,
    1,
    null,
    "write it as KEY=value, or take the line out",
    [`GITHUB_TOKEN=${T}`],
  ],
  [
    "a line separator",
    `PORT=3000\u2028GITHUB_TOKEN=${T}`,
    1,
    null,
    "write it as KEY=value with none, on one line",
    [`PORT=3000\nGITHUB_TOKEN=${T}`],
  ],
  [
    "a line separator inside quotes",
    'NOTE="a\u2028b"',
    1,
    null,
    "write it as KEY=value with none, on one line",
    ['NOTE="a b"'],
  ],
  [
    "a NUL",
    `A=1\u0000GITHUB_TOKEN=${T}`,
    1,
    null,
    "write it as KEY=value with none, on one line",
    [`A=1\nGITHUB_TOKEN=${T}`],
  ],
  [
    "a control character on a value's later line",
    `NOTE="a\n\u0007${T}"`,
    2,
    "NOTE",
    "write it as KEY=value with none, on one line",
    [`NOTE="a ${T}"`],
  ],
  [
    "a no-break space before a quote",
    `MY_SERVICE_TOKEN_2=${N}"sk-proj-qqqq # qqqq${"q".repeat(28)}"`,
    1,
    null,
    "write it with plain spaces, or put the value in quotes",
    [`MY_SERVICE_TOKEN_2= "sk-proj-qqqq # qqqq${"q".repeat(28)}"`],
  ],
  [
    "an ideographic space",
    `MY_SERVICE_TOKEN=\u3000'abcd # efgh1234'`,
    1,
    null,
    "write it with plain spaces, or put the value in quotes",
    ["MY_SERVICE_TOKEN= 'abcd # efgh1234'"],
  ],
  [
    "a byte-order mark after =",
    'MY_SERVICE_TOKEN=\uFEFF"abcd # efgh1234"',
    1,
    null,
    "write it with plain spaces, or put the value in quotes",
    ['MY_SERVICE_TOKEN="abcd # efgh1234"'],
  ],
  [
    "text after the closing quote",
    `GITHUB_TOKEN="${T}" trailing`,
    1,
    "GITHUB_TOKEN",
    "end the line at the closing quote (a # comment may follow)",
    [`GITHUB_TOKEN="${T}"`],
  ],
  [
    "text after a multi-line value",
    `MY_SERVICE_TOKEN="-----BEGIN\n${T}\n-----END" x`,
    3,
    "MY_SERVICE_TOKEN",
    "end the line at the closing quote (a # comment may follow)",
    [`MY_SERVICE_TOKEN="-----BEGIN\n${T}\n-----END"`],
  ],
  [
    "a backslash before what would close a double quote: it escapes it",
    'WIN_PATH="C:\\dir\\"',
    1,
    "WIN_PATH",
    "close it, or write it as WIN_PATH=value",
    ["WIN_PATH=C:\\dir\\"],
  ],
  [
    "a backslash before a single quote, over lines",
    `NOTE='a\\'\n${T}'`,
    1,
    "NOTE",
    "write it without quotes, where a backslash is only a backslash: NOTE=...",
    [`NOTE=a\\'\n${T}'`, "NOTE=a\\'"],
  ],
  [
    "back quotes over lines",
    `NOTE=\`hello\nOPENAI_API_KEY=${O2}\n\``,
    1,
    "NOTE",
    "write it in single or double quotes: NOTE='...'",
    [`NOTE='hello\nOPENAI_API_KEY=${O2}\n'`],
  ],
  [
    "a # with no space before it",
    `GITHUB_TOKEN=${T}#c`,
    1,
    "GITHUB_TOKEN",
    "put the value in single quotes: GITHUB_TOKEN='...'",
    [`GITHUB_TOKEN='${T}#c'`],
  ],
  [
    "a # beside a double quote",
    'X=a"b#c',
    1,
    "X",
    "put the value in single quotes: X='...'",
    ["X='a\"b#c'"],
  ],
  [
    "a # beside both quotes",
    "X=a\"b'#c",
    1,
    "X",
    'put the value in double quotes, with a backslash before each double quote in it: X="..."',
    ['X="a\\"b\'#c"'],
  ],
  [
    "a quote never closed",
    `DEPLOY_TOKEN="${T}`,
    1,
    "DEPLOY_TOKEN",
    "close it, or write it as DEPLOY_TOKEN=value",
    [`DEPLOY_TOKEN="${T}"`],
  ],
  [
    "a key that is a token",
    `sk_live_${"7".repeat(24)}=1`,
    1,
    null,
    "a key is a name: write it as NAME=value",
    ["NAME=1"],
  ],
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

  for (const [what, text, line, key, fix, steps] of REFUSED)
    it(`refused, by line${key ? " and key" : ""}, never by value, and its fix followed imports: ${what}`, async () => {
      const got = await run(`${CONTROL}${text}\n`);
      assert.ok(got.refused, `${what}: imported`);
      const at = CONTROL.split("\n").length - 1 + line;
      assert.ok(
        got.refused.message.startsWith(`line ${at}${key ? ` (${key})` : ""} of the .env `),
        got.refused.message,
      );
      assert.equal(got.refused.fix, fix);
      assert.equal(got.refused.code, 64);
      nowhere(got, T.slice(4, 20), what);
      nowhere(got, "7".repeat(24), what);
      assert.deepEqual(got.stored, [], "nothing is set when the file is refused");
      // The fix as written: each step refused differently from the one before, the last read.
      let before = got.refused.message;
      for (const [i, step] of steps.entries()) {
        const next = await run(`${CONTROL}${step}\n`);
        if (i === steps.length - 1) controls(next);
        else {
          assert.ok(next.refused && next.refused.message !== before, `${what}: step ${i}`);
          before = next.refused.message;
        }
      }
    });
  it("the controls for the refusals: the file without the line, an empty value and its comment, and a byte-order mark first, are read", async () => {
    controls(await run(CONTROL));
    controls(await run(`EMPTY= # a note\n${CONTROL}`));
    // Double quotes read as every reader reads them: a backslash escapes the next character.
    controls(await run(`NOTE="say \\"hi\\" now"\nCONFIG="{\\"a\\":1}"\n${CONTROL}`));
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

  it("imported again: in the .env it gave, each secret's line is already a secret, kept, nothing set or remembered; the same file a second time, the same .env", async () => {
    const text = `${LEFT.map(([, t]) => t).join("\n")}\n${COMMENTED.map(([, t]) => t).join("\n")}\n${CONTROL}`;
    const first = await run(text);
    controls(first);
    const again = await run(first.env, [], { into: first.domain });
    assert.equal(again.refused, null, again.refused?.message ?? "");
    assert.equal(again.env, first.env);
    assert.deepEqual(again.stored, [], "nothing is set for a key that is already a secret");
    assert.equal(again.remembered, first.remembered);
    assert.match(
      again.said,
      /^ {2}already OPENAI_API_KEY -> OPENAI-API-KEY: its value is the name desolate writes for its secret; nothing is set, and its line stays as it is$/m,
    );
    assert.equal((await run(text, [], { into: first.domain })).env, first.env);
    // The control: the same key with a value that is not its name is a secret again.
    assert.deepEqual((await run(CONTROL, [], { into: first.domain })).stored, [OPENAI]);
    const chose = await run(first.env, ["OPENAI_API_KEY=value"], { into: first.domain });
    assert.match(chose.refused!.message, /^OPENAI_API_KEY is already a secret \(OPENAI-API-KEY\)/);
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

  it("--in-place never removes a value it does not store: a key left out, undecided or out, refuses; secret or clear goes ahead", async () => {
    for (const choices of [[], ["GITHUB_TOKEN=out"]]) {
      const refused = await run(text, choices, { inPlace: true });
      assert.equal(
        refused.refused?.message,
        "--in-place would leave GITHUB_TOKEN out of the .env, and its value would then be in no file and no store",
      );
      assert.equal(
        refused.refused!.fix,
        "for GITHUB_TOKEN, --choose GITHUB_TOKEN=secret:<host> or --choose GITHUB_TOKEN=clear; or take its line out of the file yourself; or use --print-env instead of --in-place",
      );
      assert.deepEqual(refused.stored, []);
    }
    // A key desolate placed, out: the fix names value, not clear.
    const placed = await run(CONTROL, ["OPENAI_API_KEY=out"], { inPlace: true });
    assert.match(placed.refused!.fix ?? "", /--choose OPENAI_API_KEY=value;/);
    // Each fix, followed.
    controls(await run(text, ["GITHUB_TOKEN=secret:api.github.com"], { inPlace: true }));
    controls(await run(text, ["GITHUB_TOKEN=clear"], { inPlace: true }));
    controls(await run(CONTROL, [], { inPlace: true }));
  });

  it("--in-place keeps the person's comments as they are, and an earlier line of a key kept; an earlier line of a secret is replaced, and nothing refuses", async () => {
    const comments = `# OPENAI_API_KEY=your-openai-api-key-here\n# Anthropic: get one at https://console.anthropic.com\n#OLD=${T}\nDEBUG=1 # was ${T}\nKEEP=1 # old ${T}\n`;
    const got = await run(`${comments}DEBUG=2\nOPENAI_API_KEY=${O2}\n${CONTROL}`, [], {
      inPlace: true,
    });
    controls(got);
    assert.ok(got.env.startsWith(comments.replace("DEBUG=1 # was", "DEBUG=1 # was")), got.env);
    assert.match(
      got.env,
      /^# an earlier line of OPENAI_API_KEY, set again below: left out by desolate$/m,
    );
    // The control: for the workspace (no --in-place), the comments that hold a secret go.
    nowhere(await run(`${comments}${CONTROL}`), T, "a comment, for the workspace");
    // The file itself, through envFile.
    const file = path.join(work, "project.env");
    fs.writeFileSync(file, `${comments}${text}`);
    const opened = envFile(file, true, ENV_MAX, path.join(work, "home", "domains"));
    const done = await run(opened.read(), ["GITHUB_TOKEN=secret:api.github.com"], {
      inPlace: true,
    });
    opened.rewrite(done.env);
    const now = fs.readFileSync(file, "utf8");
    assert.ok(now.startsWith(comments), "the comments, as they were");
    assert.match(now, /^GITHUB_TOKEN=GITHUB-TOKEN$/m);
    assert.match(now, /^PORT=3000$/m, "the control");
  });
});

describe("T1 a choice holds for what it was made on, and the import is applied whole or refused whole", () => {
  it("clear on a key desolate placed is refused, naming value; value, chosen now, keeps it; remembered, it keeps nothing the judge holds", async () => {
    const d = `rv${++domain}`;
    const refused = await run(CONTROL, ["OPENAI_API_KEY=clear"], { into: d });
    assert.match(
      refused.refused!.message,
      /^OPENAI_API_KEY: clear is for a key desolate leaves out unless you choose/,
    );
    assert.equal(refused.refused!.fix, "--choose OPENAI_API_KEY=value keeps it as it is written");
    const kept = await run(CONTROL, ["OPENAI_API_KEY=value"], { into: d });
    assert.match(kept.env, new RegExp(`^OPENAI_API_KEY=${OPENAI}$`, "m"), "the fix, followed");
    // The value remembered; the next value holds a GitHub token too: asked, and not written.
    const next = await run(`OPENAI_API_KEY=${OPENAI},${T}\nPORT=3000\n`, [], { into: d });
    nowhere(next, T, "remembered value");
    assert.ok(next.rows.some((r) => r.key === "OPENAI_API_KEY" && r.kind === "ask"));
    const inPlace = await run(`OPENAI_API_KEY=${OPENAI},${T}\nPORT=3000\n`, [], {
      into: d,
      inPlace: true,
    });
    assert.ok(inPlace.refused, "--in-place refuses it, undecided");
  });

  it("out is never remembered, for any key, even where a secret was", async () => {
    const d = `as${++domain}`;
    await run(`GITHUB_TOKEN=${T}\n`, ["GITHUB_TOKEN=secret:api.github.com@authorization"], {
      into: d,
    });
    const out = await run(`GITHUB_TOKEN=${T}\n`, ["GITHUB_TOKEN=out"], { into: d });
    assert.match(out.env, /^# GITHUB_TOKEN left out by desolate, as you chose$/m);
    assert.doesNotMatch(out.remembered, /"out"/);
    const placed = await run(CONTROL, ["OPENAI_API_KEY=out"]);
    assert.equal(placed.remembered, "", "a key desolate placed, out: not remembered");
    // An out remembered before is not taken: the key is a secret again.
    const d2 = `old${++domain}`;
    fs.mkdirSync(path.dirname(stateOf(d2)), { recursive: true });
    fs.writeFileSync(stateOf(d2), JSON.stringify({ OPENAI_API_KEY: { kind: "out" } }));
    controls(await run(CONTROL, [], { into: d2 }));
  });

  it("the comment of a line rewritten or left out is never written, whatever it holds; a kept line's own is judged", async () => {
    const old = "QQold0123456789abcdef";
    for (const text of [
      `SERPAPI_API_KEY=${"s".repeat(30)} # old: ${old}`,
      `SERPAPI_API_KEY=${"s".repeat(30)}\t# old: ${old}`,
      `SERPAPI_API_KEY="${"s".repeat(30)}" # old: ${old}`,
      `SERPAPI_API_KEY=${"t".repeat(30)} # old: ${old}\nSERPAPI_API_KEY=${"s".repeat(30)}`,
      `GITHUB_TOKEN=${T} # old: ${old}`,
    ]) {
      const got = await run(`${text}\n${CONTROL}`);
      controls(got);
      nowhere(got, old, text);
    }
    // The control: a value's own comment, with nothing the judge holds, stays.
    assert.match(
      (await run(`DEBUG=1 # old: ${old}\n${CONTROL}`)).env,
      new RegExp(`^DEBUG=1 # old: ${old}$`, "m"),
    );
  });

  it("a value remembered for a key desolate could not place keeps nothing, however short", async () => {
    const d = `mv${++domain}`;
    fs.mkdirSync(path.dirname(stateOf(d)), { recursive: true });
    fs.writeFileSync(stateOf(d), JSON.stringify({ MYSTERY_TOKEN: { kind: "value" } }));
    const got = await run(`MYSTERY_TOKEN=QQSECabcdefgh\n${CONTROL}`, [], { into: d });
    nowhere(got, "QQSECabcdefgh", "a short value, remembered value");
    assert.ok(got.rows.some((r) => r.key === "MYSTERY_TOKEN" && r.kind === "ask"));
  });

  it("a line already a secret is written as a secret's line, its comment never; an earlier line with another value refuses the import, by line", async () => {
    for (const inPlace of [false, true]) {
      const got = await run(
        `OPENAI_API_KEY="OPENAI-API-KEY" # old ${T} and QQnoshape123\nPORT=3000\n`,
        [],
        { inPlace },
      );
      assert.equal(got.env, 'OPENAI_API_KEY="OPENAI-API-KEY"\nPORT=3000\n', `inPlace ${inPlace}`);
      assert.deepEqual(got.stored, []);
      const twice = await run(
        `OPENAI_API_KEY=OPENAI-API-KEY\nOPENAI_API_KEY=OPENAI-API-KEY\n`,
        [],
        { inPlace },
      );
      assert.equal(twice.env, "OPENAI_API_KEY=OPENAI-API-KEY\nOPENAI_API_KEY=OPENAI-API-KEY\n");
      const lost = await run(
        `# rotated\nOPENAI_API_KEY=${OPENAI}\nOPENAI_API_KEY=OPENAI-API-KEY\n`,
        [],
        { inPlace },
      );
      assert.equal(
        lost.refused?.message,
        "OPENAI_API_KEY is set on line 2 to a value, and on line 3 to the name of its secret (OPENAI-API-KEY): written back, that value would be in no file and no store",
      );
      assert.equal(
        lost.refused!.fix,
        "keep one of the two lines: line 2 to import its value as the new secret, or line 3 to leave the secret as it is",
      );
      assert.deepEqual(lost.stored, []);
      // Each half of the fix, followed.
      assert.deepEqual(
        (await run(`# rotated\nOPENAI_API_KEY=${OPENAI}\n`, [], { inPlace })).stored,
        [OPENAI],
      );
      assert.equal(
        (await run("# rotated\nOPENAI_API_KEY=OPENAI-API-KEY\n", [], { inPlace })).refused,
        null,
      );
    }
  });

  it("whole or not at all: a second secret the root would refuse stops the import before the first is set", async () => {
    for (const bad of ["MY_TOKEN=", 'MY_TOKEN="a\nb"', "MY_TOKEN=xMY-TOKENx"]) {
      const got = await run(`${CONTROL}${bad}\n`, ["MY_TOKEN=secret:api.x.example"]);
      assert.match(got.refused?.message ?? "", /^MY_TOKEN/, bad);
      assert.deepEqual(got.stored, [], `${bad}: OPENAI_API_KEY was not set either`);
    }
    controls(await run(`${CONTROL}MY_TOKEN=abc123\n`, ["MY_TOKEN=secret:api.x.example"]));
  });

  it("a key whose value is more than one line, chosen out, is still not offered secret under --in-place", async () => {
    const got = await run(`${CONTROL}MY_SERVICE_TOKEN="line1\nline2"\n`, ["MY_SERVICE_TOKEN=out"], {
      inPlace: true,
    });
    assert.equal(
      got.refused?.fix,
      "for MY_SERVICE_TOKEN, --choose MY_SERVICE_TOKEN=clear; or take its line out of the file yourself; or use --print-env instead of --in-place",
    );
  });

  it("a key whose value is more than one line is not offered secret, and secret chosen for it refuses the import before any secret is set", async () => {
    const text = `${CONTROL}MY_SERVICE_TOKEN="line1\nline2"\n`;
    const plan = await run(text);
    assert.match(
      plan.said,
      /^ {2}out\? {4}MY_SERVICE_TOKEN: .*undecided: --choose MY_SERVICE_TOKEN=clear/m,
    );
    const got = await run(text, ["MY_SERVICE_TOKEN=secret:api.example.com"]);
    assert.match(got.refused!.message, /^MY_SERVICE_TOKEN: secret is not a choice for a key/);
    assert.deepEqual(got.stored, [], "OPENAI_API_KEY was not set either");
  });

  it("rewriteEnv refuses to write a kept entry the judge holds: the plan would have asked", () => {
    const lines = parseEnv(`NOTE=${T}\nPORT=3000`);
    const rows = planEnv(lines).map((r) => ({ ...r, kind: "value" as const, by: "name" as const }));
    assert.throws(
      () => rewriteEnv(lines, rows),
      /the plan kept line 1, which holds a GitHub token/,
    );
    // A choice remembered from an earlier import keeps nothing the judge holds: only one made
    // now does.
    const remembered = rows.map((r) => ({ ...r, by: "remembered" as const }));
    assert.throws(() => rewriteEnv(lines, remembered), /the plan kept line 1/);
    const now = rows.map((r) => ({ ...r, by: "chosen" as const }));
    assert.ok(rewriteEnv(lines, now).env.includes(T), "the control: chosen now, it is kept");
    assert.ok(
      !rewriteEnv(lines, planEnv(lines)).env.includes(T),
      "the control: planned, it is left out",
    );
  });

  it("line numbers count every line of a value over several", async () => {
    const got = await run(`A='x\ny'\n#OLD=${T}\n${CONTROL}`);
    assert.match(got.said, /^ {2}out\? {4}line 3: a comment that holds a GitHub token/m);
  });

  it("a shape is a prefix and a body: names that begin like one are names, and text glued to a word is not a token", async () => {
    const got = await run(
      `npm_config_registry=https://registry.npmjs.org/\nhf_hub_cache=/tmp/hf\n# set hf_hub_offline=1 to work offline\nNOTE="use npm_config_cache"\nIDENT=xnpm_${"a".repeat(36)}\n${CONTROL}`,
      [],
      { inPlace: true },
    );
    controls(got);
    assert.match(got.env, /^# set hf_hub_offline=1 to work offline$/m);
    assert.match(got.env, new RegExp(`^IDENT=xnpm_a{36}$`, "m"));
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
    assert.match(ids["plan-out"]!.textContent, / 2 are left out of the workspace's \.env/);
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
