// T1. A .env imported (host/env-import.ts, host/envfile.ts): a key desolate cannot place (a
// token that writes as the person, a secret-looking key whose host is not known) is left out
// of the workspace's .env unless the person chooses, and its value goes nowhere: not into the
// .env however it was written, not to the root's store, not into what is remembered or said.
// Each way of writing a key is tried beside a key kept as a value and one made a secret.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-left-out-"));
process.env.DESOLATE_HOME = path.join(work, "home");
const { describePlan, ENV_MAX, importEnv, parseChoose } =
  await import("../../../release/host/env-import.ts");
const { envFile } = await import("../../../release/host/domains.ts");

const token = (n: number) => `ghp_${String(n).repeat(36)}`;
// Each way a key can be written, its value (or a piece of it) unique to it.
const LEFT = {
  plain: [`GITHUB_TOKEN=${token(1)}`, token(1)],
  exported: [`export GH_TOKEN="${token(2)}"`, token(2)],
  single: [`NPM_TOKEN='npm_${"3".repeat(36)}'`, "3".repeat(36)],
  backquoted: ["STRIPE_SECRET_KEY=`sk_live_" + "4".repeat(30) + "`", "4".repeat(30)],
  "trailing comment": [`MY_SERVICE_SECRET=s5-value # was ${token(5)}`, token(5)],
  "over lines": [`MY_SERVICE_TOKEN="-----BEGIN\n${token(6)}\n-----END" # key`, token(6)],
  "quote never closed": [`DEPLOY_TOKEN="${token(7)}`, token(7)],
  "set twice, empty last": [`UPSTREAM_TOKEN=${token(8)}\nUPSTREAM_TOKEN=`, token(8)],
  // A quote that never closes is not read on to the next key's opening quote (the value
  // there not ending its line): that would make the token's line part of a value kept.
  "under an unclosed quote": [`APP_PRIVATE_KEY="kept\nGH_ENTERPRISE_TOKEN="${token(9)}"`, token(9)],
} as const;
const OPENAI = `sk-proj-${"q".repeat(32)}`;
const text = `# keys\n${Object.values(LEFT)
  .map(([line]) => line)
  .join("\n")}\nOPENAI_API_KEY=${OPENAI}\nPORT=3000\n`;

let domain = 0;
/** One import into a fresh domain (or `into`): the .env, what reached the store, what was
 *  remembered, and what the plan says. */
const run = async (env: string, choices: { key: string; kind: string }[] = [], into?: string) => {
  const d = into ?? `d${++domain}`;
  const stored: string[] = [];
  const ops = {
    set: async (_: string, s: { name: string; value: string }) => (stored.push(s.value), []),
    list: async () => [],
  };
  const done = await importEnv(
    ops as never,
    d,
    env,
    choices.map((c) => parseChoose(`${c.key}=${c.kind}`)),
  );
  const state = path.join(work, "home", "state", "env-import", `${d}.json`);
  const remembered = fs.existsSync(state) ? fs.readFileSync(state, "utf8") : "";
  return { ...done, stored, remembered, said: describePlan(done.rows).join("\n"), domain: d };
};
const nowhere = (got: Awaited<ReturnType<typeof run>>, value: string, what: string) => {
  for (const [where, seen] of [
    ["the workspace's .env", got.env],
    ["the store", got.stored.join("\n")],
    ["what is remembered", got.remembered],
    ["the plan", got.said],
  ] as const)
    assert.ok(!seen.includes(value), `${what}: its value is in ${where}`);
};

describe("T1 a .env imported: what desolate cannot place is left out, value and all", () => {
  it("each way of writing a key: left out, as a comment naming it; the value and the secret beside it are the control", async () => {
    const got = await run(text);
    for (const [what, [, value]] of Object.entries(LEFT)) nowhere(got, value, what);
    for (const key of [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "NPM_TOKEN",
      "STRIPE_SECRET_KEY",
      "MY_SERVICE_TOKEN",
      "DEPLOY_TOKEN",
    ])
      assert.match(
        got.env,
        new RegExp(
          `^# ${key} left out by desolate: to have it here, import the \\.env again on your Mac and choose secret or value for it$`,
          "m",
        ),
      );
    assert.match(
      got.env,
      /^# UPSTREAM_TOKEN left out by desolate: set again below\nUPSTREAM_TOKEN=$/m,
    );
    // The control: a value stays, and a secret's value went to the store, its name to the .env.
    assert.match(got.env, /^PORT=3000$/m);
    assert.match(got.env, /^OPENAI_API_KEY=OPENAI-API-KEY$/m);
    assert.deepEqual(got.stored, [OPENAI]);
    assert.equal(got.remembered, "", "a key left out by default is no choice to remember");
    const page = await run(text, [{ key: "GITHUB_TOKEN", kind: "out" }]);
    assert.equal(page.remembered, "", "nor is out chosen for it, as the page sends its default");
    assert.match(
      got.said,
      /^ {2}out\? {4}GITHUB_TOKEN: a GitHub token, which lets its holder write as you\. Left out of the workspace's \.env: --choose GITHUB_TOKEN=secret:api\.github\.com@authorization makes it a secret, --choose GITHUB_TOKEN=value keeps it there in clear text$/m,
    );
  });

  it("imported again, the .env it gave, or the same file a second time: the same .env", async () => {
    const first = await run(text);
    assert.equal((await run(first.env, [], first.domain)).env, first.env);
    const second = await run(text, [], first.domain);
    assert.equal(second.env, first.env);
    assert.deepEqual(second.stored, [OPENAI], "the control: the secret is set again");
  });

  it("--in-place: the file itself holds none of the values afterwards", async () => {
    const file = path.join(work, "project.env");
    fs.writeFileSync(file, text);
    const opened = envFile(file, true, ENV_MAX, path.join(work, "home", "domains"));
    opened.rewrite((await run(opened.read())).env);
    const now = fs.readFileSync(file, "utf8");
    for (const [what, [, value]] of Object.entries(LEFT)) assert.ok(!now.includes(value), what);
    assert.match(now, /^PORT=3000$/m, "the control");
  });

  it("keeping one in clear text is a choice, remembered; --choose KEY=out takes it back, and leaves out a secret too", async () => {
    const kept = await run(text, [{ key: "GITHUB_TOKEN", kind: "value" }]);
    assert.match(
      kept.env,
      new RegExp(`^GITHUB_TOKEN=${token(1)}$`, "m"),
      "the control: chosen, it stays",
    );
    assert.match(kept.remembered, /"GITHUB_TOKEN": \{\n\s+"kind": "value"/);
    assert.match(
      (await run(text, [], kept.domain)).env,
      new RegExp(`^GITHUB_TOKEN=${token(1)}$`, "m"),
    );
    const out = await run(
      text,
      [
        { key: "GITHUB_TOKEN", kind: "out" },
        { key: "OPENAI_API_KEY", kind: "out" },
      ],
      kept.domain,
    );
    nowhere(out, token(1), "GITHUB_TOKEN, chosen out after value");
    nowhere(out, OPENAI, "OPENAI_API_KEY, chosen out");
    assert.match(out.said, /^ {2}out {5}OPENAI_API_KEY: as you chose\. Left out/m);
    // Remembered: the next import with no choice leaves both out still.
    const next = await run(text, [], kept.domain);
    nowhere(next, token(1), "GITHUB_TOKEN, next import");
    nowhere(next, OPENAI, "OPENAI_API_KEY, next import");
  });
});
