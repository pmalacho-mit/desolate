// A project's .env, turned into a domain's secrets (`desolate domain <d> secret import`, and
// the secrets page's Import): which of its entries become secrets, where each may be sent,
// and the same file with each secret's NAME in place of its value, for the workspace.
//
// What can be a secret: a value the domain's proxy can put in place of its name on the way
// OUT, to a named host (root/proxy/secrets_addon.py). So a key sent in a header, the URL or a
// request body: an API key, an OAuth client secret posted to a token endpoint. Not a value
// the program uses itself (to sign a token, to verify a webhook, AWS's signature, a database
// password on another protocol): the program needs the real value, and the workspace has it.
// Not a value the browser on the Mac uses: that goes nowhere near the proxy.
//
// How an entry is judged, first to answer: what the person chose before (remembered, per
// domain); the value's own shape (sk-ant-, xoxb-, AKIA...); an OAuth client secret's token
// URL in the same file; a table of known keys by name; the name's ending. What none of these
// can tell is asked, or left out of the workspace's .env. Values are read here and never
// shown: a plan names keys, hosts and reasons only.
import { createHash } from "node:crypto";
import { EXIT, refuse } from "../shared/exit.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Caught, Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { Refusal } from "../shared/exit.ts";

/** One line of a .env, as desolate read it: an entry (all its lines, if its value goes over
 *  several), or a blank line or a comment. */
export type EnvLine =
  | {
      kind: "entry";
      key: string;
      value: string;
      /** How it was written, for writing it back the same way. */
      exported: boolean;
      quote: "" | '"' | "'" | "`";
      /** Spaces around `=` (`KEY =value`): read, and pointed out (some parsers do not). */
      spaced: boolean;
      raw: string;
      /** The `#` comment after its value, if any. */
      comment?: string;
    }
  | { kind: "other"; raw: string };

const ENTRY = /^[ \t]*(export[ \t]+)?([A-Za-z_][A-Za-z0-9_.]*)([ \t]*)=([ \t]*)(.*)$/;
/** What some reader ends a line at and another does not (dotenv's `$` ends one at U+2028), or
 *  what a reader written in C stops at. */
const UNREAD = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]/;
/** Outside quotes, a blank that is not a space or a tab, or a character that shows nothing:
 *  some readers take it as a blank (dotenv's \s), others as text. */
const INVISIBLE = /[^\S \t]|\p{Cf}/u;
/** Why a line is refused, and what the person can do about it, each fix one that imports when
 *  followed (k: its key, q: a quote, or what a key was found to be). */
const UNREADABLE = {
  control: () => [
    "holds a control character or a line separator, where readers differ about where its line ends",
    "write it as KEY=value with none, on one line",
  ],
  invisible: () => [
    "has a blank other than a space or a tab, or an invisible character, outside quotes, which readers take differently",
    "write it with plain spaces, or put the value in quotes",
  ],
  // Not "make it a comment": a comment is written into the workspace's .env.
  entry: () => [
    "is not KEY=value, a comment or a blank line, and a program's reader may still load it",
    "write it as KEY=value, or take the line out",
  ],
  hash: (k, q) => [
    "has a # in its value with no space before it: dotenv ends the value there, a shell does not",
    q
      ? `put the value in ${q === "'" ? "single" : "double"} quotes: ${k}=${q}...${q}`
      : `put the value in double quotes, with a backslash before each double quote in it: ${k}="..."`,
  ],
  open: (k, q) => [`opens a ${q} quote that never closes`, `close it, or write it as ${k}=value`],
  backquotes: (k) => [
    "has a value in back quotes over several lines: readers differ about whether back quotes quote at all",
    `write it in single or double quotes: ${k}='...'`,
  ],
  backslash: (k) => [
    "has a backslash before its closing single or back quote: readers differ about whether the value ends there",
    `write it without quotes, where a backslash is only a backslash: ${k}=...`,
  ],
  tail: () => [
    "has text after its closing quote: readers differ about what the value is",
    "end the line at the closing quote (a # comment may follow)",
  ],
  key: (_, what) => [`has a key that is ${what}`, "a key is a name: write it as NAME=value"],
} satisfies Record<string, (k: string, q: string) => [string, string]>;

/** Where a quoted value's closing quote is in `text`, from `from`, or -1. In double quotes a
 *  backslash escapes the next character, as dotenv, python-dotenv and a shell read it; in
 *  single or back quotes it is only a backslash. */
const closeIn = (text: string, quote: string, from: number): number => {
  for (let i = from; i < text.length; i++)
    if (quote === '"' && text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  return -1;
};

/** A .env, read whole. Each line is a blank, a `#` comment, or KEY=value, the value unquoted
 *  (to a ` #` comment) or in single or double quotes, over as many lines as it takes to its
 *  closing quote, which ends its line (a comment may follow); back quotes on one line. Lines
 *  end at \n, \r\n or \r. Anything else is refused, by its line and key, never its value: what
 *  desolate cannot read it cannot judge, and a program's reader (dotenv reads `KEY: value`, a
 *  key on its own line with its value on the next) may still load it. So is what readers
 *  disagree on, and a key that is itself a secret (the judge, `held`). Linear in the text. */
export const parseEnv = (text: string): EnvLine[] => {
  const raws = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const lines: EnvLine[] = [];
  const unread = (at: number, key: string | undefined, why: keyof typeof UNREADABLE, q = "") => {
    const named = key && !held(key) ? key : undefined;
    const [said, fix] = UNREADABLE[why](named ?? "KEY", q);
    return refuse(
      `line ${at + 1}${named ? ` (${named})` : ""} of the .env ${said}`,
      fix,
      EXIT.usage,
    );
  };
  for (let at = 0; at < raws.length; at++) {
    const raw = raws[at]!;
    if (UNREAD.test(raw)) unread(at, undefined, "control");
    if (/^[ \t]*(#|$)/.test(raw)) {
      lines.push({ kind: "other", raw });
      continue;
    }
    // A line that is not an entry is named by its number only: what looks like its key may
    // be a value's.
    const match = ENTRY.exec(raw) ?? unread(at, undefined, "entry");
    const [, exported, key, before, after, rest] = match;
    const shape = held(key!);
    if (shape) unread(at, undefined, "key", shape);
    const quote = (/^["'`]/.exec(rest!)?.[0] ?? "") as "" | '"' | "'" | "`";
    const entry = { kind: "entry", key: key!, exported: Boolean(exported), quote } as const;
    const spaced = before!.length > 0 || after!.length > 0;
    if (!quote) {
      // A comment starts at a # after a blank, the blanks after = included (`KEY= # note`).
      const [, value, comment] = /^(.*?)(?:[ \t]+(#.*))?$/.exec(`${after ? " " : ""}${rest}`)!;
      if (INVISIBLE.test(rest!)) unread(at, undefined, "invisible");
      if (value!.includes("#"))
        unread(at, key, "hash", ["'", '"'].find((q) => !value!.includes(q)) ?? "");
      lines.push({ ...entry, value: value!.trim(), spaced, raw, ...(comment ? { comment } : {}) });
      continue;
    }
    // Over lines: each line looked at once, to the first that holds the closing quote.
    let last = at;
    if (closeIn(rest!, quote, 1) < 0) {
      for (let next = at + 1; next < raws.length && last === at; next++) {
        if (UNREAD.test(raws[next]!)) unread(next, key, "control");
        if (closeIn(raws[next]!, quote, 0) >= 0) last = next;
      }
      if (last === at) unread(at, key, "open", quote);
      if (quote === "`") unread(at, key, "backquotes");
    }
    const all = [rest!, ...raws.slice(at + 1, last + 1)].join("\n");
    const end = closeIn(all, quote, 1);
    if (quote !== '"' && all[end - 1] === "\\") unread(last, key, "backslash");
    if (INVISIBLE.test(all.slice(end + 1))) unread(last, undefined, "invisible");
    const tail = /^[ \t]*(#.*)?$/.exec(all.slice(end + 1)) ?? unread(last, key, "tail");
    const inner = all.slice(1, end);
    lines.push({
      ...entry,
      value:
        quote === '"'
          ? inner.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c))
          : inner,
      spaced,
      raw: raws.slice(at, last + 1).join("\n"),
      ...(tail[1] ? { comment: tail[1] } : {}),
    });
    at = last;
  }
  return lines;
};

declare namespace parseEnv {
  /** entries as dotenv reads them; comments and blanks kept as lines */
  export type Entries = Expect<
    Invoke<
      typeof parseEnv,
      [text: "# keys\nOPENAI_API_KEY=sk-abc\nexport A=\"x y\"\nB = 'q'\nC=plain # note\n"]
    >,
    "=",
    [
      { kind: "other"; raw: "# keys" },
      {
        kind: "entry";
        key: "OPENAI_API_KEY";
        value: "sk-abc";
        exported: false;
        quote: "";
        spaced: false;
        raw: "OPENAI_API_KEY=sk-abc";
      },
      {
        kind: "entry";
        key: "A";
        value: "x y";
        exported: true;
        quote: '"';
        spaced: false;
        raw: 'export A="x y"';
      },
      {
        kind: "entry";
        key: "B";
        value: "q";
        exported: false;
        quote: "'";
        spaced: true;
        raw: "B = 'q'";
      },
      {
        kind: "entry";
        key: "C";
        value: "plain";
        exported: false;
        quote: "";
        spaced: false;
        raw: "C=plain # note";
        comment: "# note";
      },
      { kind: "other"; raw: "" },
    ]
  >;
  /** a quote closed on a later line: one entry, every line to it its own, its comment
   *  apart; a lone carriage return ends a line (the control: V its own entry) */
  export type Lines = Expect<
    Invoke<typeof parseEnv, [text: "K='one\ntwo' # c\rV=1"]>,
    "matches",
    [
      { key: "K"; value: "one\ntwo"; quote: "'"; raw: "K='one\ntwo' # c"; comment: "# c" },
      { key: "V"; value: "1"; raw: "V=1" },
    ]
  >;
  /** what is not KEY=value is refused, by its line only (what looks like its key may be a
   *  value), and its fix keeps it out of a comment */
  export type Colon = Expect<
    Caught<Invoke<typeof parseEnv, [text: "PORT=1\nGITHUB_TOKEN: ghp_x"]>, Refusal>,
    "matches",
    {
      message: "line 2 of the .env is not KEY=value, a comment or a blank line, and a program's reader may still load it";
      fix: "write it as KEY=value, or take the line out";
      code: 64;
    }
  >;
  /** a value on the line after its key: the line is refused, and nothing of it is named */
  export type NextLine = Expect<
    Caught<Invoke<typeof parseEnv, [text: 'GITHUB_TOKEN=\n"GHP_X=Y"']>, Refusal>,
    "matches",
    {
      message: "line 2 of the .env is not KEY=value, a comment or a blank line, and a program's reader may still load it";
    }
  >;
  /** where readers differ about where a value ends: refused, not guessed */
  export type AfterQuote = Expect<
    Caught<Invoke<typeof parseEnv, [text: 'K="a\nb" x']>, Refusal>,
    "matches",
    {
      message: "line 2 (K) of the .env has text after its closing quote: readers differ about what the value is";
    }
  >;
  export type Backslash = Expect<
    Caught<Invoke<typeof parseEnv, [text: "NOTE='a\\'\nb'"]>, Refusal>,
    "matches",
    {
      message: "line 1 (NOTE) of the .env has a backslash before its closing single or back quote: readers differ about whether the value ends there";
    }
  >;
}

/** What becomes of an entry. */
export type Decision =
  | { kind: "secret"; hosts: string[]; headers: string[] | null }
  | { kind: "value" }
  /** a value the program uses itself: stays a value, said so */
  | { kind: "local" }
  /** not in the workspace's .env at all */
  | { kind: "out" }
  /** a key desolate leaves out unless the person chooses, kept in clear text in the workspace:
   *  its own word, since `value` (the old default for it) was never the person's */
  | { kind: "clear" };

/** What the person may choose for a key desolate could not place (`asked`): the others keep
 *  it in clear text, which only `clear` says. */
export const ASKED_KINDS = ["secret", "clear", "out"] as const;

export type PlanRow = {
  key: string;
  /** "ask": undecided, left out unless the person says. */
  /** "named": already a secret (a .env desolate wrote): its line stays, and nothing is set. */
  kind: "secret" | "value" | "local" | "ask" | "out" | "clear" | "named";
  /** desolate could not place it (nothing could tell, its holder writes as the person, it
   *  is a secret more than one line long, or the judge found one in its value): the choices
   *  are ASKED_KINDS. */
  asked?: true;
  /** Its value is more than one line: it cannot be a secret. */
  long?: true;
  /** Not a key: a line of the .env left out (rewriteEnv), named `line N`. No choice is made
   *  for it: it is edited by hand. */
  line?: number;
  /** The secret's name: what the workspace's .env holds in its place. */
  name?: string;
  hosts?: string[];
  /** null: anywhere in the request (the URL, the headers, the body). */
  headers?: string[] | null;
  /** How it was judged. */
  /** How it was judged: "chosen" in this import, "remembered" from an earlier one. */
  by: "chosen" | "remembered" | "value" | "token url" | "table" | "name" | "empty" | "line";
  why: string;
  warnings: string[];
};

/** What a secret with no headers costs, said wherever one is set (the CLI, the import plan,
 *  the secrets page): the secrets proxy puts its value wherever its name is in a request to
 *  its hosts, and scrubs a response only of the exact value. */
export const ANYWHERE_COST =
  "its value is put anywhere in a request to those hosts, the body included, so a service there that sends back what it is sent, changed in any way, can hand the value to a workspace";

/** `writes`: what its holder can do as the person (beyond reading), said when it is asked. */
type Provider = { hosts: string[]; headers: string[] | null; what: string; writes?: string };
const header = (hosts: string[], headers: string[] | null, what: string): Provider => ({
  hosts,
  headers,
  what,
});
const OPENAI = header(["api.openai.com"], ["authorization"], "OpenAI");
const ANTHROPIC = header(["api.anthropic.com"], ["x-api-key", "authorization"], "Anthropic");
const OPENROUTER = header(["openrouter.ai"], ["authorization"], "OpenRouter");
// Google's keys: the SDKs send x-goog-api-key, the REST examples ?key=. Only the header: in
// the URL it would be put in place anywhere (ANYWHERE_COST).
const GEMINI = header(["generativelanguage.googleapis.com"], ["x-goog-api-key"], "Gemini");
const SLACK = header(["slack.com", "*.slack.com"], ["authorization"], "Slack");
const LLAMA = header(
  ["api.cloud.llamaindex.ai", "api.cloud.eu.llamaindex.ai"],
  ["authorization"],
  "LlamaCloud",
);
const LIVEBLOCKS = header(["api.liveblocks.io"], ["authorization"], "Liveblocks");
const STRIPE = header(["api.stripe.com"], ["authorization"], "Stripe");
// Tokens that let their holder write as the person: as a secret, any workspace of the domain
// could, with no approval (README.md, P2). They are asked, never made secrets by the table.
const STRIPE_LIVE = { ...STRIPE, writes: "including charges and refunds" };
const GITHUB_API = {
  ...header(["api.github.com"], ["authorization"], "GitHub's API"),
  writes: "including creating commits and reading your other repositories",
};
const NPM = {
  ...header(["registry.npmjs.org"], ["authorization"], "npm"),
  writes: "including publishing your packages",
};
const HUGGINGFACE = header(
  ["huggingface.co", "*.huggingface.co"],
  ["authorization"],
  "Hugging Face",
);

/** Keys that say what they are by their value. First match wins: the specific before the
 *  general (sk-ant- and sk-or- before sk-). */
// Each is a prefix and a body (its characters and length), wherever it is used: a key, a value
// or a comment (`npm_config_registry`, `hf_hub_cache` are names, not tokens).
const SHAPES: [RegExp, Provider | "value" | "ask", string][] = [
  [/^sk-ant-[A-Za-z0-9_-]{20,}$/, ANTHROPIC, "an Anthropic key (sk-ant-)"],
  [/^sk-or-[A-Za-z0-9_-]{20,}$/, OPENROUTER, "an OpenRouter key (sk-or-)"],
  [/^sk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}$/, OPENAI, "an OpenAI key (sk-)"],
  [/^(sk|rk)_live_[A-Za-z0-9]{10,}$/, STRIPE_LIVE, "a Stripe live key"],
  [/^(sk|rk)_test_[A-Za-z0-9]{10,}$/, STRIPE, "a Stripe test key"],
  [/^sk_(dev|prod)_[A-Za-z0-9_-]{20,}$/, LIVEBLOCKS, "a Liveblocks secret key (sk_)"],
  [
    /^pk_(dev|prod|live|test)_[A-Za-z0-9_-]{8,}$/,
    "value",
    "a publishable key (pk_): meant for the browser",
  ],
  [/^xox[abpe]-[A-Za-z0-9-]{10,}$/, SLACK, "a Slack token (xox)"],
  [/^llx-[A-Za-z0-9]{20,}$/, LLAMA, "a LlamaCloud key (llx-)"],
  [/^(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})$/, GITHUB_API, "a GitHub token"],
  [/^hf_[A-Za-z0-9]{30,}$/, HUGGINGFACE, "a Hugging Face token (hf_)"],
  [
    /^r8_[A-Za-z0-9]{30,}$/,
    header(["api.replicate.com"], ["authorization"], "Replicate"),
    "a Replicate token (r8_)",
  ],
  [
    /^gsk_[A-Za-z0-9]{40,}$/,
    header(["api.groq.com"], ["authorization"], "Groq"),
    "a Groq key (gsk_)",
  ],
  [/^xai-[A-Za-z0-9]{40,}$/, header(["api.x.ai"], ["authorization"], "xAI"), "an xAI key (xai-)"],
  [
    /^pplx-[A-Za-z0-9]{40,}$/,
    header(["api.perplexity.ai"], ["authorization"], "Perplexity"),
    "a Perplexity key (pplx-)",
  ],
  [
    /^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/,
    header(["api.sendgrid.com"], ["authorization"], "SendGrid"),
    "a SendGrid key (SG.)",
  ],
  [
    /^re_[A-Za-z0-9]{6,}_[A-Za-z0-9]{16,}$/,
    header(["api.resend.com"], ["authorization"], "Resend"),
    "a Resend key (re_)",
  ],
  [/^npm_[A-Za-z0-9]{36}$/, NPM, "an npm token (npm_)"],
  [/^tvly-[A-Za-z0-9-]{20,}$/, header(["api.tavily.com"], null, "Tavily"), "a Tavily key (tvly-)"],
  [
    /^fc-[0-9a-f]{20,}$/,
    header(["api.firecrawl.dev"], ["authorization"], "Firecrawl"),
    "a Firecrawl key (fc-)",
  ],
  [
    /^pcsk_[A-Za-z0-9_]{40,}$/,
    header(["api.pinecone.io", "*.pinecone.io"], ["api-key"], "Pinecone"),
    "a Pinecone key (pcsk_)",
  ],
  [/^(AKIA|ASIA)[0-9A-Z]{16}$/, "value", "an AWS access key ID: an ID, not the secret"],
  // Secrets no proxy can put in place for a workspace: asked about, and found wherever they are.
  [/^-----BEGIN [A-Z ]*PRIVATE KEY-----/, "ask", "a private key"],
  [
    /^https:\/\/hooks\.slack\.com\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{16,}$/,
    "ask",
    "a Slack webhook URL",
  ],
];

/** Each secret's shape, found anywhere in a text, not only at its start. */
const ANYWHERE = SHAPES.filter(([, p]) => p !== "value").map(
  ([pattern, , what]) =>
    [
      new RegExp(
        pattern.source.replace(/^\^/, "(?<![A-Za-z0-9_-])").replace(/\$$/, "(?![A-Za-z0-9_-])"),
      ),
      what,
    ] as const,
);
/** A line that reads as KEY=value or KEY: value once a comment's marks (#, blanks, - and *)
 *  are stripped, quoted or not. */
const READS =
  /^[#\s*-]*(?:export[ \t]+)?([A-Za-z0-9_.-]+)[ \t]*[=:][ \t]*(["'`]?)(.*?)\2(?:[ \t]+#.*)?$/;

/** The judge: whether text desolate would write back as it is shows a secret; what it shows
 *  (never the text itself), or null. Two tests, and no others: a secret's shape anywhere in
 *  it, as written or percent-decoded; and a line of it that reads as KEY=value (a - in the key
 *  read as _) desolate would make a secret or ask about, unless the value is a placeholder
 *  (shorter than 8 characters, or shorter than 16 with no digit: changeme, your-key-here). Every value is judged when planned (planEnv), each key when read
 *  (parseEnv), and every piece written back as it is passes it on the way out (rewriteEnv). */
export const held = (text: string): string | null => {
  // The text as written, and percent-decoded (a token in a URL's query: token%3Dghp_...).
  const decoded = text.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) =>
    String.fromCharCode(parseInt(h, 16)),
  );
  for (const each of new Set([text, decoded])) {
    for (const [pattern, what] of ANYWHERE) if (pattern.test(each)) return what;
    for (const line of each.split("\n")) {
      const [, key, , value = ""] = READS.exec(line) ?? [];
      const placeholder = value.length < 8 || (value.length < 16 && !/\d/.test(value));
      if (key === undefined || placeholder) continue;
      const { kind } = classify(key.replace(/-/g, "_"), value, new Map());
      if (kind === "secret" || kind === "ask") return "what reads as a secret's KEY=value";
    }
  }
  return null;
};

/** Keys by name, for values with no shape of their own. `local`: the program uses it itself. */
const NAMES: [RegExp, Provider | "value" | "local", string][] = [
  // What a program uses itself: it needs the real value, so it stays one.
  [
    /(^|_)SECRET_ACCESS_KEY$/,
    "local",
    "AWS signs each request with it on this side: it is never sent",
  ],
  [
    /^ZOOM_(VIDEO_)?SDK_SECRET$/,
    "local",
    "Zoom's SDK secret signs tokens on this side: it is never sent",
  ],
  [
    /^(JWT|SESSION|COOKIE|NEXTAUTH|AUTH|APP|FLASK|DJANGO|RAILS)_?SECRET(_KEY|_KEY_BASE)?$|^SECRET_KEY(_BASE)?$/,
    "local",
    "this app signs with it: use a dev-only value",
  ],
  [/(ENCRYPTION|SIGNING|PRIVATE)_KEY$/, "local", "this app signs or encrypts with it"],
  [/WEBHOOK_SECRET$|SIGNING_SECRET$/, "local", "this app checks what others send with it"],
  [
    /PASSWORD$|^DATABASE_URL$|^(POSTGRES|MYSQL|MONGO(DB)?|REDIS)_(URL|URI)$/,
    "local",
    "a database's: its protocol is not HTTP, so the proxy cannot put it in place",
  ],
  [/^ZOOM_(VIDEO_)?SDK_KEY$/, "value", "Zoom's SDK key names the app (its secret is what signs)"],
  [
    /^DESMOS_API_KEY$/,
    "value",
    "the browser loads Desmos with it, on your Mac, outside the proxy (a public key, limited by domain)",
  ],
  // Known services, by name.
  [/OPENROUTER/, OPENROUTER, "OpenRouter"],
  [/OPENAI/, OPENAI, "OpenAI"],
  [/ANTHROPIC|CLAUDE/, ANTHROPIC, "Anthropic"],
  [
    /GEMINI|GOOGLE_(AI|GENAI|GENERATIVE)/,
    GEMINI,
    "Gemini, in x-goog-api-key (a ?key= in the URL is not put in place)",
  ],
  [/LIVEBLOCKS_SECRET/, LIVEBLOCKS, "Liveblocks"],
  [/LLAMA_?(CLOUD|PARSE|INDEX)/, LLAMA, "LlamaCloud"],
  [/^SLACK_(BOT_|USER_|APP_)?TOKEN$/, SLACK, "Slack"],
  [/STRIPE_(SECRET|RESTRICTED)/, STRIPE, "Stripe"],
  [/^(GITHUB|GH)_(TOKEN|PAT)$/, GITHUB_API, "GitHub's API"],
  [/MISTRAL/, header(["api.mistral.ai"], ["authorization"], "Mistral"), "Mistral"],
  [/COHERE/, header(["api.cohere.com", "api.cohere.ai"], ["authorization"], "Cohere"), "Cohere"],
  [/GROQ/, header(["api.groq.com"], ["authorization"], "Groq"), "Groq"],
  [/DEEPSEEK/, header(["api.deepseek.com"], ["authorization"], "DeepSeek"), "DeepSeek"],
  [/TOGETHER/, header(["api.together.xyz"], ["authorization"], "Together"), "Together"],
  [/PERPLEXITY/, header(["api.perplexity.ai"], ["authorization"], "Perplexity"), "Perplexity"],
  [/REPLICATE/, header(["api.replicate.com"], ["authorization"], "Replicate"), "Replicate"],
  [/(HUGGINGFACE|^HF)_(API_)?(TOKEN|KEY)$/, HUGGINGFACE, "Hugging Face"],
  [/ELEVENLABS/, header(["api.elevenlabs.io"], ["xi-api-key"], "ElevenLabs"), "ElevenLabs"],
  [/ASSEMBLYAI/, header(["api.assemblyai.com"], ["authorization"], "AssemblyAI"), "AssemblyAI"],
  [/DEEPGRAM/, header(["api.deepgram.com"], ["authorization"], "Deepgram"), "Deepgram"],
  [/SENDGRID/, header(["api.sendgrid.com"], ["authorization"], "SendGrid"), "SendGrid"],
  [/RESEND/, header(["api.resend.com"], ["authorization"], "Resend"), "Resend"],
  [
    /POSTMARK/,
    header(
      ["api.postmarkapp.com"],
      ["x-postmark-server-token", "x-postmark-account-token"],
      "Postmark",
    ),
    "Postmark",
  ],
  [/PINECONE/, header(["api.pinecone.io", "*.pinecone.io"], ["api-key"], "Pinecone"), "Pinecone"],
  [/TAVILY/, header(["api.tavily.com"], null, "Tavily"), "Tavily"],
  [/FIRECRAWL/, header(["api.firecrawl.dev"], ["authorization"], "Firecrawl"), "Firecrawl"],
  [/SERPAPI/, header(["serpapi.com"], null, "SerpApi"), "SerpApi"],
  [/^NPM_TOKEN$/, NPM, "npm"],
];

/** OAuth providers whose token endpoint is well known, for a client secret with no token URL
 *  beside it in the file. */
const TOKEN_HOSTS: [RegExp, string[], string][] = [
  [/^(MICROSOFT|AZURE|ENTRA|MS)_/, ["login.microsoftonline.com"], "Microsoft's token endpoint"],
  [/^GITHUB_/, ["github.com"], "GitHub's token endpoint"],
  [/^GOOGLE_/, ["oauth2.googleapis.com"], "Google's token endpoint"],
  [/^SLACK_/, ["slack.com"], "Slack's token endpoint"],
  [/^DISCORD_/, ["discord.com"], "Discord's token endpoint"],
  [/^ZOOM_/, ["zoom.us"], "Zoom's token endpoint"],
  [/^GITLAB_/, ["gitlab.com"], "GitLab's token endpoint"],
];

/** Names that are not secrets: identifiers, addresses, settings, and what goes to a browser. */
const NOT_SECRET =
  /(_ID|_URL|_URI|_ENDPOINT|_HOST|_HOSTNAME|_PORT|_REGION|_BUCKET|_ALGORITHM|_MINUTES|_SECONDS|_HOURS|_DAYS|_TTL|_TIMEOUT|_ENV|_MODE|_LEVEL|_DEBUG|_CHANNEL|_TENANT|_ORG|_PROJECT|_MODEL|_VERSION|_NAME|_EMAIL|_PATH|_DIR|_FILE|_ORIGIN|_DOMAIN|_BASE|_SCOPE|_SCOPES|PUBLIC_KEY|_PUBLISHABLE_KEY)$|^(NEXT_PUBLIC_|VITE_|REACT_APP_|PUBLIC_|EXPO_PUBLIC_)|_EXPIRE/;
const SECRETISH = /(SECRET|TOKEN|API_?KEY|_KEY|PASSWORD|PASSPHRASE|CREDENTIALS?)$|_SECRET_/;

/** How long a secret's name may be, in characters (ASCII), and how short: the root's rule
 *  (root/proxy/secret-store.ts, secrets_addon.py; the secrets page's pattern says it too). */
export const SECRET_NAME = { least: 8, most: 64 } as const;
/** A secret's name, whole: a capital letter first, then capitals, digits, `_` and `-`. */
export const SECRET_NAME_RULE = /^[A-Z][A-Z0-9_-]{7,63}$/;

/** A secret's name, from its key: `OPENAI_API_KEY` is `OPENAI-API-KEY`. Dashes, so the
 *  workspace's .env holds something that is not the variable's own name; at least 8
 *  characters, as the root takes names. A key too long for a name is cut, and the cut ends
 *  in a hash of the whole key, so two long keys that begin alike are two names (as
 *  names.ts's domainNameFor keeps two repositories apart). */
export const secretName = (key: string): string => {
  const dashed = key
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const named = /^[A-Z]/.test(dashed) ? dashed : `KEY-${dashed}`;
  if (named.length < SECRET_NAME.least) return `${named}-SECRET`;
  if (named.length <= SECRET_NAME.most) return named;
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 8).toUpperCase();
  return `${named.slice(0, SECRET_NAME.most - hash.length - 1).replace(/-+$/, "")}-${hash}`;
};

declare namespace secretName {
  export type Names = Table<
    typeof secretName,
    [
      [args: [key: "OPENAI_API_KEY"], expected: "OPENAI-API-KEY"],
      [args: [key: "SLACK_TOKEN"], expected: "SLACK-TOKEN"],
      [args: [key: "API_KEY"], expected: "API-KEY-SECRET"],
      [args: [key: "_2FA_TOKEN"], expected: "KEY-2FA-TOKEN"],
    ]
  >;
  /** a key too long for a name: cut, and the cut ends in a hash of the whole key, so two
   *  that begin alike are two secrets (until 2026-11-21 both were the first 64 characters,
   *  and one secret's value stood for the other's) */
  export type Long = Table<
    typeof secretName,
    [
      [
        args: [key: "A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_ONE_API_KEY"],
        expected: "A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-1E86EE3E",
      ],
      [
        args: [key: "A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_A_TWO_API_KEY"],
        expected: "A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-A-8C2DDEC6",
      ],
    ]
  >;
}

/** The host of an https URL, or null. */
const hostOf = (value: string): string | null => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

const secretRow = (
  key: string,
  p: { hosts: string[]; headers: string[] | null; writes?: string },
  by: PlanRow["by"],
  why: string,
): PlanRow =>
  p.writes
    ? // Asked, with where it would go filled in: the person says whether the project needs it.
      {
        key,
        kind: "ask",
        hosts: p.hosts,
        headers: p.headers,
        by,
        why: `${why}, which lets its holder write as you`,
        warnings: [
          `as a secret, every workspace of this domain can use it at ${p.hosts.join(", ")} as you, without your approval (${p.writes}); leave it out unless the project needs it`,
        ],
      }
    : {
        key,
        kind: "secret",
        name: secretName(key),
        hosts: p.hosts,
        headers: p.headers,
        by,
        why,
        warnings: [],
      };

/** What the tables make of one key and its value: no choice, no judge. `entries`: the file's,
 *  for a client secret's token URL. */
const classify = (
  key: string,
  value: string,
  entries: Map<string, { key: string; value: string }>,
): PlanRow => {
  const upper = key.toUpperCase();
  if (value === "") return { key, kind: "value", by: "empty", why: "empty", warnings: [] };
  // A client secret, and its token endpoint in the same file: it is posted there.
  const client = /^(.*)_CLIENT_SECRET$/.exec(upper);
  if (client) {
    const prefix = client[1]!;
    for (const suffix of ["_TOKEN_URL", "_TOKEN_ENDPOINT", "_TOKEN_URI"]) {
      const url = [...entries.values()].find((e) => e.key.toUpperCase() === prefix + suffix);
      const host = url ? hostOf(url.value) : null;
      if (host)
        return secretRow(
          key,
          { hosts: [host], headers: null },
          "token url",
          `an OAuth client secret, posted to ${prefix + suffix}'s host`,
        );
    }
    const known = TOKEN_HOSTS.find(([pattern]) => pattern.test(upper));
    if (known)
      return secretRow(
        key,
        { hosts: known[1], headers: null },
        "table",
        `an OAuth client secret, posted to ${known[2]}`,
      );
  }
  const shape = SHAPES.find(([pattern]) => pattern.test(value));
  if (shape)
    return shape[1] === "value" || shape[1] === "ask"
      ? { key, kind: shape[1], by: "value", why: shape[2], warnings: [] }
      : secretRow(key, shape[1], "value", shape[2]);
  const named = NAMES.find(([pattern]) => pattern.test(upper));
  if (named)
    return named[1] === "value" || named[1] === "local"
      ? { key, kind: named[1], by: "table", why: named[2], warnings: [] }
      : secretRow(key, named[1], "table", `${named[2]}, by its name`);
  if (NOT_SECRET.test(upper))
    return { key, kind: "value", by: "name", why: "not a secret, by its name", warnings: [] };
  if (SECRETISH.test(upper))
    return {
      key,
      kind: "ask",
      by: "name",
      why: "looks like a secret, but where it goes is not known",
      warnings: [],
    };
  return { key, kind: "value", by: "name", why: "not a secret, by its name", warnings: [] };
};

/** Whether a value is the name desolate writes in place of this key's secret: secretName,
 *  or the numbered one keepApart gives it. */
const ownName = (key: string, value: string): boolean => {
  const base = secretName(key);
  const n = /-(\d+)$/.exec(value)?.[1];
  const numbered = n && `${base.slice(0, SECRET_NAME.most - n.length - 1).replace(/-+$/, "")}-${n}`;
  return value === base || value === numbered;
};

/** An entry's own text, its trailing comment apart: what is written back when it is kept. */
const entryText = (line: Extract<EnvLine, { kind: "entry" }>): string =>
  line.comment ? line.raw.slice(0, -line.comment.length).trimEnd() : line.raw;

/** What becomes of each entry of a .env (its last value, where a key is set twice), judged
 *  as the top of this file says. `remembered`: the person's earlier choices for this domain
 *  (checked: env-import.ts), each taken only if it is still one for its key; one that is not
 *  leaves the key as if never chosen. A key desolate could not place (`asked`): one the tables
 *  ask about, a secret more than one line long, or one whose value the judge finds a secret
 *  in (`held`), since that value would be written back as it is. */
export const planEnv = (lines: EnvLine[], remembered: Record<string, Decision> = {}): PlanRow[] => {
  const entries = new Map<string, Extract<EnvLine, { kind: "entry" }>>();
  for (const line of lines) if (line.kind === "entry") entries.set(line.key, line);
  const rows: PlanRow[] = [];
  for (const [key, entry] of entries) {
    const value = entry.value;
    const upper = key.toUpperCase();
    // A .env desolate wrote, imported again: the key is already a secret, and its line stays.
    if (ownName(key, value)) {
      const why = "its value is the name desolate writes for its secret";
      rows.push({ key, kind: "named", name: value, by: "value", why, warnings: [] });
      continue;
    }
    const judged = classify(key, value, entries);
    // A secret's value is one line: a value longer cannot be one (the root's store refuses it),
    // and a secret's that is longer is not placed.
    const long = /[\r\n]/.test(value);
    const placed = judged.kind !== "ask" && !(judged.kind === "secret" && long);
    const mine = Object.hasOwn(remembered, key) ? remembered[key] : undefined;
    // Clear and out are never remembered: keeping such a key in clear text, or leaving a key
    // out, is said at each import.
    const kinds: readonly string[] = placed ? ["secret", "value", "local"] : ["secret"];
    let row: PlanRow =
      mine && kinds.includes(mine.kind) && !(long && mine.kind === "secret")
        ? mine.kind === "secret"
          ? secretRow(key, mine, "remembered", "as you chose before")
          : { key, kind: mine.kind, by: "remembered", why: "as you chose before", warnings: [] }
        : !placed && judged.kind === "secret"
          ? {
              key,
              kind: "ask",
              by: judged.by,
              why: `${judged.why}, more than one line long; a secret's value is one line`,
              warnings: [],
            }
          : judged;
    // The judge, on what would be written back as it is (the entry's text, and its value read):
    // a row kept that it finds a secret in is asked, whatever kept it (the tables, or a choice
    // remembered). rewriteEnv judges the same text, and finds nothing more.
    const holds =
      row.kind === "value" || row.kind === "local" ? (held(entryText(entry)) ?? held(value)) : null;
    if (holds)
      row = {
        key,
        kind: "ask",
        by: judged.by,
        why: `${judged.why}, but it holds ${holds}`,
        warnings: [],
      };
    if (!placed || holds) row.asked = true;
    if (long) row.long = true;
    // Warnings, from the value (never shown).
    if (row.kind === "secret") {
      if (row.headers === null && /[+/=&% #?]/.test(value))
        row.warnings.push(
          "its value has a character a form body or a URL would need encoded (+ / = & % space # ?), and the proxy puts it in place as it is: if it is sent that way, give it in a header instead",
        );
      if (row.by === "token url" || (row.by === "table" && /CLIENT_SECRET$/.test(upper)))
        row.warnings.push(
          "only if the app posts it in the request body (client_secret_post); in HTTP Basic auth it is base64-encoded, and the proxy cannot find the name",
        );
    }
    if (entry.spaced)
      row.warnings.push(`written with a space around "=": dotenv reads it, some parsers do not`);
    rows.push(row);
  }
  return rows;
};

declare namespace planEnv {
  /** the owner's .env (2026-11-18), with made-up values of the right shapes */
  export type Owners = Expect<
    Invoke<
      typeof planEnv,
      [
        lines: [
          {
            kind: "entry";
            key: "OPENAI_API_KEY";
            value: "sk-proj-abcdefghijklmnopqrstuvwxyz";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "JWT_SECRET_KEY";
            value: "x";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "JWT_ALGORITHM";
            value: "HS256";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "LIVEBLOCKS_PUBLIC_KEY";
            value: "pk_dev_abcdefgh123";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "MIT_CLIENT_SECRET";
            value: "abc-DEF_123";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "MIT_TOKEN_URL";
            value: "https://okta.mit.edu/oauth2/v1/token";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "MICROSOFT_CLIENT_SECRET";
            value: "abc~DEF.123";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "AWS_SECRET_ACCESS_KEY";
            value: "abc/def+ghi";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "CLAUDE_API_KEY";
            value: "sk-ant-api03-abcdefghij0123456789";
            exported: false;
            quote: "";
            spaced: true;
            raw: "";
          },
          {
            kind: "entry";
            key: "DESMOS_API_KEY";
            value: "dcb31709b452b1cf9dc26972add0fda6";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "MYSTERY_TOKEN";
            value: "zzz";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
        ],
      ]
    >,
    "=",
    [
      {
        key: "OPENAI_API_KEY";
        kind: "secret";
        name: "OPENAI-API-KEY";
        hosts: ["api.openai.com"];
        headers: ["authorization"];
        by: "value";
        why: "an OpenAI key (sk-)";
        warnings: [];
      },
      {
        key: "JWT_SECRET_KEY";
        kind: "local";
        by: "table";
        why: "this app signs with it: use a dev-only value";
        warnings: [];
      },
      {
        key: "JWT_ALGORITHM";
        kind: "value";
        by: "name";
        why: "not a secret, by its name";
        warnings: [];
      },
      {
        key: "LIVEBLOCKS_PUBLIC_KEY";
        kind: "value";
        by: "value";
        why: "a publishable key (pk_): meant for the browser";
        warnings: [];
      },
      {
        key: "MIT_CLIENT_SECRET";
        kind: "secret";
        name: "MIT-CLIENT-SECRET";
        hosts: ["okta.mit.edu"];
        headers: null;
        by: "token url";
        why: "an OAuth client secret, posted to MIT_TOKEN_URL's host";
        warnings: [
          "only if the app posts it in the request body (client_secret_post); in HTTP Basic auth it is base64-encoded, and the proxy cannot find the name",
        ];
      },
      {
        key: "MIT_TOKEN_URL";
        kind: "value";
        by: "name";
        why: "not a secret, by its name";
        warnings: [];
      },
      {
        key: "MICROSOFT_CLIENT_SECRET";
        kind: "secret";
        name: "MICROSOFT-CLIENT-SECRET";
        hosts: ["login.microsoftonline.com"];
        headers: null;
        by: "table";
        why: "an OAuth client secret, posted to Microsoft's token endpoint";
        warnings: [
          "only if the app posts it in the request body (client_secret_post); in HTTP Basic auth it is base64-encoded, and the proxy cannot find the name",
        ];
      },
      {
        key: "AWS_SECRET_ACCESS_KEY";
        kind: "local";
        by: "table";
        why: "AWS signs each request with it on this side: it is never sent";
        warnings: [];
      },
      {
        key: "CLAUDE_API_KEY";
        kind: "secret";
        name: "CLAUDE-API-KEY";
        hosts: ["api.anthropic.com"];
        headers: ["x-api-key", "authorization"];
        by: "value";
        why: "an Anthropic key (sk-ant-)";
        warnings: ['written with a space around "=": dotenv reads it, some parsers do not'];
      },
      {
        key: "DESMOS_API_KEY";
        kind: "value";
        by: "table";
        why: "the browser loads Desmos with it, on your Mac, outside the proxy (a public key, limited by domain)";
        warnings: [];
      },
      {
        key: "MYSTERY_TOKEN";
        kind: "ask";
        asked: true;
        by: "name";
        why: "looks like a secret, but where it goes is not known";
        warnings: [];
      },
    ]
  >;
  /** a token that lets its holder write as the person is asked, with a warning, never made a
   *  secret by the table; a Stripe test key beside a live one is the control. Gemini goes in
   *  its header; SerpApi has no header form, and stays anywhere */
  export type Writers = Expect<
    Invoke<
      typeof planEnv,
      [
        lines: [
          {
            kind: "entry";
            key: "GITHUB_TOKEN";
            value: "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "GH_TOKEN";
            value: "abc123";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "NPM_TOKEN";
            value: "npm_abcdefghijklmnopqrstuvwxyz0123456789";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "STRIPE_SECRET_KEY";
            value: "sk_live_abc123def456";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "STRIPE_TEST_KEY";
            value: "sk_test_abc123def456";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "GEMINI_API_KEY";
            value: "AIzaSyabc123";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "SERPAPI_API_KEY";
            value: "abc123";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
        ],
      ]
    >,
    "=",
    [
      {
        key: "GITHUB_TOKEN";
        kind: "ask";
        asked: true;
        hosts: ["api.github.com"];
        headers: ["authorization"];
        by: "value";
        why: "a GitHub token, which lets its holder write as you";
        warnings: [
          "as a secret, every workspace of this domain can use it at api.github.com as you, without your approval (including creating commits and reading your other repositories); leave it out unless the project needs it",
        ];
      },
      {
        key: "GH_TOKEN";
        kind: "ask";
        asked: true;
        hosts: ["api.github.com"];
        headers: ["authorization"];
        by: "table";
        why: "GitHub's API, by its name, which lets its holder write as you";
        warnings: [
          "as a secret, every workspace of this domain can use it at api.github.com as you, without your approval (including creating commits and reading your other repositories); leave it out unless the project needs it",
        ];
      },
      {
        key: "NPM_TOKEN";
        kind: "ask";
        asked: true;
        hosts: ["registry.npmjs.org"];
        headers: ["authorization"];
        by: "value";
        why: "an npm token (npm_), which lets its holder write as you";
        warnings: [
          "as a secret, every workspace of this domain can use it at registry.npmjs.org as you, without your approval (including publishing your packages); leave it out unless the project needs it",
        ];
      },
      {
        key: "STRIPE_SECRET_KEY";
        kind: "ask";
        asked: true;
        hosts: ["api.stripe.com"];
        headers: ["authorization"];
        by: "value";
        why: "a Stripe live key, which lets its holder write as you";
        warnings: [
          "as a secret, every workspace of this domain can use it at api.stripe.com as you, without your approval (including charges and refunds); leave it out unless the project needs it",
        ];
      },
      {
        key: "STRIPE_TEST_KEY";
        kind: "secret";
        name: "STRIPE-TEST-KEY";
        hosts: ["api.stripe.com"];
        headers: ["authorization"];
        by: "value";
        why: "a Stripe test key";
        warnings: [];
      },
      {
        key: "GEMINI_API_KEY";
        kind: "secret";
        name: "GEMINI-API-KEY";
        hosts: ["generativelanguage.googleapis.com"];
        headers: ["x-goog-api-key"];
        by: "table";
        why: "Gemini, in x-goog-api-key (a ?key= in the URL is not put in place), by its name";
        warnings: [];
      },
      {
        key: "SERPAPI_API_KEY";
        kind: "secret";
        name: "SERPAPI-API-KEY";
        hosts: ["serpapi.com"];
        headers: null;
        by: "table";
        why: "SerpApi, by its name";
        warnings: [];
      },
    ]
  >;
  /** what the person chose before comes first; a value that a body would need encoded is said */
  export type Remembered = Expect<
    Invoke<
      typeof planEnv,
      [
        lines: [
          {
            kind: "entry";
            key: "MYSTERY_TOKEN";
            value: "a+b/c=";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
        ],
        remembered: {
          MYSTERY_TOKEN: { kind: "secret"; hosts: ["api.mystery.example"]; headers: null };
        },
      ]
    >,
    "=",
    [
      {
        key: "MYSTERY_TOKEN";
        kind: "secret";
        name: "MYSTERY-TOKEN";
        hosts: ["api.mystery.example"];
        headers: null;
        by: "remembered";
        asked: true;
        why: "as you chose before";
        warnings: [
          "its value has a character a form body or a URL would need encoded (+ / = & % space # ?), and the proxy puts it in place as it is: if it is sent that way, give it in a header instead",
        ];
      },
    ]
  >;
}

/** The .env again, for the workspace, and what it leaves out that is not a key's row (`left`:
 *  rows named `line N`, by what was there, never by its text, undecided unless the key's own
 *  row is out). A secret's value is replaced by its name; a key undecided, or left out, is a
 *  comment naming it; an earlier line of a key set again (dotenv reads the last) is left out.
 *  Everything else the .env says is offered to `emit`, the one place its text is written. */
export const rewriteEnv = (
  lines: EnvLine[],
  rows: PlanRow[],
  inPlace = false,
): { env: string; left: PlanRow[] } => {
  const last = new Map<string, EnvLine>();
  for (const line of lines) if (line.kind === "entry") last.set(line.key, line);
  const left: PlanRow[] = [];
  let at = 1;
  const env = lines.map((line) => {
    const n = at;
    at += line.raw.split("\n").length;
    const leave = (what: string, kind: "ask" | "out" = "ask") => {
      left.push({ key: `line ${n}`, line: n, kind, by: "line", why: what, warnings: [] });
      return `# ${what}: left out by desolate`;
    };
    // The one place text from the .env is written: a piece the judge passes, or one kept as
    // it is written by a choice made in this import, by being a secret's name, or, with
    // --in-place, by being already in the person's own file. A comment it holds is left out;
    // an entry the plan kept was judged the same way there (planEnv), so one it holds here is
    // a bug, and nothing is written.
    const emit = (text: string, what: "a comment" | "an entry", kept = false) => {
      const found = kept ? null : held(text);
      if (found === null) return text;
      if (what === "an entry") throw new Error(`the plan kept line ${n}, which holds ${found}`);
      return leave(`${what} that holds ${found}`);
    };
    if (line.kind !== "entry") return emit(line.raw, "a comment", inPlace);
    const row = rows.find((r) => r.key === line.key);
    const keeps = ["value", "local", "clear"].includes(row?.kind ?? "");
    // A secret's line, and one already a secret's (its name, every line of it: decide refuses
    // a key whose earlier line holds anything else): the key, the name, and nothing after.
    if (row?.kind === "named" || (row?.kind === "secret" && last.get(line.key) === line))
      return `${line.exported ? "export " : ""}${line.key}=${line.quote}${row.name}${line.quote}`;
    // An earlier line of a key set again is never read: left out, except, with --in-place,
    // one of a key kept as written (the person's own file keeps it as it was).
    if (last.get(line.key) !== line)
      return inPlace && keeps
        ? emit(line.raw, "an entry", true)
        : leave(
            `an earlier line of ${line.key}, set again below`,
            row?.kind === "out" || row?.kind === "secret" ? "out" : "ask",
          );
    if (!keeps)
      return `# ${line.key} left out by desolate${row?.kind === "out" ? ", as you chose" : ", undecided: import the .env again on your Mac and choose secret, clear or out for it"}`;
    // Only a kept entry's own comment is written: a line rewritten or left out loses its own.
    const entry = emit(entryText(line), "an entry", row!.by === "chosen");
    return line.comment ? `${entry} ${emit(line.comment, "a comment", inPlace)}` : entry;
  });
  return { env: env.join("\n"), left };
};

declare namespace rewriteEnv {
  /** (rewriteEnv reads a line's key and how it was written, not its value) */
  type Entry<K extends string, Raw extends string> = {
    kind: "entry";
    key: K;
    value: "";
    exported: false;
    quote: "";
    spaced: false;
    raw: Raw;
  };
  type Row<K extends string, Kind extends PlanRow["kind"]> = {
    key: K;
    kind: Kind;
    name: "OPENAI-API-KEY";
    by: "name";
    why: "";
    warnings: [];
  };
  /** the secret's value becomes its name and a value stays; a key undecided, one left out,
   *  one with no row, an earlier line of a key set again, and a comment that holds a secret
   *  (whole or after a value) are comments with no text of theirs; each line left out is a
   *  row of the plan, by what was there */
  export type Rewritten = Expect<
    Invoke<
      typeof rewriteEnv,
      [
        lines: [
          { kind: "other"; raw: "# keys: KEEP=1" },
          { kind: "other"; raw: "#GITHUB_TOKEN=ghp_oooooooooooooooooooooooooooooooooooo" },
          {
            kind: "entry";
            key: "OPENAI_API_KEY";
            value: "sk-x";
            exported: true;
            quote: '"';
            spaced: false;
            raw: 'export OPENAI_API_KEY="sk-x"';
          },
          Entry<"GITHUB_TOKEN", "GITHUB_TOKEN=ghp_x # ghp_x">,
          Entry<"PORT", "PORT=ghp_y">,
          Entry<"MINE", "export MINE='z'">,
          Entry<"NOROW", "NOROW=n">,
          {
            kind: "entry";
            key: "KEEP";
            value: "1";
            exported: false;
            quote: "";
            spaced: false;
            raw: "KEEP=1 # OLD_TOKEN=ghp_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
            comment: "# OLD_TOKEN=ghp_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz";
          },
          Entry<"PORT", "PORT=3000">,
          { kind: "other"; raw: "" },
        ],
        rows: [
          Row<"OPENAI_API_KEY", "secret">,
          Row<"GITHUB_TOKEN", "ask">,
          Row<"PORT", "value">,
          Row<"MINE", "out">,
          Row<"KEEP", "clear">,
        ],
      ]
    >,
    "=",
    {
      env: '# keys: KEEP=1\n# a comment that holds a GitHub token: left out by desolate\nexport OPENAI_API_KEY="OPENAI-API-KEY"\n# GITHUB_TOKEN left out by desolate, undecided: import the .env again on your Mac and choose secret, clear or out for it\n# an earlier line of PORT, set again below: left out by desolate\n# MINE left out by desolate, as you chose\n# NOROW left out by desolate, undecided: import the .env again on your Mac and choose secret, clear or out for it\nKEEP=1 # a comment that holds a GitHub token: left out by desolate\nPORT=3000\n';
      left: [
        {
          key: "line 2";
          line: 2;
          kind: "ask";
          by: "line";
          why: "a comment that holds a GitHub token";
          warnings: [];
        },
        {
          key: "line 5";
          line: 5;
          kind: "ask";
          by: "line";
          why: "an earlier line of PORT, set again below";
          warnings: [];
        },
        {
          key: "line 8";
          line: 8;
          kind: "ask";
          by: "line";
          why: "a comment that holds a GitHub token";
          warnings: [];
        },
      ];
    }
  >;
}

/** Each secret's name kept apart from every other, and from the domain's other secrets
 *  (`others`): the root refuses two names where one contains the other, since a request that
 *  carries the longer carries the shorter too (OPENAI-API-KEY in OPENAI-API-KEY2: found
 *  importing the owner's .env, 2026-11-18). The one contained gets -1, -2, ... until it is
 *  apart. A name equal to one of `others` is that secret, replaced: an import again finds the
 *  names the last one made. */
export const keepApart = (rows: PlanRow[], others: string[] = []): PlanRow[] => {
  const out = rows.map((r) => ({ ...r }));
  const secretRows = out.filter((r) => r.kind === "secret");
  const overlap = (a: string, b: string) => a !== b && (a.includes(b) || b.includes(a));
  // The shortest first: a name that moves for a longer one is then never inside one that
  // moves after it. (Until 2026-11-21, MY_API_TOKEN, MY_API_TOKEN_2 and API_TOKEN, in that
  // order, numbered MY-API-TOKEN for ever, and the host's daemon with it: review of #187.)
  // Again while any moved: one that could not move may be able to once a longer one has
  // (each that moves overlaps nothing then, and every later one is checked against it, so
  // it never moves again: at most one pass more than there are rows).
  for (let moved = true; moved;) {
    moved = false;
    for (const row of [...secretRows].sort((a, b) => a.name!.length - b.name!.length)) {
      const base = row.name!;
      const rows = () => secretRows.filter((r) => r !== row).map((r) => r.name!);
      const rest = () => [...others, ...rows()];
      // Only the contained one moves: a name that contains another keeps its own.
      const contained = (name: string) => rest().some((o) => o !== name && o.includes(name));
      // (Another row's own name is a clash too; a secret the domain has, of the same name, is
      // this one imported again.)
      const clashes = (name: string) =>
        rest().some((o) => overlap(o, name)) || rows().includes(name);
      if (!contained(base)) continue;
      // The number goes inside the name's bound: a name at its longest is cut to make room
      // (until 2026-11-21 it went past it, and the root refused the name: review of #187).
      const numbered = (n: number) =>
        `${base.slice(0, SECRET_NAME.most - String(n).length - 1).replace(/-+$/, "")}-${n}`;
      // A number ends what can be ended by one. One that cannot be (the name holds a secret
      // the domain already has, which no number takes out of it) keeps its name, as a name
      // that contains another always has.
      for (let n = 1; n < 100; n++)
        if (!clashes(numbered(n))) {
          row.name = numbered(n);
          moved = true;
          break;
        }
    }
  }
  return out;
};

declare namespace keepApart {
  type Row<K extends string, N extends string> = {
    key: K;
    kind: "secret";
    name: N;
    hosts: ["api.openai.com"];
    headers: null;
    by: "value";
    why: "";
    warnings: [];
  };
  /** OPENAI_API_KEY2 keeps its name; OPENAI_API_KEY, inside it, becomes OPENAI-API-KEY-1 */
  export type Inside = Expect<
    Invoke<
      typeof keepApart,
      [rows: [Row<"OPENAI_API_KEY2", "OPENAI-API-KEY2">, Row<"OPENAI_API_KEY", "OPENAI-API-KEY">]]
    >,
    "matches",
    [{ name: "OPENAI-API-KEY2" }, { name: "OPENAI-API-KEY-1" }]
  >;
  /** imported again: the same names, which replace the secrets the first import made */
  export type Again = Expect<
    Invoke<
      typeof keepApart,
      [
        rows: [Row<"OPENAI_API_KEY2", "OPENAI-API-KEY2">, Row<"OPENAI_API_KEY", "OPENAI-API-KEY">],
        others: ["OPENAI-API-KEY2", "OPENAI-API-KEY-1"],
      ]
    >,
    "matches",
    [{ name: "OPENAI-API-KEY2" }, { name: "OPENAI-API-KEY-1" }]
  >;
  /** apart from a secret the domain already has */
  export type FromOthers = Expect<
    Invoke<
      typeof keepApart,
      [rows: [Row<"API_KEY", "API-KEY-SECRET">], others: ["MYAPP-API-KEY-SECRET"]]
    >,
    "matches",
    [{ name: "API-KEY-SECRET-1" }]
  >;
  /** three that hold one another, in any order: each kept apart, and it ends (until
   *  2026-11-21 this order never did) */
  export type Nested = Expect<
    Invoke<
      typeof keepApart,
      [
        rows: [
          Row<"MY_API_TOKEN", "MY-API-TOKEN">,
          Row<"MY_API_TOKEN_2", "MY-API-TOKEN-2">,
          Row<"API_TOKEN", "API-TOKEN">,
        ],
      ]
    >,
    "matches",
    [{ name: "MY-API-TOKEN-3" }, { name: "MY-API-TOKEN-2" }, { name: "API-TOKEN-1" }]
  >;
  /** one that holds a secret the domain has, which no number takes out: it ends, and keeps
   *  its name */
  export type HoldsAnOther = Expect<
    Invoke<
      typeof keepApart,
      [
        rows: [Row<"MY_API_TOKEN", "MY-API-TOKEN">, Row<"MY_API_TOKEN_2", "MY-API-TOKEN-2">],
        others: ["API-TOKEN"],
      ]
    >,
    "matches",
    [{ name: "MY-API-TOKEN" }, { name: "MY-API-TOKEN-2" }]
  >;
  /** a name at its longest is cut to make room for its number: never past 64, which the
   *  root would refuse */
  export type Longest = Expect<
    Invoke<
      typeof keepApart,
      [
        rows: [
          Row<
            "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX_TOKEN",
            "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX-TOKEN"
          >,
        ],
        others: ["XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX-TOKEN2"],
      ]
    >,
    "matches",
    [{ name: "XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX-TOKE-1" }]
  >;
}
