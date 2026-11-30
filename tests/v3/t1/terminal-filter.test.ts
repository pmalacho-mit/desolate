// T1. What the terminal filter (host/terminal-filter.ts) lets through is only what its header
// allows, however the input is made and wherever a read splits it. The check is a small
// reference parser written here, sharing nothing with the filter: it decodes the output as a
// terminal in UTF-8 mode does, walks it as the DEC/VT500 parser xterm and the others follow,
// and names the first thing a terminal would obey that the filter says it drops. Inputs are
// drawn from an alphabet made of the bytes that start, end, cancel and split sequences.
// The control: the same property, run on output that was not filtered, finds one. 30,000
// inputs, each also split at every position, took 0.14 s on the M1 (2026-11-29).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { terminalFilter } from "../../../release/host/terminal-filter.ts";

/** The first thing in `out` a terminal would obey that the filter's header says it drops. */
const obeyed = (out: Buffer): string | null => {
  let state: "ground" | "esc" | "escInter" | "csi" = "ground";
  let params = "";
  for (const char of new TextDecoder("utf-8").decode(out)) {
    let c = char.codePointAt(0)!;
    if (c >= 0x80 && c <= 0x9f) return `C1 control U+${c.toString(16).padStart(4, "0")}`;
    // DEC's table, which xterm's follows, reads U+00A0 to U+00FF inside a sequence as the
    // ASCII 0x80 below it (Ý, C3 9D, as ]); another character past ASCII ends the sequence.
    if (state !== "ground" && c >= 0xa0) c = c <= 0xff ? c - 0x80 : 0x1a;
    const ch = String.fromCharCode(c);
    if (c === 0x18 || c === 0x1a) state = "ground";
    else if (c === 0x1b) state = "esc";
    else if (state === "ground" || c < 0x20 || c === 0x7f) continue;
    else if (state === "esc") {
      if ("]P_^X".includes(ch)) return `a string opened by ESC ${ch}`;
      if (ch === "[") [state, params] = ["csi", ""];
      else state = c <= 0x2f ? "escInter" : "ground";
    } else if (state === "escInter") state = c >= 0x30 ? "ground" : state;
    else if (c >= 0x40) {
      if (ch === "t") return `a window operation, CSI ${params}t`;
      const values = params.split(";").map((p) => p.split(":")[0]);
      if (ch === "m" && values.some((v) => v !== "" && Number(v) === 8))
        return `concealed text, CSI ${params}m`;
      state = "ground";
    } else params += ch;
  }
  return null;
};

const bytes = (...parts: (string | number[])[]) =>
  Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))),
  );
const hex = (b: Buffer) => b.toString("hex").replace(/(..)(?!$)/g, "$1 ");

/** The same input, whole and split in two at every position: one output, or why not. */
const through = (make: () => (chunk: Buffer) => Buffer, input: Buffer) => {
  const whole = make()(input);
  for (let at = 1; at < input.length; at++) {
    const filter = make();
    const split = Buffer.concat([filter(input.subarray(0, at)), filter(input.subarray(at))]);
    if (!split.equals(whole)) return { whole, split: `split at ${at}: ${hex(split)}` };
  }
  return { whole, split: null };
};

const ALPHABET: number[][] = [
  ...["\x1b", "[", "]", "P", "_", "^", "X", "\\", "0", "1", "2", "8", ";", ":", "m", "t", "a"],
  ...["(", "\x07", "\r", "\x7f", "\x18", "\x1a"],
].map((s) => [s.charCodeAt(0)]);
ALPHABET.push([0xc2], [0xc2], [0x80], [0x90], [0x9b], [0x9c], [0x9d], [0xa0], [0xe2, 0x9c, 0x93]);
ALPHABET.push([0xc3, 0x9d], [0xc3, 0xb4]); // Ý and ô: ] and t, to DEC's table

/** The first input (of `count`, from a fixed seed) whose output breaks the property. */
const counterexample = (make: () => (chunk: Buffer) => Buffer, count: number) => {
  let seed = 20261129;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let n = 0; n < count; n++) {
    const length = 1 + Math.floor(random() * 10);
    const input = bytes(
      ...Array.from({ length }, () => ALPHABET[Math.floor(random() * ALPHABET.length)]!),
    );
    const { whole, split } = through(make, input);
    const why = obeyed(whole) ?? split;
    if (why) return `${hex(input)} -> ${hex(whole)}: ${why}`;
  }
  return null;
};

describe("T1 what the terminal filter lets through", () => {
  it("no input from the alphabet, whole or split in two anywhere, passes what the header drops", () => {
    assert.equal(counterexample(terminalFilter, 30000), null);
  });

  it("the control: the same property finds a sequence in output that was not filtered", () => {
    assert.match(counterexample(() => (chunk) => chunk, 30000) ?? "", /->/);
  });

  it("an ESC, or a C2, held while what follows is dropped, does not join what comes after it", () => {
    for (const input of [
      bytes("\x1b", [0xc2, 0x9d], "]52;c;eA==\x07after"),
      bytes("\x1b", [0xc2, 0x90], "Ptmux;x\x1b\\"),
      bytes("\x1b\x1b]0;t\x07P1000p"),
      bytes("\x1b\r]52;c;eA==\x07"),
      bytes("\x1b\x7f]52;c;eA==\x07"),
      bytes([0xc2], "\x1b]0;t\x07", [0x9d], "52;c;eA==\x07"),
      bytes([0xc2, 0xc2, 0x9d, 0x9d], "52;c;eA==\x07"),
      bytes("\x1b[08mhidden\x1b[8:0mhidden"),
    ]) {
      const { whole, split } = through(terminalFilter, input);
      assert.equal(obeyed(whole) ?? split, null, hex(input));
      // (The control: unfiltered, each is one.)
      assert.notEqual(obeyed(input), null, hex(input));
    }
  });

  it("ordinary output passes unchanged, whole and split anywhere, mid-character too", () => {
    // é is C3 A9, 中 E4 B8 AD, 😀 F0 9F 98 80, … E2 80 A6: continuation bytes in 0x80-0x9F.
    const text = Buffer.from(
      "\x1b[1;32mok ✓\x1b[0m café 中文 😀…  \x1b[?1049h\x1b[2J\x1b[H\x1b[3;1H\x1b[K\x1b[38;5;196mred\x1b[m\x1b(B\x1b=\r\n",
      "utf8",
    );
    const { whole, split } = through(terminalFilter, text);
    assert.equal(split, null);
    assert.equal(whole.toString("utf8"), text.toString("utf8"));
    assert.equal(obeyed(whole), null);
  });
});
