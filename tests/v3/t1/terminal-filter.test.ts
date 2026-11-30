// T1. The terminal filter (host/terminal-filter.ts) reads a stream as a terminal does: it
// never lets through what its header says it drops, and it never hides what a terminal would
// have shown. Two readings check it, and must agree: a small reference parser written here,
// sharing nothing with the filter (WHATWG's UTF-8 decoder, then the DEC/VT500 machine as
// xterm.js tables it), and xterm.js itself, as vendored for the git terminal. Inputs are drawn
// from an alphabet of the bytes that start, end, cancel and split sequences and characters;
// each is filtered whole and split in two at every position. Each property has its control:
// output that was not filtered, or a filter that reads strings as this one once did.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { terminalFilter } from "../../../release/host/terminal-filter.ts";

type Filter = (chunk: Buffer) => Buffer;
const RELEASE = path.resolve(import.meta.dirname, "../../../release");

// xterm.js, loaded in node: it touches the DOM only when a terminal is opened on a page, and
// reads navigator and document as it loads, so those are given it as locals.
const { Terminal } = new Function(
  "module",
  "exports",
  "define",
  `var navigator = { userAgent: "node", platform: "MacIntel" };
   var document = { createElement: () => ({ getContext: () => null, style: {} }) };
   var window = globalThis;
   ${fs.readFileSync(path.join(RELEASE, "host/git-ui/vendor/xterm.js"), "utf8")}
   return module.exports;`,
)({ exports: {} }, {}, undefined);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const xtermOf = (): any =>
  new Terminal({ cols: 80, rows: 24, allowProposedApi: true, logLevel: "off" });

/** What xterm.js shows of `bytes` (as WHATWG decodes them), and, `watching`, the first thing
 *  it obeyed that the filter drops: a string begun, a window operation, concealed text. */
const xterm = (() => {
  const term = xtermOf();
  const input = term._core._inputHandler;
  const parser = input._parser;
  let shown = "";
  let why: string | null = null;
  let watching = false;
  const print = parser._printHandler;
  parser.setPrintHandler((data: Uint32Array, start: number, end: number) => {
    if (watching && input._curAttrData.isInvisible()) why ??= "xterm.js: concealed text";
    for (let i = start; i < end; i++) shown += String.fromCodePoint(data[i]!);
    print(data, start, end);
  });
  for (const id of [{ final: "t" }, { final: "i" }, { intermediates: "$", final: "|" }])
    term.parser.registerCsiHandler(id, () => {
      if (watching) why ??= `xterm.js: CSI ${id.intermediates ?? ""}${id.final}`;
      return false;
    });
  return (bytes: Buffer, watch: boolean) => {
    term.reset();
    parser.reset();
    [shown, why, watching] = ["", null, watch];
    const codes = Uint32Array.from(new TextDecoder().decode(bytes), (c) => c.codePointAt(0)!);
    for (let i = 0; i < codes.length; i++) {
      parser.parse(codes.subarray(i, i + 1), 1);
      // Its states 7 to 13: SOS/PM/APC, OSC, and DCS.
      if (watch && parser.currentState >= 7) why ??= `xterm.js: a string (${parser.currentState})`;
    }
    return { shown, why };
  };
})();

/** The reference reading of `bytes`: what a terminal shows of them, and the first thing in
 *  them it would obey that the filter's header says it drops. */
const reference = (bytes: Buffer) => {
  let state = "ground";
  let head = "";
  let shown = "";
  let why: string | null = null;
  const dispatch = (seq: string) => {
    const [, prefix, params, inter, final] = /^([<-?]?)([0-;]*)([ -/]*)(.)$/.exec(seq) ?? [];
    const parts = params!.split(";").map((p) => p.split(":").map(Number));
    if (final === "t") why ??= `a window operation, CSI ${seq}`;
    if (final === "i") why ??= `media copy, CSI ${seq}`;
    if (final === "|" && inter) why ??= `the window's columns or lines, CSI ${seq}`;
    if (prefix === "?" && /[hl]/.test(final!) && parts.some((p) => p[0] === 3))
      why ??= `DECCOLM, CSI ${seq}`;
    if (parts.flat().some((n) => n > 9999)) why ??= `a number a counter may wrap, CSI ${seq}`;
    if (final !== "m" || prefix || inter) return;
    for (let i = 0; i < parts.length; i++) {
      const [n, ...sub] = parts[i]!;
      if (n === 8) why ??= `concealed text, CSI ${seq}`;
      // A colour: what follows it in the semicolon form is its own.
      if ((n === 38 || n === 48 || n === 58) && !sub.length)
        i += parts[i + 1]?.[0] === 5 ? 2 : parts[i + 1]?.[0] === 2 ? 4 : 0;
    }
  };
  for (const char of new TextDecoder().decode(bytes)) {
    const c = char.codePointAt(0)!;
    if (c >= 0x80 && c <= 0x9f) {
      why ??= `C1 control U+${c.toString(16).padStart(4, "0")}`;
      const opens: Record<number, string> = { 0x9b: "csi", 0x9d: "osc", 0x90: "dcs" };
      [state, head] = [opens[c] ?? "ground", ""];
      if (c === 0x98 || c >= 0x9e) state = "sos";
    } else if (c === 0x1b) [state, head] = ["esc", ""];
    else if (c === 0x18 || c === 0x1a) state = "ground";
    else if (state === "ground") shown += c >= 0x20 && c !== 0x7f ? char : "";
    else if (state === "osc") state = c === 0x07 ? "ground" : state;
    else if (state === "sos") state = c >= 0xa0 ? "ground" : state;
    else if (state === "dcsData" || c < 0x20 || c === 0x7f) continue;
    else if (c >= 0xa0) state = /Ignore/.test(state) ? state : "ground";
    else if (state === "esc" && "]P_^X".includes(char)) {
      why ??= `a string, ESC ${char}`;
      state = char === "]" ? "osc" : char === "P" ? "dcs" : "sos";
    } else if (state === "esc" && char === "[") state = "csi";
    else if (state === "esc" || state === "escInter") {
      head += char;
      if (c >= 0x30 && head.startsWith("%")) why ??= `out of UTF-8, ESC ${head}`;
      if (head === "k") why ??= "a title to screen and tmux, ESC k";
      state = c >= 0x30 ? "ground" : "escInter";
    } else if (state === "csiIgnore") state = c >= 0x40 ? "ground" : state;
    else if (state === "dcsIgnore") continue;
    else if (c >= 0x40) {
      if (state === "csi") dispatch(head + char);
      state = state === "csi" ? "ground" : "dcsData";
    } else if (/^[<-?]?[0-;]*[ -/]*$/.test(head + char)) head += char;
    else state = state === "csi" ? "csiIgnore" : "dcsIgnore";
  }
  return { shown, why };
};

const bytes = (...parts: (string | number[])[]) =>
  Buffer.concat(
    parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))),
  );
const hex = (b: Buffer) => b.toString("hex").replace(/(..)(?!$)/g, "$1 ");
/** `bytes` as a terminal that shows a malformed byte as U+FFFD reads them. */
const decoded = (b: Buffer) => Buffer.from(new TextDecoder().decode(b, { stream: true }), "utf8");

/** What is wrong with what `make`'s filter makes of `input`, by each property. */
const wrong = (make: () => Filter, input: Buffer) => {
  const whole = make()(input);
  let split: string | null = null;
  for (let at = 1; at < input.length && !split; at++) {
    const filter = make();
    const parts = Buffer.concat([filter(input.subarray(0, at)), filter(input.subarray(at))]);
    if (!parts.equals(whole)) split = `split at ${at}: ${hex(parts)}`;
  }
  let utf8: string | null = null;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(whole);
  } catch {
    utf8 = "not well-formed UTF-8 (a lenient decoder may read ESC or a C1 control in it)";
  }
  const [shownIn, shownOut] = [reference(decoded(input)).shown, reference(whole).shown];
  const [xtermIn, xtermOut] = [xterm(decoded(input), false).shown, xterm(whole, true)];
  return {
    whole,
    obeyed: utf8 ?? reference(whole).why ?? xtermOut.why,
    shown:
      shownIn !== shownOut
        ? `a terminal shows ${JSON.stringify(shownIn)}, filtered ${JSON.stringify(shownOut)}`
        : xtermIn !== xtermOut.shown
          ? `xterm.js shows ${JSON.stringify(xtermIn)}, filtered ${JSON.stringify(xtermOut.shown)}`
          : null,
    split,
  };
};

const ALPHABET: number[][] = [
  ...["\x1b", "\x1b", "[", "]", "P", "_", "^", "X", "\\", "0", "1", "3", "8", ";", ":", "m", "t"],
  ...["?", "h", "$", "|", "%", "k", "a", "(", "\x07", "\r", "\x7f", "\x18", "\x1a", "\x0e"],
].map((s) => [s.charCodeAt(0)]);
ALPHABET.push([0xc2], [0xc2], [0x80], [0x90], [0x9b], [0x9c], [0x9d], [0xa0], [0xe2, 0x9c, 0x93]);
// Ý and ô (] and t, 0x80 up), and what is not UTF-8: an overlong ESC, an overlong OSC, a byte
// that never is, and a character cut short.
ALPHABET.push([0xc3, 0x9d], [0xc3, 0xb4], [0xc0, 0x9b], [0xe0, 0x82, 0x9d], [0xff], [0xf0, 0x9f]);

/** The first input (of `count`, from a fixed seed) whose output breaks one of `properties`. */
const counterexample = (
  make: () => Filter,
  count: number,
  properties: ("obeyed" | "shown" | "split")[],
) => {
  let seed = 20261129;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let n = 0; n < count; n++) {
    const length = 1 + Math.floor(random() * 12);
    const input = bytes(
      ...Array.from({ length }, () => ALPHABET[Math.floor(random() * ALPHABET.length)]!),
    );
    const found = wrong(make, input);
    const why = properties.map((p) => found[p]).find((w) => w);
    if (why) return `${hex(input)} -> ${hex(found.whole)}: ${why}`;
  }
  return null;
};

/** A filter that reads strings as this one did before 2026-11-29 (to BEL or ESC \, whatever
 *  a terminal ends them at): for the control below. */
const toBel: Filter = (chunk) =>
  Buffer.from(
    chunk
      .toString("latin1")
      .replace(/\x1b[\]P_^X](?:[^\x07\x1b]|\x1b(?!\\))*(?:\x07|\x1b\\|$)/g, ""),
    "latin1",
  );

describe("T1 what the terminal filter lets through", () => {
  it("no input from the alphabet, whole or split anywhere, has what the header drops obeyed, or text hidden", () => {
    assert.equal(counterexample(terminalFilter, 20000, ["obeyed", "shown", "split"]), null);
  });

  it("the control: unfiltered, the same property finds a sequence obeyed", () => {
    assert.match(counterexample(() => (chunk) => chunk, 20000, ["obeyed"]) ?? "", /->/);
  });

  it("the control: a filter that drops each string to BEL or ESC \\ is found hiding text", () => {
    assert.match(counterexample(() => toBel, 20000, ["shown"]) ?? "", /shows/);
  });

  it("text a terminal shows is not hidden: a string ends where a terminal ends it", () => {
    for (const input of [
      bytes("\x1b[32m+a\x1b]\x1b[m\n\x1b[32m+shown\x1b[m\n\x07c"),
      bytes("a\x1b]x\x18shown\x07b"),
      bytes("a\x1b]x", [0xc2, 0x9c], "shown\x07b"),
      bytes("a\x1bPx\x1b[mshown\x1b\\b"),
    ]) {
      const found = wrong(terminalFilter, input);
      assert.equal(found.shown ?? found.obeyed, null, hex(input));
      // (The control: read to BEL, each hides some.)
      assert.match(wrong(() => toBel, input).shown ?? "", /shows/, hex(input));
    }
  });

  it("an ESC, a C2 or a lead byte held while what follows is dropped does not join what comes after it", () => {
    for (const input of [
      bytes("\x1b", [0xc2, 0x9d], "]52;c;eA==\x07after"),
      bytes("\x1b", [0xc2, 0x90], "Ptmux;x\x1b\\"),
      bytes("\x1b\x1b]0;t\x07P1000p"),
      bytes("\x1b\r]52;c;eA==\x07"),
      bytes("\x1b\x7f]52;c;eA==\x07"),
      bytes([0xc2], "\x1b]0;t\x07", [0x9d], "52;c;eA==\x07"),
      bytes([0xc2, 0xc2, 0x9d, 0x9d], "52;c;eA==\x07"),
      bytes([0xe0], "\x1b]0;t\x07", [0x82, 0x9d], "52;c;eA==\x07"),
      bytes([0xc0, 0x9b], "8m", [0x9d], "52;c;eA==\x07", "\x1b%@"),
      bytes("\x1b[08mhidden\x1b[8:0mhidden\x1b[65544mhidden"),
      bytes("a\x1bktitle\x1b\\b"),
    ]) {
      const found = wrong(terminalFilter, input);
      assert.equal(found.obeyed ?? found.split, null, hex(input));
      // (The control: unfiltered, each is one.)
      assert.notEqual(wrong(() => (chunk) => chunk, input).obeyed, null, hex(input));
    }
  });

  it("a sequence that never ends gives up after 65,536 characters, whatever they are", () => {
    for (const opener of ["\x1b]0;", "\x1bPq", "\x1bP1;", "\x1b_", "\x1b[1>"])
      for (const filler of ["x", "\x01", "\x7f", "1;", "é"]) {
        if (opener === "\x1b_" && filler === "é") continue; // (which ends an APC: xterm.js)
        const filter = terminalFilter();
        filter(Buffer.from(opener));
        for (let i = 0; i < 70; i++) filter(Buffer.from(filler.repeat(1024)));
        assert.match(filter(Buffer.from("after")).toString(), /after$/, `${opener} ${filler}`);
      }
  });

  it("ordinary output passes unchanged, whole and split anywhere, mid-character too", () => {
    // é is C3 A9, 中 E4 B8 AD, 😀 F0 9F 98 80, … E2 80 A6: continuation bytes in 0x80-0x9F.
    // 38;5;8 is grey, 38;2;8;28;8 a colour.
    const text = Buffer.from(
      "\x1b[1;32mok ✓\x1b[0m café 中文 😀…  \x1b[?1049h\x1b[2J\x1b[H\x1b[3;1H\x1b[K\x1b[38;5;196mred\x1b[m\x1b(B\x1b=\r\n" +
        "\x1b[38;5;8mgrey\x1b[48;5;28;38;2;8;28;8mx\x1b[38:2::8:8:8;4:3m\x1b[?2004h\x1b[>4;2m\x1b[>1u\x1b[6n\x1b[c",
      "utf8",
    );
    const found = wrong(terminalFilter, text);
    assert.equal(found.split ?? found.obeyed, null);
    assert.equal(found.whole.toString("utf8"), text.toString("utf8"));
    // (The control: the SGR rule of before 2026-11-29, each ;-value 8 taken out, changes it.)
    const old: Filter = (chunk) =>
      Buffer.from(
        chunk.toString().replace(
          /\x1b\[([0-9;:]*)m/g,
          (_, p: string) =>
            `\x1b[${p
              .split(";")
              .filter((v) => !/^0*(8|28)(:|$)/.test(v))
              .join(";")}m`,
        ),
      );
    assert.notEqual(old(text).toString(), text.toString());
  });
});

/** The state of a terminal xterm.js keeps, as far as a person's shell would notice it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const modes = (term: any) => {
  const core = term._core;
  const charsets = core._inputHandler._charsetService;
  return JSON.stringify({
    ...term.modes,
    screen: term.buffer.active.type,
    hidden: core.coreService.isCursorHidden,
    mouse: core.coreMouseService.activeEncoding,
    region: [core.buffer.scrollTop, core.buffer.scrollBottom],
    charset: [charsets.glevel, charsets._charsets[0] ?? null],
    attributes: [core._inputHandler._curAttrData.fg, core._inputHandler._curAttrData.bg],
  });
};

describe("T1 what a detach puts back", () => {
  // What a full-screen program may switch on that a shell does not undo.
  const SET = [
    ...["\x1b[?1049h", "\x1b[?01049h", "\x1b[?47h", "\x1b[?1000;1049h", "\x1b[?1h", "\x1b="],
    ...["\x1b[3;5r", "\x1b[?7l", "\x1b[4h", "\x1b[?9h", "\x1b[?1000h", "\x1b[?1002h"],
    ...["\x1b[?1003h", "\x1b[?1006h", "\x1b[?1004h", "\x1b[?2004h", "\x1b[?25l", "\x1b(0"],
    ...["\x1b(0\x0e", "\x1b*0\x1bn", "\x1b[1;7;31;44m", "\x1b[?5h", "\x1b[20h", "\x1b[2h"],
    ...["\x1b[>4;2m", "\x1b[>1u", "\x1b[=3;1u", "\x1b[?2026h", "\x1b[?1047h"],
    // A shifted charset with no escape at all: SO, and SI and SO mixed.
    ...["\x0e", "\x0f\x0e", "\x0eqqq\x0fx\x0e"],
  ];
  // Of those, what xterm.js does not keep, so is checked by what reset() sends: reverse video,
  // automatic newline, the keyboard lock, modifyOtherKeys, kitty's keyboard flags, synchronized
  // output.
  const BY_BYTES: Record<string, string> = {
    "\x1b[?5h": "\x1b[?5l",
    "\x1b[20h": "\x1b[20l",
    "\x1b[2h": "\x1b[2l",
    "\x1b[>4;2m": "\x1b[>4m",
    "\x1b[>1u": "\x1b[<99u",
    "\x1b[=3;1u": "\x1b[=0;1u",
    "\x1b[?2026h": "\x1b[?2026l",
  };

  it("reset() is sent after each (the callers write it as it is), and is empty after plain output", () => {
    for (const set of SET) {
      const filter = terminalFilter();
      filter(Buffer.from(set, "latin1"));
      assert.notEqual(filter.reset(), "", JSON.stringify(set));
    }
    // The control: after text and the controls that only move the cursor, `ls` say, or after
    // a string that was dropped, nothing is printed.
    const plain = terminalFilter();
    plain(Buffer.from("total 8\r\n\tREADME.md\b\u0007\u000b\f\u001b]0;title\u0007\r\n"));
    assert.equal(plain.reset(), "");
  });

  it("each is undone by reset(), the cursor left where it was, or (after ?1049) where the program found it", () => {
    for (const set of SET) {
      const [fresh, term, control] = [xtermOf(), xtermOf(), xtermOf()];
      const filter = terminalFilter();
      const prompt = "prompt$ ";
      for (const t of [fresh, term, control]) t._core._inputHandler.parse(prompt);
      const drawn = filter(Buffer.from(`${set}\x1b[12;30Hdrawn`, "latin1")).toString("latin1");
      term._core._inputHandler.parse(drawn);
      control._core._inputHandler.parse(drawn);
      const [x, y] = [term.buffer.active.cursorX, term.buffer.active.cursorY];
      const reset = filter.reset();
      term._core._inputHandler.parse(reset);
      assert.equal(modes(term), modes(fresh), JSON.stringify(set));
      const at = [term.buffer.active.cursorX, term.buffer.active.cursorY];
      // (?47 and ?1047 share the cursor with the main screen, in xterm.js and xterm.)
      assert.deepEqual(at, /1049/.test(set) ? [prompt.length, 0] : [x, y], JSON.stringify(set));
      if (set in BY_BYTES) {
        assert.equal(
          modes(control),
          modes(fresh),
          `${JSON.stringify(set)}: xterm.js keeps it after all`,
        );
        assert.ok(reset.includes(BY_BYTES[set]!), JSON.stringify(set));
      } else {
        // The control: without reset(), xterm.js is left changed.
        assert.notEqual(modes(control), modes(fresh), JSON.stringify(set));
      }
    }
  });
});
