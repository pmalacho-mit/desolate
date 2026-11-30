// T2 (fake backend). P1: every workspace has its editor, inside its VM, reached from a
// browser by a hostname of its own (sections 4.5 and 13.4, phase 2: "the editor works";
// "its editor's cookie is not readable from its dev server's page").
//
// The editor here is the real one: the pinned VSCodium server baked into the base image.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { bootstrap, git, newStack } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";
import { findChrome, loadPage, openBrowser } from "../lib/browser.ts";

let stack: Stack;
type Editor = { host: string; port: number; token: string; url: string };
const editors: Record<string, Editor> = {};
const vms = new Map<string, string>();
const vmOf = (target: string) => {
  if (!vms.has(target)) {
    const list = JSON.parse(stack.quiet("list", "--json").stdout) as {
      domain: string;
      workspaces: { workspace: string; vm: string }[];
    }[];
    for (const d of list) for (const w of d.workspaces) vms.set(`${d.domain}/${w.workspace}`, w.vm);
  }
  return vms.get(target)!;
};
const editorOf = (target: string): Editor => {
  const result = stack.quiet("editor", target, "--json");
  assert.equal(result.code, 0, result.stderr);
  const url = new URL((JSON.parse(result.stdout) as { url: string }).url);
  return {
    host: url.hostname,
    port: Number(url.port),
    token: url.searchParams.get("tkn") ?? "",
    url: url.href,
  };
};
/** One raw HTTP request to the host's loopback: the first line and headers are the caller's. */
const raw = (port: number, lines: string[], ms = 15_000): Promise<string> =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    socket.setTimeout(ms, () => socket.destroy());
    socket.on("connect", () => socket.write(lines.join("\r\n") + "\r\n\r\n"));
    socket.on("data", (chunk) => {
      data += chunk;
      // An upgraded connection stays open: its status line is the answer.
      if (/^HTTP\/1\.1 101 /.test(data) && data.includes("\r\n\r\n")) socket.destroy();
    });
    socket.on("close", () => resolve(data));
    socket.on("error", () => resolve(data || "ERROR"));
  });
const get = (
  e: Editor,
  pathAndQuery: string,
  headers: string[] = [],
  host = e.host,
  port = e.port,
) =>
  raw(port, [
    `GET ${pathAndQuery} HTTP/1.1`,
    `Host: ${host}:${port}`,
    ...headers,
    "Connection: close",
  ]);
const status = (response: string) => Number(/^HTTP\/1\.1 (\d+)/.exec(response)?.[1] ?? 0);
const accepts = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
const upgrade = (e: Editor, headers: string[] = [], host = e.host) =>
  raw(e.port, [
    `GET /?reconnectionToken=${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}&reconnection=false&skipWebSocketFrames=false HTTP/1.1`,
    `Host: ${host}:${e.port}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ...headers,
  ]);

describe("T2 P1: a workspace's editor, inside its VM, by its own hostname", () => {
  before(() => {
    stack = newStack("editor");
    stack.seed("acme/app", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# app\n");
      fs.writeFileSync(
        path.join(dir, "page.html"),
        "<script>document.title = 'cookies:[' + document.cookie + ']'</script>\n",
      );
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    const booted = bootstrap(stack);
    assert.equal(booted.code, 0, `${booted.stdout}\n${booted.stderr}`.slice(-1500));
    for (const args of [
      ["clone", "acme/app", "--no-domain"],
      ["domain", "create", "web"],
      ["domain", "web", "add", "--repo", "acme/app"],
    ]) {
      const done = stack.quiet(...args);
      assert.equal(done.code, 0, `${args.join(" ")}: ${done.stdout}\n${done.stderr}`.slice(-1500));
    }
  });
  after(() => {
    stack.destroy();
  });

  it("up starts the editor and prints its address: its own hostname, a token, the checkout as the folder", () => {
    stack.step("two workspaces, each with its editor");
    const up = stack.desolate("up", "web", "--name", "one");
    assert.equal(up.code, 0, up.stderr);
    assert.match(
      up.stdout,
      /^ {2}editor {7}http:\/\/web-one-editor-[0-9a-f]+\.localhost:\d+\/\?tkn=[0-9a-f]{48}&folder=%2Fworkspaces%2Facme%2Fapp$/m,
    );
    assert.equal(
      stack.quiet("up", "web", "--name", "two", "--checkout", "acme/app=worktree:other").code,
      0,
    );
    editors.one = editorOf("web/one");
    editors.two = editorOf("web/two");
    assert.equal(editors.one.port, editors.two.port, "one host port carries every editor");
    assert.notEqual(editors.one.host, editors.two.host);
    assert.notEqual(editors.one.token, editors.two.token);
    // The editor is in the workspace's VM, running as its user, on loopback only.
    const inside = stack.inVm(vmOf("web/one"), [
      "bash",
      "-c",
      "ss -ltnpH | grep -E ':(31580|31581) ' | awk '{print $4}' | sort; ps -o user= -C node | sort -u",
    ]);
    assert.deepEqual(inside.stdout.trim().split("\n").slice(0, 2), [
      "127.0.0.1:31580",
      "127.0.0.1:31581",
    ]);
  });

  it("the editor works: the real VSCodium workbench, its token, and its WebSocket", async () => {
    const e = editors.one!;
    const page = await get(e, `/?tkn=${e.token}`);
    // The server answers the token with a redirect that sets its cookie.
    assert.equal(status(page), 302, page.slice(0, 300));
    assert.match(page, /set-cookie: vscode-tkn=[0-9a-f]{48}/i);
    const workbench = await get(e, "/", [`Cookie: vscode-tkn=${e.token}`]);
    assert.equal(status(workbench), 200, workbench.slice(0, 300));
    assert.match(
      workbench,
      /workbench\.js|vs\/code\/browser\/workbench/,
      "the page is the VSCodium web workbench",
    );
    assert.match(
      workbench,
      /enableWorkspaceTrust&quot;:false/,
      "inside the boundary the editor does not ask about trust",
    );
    // CONTROL for everything below: the same requests without the right token are refused
    // BY THE EDITOR, so an answer above is the editor's, and the token is what opened it.
    assert.equal(status(await get(e, "/", ["Cookie: vscode-tkn=" + "0".repeat(48)])), 403);
    assert.equal(status(await get(e, "/")), 403);
    assert.equal(
      status(await upgrade(e)),
      101,
      "the editor's WebSocket upgrades through the forwarder and the gate",
    );
  });

  it("each editor answers to its own hostname and no other", async () => {
    stack.step("names that are not the editor's");
    const e = editors.one!;
    const dev = e.host.replace("-editor-", "-");
    // The dev-server name of the same workspace, on the editors' port.
    const viaDev = await get(e, "/", [`Cookie: vscode-tkn=${e.token}`], dev);
    assert.equal(status(viaDev), 421, viaDev.slice(0, 200));
    assert.equal(status(await get(e, "/", [`Cookie: vscode-tkn=${e.token}`], "127.0.0.1")), 421);
    assert.equal(status(await get(e, "/", [`Cookie: vscode-tkn=${e.token}`], "localhost")), 421);
    // Another workspace's editor name reaches THAT workspace's editor: this token is not its.
    assert.equal(
      status(await get(e, "/", [`Cookie: vscode-tkn=${e.token}`], editors.two!.host)),
      403,
    );
    assert.equal(
      status(await get(editors.two!, "/", [`Cookie: vscode-tkn=${editors.two!.token}`])),
      200,
      "control: with its own token it answers",
    );
    // The editor's in-VM ports are not forwarded as dev-server ports, under any name.
    const forwarded = JSON.parse(stack.quiet("ports", "--json").stdout) as {
      forwarded: { port: number }[];
    }[];
    assert.deepEqual(
      forwarded
        .flatMap((w) => w.forwarded.map((f) => f.port))
        .filter((port) => port === 31580 || port === 31581 || port === e.port),
      [],
    );
    // Nothing on the host leads to the editor's server around its gate. Inside a desolate
    // workspace (developing desolate there), 31580 on the host is the outer workspace's own
    // editor: what is asked then is that whatever answers there is not this stack's editor,
    // which would open with this editor's token.
    if (process.env.DESOLATE_WORKSPACE !== "1")
      assert.equal(
        await accepts(31580),
        false,
        "nothing on the host leads to the editor's server around its gate",
      );
    else if (await accepts(31580))
      assert.notEqual(
        status(await get(e, "/", [`Cookie: vscode-tkn=${e.token}`], "127.0.0.1", 31580)),
        200,
        "what answers on the host's 31580 is the outer workspace's editor, not this one",
      );
    // A request that changes its name after the first one on a connection is the gate's to refuse.
    const second = await raw(e.port, [
      `GET / HTTP/1.1`,
      `Host: ${e.host}:${e.port}`,
      `Cookie: vscode-tkn=${"0".repeat(48)}`,
      "",
      `GET / HTTP/1.1`,
      `Host: ${dev}:${e.port}`,
      `Cookie: vscode-tkn=${e.token}`,
      "Connection: close",
    ]);
    assert.match(
      second,
      /HTTP\/1\.1 421 [\s\S]*desolate editor-gate: refused this is the editor of/,
      second.slice(-300),
    );
  });

  it("the editor's own origin never serves a dev server: no port is forwarded under the editor's name", async () => {
    stack.step("the editor's port forwarding");
    const e = editors.one!;
    const cookie = `Cookie: vscode-tkn=${e.token}`;
    const dev = e.host.replace("-editor-", "-");
    stack.inVm(vmOf("web/one"), [
      "bash",
      "-c",
      "mkdir -p /tmp/devm && echo DEV-SERVER-MARKER > /tmp/devm/index.html && cd /tmp/devm && (setsid nohup python3 -m http.server 3457 --bind 127.0.0.1 >/tmp/devm.log 2>&1 </dev/null &); sleep 1",
    ]);
    // CONTROL: the server is there, at the workspace's own name.
    let own = "";
    for (let i = 0; i < 60 && !/DEV-SERVER-MARKER/.test(own); i++) {
      if (await accepts(3457))
        own = await raw(3457, ["GET / HTTP/1.1", `Host: ${dev}:3457`, "Connection: close"]);
      if (!/DEV-SERVER-MARKER/.test(own)) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.match(own, /DEV-SERVER-MARKER/, "control: the dev server answers at its own name");
    // Under the editor's name, with the editor's cookie, at every path a web editor forwards
    // ports at (code-server's /proxy and /absproxy; VS Code's own forwarding): nothing of it.
    // An app served there would share the editor's origin, and so its cookie.
    for (const at of [
      "/proxy/3457/",
      "/absproxy/3457/",
      "/proxy/3457/index.html",
      "/ports/3457/",
      "/forward/3457/",
    ]) {
      const answer = await get(e, at, [cookie]);
      assert.doesNotMatch(
        answer,
        /DEV-SERVER-MARKER/,
        `${at} must not serve the dev server at the editor's origin (${answer.slice(0, 120)})`,
      );
    }
    stack.inVm(vmOf("web/one"), ["bash", "-c", "pkill -f 'http.server 3457'; true"]);
  });

  it("a page somewhere else cannot drive the editor: cross-site requests and foreign origins are refused", async () => {
    stack.step("requests another page started");
    const e = editors.one!;
    const cookie = `Cookie: vscode-tkn=${e.token}`;
    for (const site of ["cross-site", "same-site"]) {
      const response = await get(e, "/", [cookie, `Sec-Fetch-Site: ${site}`]);
      assert.equal(status(response), 403, site);
      assert.match(response, /desolate editor-gate: refused a request another site started/);
    }
    assert.equal(
      status(await get(e, "/", [cookie, "Sec-Fetch-Site: same-origin"])),
      200,
      "control: the editor's own page may",
    );
    assert.equal(
      status(await get(e, "/", [cookie, "Sec-Fetch-Site: none"])),
      200,
      "control: so may a typed address",
    );
    const dev = e.host.replace("-editor-", "-");
    assert.equal(
      status(await get(e, "/", [cookie, `Origin: http://${dev}:3000`])),
      403,
      "the workspace's own dev server is another origin",
    );
    assert.equal(
      status(await upgrade(e, [`Origin: http://${dev}:3000`])),
      403,
      "WebSocket upgrades included",
    );
    assert.equal(status(await upgrade(e, ["Sec-Fetch-Site: cross-site"])), 403);
    assert.equal(
      status(await upgrade(e, [`Origin: http://${e.host}:${e.port}`])),
      101,
      "control: the editor's own origin upgrades",
    );
    // A file from a checkout, opened as a page at the editor's origin, is sandboxed: it
    // cannot read the editor's cookie.
    const resource = `/vscode-remote-resource?path=${encodeURIComponent("/workspaces/acme/app/page.html")}`;
    const asPage = await get(e, resource, [cookie, "Sec-Fetch-Dest: document"]);
    assert.match(asPage, /content-security-policy: sandbox/i, asPage.slice(0, 400));
    const asFetch = await get(e, resource, [cookie, "Sec-Fetch-Dest: empty"]);
    assert.doesNotMatch(
      asFetch,
      /content-security-policy: sandbox/i,
      "control: the workbench's own fetches are untouched",
    );
  });

  it("in a real browser the workbench loads, and the dev server's page cannot see the editor's cookie", async () => {
    stack.step("a browser opens the editor");
    const chrome = findChrome();
    assert.ok(
      chrome,
      "this check needs Chrome or Chromium: install one, or set DESOLATE_CHROME to its path",
    );
    const e = editors.one!;
    const profile = fs.mkdtempSync(path.join(stack.work, "chrome-"));
    // One browser for all of it, as a person's: the cookie the editor gives it is still there
    // when it next opens the dev server's page, and the editor's bare address.
    const person = await openBrowser(chrome, profile);
    after(() => person.close());
    const dump = (url: string, until?: RegExp, ms = 5000) => person.load(url, { until, ms });
    // The first load of a just-started server can end before the workbench has run, so this
    // asks until it has, a bounded number of times.
    const started = /renderer-ExtensionHost-[0-9a-f-]+\) was successful/;
    let page = await dump(e.url, started, 60_000);
    for (let i = 0; i < 8 && !started.test(page.stderr); i++)
      page = await dump(e.url, started, 60_000);
    // The workbench's own console, in Chrome's log: it started, and both of its WebSockets
    // (the management connection and the extension host's) connected, through the host's
    // forwarder and the gate, to the editor's server in the VM.
    const consoleOf = (text: string) =>
      text
        .split("\n")
        .filter((line) => line.includes("INFO:CONSOLE"))
        .join("\n");
    assert.match(
      consoleOf(page.stderr),
      /Creating a socket \(renderer-Management-[0-9a-f-]+\) was successful/,
      consoleOf(page.stderr).slice(0, 1500) || page.stderr.slice(-600),
    );
    assert.match(
      consoleOf(page.stderr),
      /Creating a socket \(renderer-ExtensionHost-[0-9a-f-]+\) was successful/,
    );
    // The same browser profile now holds the editor's cookie. A page served by the
    // workspace's dev server, on the dev hostname, asks for its cookies.
    // On a port nothing on this machine holds: one that is held is not forwarded, and its
    // address reaches that program instead (on the owner's Mac another user holds 3000).
    const free = async (port: number): Promise<number> => {
      for (const host of ["127.0.0.1", "::1"]) {
        const ok = await new Promise<boolean>((resolve) => {
          const probe = net
            .createServer()
            .once("error", (error: NodeJS.ErrnoException) =>
              resolve(error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT"),
            );
          probe.listen(port, host, () => probe.close(() => resolve(true)));
        });
        if (!ok) return free(port + 1);
      }
      return port;
    };
    const devPort = await free(3917);
    stack.inVm(vmOf("web/one"), [
      "bash",
      "-c",
      `cd /workspaces/acme/app && (setsid nohup python3 -m http.server ${devPort} --bind 127.0.0.1 >/tmp/http.log 2>&1 </dev/null &) ; sleep 1`,
    ]);
    const dev = e.host.replace("-editor-", "-");
    let seen = "";
    // The forwarder publishes the port a moment after the server starts listening.
    for (let i = 0; i < 40 && !/<title>cookies:/.test(seen); i++) {
      seen = (await dump(`http://${dev}:${devPort}/page.html`, /<title>cookies:/)).stdout;
      if (!/<title>cookies:/.test(seen)) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.match(
      seen,
      /<title>cookies:\[\]<\/title>/,
      `the dev server's page ran its script and saw no cookie: ${seen.slice(0, 300)}`,
    );
    // CONTROL: that profile does hold the editor's cookie, and sends it to the editor's own
    // name: the bare address, with no token in it, is answered with the workbench. A fresh
    // profile gets the editor's refusal.
    assert.match(
      (await dump(`http://${e.host}:${e.port}/`, /vscode-workbench-web-configuration/)).stdout,
      /vscode-workbench-web-configuration/,
    );
    const fresh = fs.mkdtempSync(path.join(stack.work, "chrome-fresh-"));
    // Waits for the page's own text: Chrome's log says "403 (Forbidden)" before the page
    // has its body, and a wait that took that saw an empty page.
    const stranger = await loadPage(chrome, fresh, `http://${e.host}:${e.port}/`, {
      until: /<pre[^>]*>Forbidden|vscode-workbench-web-configuration/,
    });
    assert.match(stranger.stdout, /Forbidden/);
    assert.doesNotMatch(stranger.stdout, /vscode-workbench-web-configuration/);
  });

  it("the dashboard's Open editor, a link from another site, opens the editor in a real browser", async () => {
    stack.step("open the editor from another site");
    // What the dashboard's link does: a page on another site sends the browser to the
    // editor's address, token and folder in it. The editor's own answer to that is a
    // redirect, which the browser follows as cross-site again; the gate refused it, and the
    // editor never opened from the dashboard (dogfooding on the M1, 2026-11-17). A page at a
    // data: URL is another site to every other.
    const chrome = findChrome();
    assert.ok(chrome, "this check needs Chrome or Chromium");
    const e = editors.one!;
    const profile = fs.mkdtempSync(path.join(stack.work, "chrome-link-"));
    const elsewhere = `data:text/html,<script>location.href=${encodeURIComponent(JSON.stringify(e.url))}</script>`;
    const opened = /vscode-workbench-web-configuration|editor-gate: refused/;
    let page = await loadPage(chrome, profile, elsewhere, { until: opened, ms: 60_000 });
    // A just-started editor can answer late: ask again, a bounded number of times.
    for (let i = 0; i < 4 && !opened.test(page.stdout); i++)
      page = await loadPage(chrome, profile, elsewhere, { until: opened, ms: 60_000 });
    assert.doesNotMatch(page.stdout, /editor-gate: refused/, page.stdout.slice(0, 300));
    assert.match(page.stdout, /vscode-workbench-web-configuration/, page.stdout.slice(0, 300));
    // CONTROL: the same page with a wrong token gets the gate's refusal, so the check above
    // would have seen one.
    const wrong = e.url.replace(/tkn=[0-9a-f]+/, `tkn=${"0".repeat(48)}`);
    const refused = await loadPage(
      chrome,
      fs.mkdtempSync(path.join(stack.work, "chrome-link-wrong-")),
      `data:text/html,<script>location.href=${encodeURIComponent(JSON.stringify(wrong))}</script>`,
      { until: opened, ms: 30_000 },
    );
    assert.match(refused.stdout, /editor-gate: refused a request another site started/);
  });

  it("every editor's defaults are its lowest layer: set on the Mac, the open editor has them when reloaded", async () => {
    stack.step("editor defaults");
    const chrome = findChrome();
    assert.ok(chrome, "this check needs Chrome or Chromium");
    const e = editors.one!;
    const themed = /vscode-theme-defaults-themes-[a-z0-9_-]+-json/;
    const theme = async () => {
      let page = await loadPage(
        chrome,
        fs.mkdtempSync(path.join(stack.work, "chrome-theme-")),
        e.url,
        { until: themed, ms: 60_000 },
      );
      for (let i = 0; i < 3 && !themed.test(page.stdout); i++)
        page = await loadPage(
          chrome,
          fs.mkdtempSync(path.join(stack.work, "chrome-theme-")),
          e.url,
          { until: themed, ms: 60_000 },
        );
      return themed.exec(page.stdout)?.[0] ?? `no theme: ${page.stdout.slice(0, 200)}`;
    };
    // CONTROL: before, the editor's own default theme, a light one.
    assert.equal(await theme(), "vscode-theme-defaults-themes-2026-light-json");
    const shown = stack.desolate("editor", "defaults");
    assert.match(
      shown.stdout,
      /^ {2}files\.autoSave: "off"$/m,
      "desolate's own default: no autosave",
    );
    const set = stack.desolate("editor", "defaults", "set", "workbench.colorTheme", "Dark+");
    assert.equal(set.code, 0, set.stderr);
    assert.match(
      set.stdout,
      /editor defaults saved: 2 setting\(s\); (\d+) of \1 running editor\(s\) have them now/,
    );
    assert.equal(
      await theme(),
      "vscode-theme-defaults-themes-dark_plus-json",
      "the default reached a running editor",
    );
    assert.equal(stack.quiet("editor", "defaults", "reset").code, 0);
  });

  it("a bootstrap leaves a running editor as it is: its token, its server; a start of its VM makes the token new", async () => {
    stack.step("bootstrap, then stop and start");
    // Each run of editor.sh writes the editor's machine settings anew (editor-settings.ts, by a
    // rename): their file's inode says whether it ran.
    const ran = () =>
      stack.inVm(vmOf("web/one"), [
        "bash",
        "-c",
        "stat -c %i ~/.desolate-editor/data/Machine/settings.json; cat ~/.desolate-editor/server.pid",
      ]).stdout;
    const was = ran();
    assert.equal(bootstrap(stack).code, 0);
    assert.equal(editorOf("web/one").token, editors.one!.token, "the token, after a bootstrap");
    assert.equal(ran(), was, "editor.sh was not run, and its server is the same");
    assert.equal(
      status(await get(editors.one!, "/", [`Cookie: vscode-tkn=${editors.one!.token}`])),
      200,
    );
    assert.equal(stack.quiet("stop", "web/one").code, 0);
    const down = await get(editors.one!, "/", [`Cookie: vscode-tkn=${editors.one!.token}`]);
    assert.equal(status(down), 421, "a stopped workspace's editor name is no workspace's");
    assert.equal(stack.quiet("start", "web/one").code, 0);
    const again = editorOf("web/one");
    assert.notEqual(ran(), was, "control: a start runs editor.sh");
    assert.notEqual(again.token, editors.one!.token, "a start of the VM makes its token new");
    assert.equal(status(await get(again, "/", [`Cookie: vscode-tkn=${editors.one!.token}`])), 403);
    assert.equal(status(await get(again, "/", [`Cookie: vscode-tkn=${again.token}`])), 200);
    // Control: `start` of a workspace already running keeps it (its VM was not started).
    assert.equal(stack.quiet("start", "web/one").code, 0);
    assert.equal(editorOf("web/one").token, again.token);
  });

  it("the transcript reads as reviewed", () => {
    stack.checkTranscript("t2-06-editor");
  });
});
