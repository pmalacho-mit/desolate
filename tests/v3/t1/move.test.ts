// T1. What a move gives a program at the other end, and takes from it (host/move.ts joined): the
// mirrors go one way, so nothing a box writes there reaches the VM that holds the keys.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { it } from "node:test";
import { sshTo } from "../../../release/host/boxes.ts";
import { joined, pass } from "../../../release/host/move.ts";

const sh = (script: string) => spawn("bash", ["-c", script]);

it("T1 one way, what the box writes reaches nothing; both ways, it does", async () => {
  for (const both of [false, true]) {
    // The box's end writes first and takes all; the root's says how many bytes it was given.
    const box = sh("echo from the box; cat >&2");
    const root = sh("head -n 1 | wc -c; echo a mirror");
    const { code, said } = await joined(box, root, both);
    assert.equal(code, 0);
    const [given, sent] = said.trim().split("\n");
    assert.equal(Number(given), both ? "from the box\n".length : 0);
    assert.equal(sent, "a mirror");
  }
});

it("T1 both ways, it went well only if the other end says so too", async () => {
  for (const far of [0, 11]) {
    const { code } = await joined(sh("cat >/dev/null"), sh(`exit ${far}`), true);
    assert.equal(code, far);
  }
});

it("T1 a box whose list does not come is said to be waited for, until the pass ends", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const said: string[] = [];
  const box = sh("exec sleep 60");
  const pulled = pass(
    () => sh("cat >/dev/null; echo no plan"),
    () => box,
    "bring",
    false,
    [],
    (line) => void said.push(line),
  );
  assert.deepEqual(said, []);
  t.mock.timers.tick(30_000);
  assert.equal(said.length, 2);
  assert.match(said[0]!, /^ {2}\.\.\. waiting for the box's list of its files, \d+ s$/);
  box.kill();
  await assert.rejects(pulled, /did not all go/);
  t.mock.timers.tick(30_000);
  assert.equal(said.length, 2, "and no more once it has ended");
});

it("T1 a session on a box shares no connection with a move, which ends its own", () => {
  const box = { host: "box.example", port: "22", target: "me@box.example" };
  assert.doesNotMatch(sshTo("den", box).join(" "), /ControlPath/);
  assert.match(sshTo("den", box, "c-1").join(" "), /ControlPath="[^"]*\/den\/c-1"/);
});
