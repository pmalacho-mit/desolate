// T1. What a domain's card is told of its moves to a box (root/stated.ts moveOf), from what the
// host says and what the dashboard asked for. In a browser: T2 25-move.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { it } from "node:test";
import { moveOf } from "../../../release/root/stated.ts";

const den = (domain: object = {}) => ({
  ...{ boxes: ["den"], carry: ["~/.claude"] },
  domains: [{ domain: "acme", moving: 0, ...domain }],
});
type Asked = Parameters<typeof moveOf>[2][number];
const asked = (kind: string, state: Asked["state"], more: Partial<Asked> = {}): Asked => ({
  ...{ kind: `domain.${kind}`, args: { domain: "acme", box: "den" }, at: "", state, lines: [] },
  ...more,
});
const FAILED = { code: 1, lines: ["12 of 40 parts", "desolate: the line went", "  fix: again"] };
const of = (moves: ReturnType<typeof den>, ...list: Asked[]) => moveOf("acme", moves, list)!;

it("T1 no box and the domain here: nothing on the card, whatever was asked (control: a box)", () => {
  const none = { ...den(), boxes: [] };
  assert.equal(moveOf("acme", none, [asked("send", "failed", FAILED)]), null);
  assert.notEqual(moveOf("acme", den(), []), null);
  // Its box forgotten all the same, a domain that is away is still said to be.
  assert.equal(of({ ...den({ box: "den" }), boxes: [] }).box, "den");
});

it("T1 a move under way: the dashboard's by its last line, a terminal's by the host's word", () => {
  const running = of(den(), asked("send", "running", { lines: ["one", "  ... 3 of 9 parts", ""] }));
  assert.deepEqual([running.doing, running.step], ["being sent to den", "... 3 of 9 parts"]);
  assert.equal(of(den(), asked("bring", "queued")).step, "waiting for the Mac");
  const terminal = of(den({ moving: 41 }));
  assert.deepEqual([terminal.doing, terminal.step, terminal.pid], ["being moved", null, 41]);
  // (Another domain's is none of its.)
  assert.equal(of(den(), asked("send", "running", { args: { domain: "b" } })).doing, null);
});

it("T1 why the last one failed, until another is begun, or when how it ended is not known", () => {
  const failed = asked("bring", "failed", FAILED);
  assert.equal(of(den(), failed).failed, null, "home since: it was brought back all the same");
  const why = ["Bringing it back stopped", "desolate: the line went", "  fix: again"];
  assert.deepEqual(of(den({ box: "den" }), failed).failed, why);
  assert.equal(of(den(), failed, asked("send", "done", { code: 0 })).failed, null);
  assert.equal(of(den(), { ...failed, over: true }).failed, null);
  assert.equal(of(den(), { ...failed, code: undefined }).failed, null);
  // One refused as another was at it says nothing of that other (control: another refusal).
  const refused = (why: string) =>
    asked("send", "failed", { code: 75, lines: [`desolate: ${why}`] });
  assert.equal(of(den(), refused("the domain acme is being moved")).failed, null);
  assert.ok(of(den(), refused("the domain acme is being moved about")).failed);
});

it("T1 what goes along: the domain's own list, or everyone's; none when too long to tell", () => {
  assert.deepEqual(of(den()).carry, ["~/.claude"]);
  assert.deepEqual(of(den({ carry: ["~/notes"] })).carry, ["~/notes"]);
  assert.equal(of(den({ carry: null })).carry, null);
});

it("T1 why a command failed is on the dashboard's one stream, after the rest; by hand, on stderr", () => {
  const cli = path.join(import.meta.dirname, "../../../release/host/cli.ts");
  const said = (shown: string) => {
    const { stdout, stderr } = spawnSync(process.execPath, [cli, "no-such-verb"], {
      env: { ...process.env, DESOLATE_PROGRESS: shown, NODE_NO_WARNINGS: "1" },
      encoding: "utf8",
    });
    return [stdout, stderr].map((text) => /^desolate: /m.test(text));
  };
  assert.deepEqual(said("dashboard"), [true, false]);
  assert.deepEqual(said("1"), [false, true]);
});
