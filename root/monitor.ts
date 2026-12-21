// The monitor page's root side (root/ui/monitor.html, at /monitor on the dashboard's address
// and sign-in). Nothing runs while no monitor page is open: the state says how many are
// (`monitors`, root/stated.ts), the host samples only while one is (host/monitor.ts), and every
// domain's proxy log is followed on its directory's events, and let go with the last page.
// A page's stream says `{round}`, the host's last round of the VMs, and `{log}`, lines of the
// log as shownEntry takes them (`reset` first: all that is kept). The page sends nothing.
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import { shownEntry } from "../shared/monitor.ts";
import { paced } from "../shared/run.ts";
import { auditDir, auditDomains, auditFiles, auditLines } from "./proxy/audit.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Given, Invoke, Repeat } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { emptyRoot, writeIn } from "../.harness/root-state.ts";

/** The lines of the log a page holds, newest last: the last few minutes of a busy domain. */
const KEPT = 500;
/** How much of each domain's newest file is read when a page opens: about 300 lines (a line is
 *  about 200 bytes), the newest. Not the whole log, which may be gigabytes. */
const TAIL_BYTES = 64 * 1024;

type Shown = ReturnType<typeof shownEntry>;
/** Each open page, and what ends it. */
const pages = new Map<ServerResponse, () => void>();
/** The most a page may leave unread, in bytes: a minute of rounds of a busy Mac (a round is at
 *  most 200 KiB, host/monitor.ts). A page past it (a tab the browser stopped reading) is ended,
 *  so it neither grows this process nor keeps the host sampling. */
const UNREAD_BYTES = 1024 * 1024;
let kept: Shown[] = [];
let round = "";
/** Where each domain's log was read to (auditLines' `from`). */
const positions = new Map<string, { name: string; at: number }>();
const followed = new Map<string, { look: ReturnType<typeof paced>; watcher: fs.FSWatcher }>();

/** How many monitor pages are open. */
export const monitorPages = () => pages.size;
/** The domains whose log is followed now. */
export const following = () => [...followed.keys()];

/** What a domain's log has said since it was last read here: at first, the end of its newest
 *  file. A line that names another domain than the log it is in is not believed (auditLog's
 *  rule); the last KEPT lines, each as the page may show it. */
export const readDomain = async (domain: string): Promise<Shown[]> => {
  const dir = auditDir(domain);
  let from = positions.get(domain);
  if (!from) {
    const name = auditFiles(dir).at(-1) ?? "";
    let size = 0;
    try {
      size = name ? fs.statSync(path.join(dir, name)).size : 0;
    } catch {
      /* gone meanwhile: from its start */
    }
    from = { name, at: Math.max(0, size - TAIL_BYTES) };
    positions.set(domain, from);
  }
  const read: Shown[] = [];
  for await (const entry of auditLines(dir, from)) {
    if (entry.domain === domain) read.push(shownEntry(entry));
    // A burst (an install's thousands of requests in a second) holds no more than a page shows.
    if (read.length >= 2 * KEPT) read.splice(0, KEPT);
  }
  return read.slice(-KEPT);
};

declare namespace readDomain {
  type Fresh = Invoke<typeof emptyRoot>;
  type A =
    '{"time":"1","domain":"acme","workspace":"w1","host":"a.example","port":443,"verdict":"allowed","route":"/x?token=t0k"}\n';
  type B = '{"time":"2","domain":"acme","host":"b.example","verdict":"refused"}\n';
  type Forged = '{"time":"2","domain":"beta","host":"forged.example","verdict":"allowed"}\n';
  type Written = '{"time":"3","domain":"acme","host":"c.exam';
  /** at first, what the log has: a line of another domain left out, and a line still being
   *  written left for the next read; each line only its fields (no route) */
  export type First = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [where: "proxies", name: "out/acme/audit-1.log", text: `${A}${Forged}${B}${Written}`]
      >,
    ],
    Expect<
      Invoke<typeof readDomain, [domain: "acme"]>,
      "=",
      [
        {
          time: "1";
          domain: "acme";
          workspace: "w1";
          host: "a.example";
          port: 443;
          verdict: "allowed";
          secrets: [];
        },
        {
          time: "2";
          domain: "acme";
          workspace: "";
          host: "b.example";
          port: null;
          verdict: "refused";
          secrets: [];
        },
      ]
    >
  >;
  type Forging = '{"time":"0","domain":"acme","host":"forged.example"}';
  /** at first, the newest 64 KiB from the first whole line in it: a line cut there is not
   *  read, though what it holds from the cut on reads as a line (it begins 64 KiB from the
   *  end); the control: the whole line after it is */
  export type Tail = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [
          where: "proxies",
          name: "out/acme/audit-1.log",
          text: `not json ${Forging}\n{"time":"1","domain":"acme","host":"a.example","pad":"${Repeat<"x", 65426>}"}\n`,
        ]
      >,
    ],
    Expect<Invoke<typeof readDomain, [domain: "acme"]>, "matches", [{ host: "a.example" }]>
  >;
  /** then only what came since: the line finished, and the next file of the series begun;
   *  what was read before is not read again (the control: it was, at first) */
  export type Since = Given<
    [
      Fresh,
      Invoke<
        typeof writeIn,
        [where: "proxies", name: "out/acme/audit-1.log", text: `${A}${Written}`]
      >,
      Invoke<typeof readDomain, [domain: "acme"]>,
      Invoke<
        typeof writeIn,
        [where: "proxies", name: "out/acme/audit-1.log", text: `${A}${Written}ple"}\n`]
      >,
      Invoke<typeof writeIn, [where: "proxies", name: "out/acme/audit-2.log", text: B]>,
    ],
    Expect<
      Invoke<typeof readDomain, [domain: "acme"]>,
      "matches",
      [{ host: "c.example" }, { host: "b.example" }]
    >
  >;
}

const send = (data: string) => {
  for (const [page, end] of pages)
    if (page.writableLength > UNREAD_BYTES) end();
    else page.write(`data: ${data}\n\n`);
};

/** Each domain's log followed, from where it was, on its directory's events: a burst of lines
 *  (an install's thousand requests) is read at most once a second. A domain whose log is made
 *  later is followed from the next round. */
const follow = () => {
  for (const domain of auditDomains()) {
    if (followed.has(domain)) continue;
    const look = paced(
      async () => {
        try {
          const read = await readDomain(domain);
          if (read.length === 0 || pages.size === 0) return;
          kept = [...kept, ...read].sort((a, b) => a.time.localeCompare(b.time)).slice(-KEPT);
          send(JSON.stringify({ log: read }));
        } catch (error) {
          console.error(`stated: the monitor could not read ${domain}'s log: ${String(error)}`);
        }
      },
      undefined,
      undefined,
      100,
    );
    let watcher: fs.FSWatcher;
    try {
      // One directory, never a tree, and a listener for its errors (stated.ts, watchDomains).
      watcher = fs.watch(auditDir(domain), () => look.poke());
    } catch {
      // Not watchable now (gone, or no watch left): tried again at the next round.
      look.close();
      continue;
    }
    watcher.on("error", () => {
      watcher.close();
      look.close();
      followed.delete(domain);
    });
    followed.set(domain, { look, watcher });
    look.poke();
  }
};

const stop = () => {
  for (const { look, watcher } of followed.values()) {
    look.close();
    watcher.close();
  }
  followed.clear();
  positions.clear();
  kept = [];
  round = "";
};

/** The host's round (host/monitor.ts), passed on to the pages; none is open: dropped. */
export const fromHost = (sample: Record<string, unknown>) => {
  if (pages.size === 0) return;
  follow();
  round = JSON.stringify(sample);
  send(`{"round":${round}}`);
};

/** A page's stream (GET /monitor/events, past the dashboard's sign-in): what is kept at once,
 *  then each round and each new line. The first page opened and the last closed change the
 *  state (`changed`), which starts and stops the host's rounds. */
export const monitorStream = (
  req: IncomingMessage,
  res: ServerResponse,
  headers: Record<string, string>,
  changed: () => void,
) => {
  res.writeHead(200, { "content-type": "text/event-stream", ...headers, connection: "keep-alive" });
  res.write(`data: ${JSON.stringify({ reset: true, log: kept })}\n\n`);
  if (round) res.write(`data: {"round":${round}}\n\n`);
  const beat = setInterval(() => res.write(": still here\n\n"), 15_000);
  const end = () => {
    clearInterval(beat);
    if (!pages.delete(res)) return;
    res.destroy();
    if (pages.size > 0) return;
    stop();
    changed();
  };
  pages.set(res, end);
  follow();
  if (pages.size === 1) changed();
  req.on("close", end);
};
