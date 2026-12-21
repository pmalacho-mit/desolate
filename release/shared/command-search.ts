// Finding a command by what it is for: the dashboard's Commands page filters by it, and
// `desolate help <words>` prints what it finds. Lexical, and all here: nothing leaves the Mac
// and nothing is downloaded. Each query word is cut to its stem and matched against each
// command's words, its other names (aka), its summary and its description, weighted in that
// order and by how rare the word is among the commands. `search` is the one way in, so another
// way of ranking can take its place.
import { COMMANDS, type Command } from "./commands.ts";
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

const STOP = new Set(
  "a an and are as at be by can do does for from get how i in into is it its me my of on or so that the this to up use want what when where which why will with you your".split(
    " ",
  ),
);
/** Words a person uses for the same thing, said one way. */
const SAME: Record<string, string> = {
  delet: "remov",
  rm: "remov",
  eras: "remov",
  creat: "new",
  mak: "new",
  view: "show",
  see: "show",
  display: "show",
  bigger: "grow",
  larger: "grow",
  increas: "grow",
  enlarg: "grow",
  machin: "vm",
  ram: "memory",
  apikey: "key",
  token: "key",
  dotenv: "env",
};

/** A word's stem: enough of English's endings cut that a word and its forms meet (remove,
 *  removes, removed, removing). */
export const stem = (word: string): string => {
  let w = word.toLowerCase();
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  if (/([b-df-hj-np-tv-z])\1$/.test(w) && !/(ll|ss|ff|zz)$/.test(w)) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
};

declare namespace stem {
  /** a word's forms meet; a short word is left whole */
  export type Meets = Table<
    typeof stem,
    [
      [[word: "remove"], "remov"],
      [[word: "Removing"], "remov"],
      [[word: "removed"], "remov"],
      [[word: "copies"], "copy"],
      [[word: "secrets"], "secret"],
      [[word: "running"], "run"],
      [[word: "stopped"], "stop"],
      [[word: "access"], "access"],
      [[word: "use"], "use"],
    ]
  >;
}

/** The words of a text that say something, as stems. */
export const terms = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/\b(?:can't|cannot|can not|won't|don't|doesn't|isn't)\b/g, " not ")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map(stem)
    .map((w) => SAME[w] ?? w);

/** Each command's terms, each with the weight of every field it is in: its words 4, its other
 *  names 3, its summary 2, its description and the names of its arguments and flags 1. */
const INDEX = COMMANDS.map((c) => {
  const weights = new Map<string, number>();
  const named = c.parts.flatMap((p) =>
    "flag" in p ? [p.flag] : "arg" in p ? [p.name, p.kind] : [],
  );
  for (const [text, weight] of [
    [`${c.id} ${c.verbs.join(" ")}`, 4],
    [c.aka, 3],
    [c.summary, 2],
    [`${c.about} ${named.join(" ")}`, 1],
  ] as const)
    for (const term of new Set(terms(text))) weights.set(term, (weights.get(term) ?? 0) + weight);
  return { c, weights };
});
const RARITY = (() => {
  const counts = new Map<string, number>();
  for (const { weights } of INDEX)
    for (const term of weights.keys()) counts.set(term, (counts.get(term) ?? 0) + 1);
  return (term: string) => Math.log(1 + INDEX.length / (counts.get(term) ?? INDEX.length));
})();

/** The commands a query finds, best first, by id; every command, in the help's order, for an
 *  empty one. A query word that is a command's word in part (`secr`, as it is typed) counts
 *  half. */
export const search = (query: string, limit = Infinity): string[] => {
  const asked = [...new Set(terms(query))];
  if (!asked.length) return COMMANDS.slice(0, limit).map((c) => c.id);
  return INDEX.map(({ c, weights }, order) => {
    let score = 0;
    for (const term of asked) {
      const whole = weights.get(term);
      if (whole !== undefined) score += whole * RARITY(term);
      else if (term.length >= 3) {
        let part = 0;
        for (const [known, weight] of weights)
          if (known.startsWith(term)) part = Math.max(part, (weight * RARITY(known)) / 2);
        score += part;
      }
    }
    return { c, score, order };
  })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((r) => r.c.id);
};

declare namespace search {
  /** what it is for finds it, in a person's words, and a word as it is being typed; words
   *  nothing has find nothing, and no words, every command */
  export type Finds = [
    Expect<
      Invoke<typeof search, [query: "copy secrets to another domain", limit: 2]>,
      "=",
      ["domain secret copy", "domain secret copy --all"]
    >,
    Expect<Invoke<typeof search, [query: "noti"]>, "=", ["notify"]>,
    Expect<Invoke<typeof search, [query: "zebra quartz"]>, "=", []>,
    Expect<Invoke<typeof search, [query: "", limit: 2]>, "=", ["up", "list"]>,
  ];
}

/** Queries a person might type, each with the commands that answer it. The first 25 were
 *  written from the docs' how-tos and getting-started, and the commands' other names were
 *  written with them in view; the 10 after were written before the search was, and not tuned
 *  against: they say how it does on words it was not shaped by. */
export const QUERIES: Record<"tuned" | "unseen", [query: string, answers: string[]][]> = {
  tuned: [
    ["copy secrets to another domain", ["domain secret copy --all", "domain secret copy"]],
    ["force remove a domain and its clone", ["rm domain"]],
    ["add git lfs", ["clone"]],
    ["why can't I push", ["push", "offers", "keys --check"]],
    ["open the editor", ["editor"]],
    ["make the workspace bigger", ["resize"]],
    ["let the workspace reach npm", ["domain net allow"]],
    ["start a new workspace", ["up"]],
    ["see what a push would send", ["review"]],
    ["add an API key", ["domain secret set"]],
    ["import my .env file", ["domain secret import"]],
    ["run a command in the workspace", ["exec"]],
    ["keep a dev server running", ["agent start"]],
    ["what URL is my dev server on", ["ports"]],
    ["stop every VM", ["down"]],
    ["check that everything works", ["doctor"]],
    ["update desolate to the new version", ["bootstrap"]],
    ["get a notification when a push is waiting", ["notify"]],
    ["open the dashboard", ["ui"]],
    ["add another repository to a domain", ["domain add"]],
    ["what did the workspace try to reach", ["net log"]],
    ["change the editor theme", ["editor defaults set"]],
    ["give new workspaces more memory", ["domain size"]],
    ["see the agent's output", ["agent log"]],
    ["delete everything desolate made", ["destroy"]],
  ],
  unseen: [
    ["turn off a secret for a while", ["domain secret off"]],
    ["list my workspaces", ["list"]],
    ["approve the waiting push", ["approve", "approve --web"]],
    ["block all hosts except the allowed ones", ["domain net enforce"]],
    ["deploy key on github", ["keys", "keys --check", "keys --renew"]],
    ["pull the latest from github into the mirror", ["fetch"]],
    ["shell in a workspace", ["exec"]],
    ["remove a repository from a domain", ["domain remove"]],
    ["what branches are there", ["branches"]],
    ["limit how many workspaces an agent can start", ["domain spawn"]],
  ],
};

/** The share of a set of queries whose answer is among the first `top` commands found. */
export const hitRate = (set: keyof typeof QUERIES, top: number): number => {
  const queries = QUERIES[set];
  const hits = queries.filter(([query, answers]) =>
    search(query, top).some((id) => answers.includes(id)),
  );
  return hits.length / queries.length;
};

declare namespace hitRate {
  /** floors at what it found when written (tuned: 25 of 25 first, all in the first 3; unseen:
   *  7 of 10 first, all in the first 3): a change that finds fewer fails */
  export type Floors = [
    Expect<Invoke<typeof hitRate, [set: "tuned", top: 1]>, ">=", 1>,
    Expect<Invoke<typeof hitRate, [set: "tuned", top: 3]>, ">=", 1>,
    Expect<Invoke<typeof hitRate, [set: "unseen", top: 1]>, ">=", 0.7>,
    Expect<Invoke<typeof hitRate, [set: "unseen", top: 3]>, ">=", 1>,
  ];
}
