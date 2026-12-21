// desolate's monitor (root/monitor.ts): the running VMs, their processes, and the proxies' log,
// drawn from one stream. Everything a workspace wrote (a command, a host, a name) is set as
// text, never as markup. It only reads: it sends nothing but its stream's key.
"use strict";
/** The lines of the log kept, as the root keeps them (root/monitor.ts, KEPT). */
const LOG_KEPT = 500;
let round = null;
let log = [];
let sortBy = "cpu";
let sortDown = true;
const opened = new Set();
let filter = "";
let mode = "only";
let verdict = "";

/** An element with a class and children: text (always as text) or elements. */
const el = (tag, className, ...children) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) node.append(typeof child === "object" && child !== null ? child : String(child ?? ""));
  return node;
};
const size = (kib) => (kib >= 1048576 ? `${(kib / 1048576).toFixed(1)} GiB` : `${Math.round(kib / 1024)} MiB`);
const share = (cpu) => (typeof cpu === "number" ? `${cpu.toFixed(1)}%` : "—");
const of = (use) => (use ? `${size(use.usedKiB)} of ${size(use.totalKiB)}` : "—");
const nameOf = (v) => (v.domain ? `${v.domain}/${v.workspace}` : `${v.vm} (desolate's own)`);
const SORTS = {
  name: (v) => nameOf(v),
  cpu: (v) => (v.mac && typeof v.mac.cpu === "number" ? v.mac.cpu : -1),
  mac: (v) => (v.mac ? v.mac.rssKiB : -1),
  memory: (v) => (v.inside && v.inside.memory ? v.inside.memory.usedKiB : -1),
  disk: (v) => (v.inside && v.inside.disk ? v.inside.disk.usedKiB : -1),
  processes: (v) => (v.inside ? v.inside.processes.length + v.inside.more : -1),
};

/** One workspace's processes, busiest first, as its daemon listed them. */
const processesOf = (inside) => {
  const body = el("tbody", "");
  for (const p of inside.processes)
    body.append(el("tr", "", el("td", "num", p.pid), el("td", "", p.where === "container" ? "container" : "VM"), el("td", "num", share(p.cpu)), el("td", "num", size(p.rssKiB)), el("td", "command", p.command)));
  const table = el("table", "grid", el("thead", "", el("tr", "", el("th", "num", "PID"), el("th", "", "Where"), el("th", "num", "CPU"), el("th", "num", "Memory"), el("th", "", "Command"))), body);
  return inside.more > 0 ? [table, el("p", "sub", `and ${inside.more} more, less busy`)] : [table];
};

const drawVms = () => {
  const body = document.querySelector("#vms tbody");
  body.replaceChildren();
  for (const th of document.querySelectorAll("#vms th[data-sort]")) th.classList.toggle("sorted", th.dataset.sort === sortBy);
  if (!round) return;
  const key = SORTS[sortBy];
  const vms = [...round.vms].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    const order = typeof x === "string" ? x.localeCompare(y) : x - y;
    return sortDown ? -order : order;
  });
  for (const v of vms) {
    const row = el("tr", v.inside ? "opens" : "", el("td", "", nameOf(v)), el("td", "num", share(v.mac && v.mac.cpu)), el("td", "num", v.mac ? size(v.mac.rssKiB) : "—"), el("td", "num", of(v.inside && v.inside.memory)), el("td", "num", of(v.inside && v.inside.disk)), el("td", "num", v.inside ? v.inside.processes.length + v.inside.more : "—"));
    body.append(row);
    if (!v.inside) continue;
    row.addEventListener("click", () => {
      if (!opened.delete(v.vm)) opened.add(v.vm);
      drawVms();
    });
    if (!opened.has(v.vm)) continue;
    row.classList.add("open");
    const cell = el("td", "inner", ...processesOf(v.inside));
    cell.colSpan = 6;
    body.append(el("tr", "", cell));
  }
  const used = round.vms.reduce((sum, v) => ({ cpu: sum.cpu + ((v.mac && v.mac.cpu) || 0), kib: sum.kib + ((v.mac && v.mac.rssKiB) || 0) }), { cpu: 0, kib: 0 });
  const mac = round.mac;
  document.getElementById("mac").textContent = `This Mac: ${mac.cpus} CPUs, ${size(mac.memoryMiB * 1024)}, load ${mac.load[0]} · its VMs: ${used.cpu.toFixed(0)}% CPU, ${size(used.kib)}`;
  document.getElementById("said").textContent = `as of ${new Date(round.at).toLocaleTimeString()}, every ${round.everyMs / 1000} s while this tab is shown`;
};

/** Does the filter's text name this line's domain or workspace? (Never its host: a workspace
 *  chooses what it asks for, and a host named like another domain's workspace is not one.) */
const named = (e) => !filter || [e.domain, e.workspace, `${e.domain}/${e.workspace}`].some((text) => text.toLowerCase().includes(filter));
const pick = (text) => {
  const cell = el("span", "pick", text);
  cell.title = "Filter by this";
  cell.addEventListener("click", () => {
    filter = text.toLowerCase();
    document.getElementById("log-filter").value = text;
    drawLog();
  });
  return cell;
};
const VERDICTS = { allowed: "green", substituted: "blue", refused: "red", "leak-suspect": "orange" };
const drawLog = () => {
  const body = document.querySelector("#log tbody");
  body.replaceChildren();
  const shown = log.filter((e) => (!verdict || e.verdict === verdict) && (mode === "mark" || named(e)));
  for (const e of shown.slice().reverse())
    body.append(el("tr", mode === "mark" && filter && named(e) ? "marked" : "", el("td", "num", e.time), el("td", "", pick(`${e.domain}/${e.workspace}`)), el("td", "", el("span", `pill ${Object.hasOwn(VERDICTS, e.verdict) ? VERDICTS[e.verdict] : "gray"}`, e.verdict)), el("td", "", e.host, e.port === null ? "" : `:${e.port}`), el("td", "mono", e.secrets.join(", "))));
  document.getElementById("log-count").textContent = `${shown.length} of ${log.length}`;
};

/** What the stream says: the host's round, lines of the log (`reset`: all the root keeps, on a
 *  stream just opened). */
const arrived = (said) => {
  if (said.round) {
    round = said.round;
    drawVms();
  }
  if (said.log) {
    log = [...(said.reset ? [] : log), ...said.log].sort((a, b) => a.time.localeCompare(b.time)).slice(-LOG_KEPT);
    drawLog();
  }
};

// The stream is open only while the tab is shown: the root samples nothing while no monitor is
// open, and a tab left in the background is not looking.
let events = null;
const close = () => {
  if (events) events.close();
  events = null;
};
const listen = () => {
  if (events || document.hidden) return;
  events = new EventSource(`/monitor/events?${window.desolateKey.query}`);
  events.onmessage = (event) => arrived(JSON.parse(event.data));
  events.onerror = () => {
    close();
    document.getElementById("said").textContent = "not connected to the root: trying again";
    setTimeout(listen, 3000);
  };
};
document.addEventListener("visibilitychange", () => (document.hidden ? close() : listen()));
for (const th of document.querySelectorAll("#vms th[data-sort]"))
  th.addEventListener("click", () => {
    sortDown = th.dataset.sort === sortBy ? !sortDown : th.dataset.sort !== "name";
    sortBy = th.dataset.sort;
    drawVms();
  });
document.getElementById("log-filter").addEventListener("input", (event) => {
  filter = event.target.value.trim().toLowerCase();
  drawLog();
});
document.getElementById("log-mode").addEventListener("change", (event) => {
  mode = event.target.value;
  drawLog();
});
document.getElementById("log-verdict").addEventListener("change", (event) => {
  verdict = event.target.value;
  drawLog();
});
listen();
