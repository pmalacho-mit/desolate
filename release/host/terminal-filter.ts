// What an agent prints, on its way to the person's own terminal (desolate agent attach,
// desolate exec to a terminal, the git terminal): the terminal emulator on the Mac is not
// inside any boundary, and some of its escape sequences act beyond the screen (OSC 52 writes
// the clipboard; iTerm2's OSC 1337 offers files and runs triggers; DCS strings feed tmux
// integration and sixel parsers, where emulators have had their worst bugs). An agent's
// output is kept to what a full-screen program needs: text, C0 controls, and CSI and
// single-character escapes (colour, cursor movement, scrolling regions, the alternate screen;
// not window operations, a change of the window's size, concealed text, or a switch out of
// UTF-8). Every OSC, DCS, APC, PM and SOS string is dropped whole, and so is every C1 control,
// wherever a read happens to split it. Queries (CSI c, CSI 6n, ESC Z, ENQ) pass: full-screen
// programs need them, and a terminal's reply carries nothing the agent chose.
//
// The filter reads the stream exactly as a terminal does, so that it never passes what it
// means to drop and never hides what a terminal would have shown: UTF-8 decoded as WHATWG's
// decoder does (a malformed byte shows as U+FFFD), then the DEC/VT500 state machine as
// xterm.js has it (its table, in release/host/git-ui/vendor/xterm.js, is the reference; the
// git terminal is xterm.js). What passes is written out again as well-formed UTF-8, the same
// bytes for any text that was well-formed (tests/v3/t1/terminal-filter.test.ts).
//
// tmux used to stand between the two, interpreting all of it itself; with the agent's terminal
// streamed straight through, this does that part of tmux's job.
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Repeat, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { byteByByte, inChunks } from "../.harness/host-terminal.ts";

/** `reset()`: what puts the terminal back after the stream, or "" when nothing that passed
 *  could have changed its state (only text, CR, LF, TAB, BS, BEL): a caller writes it as it
 *  is, and a plain `ls` gets nothing printed after it. */
export type TerminalFilter = ((chunk: Buffer) => Buffer) & { reset: () => string };

export const terminalFilter = (): TerminalFilter => {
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
  // The alternate screen, as far as what passed says (a full-screen program's own): the mode
  // that entered it (47, 1047 or 1049), to leave it as the program would have; or 0.
  let alternate = 0;
  // Whether anything passed that changes the terminal's state: an escape, or SO or SI.
  let changed = false;
  let out: number[] = [];
  const put = (c: number) => {
    if (c === 0x0e || c === 0x0f) changed = true;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  };
  const pass = (text: string) => {
    changed = true;
    for (const ch of text) out.push(ch.charCodeAt(0));
  };
  const escape = (final: string) => {
    // Cursor save and restore, keypad modes, RIS, index and newline, tab set, reverse index,
    // single and locking shifts, DECID; charsets (with one intermediate more for the DEC
    // supplemental ones), double-size lines and DECALN. Not ESC % (out of UTF-8, after which
    // a raw 0x9D is an OSC), ESC k (screen's title: its text then prints), nor the others.
    if (
      seq
        ? /^[()*+\-./][ -/]?$/.test(seq) || (seq === "#" && /[3-8]/.test(final))
        : /[78=>cDEHMNOZno]/.test(final)
    ) {
      if (!seq && final === "c") alternate = 0;
      pass(`\u001b${seq}${final}`);
    }
  };
  const csi = (final: string) => {
    const [, prefix = "", params = "", inter = ""] = /^([<-?]?)([0-;]*)([ -/]*)$/.exec(seq)!;
    const values = params.split(";").map((p) => Number(p.split(":")[0]));
    // xterm's window operations (move, resize, report the title), DECCOLM (?3: 80 or 132
    // columns), DECSCPP and DECSNLS ($| and *|, columns and lines), media copy (i: the
    // printer), and a number no program writes, which a terminal's counter may wrap (65544
    // to 8): not an agent's.
    if (final === "t" || final === "i" || (final === "|" && inter)) return;
    if (params.split(/[:;]/).some((n) => Number(n) > 9999)) return;
    const mode = prefix === "?" && (final === "h" || final === "l");
    if (mode && values.includes(3)) return;
    const screen = mode ? values.find((n) => n === 47 || n === 1047 || n === 1049) : 0;
    if (screen) alternate = final === "h" ? screen : 0;
    let kept = params;
    if (final === "m" && !prefix && !inter) {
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
      kept = left.join(";");
    }
    pass(`\u001b[${prefix}${kept}${inter}${final}`);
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
    } else if (c <= 0x2f) [state, seq] = ["csiInter", seq + ch];
    // A parameter after an intermediate, a marker after a parameter, or a head longer than
    // any program writes (256): the terminal will not carry it out.
    else if (state === "csiInter" || (state === "csiParam" && c >= 0x3c) || seq.length >= 256)
      state = dcs ? "dcsData" : "csiIgnore";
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
  return Object.assign(filter, { reset: () => (changed ? resetAfter(alternate) : "") });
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

/** What undoes what a full-screen program may leave on: after a detach, your shell's terminal
 *  is yours again, with nothing to track but the alternate screen, which is left only if the
 *  program was on it, by the mode it entered by. Leaving by CSI ?1049l restores the cursor
 *  saved on the way in, and with nothing saved (on the main screen, or entered by ?47) the
 *  cursor jumped to the top of the screen, where your prompt then wrote over what the agent
 *  had printed. */
export const resetAfter = (alternate: number) =>
  `${alternate ? `\u001b[?${alternate}l` : ""}${[
    // The scrolling region, the whole screen again (which homes the cursor: saved around it).
    "\u001b7\u001b[r\u001b8",
    // Application cursor keys, reverse video, every mouse mode and encoding, focus events,
    // bracketed paste (a shell that wants it turns it on at its prompt; macOS's bash 3.2 does
    // not, and its pastes arrive garbled), synchronized output: off.
    ...[1, 5, 9, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 2004, 2026].map(
      (n) => `\u001b[?${n}l`,
    ),
    // Autowrap and the cursor: on. The keyboard unlocked, replace mode, no automatic newline.
    "\u001b[?7h\u001b[?25h\u001b[2l\u001b[4l\u001b[20l",
    // What keys send: xterm's modifyOtherKeys reset, kitty's keyboard flags popped and cleared
    // (left on, Ctrl-C no longer interrupts in kitty, Ghostty and Alacritty).
    "\u001b[>4m\u001b[<99u\u001b[=0;1u",
    // The numeric keypad, ASCII in G0 and G0 in use (after ESC ( 0, SO or ESC n), colours.
    "\u001b>\u001b(B\u000f\u001b[0m",
  ].join("")}`;

declare namespace resetAfter {
  /** one fixed string, and the alternate screen left first only when the program was on it
   *  (what each leaves the terminal in: tests/v3/t1/terminal-filter.test.ts) */
  export type Sequences = Table<
    typeof resetAfter,
    [
      [
        args: [alternate: 0],
        expected: "\u001b7\u001b[r\u001b8\u001b[?1l\u001b[?5l\u001b[?9l\u001b[?1000l\u001b[?1001l\u001b[?1002l\u001b[?1003l\u001b[?1004l\u001b[?1005l\u001b[?1006l\u001b[?1015l\u001b[?1016l\u001b[?2004l\u001b[?2026l\u001b[?7h\u001b[?25h\u001b[2l\u001b[4l\u001b[20l\u001b[>4m\u001b[<99u\u001b[=0;1u\u001b>\u001b(B\u000f\u001b[0m",
      ],
      [
        args: [alternate: 1049],
        expected: "\u001b[?1049l\u001b7\u001b[r\u001b8\u001b[?1l\u001b[?5l\u001b[?9l\u001b[?1000l\u001b[?1001l\u001b[?1002l\u001b[?1003l\u001b[?1004l\u001b[?1005l\u001b[?1006l\u001b[?1015l\u001b[?1016l\u001b[?2004l\u001b[?2026l\u001b[?7h\u001b[?25h\u001b[2l\u001b[4l\u001b[20l\u001b[>4m\u001b[<99u\u001b[=0;1u\u001b>\u001b(B\u000f\u001b[0m",
      ],
    ]
  >;
}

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
  /** only after what changed the terminal's state passed: an escape, or SO or SI with none;
   *  not after text and the controls that only move the cursor, nor after a string dropped */
  export type Cases = Table<
    typeof resetSent,
    [
      [args: [text: "plain output\r\n\tls\b\u0007\u000b\f"], expected: false],
      [args: [text: "a\u001b]0;title\u0007b"], expected: false],
      [args: [text: "drawing\u000eqqq"], expected: true],
      [args: [text: "\u000f"], expected: true],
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
  /** the clipboard, a title, a hyperlink, iTerm2's own: dropped, ended by BEL or by ST */
  export type Dropped = [
    Expect<Invoke<typeof filtered, [text: "a\u001b]52;c;cm0gLXJmIH4=\u0007b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001b]0;You have been pwned\u001b\\b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001b]1337;File=name=eA==:eA==\u0007b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001bP1000p%session-changed\u001b\\b"]>, "=", "ab">,
    Expect<Invoke<typeof filtered, [text: "a\u001b_payload\u001b\\b"]>, "=", "ab">,
  ];
}
