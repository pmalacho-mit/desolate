// The dashboard and the approval page, on fixtures: for working on how they look, with no
// stack. Each page's own HTML, script and stylesheet, as shipped, read again on every
// request; its data from tests/v3/demo/fixtures/.
//
//   node tests/v3/demo/preview.ts [port]      (default 4790)
//   http://desolate.localhost:4790/                  the dashboard
//   http://desolate.localhost:4790/?review           with the first offer's review open
//   http://desolate.localhost:4790/?review&pick      and one of its commits picked
//   http://desolate.localhost:4790/?move=away       the first domain on a box (or another of MOVES)
//   http://desolate-approve.localhost:4790/          the approval page, a push waiting
//   http://desolate.localhost:4790/commands          the Commands page
//
// Nothing here is the product: it never runs anything, and every action answers "ok" without
// doing it. It listens on 127.0.0.1 only.
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import * as path from "node:path";
import { COMMANDS, jsonSchema, lineAsked } from "../../../release/shared/commands.ts";
import { search } from "../../../release/shared/command-search.ts";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const RELEASE = path.resolve(HERE, "../../../release");
const FIXTURES = path.join(HERE, "fixtures");
const PORT = Number(process.argv[2] ?? 4790);
const read = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};
const send = (res: ServerResponse, status: number, type: string, body: string | Buffer) => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};
const json = (res: ServerResponse, value: unknown) =>
  send(res, 200, TYPES[".json"]!, JSON.stringify(value));
const file = (res: ServerResponse, at: string) =>
  send(res, 200, TYPES[path.extname(at)]!, fs.readFileSync(at));

const page = (res: ServerResponse, url: URL, html: string) => {
  let text = fs.readFileSync(html, "utf8");
  // ?review: the dashboard opens its first offer's review, as a click on Review would.
  if (url.searchParams.has("review") || url.searchParams.has("pick"))
    text = text.replace("</body>", `<script src="/preview-review.js"></script></body>`);
  send(res, 200, TYPES[".html"]!, text);
};

/** A domain's moves, as the state service says them (root/stated.ts moveOf), by the name asked. */
const CARRY = ["~/.claude", "!~/.claude/.credentials.json", "!~/.claude/cache", "!~/.claude/ide"];
const HOME = { box: null, stage: null, at: null, carry: CARRY, doing: null, step: null };
const SENT = { ...HOME, box: "den", at: Date.now() / 1000 - 7300 };
const LINE_WENT = [
  "Sending it stopped",
  "desolate: the box den was not reached: ssh: connect to host 192.168.1.20 port 22: Operation timed out",
  "  fix: the same again, once it is",
];
const MOVES: Record<string, object> = {
  here: { ...HOME, carry: [...CARRY, "~/notes", "secret:STRIPE_KEY"] },
  sending: { ...HOME, doing: "being sent to den", step: "... 12 of 40 parts, 1.2 GiB" },
  terminal: { ...HOME, doing: "being moved" },
  away: { ...SENT, there: "running" },
  stopped: { ...SENT, there: "stopped" },
  off: { ...SENT, there: "off" },
  unreached: { ...SENT, there: "unreached" },
  going: { ...SENT, stage: "going" },
  back: { ...SENT, stage: "back" },
  failed: { ...HOME, failed: LINE_WENT },
};
/** The one the dashboard was last opened with: its first domain so, and a box to send to (or, with
 *  `&boxes`, two). None: no box, and nothing of it on the page. */
let move: object | null = null;
let boxes: string[] = [];
const state = () => {
  const now = read("state.json");
  const moves = (i: number) => (move ? (i === 0 ? move : HOME) : null);
  const domains = now.domains.map((d: object, i: number) => ({ ...d, move: moves(i) }));
  // (On a box, none of its workspaces runs here.)
  if (move && "at" in move && move.at)
    for (const w of domains[0].workspaces) {
      w.host = {
        ...w.host,
        status: "stopped",
        ports: [],
        there: "there" in move ? move.there : undefined,
      };
      if (w.host.there !== "running") delete w.host.editor;
    }
  return { ...now, boxes, domains };
};

const dashboard = (res: ServerResponse, url: URL) => {
  const ui = path.join(RELEASE, "root/ui");
  const shared = path.join(RELEASE, "shared/ui");
  const { review, diff } = read("review.json");
  switch (url.pathname) {
    case "/":
      move = MOVES[url.searchParams.get("move") ?? ""] ?? null;
      boxes = move ? (url.searchParams.has("boxes") ? ["attic", "den"] : ["den"]) : [];
      return page(res, url, path.join(ui, "dashboard.html"));
    case "/ui.css":
      return file(res, path.join(ui, "dashboard.css"));
    case "/ui.js":
      return file(res, path.join(ui, "dashboard.js"));
    case "/commands":
      return page(res, url, path.join(ui, "commands.html"));
    case "/commands.js":
    case "/commands.css":
      return file(res, path.join(ui, url.pathname.slice(1)));
    case "/commands.json":
      return json(
        res,
        COMMANDS.map((c) => jsonSchema(c.id)),
      );
    case "/commands/search":
      return json(res, search(url.searchParams.get("q") ?? ""));
    case "/highlight.js":
    case "/highlight-worker.js":
    case "/markdown.js":
    case "/page-key.js":
    case "/shown-text.js":
      return file(res, path.join(shared, url.pathname.slice(1)));
    case "/preview-review.js":
      return send(
        res,
        200,
        TYPES[".js"]!,
        `setTimeout(() => document.querySelector("[data-offer] button")?.click(), 400); if (/[?&]pick/.test(location.search)) setTimeout(() => document.querySelectorAll("[data-pick]")[1]?.click(), 1400);`,
      );
    case "/state":
      return json(res, state());
    case "/events":
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(`data: ${JSON.stringify(state())}\n\n`);
      return; // kept open, as the real one is
    case "/review":
      return json(res, review);
    // Commits picked in the review (?pickFrom&pickTo): here, its first file stands for them.
    case "/review/more": {
      const first = { items: review.changes.items.slice(0, 1), total: 1, from: 0 };
      const changes = url.searchParams.has("pickFrom") ? first : review.changes;
      return json(res, { commit: review.commit, commits: review.commits, changes });
    }
    case "/diff": {
      if (!url.searchParams.has("pickFrom")) return json(res, diff);
      const text = diff.text.split(/(?=^diff --git )/m)[0];
      const pick = { from: url.searchParams.get("pickFrom"), to: url.searchParams.get("pickTo") };
      return json(res, { ...diff, text, total: Buffer.byteLength(text), pick });
    }
    default:
      return json(res, { ok: true });
  }
};

const approvals = (res: ServerResponse, url: URL) => {
  const ui = path.join(RELEASE, "host/approve-ui");
  const { pending, issues, diff } = read("approve.json");
  switch (url.pathname) {
    case "/":
      return page(res, url, path.join(ui, "approve.html"));
    case "/approve.css":
      return file(res, path.join(ui, "approve.css"));
    case "/approve.js":
      return file(res, path.join(ui, "approve.js"));
    case "/highlight.js":
    case "/highlight-worker.js":
    case "/page-key.js":
    case "/shown-text.js":
      return file(res, path.join(RELEASE, "shared/ui", url.pathname.slice(1)));
    case "/secrets":
      return page(res, url, path.join(ui, "secrets.html"));
    case "/editor-defaults":
      return page(res, url, path.join(ui, "editor-defaults.html"));
    case "/secrets.js":
    case "/editor-defaults.js":
      return file(res, path.join(ui, url.pathname.slice(1)));
    case "/secrets/list":
      return json(res, {
        domains: ["shop", "billing", "docs"],
        secrets: [
          { name: "STRIPE_KEY", on: true, hosts: ["api.stripe.com"] },
          { name: "SENTRY_DSN", on: true, hosts: ["sentry.io"] },
          { name: "OLD_TOKEN", on: false, hosts: [] },
        ],
      });
    case "/editor-defaults/get":
      return json(res, {
        settings: { "workbench.colorTheme": "Default Dark+", "files.autoSave": "off" },
      });
    case "/pending":
      // A wait for news (?since=) is held open, as the real one is until something changes.
      if (url.searchParams.has("since")) return;
      return json(res, { pending, approved: [], tag: "preview" });
    case "/issues":
      return json(res, { issues });
    case "/diff": {
      const bytes = Buffer.byteLength(diff);
      return json(res, { diff: { text: diff, from: 0, next: null, total: bytes } });
    }
    default:
      return json(res, { ok: true });
  }
};

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://preview");
  const host = String(req.headers.host ?? "").replace(/:\d+$/, "");
  if (host === "desolate-approve.localhost") return approvals(res, url);
  // The command line a form makes, as the state service makes it (root/stated.ts).
  if (url.pathname === "/commands/line") {
    let text = "";
    req.on("data", (chunk: Buffer) => (text += chunk));
    req.on("end", () => {
      const [status, answer] = lineAsked(text);
      send(res, status, TYPES[".json"]!, JSON.stringify(answer));
    });
    return;
  }
  return dashboard(res, url);
}).listen(PORT, "127.0.0.1", () =>
  process.stderr.write(
    `preview: http://desolate.localhost:${PORT}/  and  http://desolate-approve.localhost:${PORT}/\n`,
  ),
);
