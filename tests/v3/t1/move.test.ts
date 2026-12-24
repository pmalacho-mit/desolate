// T1. What a move gives a program at the other end (host/move.ts joined): the mirrors go one way,
// so nothing a box writes there reaches the VM that holds the keys.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { it } from "node:test";
import { joined } from "../../../release/host/move.ts";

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
