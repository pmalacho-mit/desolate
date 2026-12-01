// T2 (fake backend). Section 4.3: a workspace's only way out is its own proxy, which applies
// its DOMAIN's rules, refuses internal addresses, and audits by link. The hypervisor half of
// "nothing else leaves" is in t3; here the workspace is a container with no network at all,
// so what is tested is the proxy, the relay, and the attribution.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { bootstrap, forgeReachable, git, newStack } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

let stack: Stack;
let forge = "";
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
const inWs = (target: string, script: string, root = false) =>
  stack.inVm(vmOf(target), ["bash", "-c", script], { root });
const curl = (target: string, url: string, extra = "") =>
  inWs(target, `curl -sS -m 15 ${extra} --cacert /workspaces/upstream.crt '${url}' 2>&1`);
type Entry = {
  domain: string;
  workspace: string;
  host: string;
  port: number;
  verdict: string;
  reason?: string;
};
const log = (domain?: string) =>
  (
    JSON.parse(
      stack.quiet("net", "log", ...(domain ? [domain] : []), "--last", "100000", "--json").stdout,
    ) as { items: Entry[] }
  ).items;

describe("T2 section 4.3: egress through the workspace's own proxy", () => {
  before(() => {
    stack = newStack("egress");
    stack.seed("acme/app", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# app\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    forge = stack.env.DESOLATE_FORGE_SPEC!.replace(/^.*@/, "").replace(/:\d+$/, "");
    // Two connections out carried at once, so that the test of the link's bound can reach it
    // with a few connections. Nothing else here holds more than one.
    stack.env.DESOLATE_LINK_CONNECTIONS = "2";
    assert.equal(bootstrap(stack).code, 0);
    assert.equal(stack.quiet("clone", "acme/app", "--no-domain").code, 0);
    for (const domain of ["dev", "two"]) {
      assert.equal(stack.quiet("domain", "create", domain).code, 0);
      assert.equal(stack.quiet("domain", domain, "add", "--repo", "acme/app").code, 0);
      const up = stack.quiet("up", domain);
      assert.equal(
        up.code,
        0,
        up.stderr
          .split("\n")
          .filter((line) => !line.startsWith("    at "))
          .join("\n"),
      );
      fs.copyFileSync(
        path.join(stack.work, "forge-state", "upstream.crt"),
        path.join(stack.home, "domains", domain, "repos", "upstream.crt"),
      );
    }
    // Names for the stand-in internet host, as the ROOT resolves them (the proxy resolves,
    // never the workspace); and one name that points at the root's own loopback.
    const hosts = stack.inRoot(
      [
        "bash",
        "-c",
        `printf '%s api.example.test other.example.test\\n127.0.0.1 loop.example.test\\n' ${forge} >> /etc/hosts`,
      ],
      { root: true },
    );
    assert.equal(hosts.code, 0, hosts.stderr);
  });
  after(() => stack.destroy());

  it("a name that resolves to an internal address is refused, with the reason", () => {
    stack.step("internal addresses");
    const refused = curl("dev/w1", "http://api.example.test/hello");
    assert.match(
      refused.stdout,
      /desolate: api\.example\.test resolves to an internal address \([\d.]+\), which a workspace is not carried to/,
    );
    const loop = curl("dev/w1", "http://loop.example.test/");
    assert.match(loop.stdout, /resolves to an internal address \(127\.0\.0\.1\)/);
    assert.deepEqual(JSON.parse(stack.forge("upstream")), [], "nothing reached the upstream");
  });

  it("with that one address allowed for the domain, plain programs reach the host: HTTP, and TLS end to end", () => {
    stack.step("reaching a host through the proxy");
    forgeReachable(stack, "dev");
    forgeReachable(stack, "two");
    const plain = curl("dev/w1", "http://api.example.test/hello");
    assert.equal(plain.stdout.trim(), "upstream http host=api.example.test path=/hello");
    const tls = curl("dev/w1", "https://api.example.test/secure");
    assert.equal(
      tls.stdout.trim(),
      "upstream https host=api.example.test path=/secure",
      "TLS runs end to end: the client verified the upstream's own certificate",
    );
    assert.equal(
      inWs("dev/w1", "env | grep -ci _proxy; true").stdout.trim(),
      "0",
      "no proxy setting was needed: the redirect and the relay did it",
    );
    // Still refused, allowed address or not: the root's own loopback, and anything unnamed.
    assert.match(
      curl("dev/w1", "http://loop.example.test/").stdout,
      /internal address \(127\.0\.0\.1\)/,
    );
    assert.match(
      curl("dev/w1", "http://198.18.0.1/").stdout,
      /a destination is a hostname: an address alone is not carried/,
    );
    // The forge's own address is a private one: kept in the VM (the next test), so it reaches
    // nothing, allowed or not. The proxy carries by name only.
    assert.notEqual(curl("dev/w1", `http://${forge}/`).code, 0, "a private address, unnamed");
    assert.notEqual(
      curl("dev/w1", `https://${forge}/`, "-k").code,
      0,
      "TLS to an address, with no server name",
    );
    assert.notEqual(
      curl("dev/w1", "http://api.example.test:8080/").code,
      0,
      "a port other than 80 and 443",
    );
  });

  it("past what a link carries at once, a connection out is refused at once, and said; after one ends, the next is carried", () => {
    stack.step("the link's bound");
    // Two connections straight to the link, each held open: both are carried (the proxy
    // answers 200). A third, a program's request through the relay, is refused at once with
    // the reason, as busy (503: a program may try again), not forbidden. When the first ends,
    // the next is carried while the second is still held.
    const held = inWs(
      "dev/w1",
      `for i in 1 2; do
  (printf 'CONNECT api.example.test:80 HTTP/1.1\\r\\nHost: api.example.test:80\\r\\n\\r\\n'; sleep $([ $i -eq 1 ] && echo 3 || echo 9)) | socat - UNIX-CONNECT:/desolate/link/proxy.sock >/tmp/held$i 2>&1 &
  sleep 0.5
done
sleep 1
echo "carried: $(head -c 12 /tmp/held1) / $(head -c 12 /tmp/held2)"
echo "third: $(curl -sS -m 5 -o /tmp/third -w '%{http_code} %{time_total}' http://api.example.test/third 2>&1) $(cat /tmp/third)"
sleep 3
echo "after one: $(curl -sS -m 5 http://api.example.test/after-one 2>&1)"
wait
echo "after: $(curl -sS -m 5 http://api.example.test/after-the-bound 2>&1)"`,
    );
    const said = held.stdout + held.stderr;
    assert.match(said, /^carried: HTTP\/1\.1 200 \/ HTTP\/1\.1 200$/m, said);
    const third =
      /^third: 503 ([\d.]+) desolate: this workspace has 2 connections out carried at once, the most it may \(the setting link\.connections; on the Mac: DESOLATE_LINK_CONNECTIONS=<n> desolate bootstrap\)$/m.exec(
        said,
      );
    assert.ok(third, said);
    assert.ok(Number(third[1]) < 2, `refused at once, not held waiting (${third[1]} s)`);
    assert.match(
      said,
      /^after one: upstream http host=api\.example\.test path=\/after-one$/m,
      "the first ended and the second is still held: the next is carried",
    );
    assert.match(
      said,
      /^after: upstream http host=api\.example\.test path=\/after-the-bound$/m,
      "control: with nothing held, a request goes as before",
    );
    // Said where the person looks: `desolate ports`, and the daemon's log.
    const ports = JSON.parse(stack.quiet("ports", "--json").stdout) as {
      workspace: string;
      notes: string[];
    }[];
    assert.match(
      ports.find((w) => w.workspace === "dev/w1")?.notes.join("\n") ?? "",
      /^1 connection out was refused, the last at \S+: this workspace has 2 connections out carried at once, the most it may/m,
    );
    assert.deepEqual(
      ports.find((w) => w.workspace === "two/w1")?.notes,
      [],
      "control: the other workspace's link refused nothing",
    );
    assert.match(
      fs.readFileSync(path.join(stack.home, "logs", "daemon.log"), "utf8"),
      /\S+: refused a connection out \(1 so far\): this workspace has 2 connections out carried at once, the most it may \(the setting link\.connections/,
    );
  });

  it("port 80 to an address of the VM's own (a container's, a published port) stays in the VM", () => {
    stack.step("addresses of the VM's own");
    // A server on port 80 here, as a container is to docker-proxy, and as a compose service is
    // to another. A private address is the VM's own (docker's networks are made from those
    // ranges): reached directly. The placeholder every name resolves to is not: still the
    // relay's, which refuses an address alone. That is the control: it shows the redirect is
    // there, so the first answer is the rule's doing. (Found 2026-11-18: a published port's
    // docker-proxy was sent to the relay and refused.)
    const served = inWs(
      "dev/w1",
      `ip addr add 10.77.0.1/32 dev lo 2>/dev/null; ip addr add 198.18.7.7/32 dev lo 2>/dev/null
cat >/tmp/served.py <<'PY'
import http.server as h
class H(h.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"served in the VM")
    def log_message(self, *a): pass
h.HTTPServer(("0.0.0.0", 80), H).serve_forever()
PY
python3 /tmp/served.py & pid=$!
for i in $(seq 50); do curl -s -m 1 -o /dev/null http://127.0.0.1/ && break; sleep 0.1; done
echo "private: $(curl -s -m 5 http://10.77.0.1/)"
echo "placeholder: $(curl -s -m 5 http://198.18.7.7/)"
kill $pid; ip addr del 10.77.0.1/32 dev lo 2>/dev/null; ip addr del 198.18.7.7/32 dev lo 2>/dev/null; true`,
      true,
    );
    assert.match(served.stdout, /^private: served in the VM$/m, served.stdout + served.stderr);
    assert.match(
      served.stdout,
      /^placeholder: desolate: a destination is a hostname: an address alone is not carried$/m,
      "control: port 80 to an address that is not the VM's still goes to the relay",
    );
  });

  it("a domain's rules are its own: enforce an allowlist in one, and the other is untouched", () => {
    stack.step("per-domain network rules");
    assert.equal(stack.desolate("domain", "dev", "net", "allow", "api.example.test").code, 0);
    const enforced = stack.desolate("domain", "dev", "net", "enforce");
    assert.match(enforced.stdout, /dev: only these hosts are reachable: api\.example\.test/);
    assert.match(
      curl("dev/w1", "http://other.example.test/").stdout,
      /other\.example\.test is not on the domain dev's allowlist/,
    );
    assert.equal(
      curl("dev/w1", "http://api.example.test/still").stdout.trim(),
      "upstream http host=api.example.test path=/still",
      "control: the listed host still answers",
    );
    assert.equal(
      curl("two/w1", "http://other.example.test/from-two").stdout.trim(),
      "upstream http host=other.example.test path=/from-two",
      "the other domain is not enforced",
    );
    const bad = stack.desolate("domain", "dev", "net", "allow", "not a host");
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /fix: for example: api\.example\.com or \*\.example\.com/);
  });

  it("every request is audited by the link it arrived on", () => {
    stack.step("the audit");
    const dev = log("dev");
    assert.ok(dev.length >= 6 && dev.every((e) => e.domain === "dev" && e.workspace === "w1"));
    assert.ok(
      dev.some((e) => e.verdict === "allowed" && e.host === "api.example.test" && e.port === 443),
    );
    assert.ok(
      dev.some(
        (e) =>
          e.verdict === "refused" &&
          e.host === "other.example.test" &&
          /allowlist/.test(e.reason ?? ""),
      ),
    );
    assert.ok(dev.some((e) => e.verdict === "refused" && e.host === "loop.example.test"));
    const two = log("two");
    assert.ok(two.length >= 1 && two.every((e) => e.domain === "two"));
    assert.match(
      stack.desolate("net", "log", "two").stdout,
      /domain=two workspace=w1 {2}allowed {2}other\.example\.test:80/,
    );
    // A workspace cannot name itself: what it says about who it is appears nowhere.
    // (The connection is held open while the proxy answers: a client that closes its side first is hung up on.)
    const forged = inWs(
      "two/w1",
      `(printf 'CONNECT other.example.test:80 HTTP/1.1\\r\\nX-Desolate-Domain: dev\\r\\nHost: x\\r\\n\\r\\n'; sleep 1; printf 'GET /forged HTTP/1.0\\r\\nHost: other.example.test\\r\\n\\r\\n'; sleep 2) | socat - UNIX-CONNECT:/desolate/link/proxy.sock`,
    );
    assert.match(forged.stdout, /path=\/forged/);
    assert.ok(
      log()
        .filter((e) => e.host === "other.example.test" && e.verdict === "allowed")
        .every((e) => e.domain === "two"),
      "the request is attributed to the link's domain, whatever it claimed",
    );
  });

  it("the relay inside the workspace is not the boundary: without it, the proxy still decides", () => {
    stack.step("root in the workspace, without the relay");
    const control = curl("dev/w1", "http://api.example.test/before");
    assert.match(
      control.stdout,
      /path=\/before/,
      "control: the workspace reaches its allowed host before anything is removed",
    );
    const torn = inWs(
      "dev/w1",
      "kill $(cat /run/desolate/egress.pid); nft flush ruleset; pkill dnsmasq; sleep 0.5; curl -s -m 5 -o /dev/null http://api.example.test/; echo curl=$?; ip -o link | wc -l",
      true,
    );
    assert.match(torn.stdout, /curl=[1-9]/, "with the relay gone there is no way out at all");
    const connect = (target: string) =>
      inWs(
        "dev/w1",
        `(printf 'CONNECT ${target} HTTP/1.1\\r\\n\\r\\n'; sleep 2) | socat - UNIX-CONNECT:/desolate/link/proxy.sock | head -3`,
        true,
      ).stdout;
    assert.match(
      connect("api.example.test:80"),
      /^HTTP\/1\.1 200 /,
      "control: the link itself still works for what the domain allows",
    );
    assert.match(
      connect("other.example.test:80"),
      /^HTTP\/1\.1 403 [\s\S]*not on the domain dev's allowlist/,
    );
    assert.match(connect("loop.example.test:80"), /^HTTP\/1\.1 403 /);
    assert.match(connect("127.0.0.1:21000"), /^HTTP\/1\.1 403 [\s\S]*a destination is a hostname/);
    assert.match(connect("api.example.test:22"), /^HTTP\/1\.1 403 [\s\S]*only ports 80 and 443/);
    // Starting the workspace again puts the conveniences back.
    assert.equal(stack.quiet("stop", "dev/w1").code, 0);
    assert.equal(stack.quiet("start", "dev/w1").code, 0);
    assert.match(curl("dev/w1", "https://api.example.test/after").stdout, /path=\/after/);
  });

  it("what reached the upstream is only what was allowed", () => {
    const seen = JSON.parse(stack.forge("upstream")) as { host: string; path: string }[];
    assert.ok(seen.length >= 5);
    assert.ok(seen.every((r) => /^(api|other)\.example\.test$/.test(r.host)));
    assert.ok(
      !seen.some(
        (r) => r.host === "other.example.test" && r.path !== "/from-two" && r.path !== "/forged",
      ),
      "the enforced domain never reached the host off its list",
    );
  });

  it("recommend: what a domain reached that is not on its list, as a command to read and run", () => {
    stack.step("what to allow");
    const report = JSON.parse(
      stack.quiet("domain", "dev", "net", "recommend", "--json").stdout,
    ) as {
      mode: string;
      listed: string[];
      reached: { items: { host: string; count: number }[]; total: number };
      refused: { items: { host: string }[]; total: number };
    };
    const r = { ...report, reached: report.reached.items, refused: report.refused.items };
    assert.equal(r.reached.length, report.reached.total, "every host, counted");
    const shown = stack.desolate("domain", "dev", "net", "recommend");
    assert.equal(shown.code, 0, shown.stderr);
    for (const host of [...r.reached, ...r.refused].map((entry) => entry.host)) {
      assert.ok(!r.listed.includes(host), `${host} is listed already, so it is not recommended`);
      assert.match(shown.stdout, new RegExp(`net allow .*${host.replace(/\./g, "\\.")}`));
    }
    assert.ok(r.reached.length + r.refused.length > 0, "control: there is something to recommend");
    assert.match(shown.stdout, /Read the list before you allow it/);
  });

  it("recommend lists every host: its allow command, then enforce, keeps every one reachable", () => {
    stack.step("what to allow, past a page");
    // The domain two reaches 120 hosts its list does not name: more than a page.
    const names = Array.from({ length: 120 }, (_, i) => `h${i + 1}.example.test`);
    const added = stack.inRoot(
      ["bash", "-c", `printf '%s ${names.join(" ")}\\n' ${forge} >> /etc/hosts`],
      { root: true },
    );
    assert.equal(added.code, 0, added.stderr);
    const reached = inWs(
      "two/w1",
      `for h in ${names.join(" ")}; do curl -s -m 10 -o /dev/null -w '%{http_code}\\n' http://$h/; done | sort | uniq -c`,
    );
    assert.match(reached.stdout, /^\s*120 200$/m, reached.stdout);
    // A page: a hundred, the rest counted, and said before the command that it is not all.
    const paged = stack.quiet("domain", "two", "net", "recommend");
    assert.equal(paged.code, 0, paged.stderr);
    assert.match(paged.stdout, /\n {2}and 2\d more hosts\n/);
    assert.match(
      paged.stdout,
      /only the 100 above, of 12\d: every one, desolate domain two net recommend --all/,
    );
    // The control: the command on that page leaves the rest out (the old report's way to cut
    // a host off without a word).
    const pagedAllow = /desolate domain two net allow (.*)/.exec(paged.stdout)![1]!.split(" ");
    assert.equal(pagedAllow.length, 100);
    const leftOut = names.filter((name) => !pagedAllow.includes(name));
    assert.ok(leftOut.length >= 20, `the page leaves out ${leftOut.length} of them`);
    // --all: every host, in a command that allows every one.
    const all = stack.quiet("domain", "two", "net", "recommend", "--all");
    const allow = /desolate domain two net allow (.*)/.exec(all.stdout)![1]!.split(" ");
    for (const name of names) assert.ok(allow.includes(name), `${name} is in the command`);
    assert.doesNotMatch(all.stdout, /only the \d+ above/);
    assert.equal(stack.quiet("domain", "two", "net", "allow", ...allow).code, 0);
    assert.equal(stack.quiet("domain", "two", "net", "enforce").code, 0);
    const after = inWs(
      "two/w1",
      `for h in ${names.join(" ")}; do curl -s -m 10 -o /dev/null -w '%{http_code}\\n' http://$h/; done | sort | uniq -c`,
    );
    assert.match(after.stdout, /^\s*120 200$/m, "all 120 are still reachable once enforced");
    assert.equal(
      curl("two/w1", `http://${leftOut[0]}/past-the-page`).stdout.trim(),
      `upstream http host=${leftOut[0]} path=/past-the-page`,
      "a host past the first page is reachable too",
    );
    assert.match(
      curl("two/w1", "http://loop.example.test/").stdout +
        curl("two/w1", "http://api.example.test/x").stdout,
      /not on the domain two's allowlist/,
      "control: enforced, a host it did not allow is refused",
    );
    assert.equal(stack.quiet("domain", "two", "net", "open").code, 0);
  });

  it("a service on the Mac is reached by its name once the owner allows it for the domain, and nothing else is", async () => {
    stack.step("a service on the Mac");
    // The runner is the Mac. A service on its 127.0.0.1 that says what it was asked, and a
    // listener one port up that records any connection at all: in a process of their own,
    // since this one blocks while a command runs in a workspace. Fixed ports, so that the
    // commands in the transcript are the same each run.
    const [PORT, NEXT, FORWARDED, EVERYWHERE] = [41434, 41435, 41436, 41437];
    const seen = path.join(stack.work, "local-service.log");
    fs.writeFileSync(seen, "");
    const service = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("fs"), log = (l) => fs.appendFileSync(process.argv[2], l + "\\n");
         const s = require("http").createServer((q, r) => { log("http " + q.method + " " + q.url + " host=" + q.headers.host); r.end("service saw " + q.url + " host=" + q.headers.host + "\\n"); });
         s.keepAliveTimeout = 60000;
         s.on("connect", (q, c) => { log("CONNECT " + q.url); c.destroy(); });
         s.listen(Number(process.argv[1]), "127.0.0.1");
         require("net").createServer((c) => { log("next port dialed"); c.destroy(); }).listen(Number(process.argv[1]) + 1, "127.0.0.1");
         require("http").createServer((q, r) => r.end("on every address\\n")).listen(Number(process.argv[1]) + 3, "0.0.0.0");`,
        String(PORT),
        seen,
      ],
      { stdio: "ignore" },
    );
    try {
      for (let i = 0; i < 50; i++) {
        const up = await new Promise<boolean>((resolve) =>
          net
            .connect(PORT, "127.0.0.1")
            .once("connect", function (this: net.Socket) {
              this.destroy();
              resolve(true);
            })
            .once("error", () => resolve(false)),
        );
        if (up) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const said = () => fs.readFileSync(seen, "utf8");
      assert.match(
        curl("dev/w1", "http://model.mac.internal/before").stdout,
        /^desolate: model\.mac\.internal is not a service on the Mac that the domain dev may reach \(on the Mac: desolate domain dev net local model <port>\)$/m,
        "control: refused before the rule, with the command that allows it",
      );
      const allowed = stack.desolate("domain", "dev", "net", "local", "model", String(PORT));
      assert.equal(allowed.code, 0, allowed.stderr);
      assert.equal(
        curl("dev/w1", "http://model.mac.internal/hello").stdout.trim(),
        "service saw /hello host=model.mac.internal",
        "a plain program in the workspace reaches the Mac's service by its name",
      );
      assert.equal(
        said(),
        "http GET /hello host=model.mac.internal\n",
        "and the service saw only the request, no CONNECT",
      );
      assert.match(
        curl("two/w1", "http://model.mac.internal/from-two").stdout,
        /^desolate: model\.mac\.internal is not a service on the Mac that the domain two may reach/m,
        "control: another domain's workspace is refused while dev has the rule",
      );
      // Straight to the link, as root in the workspace: a name it may reach, then whatever it
      // likes after; another name; the service's own port number; the next port's. Only the
      // service's port is ever dialed: what follows a carried head is the service's data.
      const raw = (head: string) =>
        inWs(
          "dev/w1",
          `(printf '${head}'; sleep 2) | socat - UNIX-CONNECT:/desolate/link/proxy.sock | head -3`,
          true,
        ).stdout;
      assert.match(
        raw(
          "CONNECT model.mac.internal:80 HTTP/1.1\\r\\nHost: model.mac.internal\\r\\n\\r\\nGET /raw HTTP/1.1\\r\\nHost: x\\r\\n\\r\\nCONNECT other.mac.internal:80 HTTP/1.1\\r\\n\\r\\ngarbage",
        ),
        /^HTTP\/1\.1 200 Connection established/,
      );
      for (const head of [
        `CONNECT model.mac.internal:${NEXT} HTTP/1.1\\r\\n\\r\\n`,
        `CONNECT model.mac.internal:443 HTTP/1.1\\r\\n\\r\\n`,
        "CONNECT other.mac.internal:80 HTTP/1.1\\r\\n\\r\\n",
        "CONNECT MODEL.Mac.Internal.:80:80 HTTP/1.1\\r\\n\\r\\n",
      ])
        assert.match(raw(head), /^HTTP\/1\.1 (403|200) /, head);
      assert.match(
        said(),
        /^http GET \/raw host=x$/m,
        "control: the raw client reached the service",
      );
      assert.doesNotMatch(said(), /next port dialed/, "nothing but the rule's port was dialed");
      // The root never saw any of it: its net log has no name under mac.internal.
      assert.ok(
        log("dev").some((e) => e.host === "api.example.test"),
        "control: the root's log of dev has its other requests",
      );
      assert.deepEqual(
        log().filter((e) => /mac\.internal/.test(e.host)),
        [],
        "no name under mac.internal reached the root's proxy",
      );
      // A service listening on every address is refused, saying to listen on 127.0.0.1: another
      // program could take 127.0.0.1 at that port from it.
      assert.equal(
        stack.quiet("domain", "dev", "net", "local", "wide", String(EVERYWHERE)).code,
        0,
      );
      assert.match(
        curl("dev/w1", "http://wide.mac.internal/").stdout,
        /^desolate: a program of yours listens on every address at port 41437, where wide\.mac\.internal goes, and only one listening on 127\.0\.0\.1 itself is reached/m,
      );
      assert.equal(stack.quiet("domain", "dev", "net", "local", "wide", "off").code, 0);
      // One port given to two domains: said, with what it means.
      assert.equal(stack.desolate("domain", "two", "net", "local", "llm", String(PORT)).code, 0);
      assert.equal(stack.quiet("domain", "two", "net", "local", "llm", "off").code, 0);
      // A port another domain's workspace has, forwarded by desolate, is desolate's own.
      inWs(
        "two/w1",
        `setsid nohup node -e 'require("http").createServer((q, r) => r.end("served by two\\n")).listen(${FORWARDED}, "0.0.0.0")' >/dev/null 2>&1 </dev/null & sleep 0.3`,
      );
      for (let i = 0; i < 100; i++) {
        const ports = JSON.parse(stack.quiet("ports", "--json").stdout) as {
          workspace: string;
          forwarded: { port: number }[];
        }[];
        if (
          ports.some(
            (w) => w.workspace === "two/w1" && w.forwarded.some((f) => f.port === FORWARDED),
          )
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const theirs = stack.desolate("domain", "dev", "net", "local", "fwd", String(FORWARDED));
      assert.equal(theirs.code, 1);
      assert.match(theirs.stderr, /port 41436 is desolate's own on this Mac/);
      inWs("two/w1", `pkill -f 'listen\\(${FORWARDED}' ; true`);
      // Taken away: a connection open to it ends, and the next is refused. The control: one
      // open under another name for the same service goes on.
      assert.equal(stack.desolate("domain", "dev", "net", "local", "other", String(PORT)).code, 0);
      assert.equal(stack.desolate("domain", "dev", "net", "show").code, 0);
      const hold = (name: string) =>
        inWs(
          "dev/w1",
          `setsid nohup bash -c "(printf 'GET /first-${name} HTTP/1.1\\r\\nHost: ${name}.mac.internal\\r\\n\\r\\n'; sleep 5; printf 'GET /later-${name} HTTP/1.1\\r\\nHost: ${name}.mac.internal\\r\\n\\r\\n'; sleep 3) | socat - TCP:${name}.mac.internal:80" >/tmp/held-${name} 2>&1 </dev/null & sleep 0.2`,
        );
      hold("model");
      hold("other");
      await new Promise((resolve) => setTimeout(resolve, 2000));
      assert.match(said(), /^http GET \/first-model /m, "control: the held connection was carried");
      assert.equal(stack.desolate("domain", "dev", "net", "local", "model", "off").code, 0);
      await new Promise((resolve) => setTimeout(resolve, 7000));
      assert.doesNotMatch(said(), /later-model/, "the connection open to it was ended");
      assert.match(
        said(),
        /^http GET \/later-other /m,
        "control: another name's connection goes on",
      );
      assert.match(
        curl("dev/w1", "http://model.mac.internal/after-off").stdout,
        /is not a service on the Mac that the domain dev may reach/,
      );
      // A rules file where the root VM can write (the domains' share) gives nothing.
      const planted = stack.inRoot(
        [
          "bash",
          "-c",
          `printf '{"dev":{"evil":${NEXT}},"evil":${NEXT}}' > /desolate/domains/dev/local-services.json`,
        ],
        { root: true },
      );
      assert.equal(planted.code, 0, planted.stderr);
      assert.ok(
        fs.existsSync(path.join(stack.home, "domains", "dev", "local-services.json")),
        "control: what the root wrote there is on the Mac",
      );
      assert.match(
        curl("dev/w1", "http://evil.mac.internal/").stdout,
        /evil\.mac\.internal is not a service on the Mac that the domain dev may reach/,
      );
      assert.doesNotMatch(said(), /next port dialed/, "the planted port was never dialed");
      // Whatever holds the port must be a program of this Mac user's: with the service gone,
      // the name is refused, saying so.
      service.kill();
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.match(
        curl("dev/w1", "http://other.mac.internal/gone").stdout,
        /^desolate: nothing of yours listens on the Mac's 127\.0\.0\.1:41434, where other\.mac\.internal goes/m,
      );
      assert.equal(stack.quiet("domain", "dev", "net", "local", "other", "off").code, 0);
    } finally {
      service.kill();
    }
  });

  it("down stops every VM and the daemon and removes nothing; bootstrap and start bring it back", () => {
    stack.step("down, and back");
    const down = stack.desolate("down");
    assert.equal(down.code, 0, down.stderr);
    assert.match(down.stdout, /down: nothing of this stack is running; nothing was removed/);
    const running = stack.quiet("list", "--json");
    assert.notEqual(running.code, 0, "the root is not there to ask");
    assert.equal(bootstrap(stack).code, 0);
    const listed = JSON.parse(stack.quiet("list", "--json").stdout) as {
      domain: string;
      workspaces: { workspace: string; status: string }[];
    }[];
    assert.deepEqual(
      listed.map((d) => [d.domain, d.workspaces.map((w) => w.status).join()]),
      [
        ["dev", "stopped"],
        ["two", "stopped"],
      ],
      "every workspace is still there, stopped",
    );
    assert.equal(stack.quiet("start", "dev/w1").code, 0);
    // (The test's own name for the stand-in host: a restarted container gets a fresh /etc/hosts.)
    stack.inRoot(["bash", "-c", `printf '%s api.example.test\\n' ${forge} >> /etc/hosts`], {
      root: true,
    });
    assert.equal(
      curl("dev/w1", "http://api.example.test/after-down").stdout.trim(),
      "upstream http host=api.example.test path=/after-down",
      "its rules, its allowed address and its checkouts came back with it",
    );
  });

  it("the transcript reads as reviewed", () => {
    stack.checkTranscript("t2-05-egress");
  });
});
