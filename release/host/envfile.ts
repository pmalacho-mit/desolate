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
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

/** One line of a .env: an entry, or anything else (a comment, a blank, what is not an
 *  entry), kept as it was. */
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
    }
  | { kind: "other"; raw: string };

const ENTRY = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.]*)(\s*)=(\s*)(.*)$/;

/** A .env, as dotenv reads it. A value: unquoted (to a ` #` comment, trimmed), or in single,
 *  double or back quotes (double quotes take \n, \", \\). A quote that does not close on its
 *  line goes on to the first line it closes, if that line ends there (a comment may follow):
 *  every line to it is the entry's, so a key left out leaves all of them out. A quote that
 *  never closes is read unquoted, the line's text as it is, as dotenv does. */
export const parseEnv = (text: string): EnvLine[] => {
  const raws = text.split(/\r?\n/);
  const lines: EnvLine[] = [];
  const close = (rest: string, quote: string) => {
    for (let i = 1; i < rest.length; i++)
      if (quote === '"' && rest[i] === "\\") i++;
      else if (rest[i] === quote) return i;
    return -1;
  };
  for (let at = 0; at < raws.length; at++) {
    let raw = raws[at]!;
    const match = ENTRY.exec(raw);
    if (!match || raw.trimStart().startsWith("#")) {
      lines.push({ kind: "other", raw });
      continue;
    }
    const [, , exported, key, before, after] = match;
    let rest = match[6]!;
    let quote = (/^["'`]/.exec(rest)?.[0] ?? "") as "" | '"' | "'" | "`";
    let end = quote ? close(rest, quote) : -1;
    if (quote && end < 0) {
      const all = [rest, ...raws.slice(at + 1)].join("\n");
      end = close(all, quote);
      const more = all.slice(0, end).split("\n").length - 1;
      if (end < 0 || !/^\s*(#.*)?$/.test(all.slice(end + 1).split("\n")[0]!)) quote = "";
      else [raw, rest, at] = [raws.slice(at, at + more + 1).join("\n"), all, at + more];
    }
    const spaced = before!.length > 0 || after!.length > 0;
    let value: string;
    if (quote) {
      const inner = rest.slice(1, end);
      value =
        quote === '"'
          ? inner.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "r" ? "\r" : c))
          : inner;
    } else value = rest.replace(/\s+#.*$/, "").trim();
    lines.push({
      kind: "entry",
      key: key!,
      value,
      exported: Boolean(exported),
      quote,
      spaced,
      raw,
    });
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
      },
      { kind: "other"; raw: "" },
    ]
  >;
  /** a quote closed on a later line that it ends: one entry, every line to it its own; a
   *  quote that never closes is read unquoted (the control: the next line its own entry) */
  export type Lines = Expect<
    Invoke<typeof parseEnv, [text: "K='one\ntwo' # c\nU=`x\nV=1"]>,
    "matches",
    [
      { key: "K"; value: "one\ntwo"; quote: "'"; raw: "K='one\ntwo' # c" },
      { key: "U"; value: "`x"; quote: ""; raw: "U=`x" },
      { key: "V"; value: "1"; raw: "V=1" },
    ]
  >;
}

/** What becomes of an entry. */
export type Decision =
  | { kind: "secret"; hosts: string[]; headers: string[] | null }
  | { kind: "value" }
  /** a value the program uses itself: stays a value, said so */
  | { kind: "local" }
  /** not in the workspace's .env at all */
  | { kind: "out" };

export type PlanRow = {
  key: string;
  /** "ask": nothing could tell, or its holder writes as the person; left out unless the
   *  person says. */
  kind: "secret" | "value" | "local" | "ask" | "out";
  /** The secret's name: what the workspace's .env holds in its place. */
  name?: string;
  hosts?: string[];
  /** null: anywhere in the request (the URL, the headers, the body). */
  headers?: string[] | null;
  /** How it was judged. */
  by: "remembered" | "value" | "token url" | "table" | "name" | "empty";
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
const SHAPES: [RegExp, Provider | "value", string][] = [
  [/^sk-ant-/, ANTHROPIC, "an Anthropic key (sk-ant-)"],
  [/^sk-or-/, OPENROUTER, "an OpenRouter key (sk-or-)"],
  [/^sk-(proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}$/, OPENAI, "an OpenAI key (sk-)"],
  [/^(sk|rk)_live_/, STRIPE_LIVE, "a Stripe live key"],
  [/^(sk|rk)_test_/, STRIPE, "a Stripe test key"],
  [/^sk_(dev|prod)_/, LIVEBLOCKS, "a Liveblocks secret key (sk_)"],
  [/^pk_(dev|prod|live|test)_/, "value", "a publishable key (pk_): meant for the browser"],
  [/^xox[abpe]-/, SLACK, "a Slack token (xox)"],
  [/^llx-/, LLAMA, "a LlamaCloud key (llx-)"],
  [/^(gh[pousr]_|github_pat_)/, GITHUB_API, "a GitHub token"],
  [/^hf_/, HUGGINGFACE, "a Hugging Face token (hf_)"],
  [
    /^r8_/,
    header(["api.replicate.com"], ["authorization"], "Replicate"),
    "a Replicate token (r8_)",
  ],
  [/^gsk_/, header(["api.groq.com"], ["authorization"], "Groq"), "a Groq key (gsk_)"],
  [/^xai-/, header(["api.x.ai"], ["authorization"], "xAI"), "an xAI key (xai-)"],
  [
    /^pplx-/,
    header(["api.perplexity.ai"], ["authorization"], "Perplexity"),
    "a Perplexity key (pplx-)",
  ],
  [/^SG\./, header(["api.sendgrid.com"], ["authorization"], "SendGrid"), "a SendGrid key (SG.)"],
  [
    /^re_[A-Za-z0-9]{8,}/,
    header(["api.resend.com"], ["authorization"], "Resend"),
    "a Resend key (re_)",
  ],
  [/^npm_/, NPM, "an npm token (npm_)"],
  [/^tvly-/, header(["api.tavily.com"], null, "Tavily"), "a Tavily key (tvly-)"],
  [
    /^fc-[0-9a-f]{20,}/,
    header(["api.firecrawl.dev"], ["authorization"], "Firecrawl"),
    "a Firecrawl key (fc-)",
  ],
  [
    /^pcsk_/,
    header(["api.pinecone.io", "*.pinecone.io"], ["api-key"], "Pinecone"),
    "a Pinecone key (pcsk_)",
  ],
  [/^(AKIA|ASIA)[0-9A-Z]{16}$/, "value", "an AWS access key ID: an ID, not the secret"],
];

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

/** What becomes of each entry of a .env (its last value, where a key is set twice), judged
 *  as the top of this file says. `remembered`: the person's earlier choices for this domain. */
export const planEnv = (lines: EnvLine[], remembered: Record<string, Decision> = {}): PlanRow[] => {
  const entries = new Map<string, Extract<EnvLine, { kind: "entry" }>>();
  for (const line of lines) if (line.kind === "entry") entries.set(line.key, line);
  const rows: PlanRow[] = [];
  for (const [key, entry] of entries) {
    const value = entry.value;
    const upper = key.toUpperCase();
    const row = ((): PlanRow => {
      const mine = remembered[key];
      if (mine)
        return mine.kind === "secret"
          ? secretRow(key, mine, "remembered", "as you chose before")
          : { key, kind: mine.kind, by: "remembered", why: "as you chose before", warnings: [] };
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
        return shape[1] === "value"
          ? { key, kind: "value", by: "value", why: shape[2], warnings: [] }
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
    })();
    // Warnings, from the value (never shown).
    if (row.kind === "secret") {
      if (/[\r\n]/.test(value)) {
        rows.push({
          key,
          kind: "local",
          by: row.by,
          why: "it is more than one line; a secret's value is one line",
          warnings: [],
        });
        continue;
      }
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
            value: "pk_dev_abc";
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
            value: "sk-ant-api03-abc";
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
            value: "sk_live_abc123";
            exported: false;
            quote: "";
            spaced: false;
            raw: "";
          },
          {
            kind: "entry";
            key: "STRIPE_TEST_KEY";
            value: "sk_test_abc123";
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
        why: "as you chose before";
        warnings: [
          "its value has a character a form body or a URL would need encoded (+ / = & % space # ?), and the proxy puts it in place as it is: if it is sent that way, give it in a header instead",
        ];
      },
    ]
  >;
}

/** The .env again, for the workspace: a secret's value replaced by its name, a value kept as
 *  it was, and any other key (one that could not be told, or left out) a comment naming it,
 *  never its value. Comments and blanks as they were. dotenv reads a key's last line only: an
 *  earlier one, never judged, is left out too. */
export const rewriteEnv = (lines: EnvLine[], rows: PlanRow[]): string => {
  const last = new Map<string, EnvLine>();
  for (const line of lines) if (line.kind === "entry") last.set(line.key, line);
  return lines
    .map((line) => {
      if (line.kind !== "entry") return line.raw;
      const row = rows.find((r) => r.key === line.key);
      if (last.get(line.key) !== line) return `# ${line.key} left out by desolate: set again below`;
      if (row?.kind === "value" || row?.kind === "local") return line.raw;
      if (row?.kind === "secret")
        return `${line.exported ? "export " : ""}${line.key}=${line.quote}${row.name}${line.quote}`;
      return `# ${line.key} left out by desolate: to have it here, import the .env again on your Mac and choose secret or value for it`;
    })
    .join("\n");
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
  /** the secret's value becomes its name and a value stays; a key that could not be told,
   *  one left out, and an earlier line of a key set again are comments with no value */
  export type Rewritten = Expect<
    Invoke<
      typeof rewriteEnv,
      [
        lines: [
          { kind: "other"; raw: "# keys" },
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
          Entry<"PORT", "PORT=3000">,
          { kind: "other"; raw: "" },
        ],
        rows: [
          Row<"OPENAI_API_KEY", "secret">,
          Row<"GITHUB_TOKEN", "ask">,
          Row<"PORT", "value">,
          Row<"MINE", "out">,
        ],
      ]
    >,
    "=",
    '# keys\nexport OPENAI_API_KEY="OPENAI-API-KEY"\n# GITHUB_TOKEN left out by desolate: to have it here, import the .env again on your Mac and choose secret or value for it\n# PORT left out by desolate: set again below\n# MINE left out by desolate: to have it here, import the .env again on your Mac and choose secret or value for it\nPORT=3000\n'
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
