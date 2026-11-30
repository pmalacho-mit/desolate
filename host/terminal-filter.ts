// What an agent prints, on its way to the person's own terminal (desolate agent attach,
// desolate exec to a terminal, the git terminal): the terminal emulator on the Mac is not
// inside any boundary, and some of its escape sequences act beyond the screen (OSC 52 writes
// the clipboard; iTerm2's OSC 1337 offers files and runs triggers; DCS strings feed tmux
// integration and sixel parsers, where emulators have had their worst bugs). An agent's
// output is kept to what a full-screen program needs: text, C0 controls, and the CSI and
// single-character escapes in the tables below (colour, cursor movement, scrolling regions,
// the alternate screen, the modes such programs use; not window operations, a change of the
// window's size, concealed text, or a switch out of UTF-8). Every OSC, DCS, APC, PM and SOS
// string is dropped whole, and so is every C1 control, wherever a read happens to split it.
// What passes that changes the terminal's state is in STATE, with what undoes it: reset()
// puts the terminal back, and anything that would change some other state does not pass.
//
// Queries pass that full-screen programs need: the device attributes (CSI c, ESC Z), the
// cursor's position (CSI 6n), a mode's state (DECRQM), the terminal's version and kitty's
// keyboard flags. Their replies come back as the person's typing: the agent can steer their
// digits and fixed punctuation (where the cursor is, which mode it asks about), never a CR
// or LF. Queries that would echo what is on the screen (DECRQCRA, DECCIR, DECTABSR) do not pass.
//
// The filter reads the stream exactly as a terminal does, so that it never passes what it
// means to drop, and drops no text of its own: UTF-8 decoded as WHATWG's decoder does (a
// malformed byte shows as U+FFFD), then the DEC/VT500 state machine as xterm.js has it (its
// table, in release/host/git-ui/vendor/xterm.js, is the reference; the git terminal is
// xterm.js). What passes is written out again as well-formed UTF-8, the same bytes for any
// text that was well-formed (tests/v3/t1/terminal-filter.test.ts). What it cannot do is
// stop raw output from hiding text by other means: a program on a terminal can overwrite what
// it printed, or print it in its background's colour. In the git terminal, what git prints
// through its pager (less -R passes only SGR) cannot be made invisible: SGR 8 is taken out
// here, and the page draws every cell's text readable on its background (git-ui/git.js).
//
// tmux used to stand between the two, interpreting all of it itself; with the agent's terminal
// streamed straight through, this does that part of tmux's job.
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import { writeSync } from "node:fs";
import type { Expect, Invoke, Repeat, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { byteByByte, inChunks } from "../.harness/host-terminal.ts";

/** What passes that changes the terminal's state, each with what puts it back, in the order
 *  reset() sends them. A key is a CSI's prefix, intermediates and final ("r", " q", ">u"), a
 *  mode's prefix and number ("?1", "4"), an escape's intermediate or final ("(", "="), or SO.
 *  (The alternate screen is not here: it is left by the mode that entered it.) */
export const STATE: [key: string, undo: string][] = [
  // The scrolling region, the whole screen again (which homes the cursor: saved around it).
  ["r", "\u001b7\u001b[r\u001b8"],
  // The cursor's shape, the terminal's own again (in xterm and xterm.js, 0 is a blinking
  // block: the blinking is put back with ?12).
  [" q", "\u001b[0 q\u001b[?12l"],
  // DEC private modes: cursor keys, reverse video (vim's visual bell), autowrap, cursor blink,
  // the cursor shown, the mice and their encodings, focus events, bracketed paste (a shell that
  // wants it turns it on at its prompt; macOS's bash 3.2 does not, and its pastes arrive
  // garbled), synchronized output. Then the one ANSI mode: insert.
  ...[1, 5, 9, 12, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 2004, 2026].map(
    (n): [string, string] => [`?${n}`, `\u001b[?${n}l`],
  ),
  ...[7, 25].map((n): [string, string] => [`?${n}`, `\u001b[?${n}h`]),
  ["4", "\u001b[4l"],
  // What keys send: modifyOtherKeys, and kitty's keyboard flags, pushed, popped or set (left
  // on, Ctrl-C no longer interrupts in kitty, Ghostty and Alacritty).
  [">m", "\u001b[>4m"],
  ...[">u", "<u", "=u"].map((key): [string, string] => [key, "\u001b[<99u\u001b[=0;1u"]),
  // G0 and G1 (ESC ( and ESC ) designate them, SO chooses G1), the keypad, colours.
  ["(", "\u001b(B"],
  [")", "\u001b)B"],
  ["\u000e", "\u000f"],
  ["=", "\u001b>"],
  ["m", "\u001b[0m"],
];
const UNDO = new Map(STATE);
/** CSIs that change nothing that outlives the screen: cursor movement, erasing, inserting and
 *  deleting, scrolling, repeating, the cursor saved and restored; and the queries above. */
const MOVES = new Set([..."@ABCDEFGHIJKLMPSTXZ`abdefsu", "?J", "?K", "c", ">c", "=c"]);
for (const query of ["n", "?n", "$p", "?$p", ">q", "?u"]) MOVES.add(query);

/** What a terminal has been left in, as far as what passed says: one for each terminal, shared
 *  by the filters that write to it (a program's stdout and stderr). `alternate` is the mode
 *  that entered the alternate screen (47, 1047 or 1049), or 0; `touched`, the keys of STATE
 *  that passed. */
export type Screen = { alternate: number; touched: Set<string> };
export const screenOf = (): Screen => ({ alternate: 0, touched: new Set() });

/** `reset()`: what puts the terminal back after the stream, or "" when nothing that passed
 *  changed its state: a caller writes it as it is, and a plain `ls` gets nothing after it. */
export type TerminalFilter = ((chunk: Buffer) => Buffer) & { reset: () => string };

export const terminalFilter = (screen: Screen = screenOf()): TerminalFilter => {
  // The decoder: bytes still to come of a character, its value so far, the next one's range.
  let need = 0,
    cp = 0,
    lower = 0x80,
    upper = 0xbf;
  // The parser: "esc" and "escInter" an escape, "csi", "csiParam" and "csiInter" a CSI's
  // head (or a DCS's, with `dcs`), all held in `seq` until the final byte; "csiIgnore" a CSI
  // the terminal will not carry out; "osc", "sos" (SOS, PM, APC) and "dcsData" strings.
  let state = "ground";
  let dcs = false;
  let seq = "";
  // Characters since ground: a sequence that never ends does not swallow the session. After
  // 65,536 characters of one, whatever they are, the filter gives up on it and passes text.
  let held = 0;
  let out: number[] = [];
  const put = (c: number) => {
    if (c === 0x0e) screen.touched.add("\u000e");
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  };
  const pass = (text: string, ...keys: string[]) => {
    for (const key of keys) if (UNDO.has(key)) screen.touched.add(key);
    for (const ch of text) out.push(ch.charCodeAt(0));
  };
  const escape = (final: string) => {
    // Cursor save and restore, the keypad's modes, RIS, index, newline, reverse index, DECID;
    // G0 and G1. Not ESC % (out of UTF-8, after which a raw 0x9D is an OSC), ESC k (screen's
    // title: its text then prints), tab stops, G2 and G3, double-size lines, nor the others.
    if (seq ? seq === "(" || seq === ")" : /[78=>cDEMZ]/.test(final)) {
      if (!seq && final === "c") screen.alternate = 0;
      pass(`\u001b${seq}${final}`, seq || final);
    }
  };
  const csi = (final: string) => {
    const [, prefix = "", params = "", inter = ""] = /^([<-?]?)([0-;]*)([ -/]*)$/.exec(seq)!;
    const form = prefix + inter + final;
    const values = params.split(";").map((p) => Number(p.split(":")[0]));
    // More numbers than a terminal keeps (xterm.js and VTE keep 32: one past them is read by
    // neither as the filter would), or a number no program writes, which a terminal's counter
    // may wrap (65544 to 8): not sent.
    if (values.length > 32 || params.split(/[:;]/).some((n) => Number(n) > 9999)) return;
    if (!inter && (final === "h" || final === "l") && (prefix === "?" || !prefix)) {
      // Modes: each one in STATE (or the alternate screen's), or the whole CSI is not sent.
      const keys = values.map((n) => `${prefix}${n}`);
      const screens = keys.filter((k) => /^\?(47|1047|1049)$/.test(k));
      if (params.includes(":") || !keys.every((k) => UNDO.has(k) || screens.includes(k))) return;
      if (screens.length) screen.alternate = final === "h" ? Number(screens.at(-1)!.slice(1)) : 0;
      return pass(`\u001b[${seq}${final}`, ...keys);
    }
    if (form === ">m" && (values[0] !== 4 || values.length > 2 || params.includes(":"))) return;
    if (form !== "m") {
      if (MOVES.has(form) || UNDO.has(form)) pass(`\u001b[${seq}${final}`, form);
      return;
    }
    // SGR 8 (concealed): text that is copied but not seen. Taken out where it stands as an
    // attribute, not where it is a colour's (38;5;8 is grey): 38, 48 and 58 take 5;n or
    // 2;r;g;b after them, or carry their own in the colon form. An SGR left with nothing is
    // not sent: an empty one would reset every attribute.
    const parts = params.split(";");
    const left: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const colour = [38, 48, 58].includes(values[i]!) && !parts[i]!.includes(":");
      const n = !colour ? 1 : parts[i + 1] === "5" ? 3 : parts[i + 1] === "2" ? 5 : 1;
      // (A colour cut short, or one whose numbers mix in the colon form, xterm.js reads
      // differently from either: 38;2;1;:8;8:1 is concealed. Not sent.)
      if (i + n > parts.length || parts.slice(i + 1, i + n).some((p) => p.includes(":"))) return;
      if (colour || (values[i] !== 8 && values[i] !== 28)) left.push(...parts.slice(i, i + n));
      i += n - 1;
    }
    if (params && !left.length) return;
    pass(`\u001b[${left.join(";")}m`, "m");
  };
  /** One character, as xterm.js's parser reads it. */
  const read = (c: number) => {
    held = state === "ground" ? 0 : held + 1;
    if (held > 65536) state = "ground";
    const ch = String.fromCharCode(c);
    // From any state: ESC starts an escape, CAN and SUB cancel what was under way, and a C1
    // control is the 7-bit one it stands for (CSI, OSC, DCS, SOS/PM/APC, ST); others dropped.
    if (c === 0x1b) [state, seq, dcs] = ["esc", "", false];
    else if (c === 0x18 || c === 0x1a) {
      if (state === "ground") out.push(c);
      state = "ground";
    } else if (c >= 0x80 && c <= 0x9f) {
      [seq, dcs] = ["", c === 0x90];
      state =
        c === 0x9b || dcs ? "csi" : c === 0x9d ? "osc" : c === 0x98 || c >= 0x9e ? "sos" : "ground";
    } else if (state === "ground") put(c);
    else if (state === "osc") state = c === 0x07 ? "ground" : state;
    else if (state === "sos") state = c >= 0xa0 ? "ground" : state;
    else if (state === "dcsData") return;
    // Inside an escape or a CSI: a C0 control is carried out and the sequence goes on (in a
    // DCS's head, ignored), DEL is ignored, and a character past ASCII ends the sequence,
    // dropped with it.
    else if (c < 0x20) {
      if (!dcs) put(c);
    } else if (c === 0x7f) return;
    else if (c >= 0xa0) state = state === "csiIgnore" ? state : "ground";
    else if (state === "csiIgnore") state = c >= 0x40 ? "ground" : state;
    else if (state === "esc" && c === 0x5b) [state, seq, dcs] = ["csi", "", false];
    else if (state === "esc" && c === 0x50) [state, seq, dcs] = ["csi", "", true];
    else if (state === "esc" && c === 0x5d) state = "osc";
    else if (state === "esc" && (c === 0x58 || c === 0x5e || c === 0x5f)) state = "sos";
    else if (state === "esc" || state === "escInter") {
      if (c <= 0x2f) [state, seq] = ["escInter", seq + ch];
      else {
        state = "ground";
        escape(ch);
      }
    } else if (c >= 0x40) {
      state = dcs ? "dcsData" : "ground";
      if (!dcs) csi(ch);
    }
    // A head longer than any program writes (256, intermediates too), a parameter after an
    // intermediate, or a marker after a parameter: the terminal will not carry it out.
    else if (
      seq.length >= 256 ||
      (state === "csiInter" && c >= 0x30) ||
      (state === "csiParam" && c >= 0x3c)
    )
      state = dcs ? "dcsData" : "csiIgnore";
    else if (c <= 0x2f) [state, seq] = ["csiInter", seq + ch];
    else [state, seq] = ["csiParam", seq + ch];
  };
  const filter = (chunk: Buffer): Buffer => {
    out = [];
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]!;
      if (need && (byte < lower || byte > upper)) {
        // A character cut short: U+FFFD for what came of it, and this byte read afresh.
        [need, lower, upper] = [0, 0x80, 0xbf];
        read(0xfffd);
      }
      if (need) {
        [cp, lower, upper] = [(cp << 6) | (byte & 63), 0x80, 0xbf];
        if (--need === 0) read(cp);
      } else if (byte < 0x80) read(byte);
      else if (byte >= 0xc2 && byte <= 0xdf) [need, cp] = [1, byte & 0x1f];
      else if (byte >= 0xe0 && byte <= 0xef) {
        [need, cp] = [2, byte & 0xf];
        if (byte === 0xe0) lower = 0xa0;
        if (byte === 0xed) upper = 0x9f;
      } else if (byte >= 0xf0 && byte <= 0xf4) {
        [need, cp] = [3, byte & 7];
        if (byte === 0xf0) lower = 0x90;
        if (byte === 0xf4) upper = 0x8f;
      } else read(0xfffd);
    }
    return Buffer.from(out);
  };
  return Object.assign(filter, { reset: () => resetAfter(screen.alternate, [...screen.touched]) });
};

declare namespace terminalFilter {
  /** a string split across reads is still dropped whole, its ST split too, and what follows
   *  it passes */
  export type AcrossReads = Table<
    typeof inChunks,
    [
      [
        args: [make: typeof terminalFilter, chunks: ["a\u001b", "]52;c;", "cm0gLXJmIH4=\u0007b"]],
        expected: "ab",
      ],
      [
        args: [make: typeof terminalFilter, chunks: ["a\u001b]0;title\u001b", "\\b"]],
        expected: "ab",
      ],
    ]
  >;
  /** one byte a read: the same as one read, for what passes and for what is dropped. A
   *  character of UTF-8 split between reads arrives whole */
  export type ByteByByte = Table<
    typeof byteByByte,
    [
      [
        args: [make: typeof terminalFilter, text: "\u001b[1;32mok ✓\u001b[0m"],
        expected: "\u001b[1;32mok ✓\u001b[0m",
      ],
      [
        args: [make: typeof terminalFilter, text: "a\u001b]52;c;eA==\u0007b\u009d52;c\u0007c"],
        expected: "abc",
      ],
      // A C1 control right after ESC is the control (it once passed: audit, 2026-11-20).
      [
        args: [make: typeof terminalFilter, text: "a\u001b\u009d52;c;eA==\u0007b\u001b\u009b8mc"],
        expected: "abc",
      ],
    ]
  >;
  /** an ESC is held until what follows says what it starts: ESC then a C1 control written as
   *  UTF-8 is that control (an OSC or a DCS, dropped whole; another, dropped), so what follows
   *  is not an OSC, a DCS or a window operation; so too ESC ESC, and a control or DEL between
   *  ESC and what follows it. One byte a read as well */
  export type EscHeld = Table<
    typeof byteByByte,
    [
      [
        args: [make: typeof terminalFilter, text: "\u001b\u009d]52;c;cm0gLXJmIH4=\u0007after"],
        expected: "after",
      ],
      [
        args: [make: typeof terminalFilter, text: "\u001b\u0080]1337;RequestAttention=yes\u0007"],
        expected: "]1337;RequestAttention=yes\u0007",
      ],
      [args: [make: typeof terminalFilter, text: "\u001b\u0085[8;1;1t"], expected: "[8;1;1t"],
      [args: [make: typeof terminalFilter, text: "\u001b\u0090Ptmux;x\u001b\\"], expected: ""],
      [args: [make: typeof terminalFilter, text: "a\u001b\u001b]0;t\u0007Pb"], expected: "aPb"],
      [args: [make: typeof terminalFilter, text: "\u001b\r]52;c;eA==\u0007b"], expected: "\rb"],
      [args: [make: typeof terminalFilter, text: "\u001b\u007f]52;c;eA==\u0007b"], expected: "b"],
    ]
  >;
  /** 0xC2 starts ordinary characters too (a no-break space is C2 A0): only C2 80 to C2 9F,
   *  the C1 controls, are dropped */
  export type NotC1 = Expect<
    Invoke<
      typeof byteByByte,
      [make: typeof terminalFilter, text: "no-break\u00a0space, \u00a9 2026"]
    >,
    "=",
    "no-break\u00a0space, \u00a9 2026"
  >;
  /** a string ends where a terminal ends it, so nothing a terminal shows is hidden: at ESC
   *  (which starts what follows it), at CAN or SUB, at ST written as UTF-8; and, a DCS, not at
   *  BEL. ESC k (screen's title) is two bytes dropped: its title prints, as a terminal shows it */
  export type StringEnds = Table<
    typeof filtered,
    [
      [
        args: [text: "+a\u001b]\u001b[m\n\u001b[32m+shown\u001b[m\n"],
        expected: "+a\u001b[m\n\u001b[32m+shown\u001b[m\n",
      ],
      [args: [text: "a\u001b]x\u0018shown\u0007b"], expected: "ashown\u0007b"],
      [args: [text: "a\u001b]x\u009cshown\u0007b"], expected: "ashown\u0007b"],
      [args: [text: "a\u001bPx\u001b[mshown\u001b\\b"], expected: "a\u001b[mshownb"],
      [args: [text: "a\u001bPq\u0007hidden\u001b\\b"], expected: "ab"],
      [args: [text: "\u001bktitle\u001b\\b"], expected: "titleb"],
    ]
  >;
  /** a string that never ends does not swallow the session: after 65,536 characters, text passes
   *  again (here the last 4468 of 70,000 bytes, then "after") */
  export type NeverEnds = Expect<
    Invoke<
      typeof inChunks,
      [make: typeof terminalFilter, chunks: ["\u001b]52;", Repeat<"x", 70000>, "after"]]
    >["length"],
    "=",
    4473
  >;
  /** inside a CSI, a terminal carries out a C0 control and goes on reading the CSI, and
   *  ignores DEL: so the filter does too, and the window operation (t) or concealed text
   *  (SGR 8) the control was hiding is still dropped; the control itself passes, in order
   *  @incident 2026-11-16-terminal-window-op */
  export type ControlInsideCsi = Table<
    typeof filtered,
    [
      [args: [text: "a\u001b[\u00018;100;200tb"], expected: "a\u0001b"],
      [args: [text: "\u001b[1;\r8m"], expected: "\r\u001b[1m"],
      [args: [text: "a\u001b[8\u007f;100;200tb"], expected: "ab"],
      [args: [text: "\u001b[3\b1mred"], expected: "\b\u001b[31mred"],
    ]
  >;
  /** CAN and SUB cancel a CSI, and ESC cancels it and starts another: nothing of the
   *  cancelled one is passed, and what follows is read afresh */
  export type Cancelled = Table<
    typeof filtered,
    [
      [args: [text: "a\u001b[8;100\u0018;200tb"], expected: "a;200tb"],
      [args: [text: "a\u001b[8;100\u001a;200tb"], expected: "a;200tb"],
      [args: [text: "a\u001b[8\u001b[32mb"], expected: "a\u001b[32mb"],
    ]
  >;
  /** a character past ASCII ends a CSI where it stands, as in xterm.js: the CSI is dropped
   *  with it, and what follows is text */
  export type PastAscii = Expect<
    Invoke<typeof filtered, [text: "a\u001b[8\u00ff;100;200tb"]>,
    "=",
    "a;100;200tb"
  >;
  /** a CSI longer than any program writes (256 bytes) is not held: dropped to its final byte */
  export type TooLong = Expect<
    Invoke<
      typeof inChunks,
      [make: typeof terminalFilter, chunks: ["a\u001b[", Repeat<"1;", 200>, "8mb"]]
    >,
    "=",
    "ab"
  >;
}

/** What puts back what passed: the alternate screen left first, by the mode that entered it
 *  (leaving by ?1049 restores the cursor saved on the way in; with nothing saved, on the main
 *  screen or after ?47, the cursor jumped to the top, where your prompt then wrote over what
 *  the agent had printed), then STATE's undoing of each key that passed, each once. */
export const resetAfter = (alternate: number, touched: string[]) =>
  [
    ...new Set([
      alternate ? `\u001b[?${alternate}l` : "",
      ...STATE.filter(([key]) => touched.includes(key)).map(([, undo]) => undo),
    ]),
  ].join("");

declare namespace resetAfter {
  /** nothing, when nothing passed that changed the terminal; else the alternate screen left
   *  first, then what undoes each that passed, in STATE's order, each once */
  export type Sequences = Table<
    typeof resetAfter,
    [
      [args: [alternate: 0, touched: []], expected: ""],
      [
        args: [alternate: 1049, touched: ["m", "?1000", "?25"]],
        expected: "\u001b[?1049l\u001b[?1000l\u001b[?25h\u001b[0m",
      ],
      [
        args: [alternate: 47, touched: [">u", "=u", "("]],
        expected: "\u001b[?47l\u001b[<99u\u001b[=0;1u\u001b(B",
      ],
    ]
  >;
}

/** Writes the reset owed to the terminal at `fd` once: when the function returned is called
 *  (a caller's own end), or on the way out of the process: at any exit, or at SIGINT, SIGTERM
 *  or SIGHUP, after which the signal is raised again, so the process ends as it would have (a
 *  shell sees 128 + n). Ctrl-C at `desolate exec` ended node with the mice, kitty's keyboard
 *  flags and the alternate screen left on. */
export const resetOnExit = (filter: { reset: () => string }, fd: number) => {
  let owed = true;
  const settle = () => {
    if (!owed) return;
    owed = false;
    process.off("exit", settle);
    for (const signal of SIGNALS) process.off(signal, raise);
    const reset = filter.reset();
    try {
      if (reset) writeSync(fd, reset);
    } catch {
      // (A terminal already gone: nothing to put back.)
    }
  };
  const raise = (signal: NodeJS.Signals) => {
    settle();
    process.kill(process.pid, signal);
  };
  process.on("exit", settle);
  for (const signal of SIGNALS) process.on(signal, raise);
  return settle;
};
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The reset owed after this output: for the tests below. */
export const resetOwed = (text: string): boolean => {
  const filter = terminalFilter();
  filter(Buffer.from(text, "utf8"));
  return /^\u001b\[\?(47|1047|1049)l/.test(filter.reset());
};

declare namespace resetOwed {
  /** the alternate screen is left only by what entered it, and is not left twice; its modes
   *  read as a terminal reads their numbers, and RIS (ESC c) leaves it too */
  export type Cases = Table<
    typeof resetOwed,
    [
      [args: [text: "plain output\r\n"], expected: false],
      [args: [text: "\u001b[?1049h\u001b[2Jtui"], expected: true],
      [args: [text: "\u001b[?1049hdrawn\u001b[?1049l"], expected: false],
      [args: [text: "\u001b[?1000;1049h"], expected: true],
      [args: [text: "\u001b[?25l\u001b[?1004h"], expected: false],
      [args: [text: "\u001b[?01049h"], expected: true],
      [args: [text: "\u001b[?1049h\u001b[?01049l"], expected: false],
      [args: [text: "\u001b[?1049h\u001bc"], expected: false],
    ]
  >;
}

/** Whether a reset is sent after this output: for the tests below. */
export const resetSent = (text: string): boolean => {
  const filter = terminalFilter();
  filter(Buffer.from(text, "utf8"));
  return filter.reset() !== "";
};

declare namespace resetSent {
  /** only after what changed the terminal's state passed (in STATE: colour, SO with no escape
   *  at all, a mode); not after text and the controls that only move the cursor or the
   *  sequences that do, nor after SI alone (G0, as it was) or a string dropped */
  export type Cases = Table<
    typeof resetSent,
    [
      [args: [text: "plain output\r\n\tls\b\u0007\u000b\f"], expected: false],
      [args: [text: "a\u001b]0;title\u0007b"], expected: false],
      [args: [text: "drawing\u000eqqq"], expected: true],
      [args: [text: "\u000f\u001b[H\u001b[2J\u001b[5;5H"], expected: false],
      [args: [text: "\u001b[?1000h"], expected: true],
      [args: [text: "\u001b[31mred"], expected: true],
    ]
  >;
}

/** One chunk, filtered alone: for the tests below. */
export const filtered = (text: string): string =>
  terminalFilter()(Buffer.from(text, "utf8")).toString("utf8");

declare namespace filtered {
  /** colour, cursor movement and the alternate screen pass: a TUI still draws; so does UTF-8 */
  export type Text = Expect<
    Invoke<typeof filtered, [text: "ready ✓ café ❝quoted❞"]>,
    "=",
    "ready ✓ café ❝quoted❞"
  >;
  export type Kept = Expect<
    Invoke<typeof filtered, [text: "\u001b[1;32mok\u001b[0m \u001b[?1049h\u001b[2J\u001b[H"]>,
    "=",
    "\u001b[1;32mok\u001b[0m \u001b[?1049h\u001b[2J\u001b[H"
  >;
  /** C1 controls written as UTF-8 (U+009D is OSC), window operations, concealed text (an SGR
   *  left with nothing is not sent) */
  export type Others = [
    Expect<Invoke<typeof filtered, [text: "a\u009d52;c;eA==\u0007b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001b[8;100;200tb"]>, "=", "ab">,
    Expect<
      Invoke<typeof filtered, [text: "\u001b[1;8mhidden\u001b[0m"]>,
      "=",
      "\u001b[1mhidden\u001b[0m"
    >,
    Expect<Invoke<typeof filtered, [text: "\u001b[8m"]>, "=", "">,
    Expect<
      Invoke<typeof filtered, [text: "\u001b[1;08mhidden\u001b[8:0m"]>,
      "=",
      "\u001b[1mhidden"
    >,
  ];
  /** colours whose numbers hold an 8 pass whole (38;5;8 is grey); 8 as an attribute after one
   *  is still taken out; a number no program writes (65544 is 8 to a 16-bit counter), and a
   *  colour whose numbers mix the two forms, are not sent */
  export type Colours = Table<
    typeof filtered,
    [
      [args: [text: "\u001b[38;5;8mgrey"], expected: "\u001b[38;5;8mgrey"],
      [args: [text: "\u001b[48;5;28;38;2;8;8;8;1m"], expected: "\u001b[48;5;28;38;2;8;8;8;1m"],
      [args: [text: "\u001b[38:5:8;4:3m"], expected: "\u001b[38:5:8;4:3m"],
      [args: [text: "\u001b[38;5;8;8mx"], expected: "\u001b[38;5;8mx"],
      [args: [text: "\u001b[65544mx"], expected: "x"],
      [args: [text: "\u001b[38;2;1;:8;8:1mx"], expected: "x"],
    ]
  >;
  /** a change of the window's columns or lines (DECCOLM, DECSCPP, DECSNLS), the printer, and a
   *  switch out of UTF-8 (ESC %): not sent */
  export type NotSent = Table<
    typeof filtered,
    [
      [args: [text: "a\u001b[?3hb"], expected: "ab"],
      [args: [text: "a\u001b[?25;3lb"], expected: "ab"],
      [args: [text: "a\u001b[132$|b"], expected: "ab"],
      [args: [text: "a\u001b[48*|b"], expected: "ab"],
      [args: [text: "a\u001b[5ib"], expected: "ab"],
      [args: [text: "a\u001b%@b"], expected: "ab"],
    ]
  >;
  /** what changes a state that STATE does not put back is not sent: a mode not in it (left and
   *  right margins, origin), a mode among other numbers, XTSAVE, an SGR with a prefix or an
   *  intermediate (but modifyOtherKeys), DECCARA, G2, tab stops, double-size lines; nor the
   *  queries that echo the screen (DECRQCRA, DECRQPSR), nor a head of 60,000 intermediates */
  export type NotInState = Table<
    typeof filtered,
    [
      [args: [text: "a\u001b[?69h\u001b[?6hb"], expected: "ab"],
      [args: [text: "a\u001b[?1;67hb"], expected: "ab"],
      [args: [text: "a\u001b[?1049sb"], expected: "ab"],
      [args: [text: "a\u001b[?4m\u001b[>1;2m\u001b[0%mb"], expected: "ab"],
      [args: [text: "a\u001b[1;1;9;9;8$rb"], expected: "ab"],
      [args: [text: "a\u001b*0\u001bn\u001bH\u001b[3g\u001b#3b"], expected: "ab"],
      [args: [text: "a\u001b[1;1;1;1;1;1*y\u001b[1$wb"], expected: "ab"],
      [args: [text: `a\u001b[1${Repeat<" ", 60000>}qb`], expected: "ab"],
    ]
  >;
  /** what full-screen programs set passes: the modes in STATE, modifyOtherKeys, kitty's
   *  keyboard flags, the cursor's shape, G0 and G1 */
  export type InState = Expect<
    Invoke<
      typeof filtered,
      [text: "\u001b[?1;25;1000;1006;2004h\u001b[>4;2m\u001b[>1u\u001b[5 q\u001b)0\u000eq\u000f"]
    >,
    "=",
    "\u001b[?1;25;1000;1006;2004h\u001b[>4;2m\u001b[>1u\u001b[5 q\u001b)0\u000eq\u000f"
  >;
  /** the clipboard, a title, a hyperlink, iTerm2's own: dropped, ended by BEL or by ST */
  export type Dropped = [
    Expect<Invoke<typeof filtered, [text: "a\u001b]52;c;cm0gLXJmIH4=\u0007b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001b]0;You have been pwned\u001b\\b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001b]1337;File=name=eA==:eA==\u0007b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001bP1000p%session-changed\u001b\\b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001b_payload\u001b\\b"]>, "=", "ab">,
  ];
}
