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
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { STATE, screenOf, terminalFilter } from "../../../release/host/terminal-filter.ts";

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

/** The reference reading of `bytes`: what a terminal shows of them, the first thing in them
 *  it would obey that the filter's header says it drops, and every escape, CSI and SO it
 *  carries out (an escape as its intermediates and final, a CSI as its head and final). */
const reference = (bytes: Buffer) => {
  let state = "ground";
  let head = "";
  let shown = "";
  let why: string | null = null;
  const done: { esc?: string; csi?: string; so?: true }[] = [];
  const dispatch = (seq: string) => {
    done.push({ csi: seq });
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
    else if (state === "ground") {
      shown += c >= 0x20 && c !== 0x7f ? char : "";
      if (c === 0x0e) done.push({ so: true });
    } else if (state === "osc") state = c === 0x07 ? "ground" : state;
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
      if (c >= 0x30) done.push({ esc: head });
      state = c >= 0x30 ? "ground" : "escInter";
    } else if (state === "csiIgnore") state = c >= 0x40 ? "ground" : state;
    else if (state === "dcsIgnore") continue;
    else if (c >= 0x40) {
      if (state === "csi") dispatch(head + char);
      state = state === "csi" ? "ground" : "dcsData";
    } else if (/^[<-?]?[0-;]*[ -/]*$/.test(head + char)) head += char;
    else state = state === "csi" ? "csiIgnore" : "dcsIgnore";
  }
  return { shown, why, done };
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
  it("no input from the alphabet, whole or split anywhere, has what the header drops obeyed, or loses text to the filter", () => {
    assert.equal(counterexample(terminalFilter, 20000, ["obeyed", "shown", "split"]), null);
  });

  it("the control: unfiltered, the same property finds a sequence obeyed", () => {
    assert.match(counterexample(() => (chunk) => chunk, 20000, ["obeyed"]) ?? "", /->/);
  });

  it("the control: a filter that drops each string to BEL or ESC \\ is found hiding text", () => {
    assert.match(counterexample(() => toBel, 20000, ["shown"]) ?? "", /shows/);
  });

  it("the filter drops no text of its own: a string ends where a terminal ends it", () => {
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
  const options = core.optionsService.rawOptions;
  return JSON.stringify({
    ...term.modes,
    screen: term.buffer.active.type,
    hidden: core.coreService.isCursorHidden,
    cursor: [options.cursorStyle, options.cursorBlink],
    mouse: core.coreMouseService.activeEncoding,
    region: [core.buffer.scrollTop, core.buffer.scrollBottom],
    tabs: Object.keys(core.buffer.tabs).length,
    charset: [charsets.glevel, charsets._charsets[0] ?? null, charsets._charsets[1] ?? null],
    attributes: [core._inputHandler._curAttrData.fg, core._inputHandler._curAttrData.bg],
  });
};
const UNDO = new Map(STATE);
const prompt = "prompt$ ";
/** xterm.js's state after the prompt and `writes`, in a terminal of its own. */
const after = (...writes: string[]) => {
  const term = xtermOf();
  for (const text of [prompt, ...writes]) term._core._inputHandler.parse(text);
  return { term, modes: modes(term) };
};
const FRESH = after().modes;

// What changes nothing that outlives the screen, by this test's own reading: cursor movement,
// erasing, inserting and deleting, scrolling, repeating, the cursor saved and restored,
// queries. Anything else that passes must be in STATE, and reset() must send its undoing.
const STATELESS_CSI = /^(?:[@A-HIJKLMPSTXZ`abdefnsuc]|\?[JKnu]|[>=]c|\??\$p|>q)$/;
const STATELESS_ESC = /^[78DEMZc>]$/;
/** The first thing that passed and changes the terminal's state that `reset` does not undo. */
const unknown = (out: Buffer, reset: string) => {
  const undone = (key: string) => UNDO.has(key) && reset.includes(UNDO.get(key)!);
  for (const { esc, csi, so } of reference(out).done) {
    if (so && !undone("\u000e")) return "SO";
    if (esc !== undefined && !STATELESS_ESC.test(esc) && !undone(esc[0]!)) return `ESC ${esc}`;
    if (csi === undefined) continue;
    const [, prefix, params, inter, final] = /^([<-?]?)([0-;]*)([ -/]*)(.)$/.exec(csi)!;
    if (!inter && /[hl]/.test(final!) && (prefix === "?" || !prefix)) {
      for (const n of params!.split(";").map((p) => Number(p.split(":")[0])))
        if (!/^\?(47|1047|1049)$/.test(`${prefix}${n}`) && !undone(`${prefix}${n}`))
          return `CSI ${csi}`;
    } else if (!STATELESS_CSI.test(prefix! + inter! + final!) && !undone(prefix! + inter! + final!))
      return `CSI ${csi}`;
  }
  return null;
};

describe("T1 what a detach puts back", () => {
  // What a full-screen program may set: STATE's keys, each away from its default, and the
  // alternate screen, entered as programs enter it.
  const SETTING: Record<string, string> = {
    r: "\x1b[3;5r",
    " q": "\x1b[5 q",
    "4": "\x1b[4h",
    ">m": "\x1b[>4;2m",
    ">u": "\x1b[>1u",
    "<u": "\x1b[>1u\x1b[>3u\x1b[<u",
    "=u": "\x1b[=3;1u",
    "(": "\x1b(0",
    ")": "\x1b)0\x0e",
    "\u000e": "\x0e",
    "=": "\x1b=",
    m: "\x1b[1;7;31;44m",
  };
  const SET = [
    ...STATE.map(([key, undo]) =>
      key.startsWith("?") ? `\x1b[${key}${undo.endsWith("l") ? "h" : "l"}` : SETTING[key]!,
    ),
    ...["\x1b[?1049h", "\x1b[?01049h", "\x1b[?47h", "\x1b[?1047h", "\x1b[?1000;1049h"],
    // A shifted charset with no escape at all: SO, and SI and SO mixed.
    ...["\x0f\x0e", "\x0eqqq\x0fx\x0e"],
  ];
  // Of those, what xterm.js does not keep (reverse video, two mouse encodings, synchronized
  // output, modifyOtherKeys, kitty's flags), so is checked only by what reset() sends.
  const BY_BYTES = [
    ...["\x1b[?5h", "\x1b[?1005h", "\x1b[?1015h", "\x1b[?2026h", "\x1b[>4;2m", "\x1b[>1u"],
    ...["\x1b[>1u\x1b[>3u\x1b[<u", "\x1b[=3;1u"],
  ];

  it("each passes, reset() puts xterm.js back as it was, and the cursor is left where it was (or, after ?1049, where the program found it)", () => {
    const unseen: string[] = [];
    for (const set of SET) {
      const filter = terminalFilter();
      const drawn = filter(Buffer.from(`${set}\x1b[12;30Hdrawn`, "latin1"));
      assert.ok(drawn.length > 11, JSON.stringify(set));
      const before = after(drawn.toString("latin1"));
      const reset = filter.reset();
      const { term, modes: then } = after(drawn.toString("latin1"), reset);
      assert.equal(then, FRESH, JSON.stringify(set));
      assert.equal(unknown(drawn, reset), null, JSON.stringify(set));
      const [x, y] = [before.term.buffer.active.cursorX, before.term.buffer.active.cursorY];
      // (?47 and ?1047 share the cursor with the main screen, in xterm.js and xterm.)
      const at = [term.buffer.active.cursorX, term.buffer.active.cursorY];
      assert.deepEqual(at, /1049/.test(set) ? [prompt.length, 0] : [x, y], JSON.stringify(set));
      // The control: without reset(), xterm.js is left changed, or it does not keep the mode.
      if (before.modes === FRESH) unseen.push(set);
    }
    assert.deepEqual(unseen, BY_BYTES);
  });

  it("any sequence: either dropped, or undone by reset(), in xterm.js and by what reset() sends", () => {
    let seed = 20261130;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 4294967296) * n);
    };
    const pick = <T>(list: readonly T[]) => list[random(list.length)]!;
    const numbers = ["", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "12", "25", "47"];
    numbers.push("66", "67", "69", "1000", "1001", "1007", "1036", "1048", "1049", "2004", "2048");
    let passed = 0;
    for (let n = 0; n < 1500; n++) {
      const params = Array.from({ length: random(4) }, () => pick(numbers)).join(";");
      const input = random(4)
        ? `\x1b[${pick(["", "", "?", ">", "<", "=", "!"])}${params}${pick(["", "", "", " ", "$", '"', "*", "'", "#"])}${String.fromCharCode(0x40 + random(63))}`
        : `\x1b${pick(["", "", "(", ")", "*", "#", " ", "%"])}${String.fromCharCode(0x30 + random(79))}`;
      const filter = terminalFilter();
      const out = filter(Buffer.from(input, "latin1"));
      if (!out.length) continue;
      passed++;
      const reset = filter.reset();
      assert.equal(after(out.toString("latin1"), reset).modes, FRESH, JSON.stringify(input));
      assert.equal(unknown(out, reset), null, JSON.stringify(input));
    }
    assert.ok(passed > 100, `only ${passed} passed`);
  });

  it("the control: unfiltered, sequences that change what reset() does not undo are found", () => {
    for (const set of ["\x1b[?69h", "\x1b[?67h", "\x1b[?6h", "\x1b[?1;2048h", "\x1b[?1s", "\x1b#3"])
      assert.notEqual(unknown(Buffer.from(set, "latin1"), ""), null, JSON.stringify(set));
    for (const set of ["\x1b[?69h", "\x1b[?6h", "\x1b*0\x1bn", "\x1b[?1;1001h", "\x1b[3g"])
      assert.equal(terminalFilter()(Buffer.from(set, "latin1")).length, 0, JSON.stringify(set));
  });

  it("a mode among more numbers than a terminal keeps is not sent: the filter's screen stays right", () => {
    const many = Array(40).fill("1").join(";");
    const filter = terminalFilter();
    assert.equal(filter(Buffer.from(`\x1b[?${many};1049h`)).length, 0);
    assert.equal(filter.reset(), "");
  });

  it("reset() is sent after each (the callers write it as it is), and is empty after plain output", () => {
    for (const set of SET) {
      const filter = terminalFilter();
      filter(Buffer.from(set, "latin1"));
      assert.notEqual(filter.reset(), "", JSON.stringify(set));
    }
    // The control: after text and the controls that only move the cursor, `ls` say, or after
    // a string that was dropped, nothing is printed.
    const plain = terminalFilter();
    plain(
      Buffer.from(
        "total 8\r\n\tREADME.md\b\u0007\u000b\f\u001b]0;title\u0007\r\n\u001b[H\u001b[2J",
      ),
    );
    assert.equal(plain.reset(), "");
  });

  it("one terminal, two streams: what one enters and the other leaves, one reset knows", () => {
    const screen = screenOf();
    const [stdout, stderr] = [terminalFilter(screen), terminalFilter(screen)];
    stdout(Buffer.from("\x1b[?1049h"));
    stderr(Buffer.from("\x1b[?1049l"));
    assert.equal(stdout.reset(), "");
    stderr(Buffer.from("\x1b[?1049h\x1b[?1000h"));
    assert.equal(stdout.reset(), "\x1b[?1049l\x1b[?1000l");
    // The control: a screen each, and each has the wrong idea.
    const [one, other] = [terminalFilter(), terminalFilter()];
    one(Buffer.from("\x1b[?1049h"));
    other(Buffer.from("\x1b[?1049l"));
    assert.equal(one.reset(), "\x1b[?1049l");
  });
});

describe("T1 the reset at the process's end", () => {
  const FILTER = pathToFileURL(path.join(RELEASE, "host/terminal-filter.ts")).href;
  /** A child that passes a mode through a filter and says "ready", with `resetOnExit` or not,
   *  then does `then`; sent `signal` once ready. */
  const run = (helper: boolean, then: string, signal?: NodeJS.Signals) =>
    new Promise<{ out: string; code: number | null; signal: string | null }>((resolve) => {
      const script = `import { terminalFilter, resetOnExit } from ${JSON.stringify(FILTER)};
        const filter = terminalFilter();
        process.stdout.write(filter(Buffer.from("\\x1b[?1000hdrawn")));
        ${helper ? "resetOnExit(filter, 1);" : ""}
        process.stdout.write("ready\\n");
        ${then}`;
      const child = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      let out = "";
      child.stdout.on("data", (data) => {
        out += data;
        if (signal && out.includes("ready\n")) child.kill(signal);
      });
      child.on("close", (code, signal) => resolve({ out, code, signal }));
    });
  const WAIT = "setInterval(() => {}, 1000);";

  it("at SIGINT, SIGTERM and SIGHUP: written once, then the process ends by that signal", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      const ended = await run(true, WAIT, signal);
      assert.equal(ended.signal, signal);
      assert.ok(ended.out.endsWith("ready\n\x1b[?1000l"), JSON.stringify(ended.out));
    }
  });

  it("at an exit, with its code", async () => {
    const ended = await run(true, "process.exitCode = 3;");
    assert.equal(ended.code, 3);
    assert.ok(ended.out.endsWith("ready\n\x1b[?1000l"), JSON.stringify(ended.out));
  });

  it("the control: without it, Ctrl-C leaves the mode on", async () => {
    const ended = await run(false, WAIT, "SIGINT");
    assert.equal(ended.signal, "SIGINT");
    assert.ok(ended.out.endsWith("ready\n"), JSON.stringify(ended.out));
  });
});
