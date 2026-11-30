// T1. What the root's ordinary user can make a domain's proxies' user run or read.
//
// Its one sudo rule, as root/start.sh writes it, names root's copy of proxy/as-proxy.ts by its
// path alone: sudo then admits any words, but only after that file, and the kernel starts the
// file by its first line. So a word of the caller's is never node's option or the program node
// runs. sudo matches a rule's words as ONE string, so a wildcard after the path would admit a
// single word holding the path, a space and `../` back to a script of the caller's, which node
// runs: the rule has no words, and no wildcard. Here: the rule as start.sh prints it, run in
// bash; the launcher run as the kernel runs it (its first line's node option, its path, then
// the words) with words that try to be a script or an option, beside the old shape, which
// does run one. And the files a proxies' user reads by name in the root's
// user's directory (the handoff token, in TypeScript and in the add-on), and the audit logs
// the root's user reads in the proxies' directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
  confdir,
  launch,
  LAUNCHER,
  LINK_TOKEN,
  MITMDUMP,
  NODE,
  PROXY_CODE,
  proxyUserOf,
  readLinkToken,
  readPlainJson,
} from "../../../release/root/proxy/as-proxy.ts";
import { storeFile } from "../../../release/root/proxy/secret-store.ts";
import { ROOT } from "../../../release/root/layout.ts";
import { auditLines } from "../../../release/root/proxy/audit.ts";

const ROOT_CODE = path.resolve(import.meta.dirname, "../../../release/root");
const START = path.join(ROOT_CODE, "start.sh");
const SOURCE = path.join(ROOT_CODE, "proxy", "as-proxy.ts");
const ADDON = path.join(ROOT_CODE, "proxy", "secrets_addon.py");
const VISUDO = ["/usr/sbin/visudo", "/usr/bin/visudo"].find((file) => fs.existsSync(file));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "desolate-launcher-"));
after(() => fs.rmSync(work, { recursive: true, force: true }));
const at = (name: string) => path.join(work, name);

/** What start.sh writes to /etc/sudoers.d/99-desolate for the user `lima`, line by line. */
const written = (): string[] => {
  const line = fs
    .readFileSync(START, "utf8")
    .split("\n")
    .find((each) => each.startsWith("printf '# desolate (root/start.sh)"));
  assert.ok(line, "start.sh writes the rule with one printf");
  const printed = spawnSync(
    "bash",
    ["--norc", "--noprofile", "-c", `USER_NAME=lima; ${line.split(" >/etc/sudoers.d/")[0]}`],
    { encoding: "utf8" },
  );
  assert.equal(printed.status, 0, printed.stderr);
  return printed.stdout.split("\n").filter(Boolean);
};

/** Whether a sudoers file parses, by visudo itself. */
const parses = (text: string) => {
  fs.writeFileSync(at("rule"), text);
  return spawnSync(VISUDO!, ["-c", "-f", at("rule")], { stdio: "ignore" }).status;
};

describe("T1 the root's user runs only as-proxy.ts as a domain's proxies' user", () => {
  it("the rule names the launcher's path alone, no word or wildcard, after a refusal of everything; no environment kept", () => {
    const [, defaults, never, proxies, ...more] = written();
    assert.equal(defaults, "Defaults:lima env_reset, !setenv");
    assert.equal(never, "lima ALL=(ALL) !ALL");
    const command = proxies!.split("NOPASSWD: ")[1];
    assert.equal(proxies, `lima ALL=(%desolate-proxies) NOPASSWD: ${command}`);
    assert.equal(command, LAUNCHER);
    assert.doesNotMatch(command!, /[*?[\s]/, "no wildcard, and no word after the path");
    assert.deepEqual(more, [], "nothing after it: in sudoers the last match wins");
    // As the root's user calls it (as-proxy.ts asProxy), and as start.sh copies it.
    assert.equal(LAUNCHER, "/opt/desolate/proxy-code/root/proxy/as-proxy.ts");
  });

  it("the launcher starts by its first line: node, one fixed option; and it may be run", () => {
    const first = fs.readFileSync(SOURCE, "utf8").split("\n")[0];
    assert.equal(first, `#!${NODE} --disable-warning=ExperimentalWarning`);
    assert.equal(NODE, "/usr/local/bin/node");
    const mode = spawnSync("git", ["ls-files", "-s", SOURCE], { encoding: "utf8" }).stdout;
    assert.match(mode, /^100755 /, "executable in git, so root's copy is (start.sh chmods it too)");
  });

  it(
    "visudo takes it (start.sh installs nothing it refuses); control: a broken rule is refused",
    { skip: VISUDO ? false : "no visudo on this machine" },
    () => {
      assert.equal(parses(written().join("\n") + "\n"), 0);
      assert.notEqual(parses("lima ALL=(%desolate-proxies NOPASSWD: ALL\n"), 0, "control");
    },
  );

  describe("no word is a script node runs, or node's option", () => {
    const marker = at("ran");
    const planted = at("planted.cjs");
    fs.writeFileSync(planted, `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    // The reviewer's word: the launcher's path, a space, and `..` back to the planted script.
    const back = `${SOURCE} x/${path.relative(`${SOURCE} x`, planted)}`;
    const option = fs.readFileSync(SOURCE, "utf8").split("\n")[0]!.split(" ")[1]!;
    /** The launcher as the kernel starts it from its first line, with these words after it. */
    const launched = (words: string[]) =>
      spawnSync(process.execPath, [option, SOURCE, ...words], {
        encoding: "utf8",
        timeout: 30_000,
      });

    it("control: as the old rule let the words land, node runs the planted script", () => {
      fs.rmSync(marker, { force: true });
      spawnSync(process.execPath, [back], { encoding: "utf8", timeout: 30_000 });
      assert.equal(fs.existsSync(marker), true, "the old shape ran it");
    });
    for (const words of [
      [back],
      [back, "check", "acme"],
      ["--require", planted, "check", "acme"],
      ["--import", planted],
      ["--", planted],
      [planted],
      [""],
      ["check", "acme", planted],
    ])
      it(`${JSON.stringify(words.map((w) => w.replace(work, "<tmp>")))}: words for launch, refused there`, () => {
        fs.rmSync(marker, { force: true });
        const ran = launched(words);
        assert.equal(ran.status, 2, ran.stderr);
        assert.match(ran.stderr, /^as-proxy\.ts: /);
        assert.equal(fs.existsSync(marker), false, "the planted script never ran");
      });
  });
});

describe("T1 launch builds the whole command: no caller word among node's or mitmproxy's options", () => {
  const user = proxyUserOf("acme");
  it("a workspace's proxy: node, its one option, root's proxy.ts, then the socket, domain, workspace", () => {
    assert.deepEqual(launch(["proxy", "acme", "dsl-t-1", "w1", "128"], user), {
      file: NODE,
      args: [
        NODE,
        "--disable-warning=ExperimentalWarning",
        `${PROXY_CODE}/root/proxy/proxy.ts`,
        `${ROOT.proxies}/out/acme/dsl-t-1.sock`,
        "acme",
        "w1",
      ],
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", DESOLATE_PROXY_AUDIT_MIB: "128" },
    });
  });
  it("the secrets proxy: mitmdump, every option fixed, the port the one word in them", () => {
    assert.deepEqual(launch(["secrets", "acme", "22001", "128", "256"], user), {
      file: MITMDUMP,
      args: [
        MITMDUMP,
        "--mode=regular",
        "--listen-host=127.0.0.1",
        "--listen-port=22001",
        `--set=confdir=${confdir("acme")}`,
        "--set=ssl_verify_upstream_trusted_ca=/etc/ssl/certs/ca-certificates.crt",
        "--set=flow_detail=0",
        "--set=termlog_verbosity=warn",
        `--scripts=${PROXY_CODE}/root/proxy/secrets_addon.py`,
      ],
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: confdir("acme"),
        DESOLATE_SECRETS: storeFile("acme"),
        DESOLATE_POLICY: `${ROOT.proxies}/domains/acme/policy.json`,
        DESOLATE_AUDIT: `${ROOT.proxies}/out/acme`,
        DESOLATE_PROXY_AUDIT_MIB: "128",
        DESOLATE_SECRETS_HELD_MIB: "256",
        DESOLATE_LINK_TOKEN: `${ROOT.proxies}/domains/acme/link-token`,
      },
    });
  });
});

describe("T1 a domain's proxies read its handoff token only from the file itself", () => {
  // The token's directory is the root's user's: it could name another file there, one the
  // proxies' user reads and it does not (the domain's secret values).
  const token = "0123456789abcdef".repeat(4);
  fs.writeFileSync(at("values.json"), `{ "secrets": { "A-SECRET": { "value": "${token}" } } }\n`);
  fs.writeFileSync(at("bare-value"), `${token}\n`);
  /** secrets_addon.py's own _read_token and read_plain, out of the add-on's source (which
   *  needs mitmproxy). */
  const python = (file: string) => {
    const ran = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        "import ast, json, os, re, stat, sys\nsource = open(sys.argv[1]).read()\nfns = [n for n in ast.parse(source).body if isinstance(n, ast.FunctionDef) and n.name in ('read_plain', '_read_token')]\nnames = {'os': os, 're': re, 'stat': stat, 'TOKEN_PATH': sys.argv[2]}\nexec(compile(ast.Module(fns, []), sys.argv[1], 'exec'), names)\nprint(json.dumps(names['_read_token']()))",
        ADDON,
        file,
      ],
      { encoding: "utf8", timeout: 5000 },
    );
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout) as string;
  };
  /** What the proxy and the add-on each read at `name`. */
  const read = (name: string) => [readLinkToken(at(name)), python(at(name))];

  it("a plain file with a token's shape is read, by both (the control)", () => {
    fs.writeFileSync(at("link-token"), `${token}\n`);
    assert.deepEqual(read("link-token"), [token, token]);
  });
  it("a link, to a token or to the values, is not followed", () => {
    fs.symlinkSync(at("bare-value"), at("to-token"));
    fs.symlinkSync(at("values.json"), at("to-values"));
    assert.deepEqual(read("to-token"), ["", ""]);
    assert.deepEqual(read("to-values"), ["", ""]);
  });
  it("a second name of another file is not read", () => {
    fs.linkSync(at("bare-value"), at("hard"));
    assert.deepEqual(read("hard"), ["", ""]);
  });
  it("a file that is not a token's shape is no token, its content not given back", () => {
    fs.writeFileSync(at("json"), fs.readFileSync(at("values.json")));
    fs.writeFileSync(at("big"), `${token}\n${" ".repeat(200)}`);
    assert.deepEqual(read("json"), ["", ""]);
    assert.deepEqual(read("big"), ["", ""]);
  });
  it("a FIFO, a directory or an endless device is refused, without waiting on it", () => {
    assert.equal(spawnSync("mkfifo", [at("fifo")]).status, 0);
    fs.mkdirSync(at("dir"));
    fs.symlinkSync("/dev/zero", at("zero"));
    const started = Date.now();
    for (const name of ["fifo", "dir", "zero"]) assert.deepEqual(read(name), ["", ""], name);
    assert.equal(python("/dev/zero"), "");
    assert.equal(readLinkToken("/dev/zero"), "");
    assert.ok(Date.now() - started < 5000);
  });
  it("a domain's policy is read so too: a FIFO there is no policy, at once; a plain one is read", () => {
    fs.writeFileSync(at("policy.json"), `{"mode":"enforce"}\n`);
    assert.deepEqual(readPlainJson(at("policy.json"), {}), { mode: "enforce" });
    const started = Date.now();
    assert.deepEqual(readPlainJson(at("fifo"), {}), {});
    assert.deepEqual(readPlainJson(at("to-values"), {}), {});
    assert.ok(Date.now() - started < 1000);
  });
  it("the add-on's shape is LINK_TOKEN", () => {
    const copy = /re\.fullmatch\(r"([^"]+)", token\)/.exec(fs.readFileSync(ADDON, "utf8"));
    assert.ok(copy, "the add-on checks the token with re.fullmatch");
    assert.equal(`^${copy[1]}$`, LINK_TOKEN.source);
  });
});

describe("T1 the root's user reads a domain's audit log only from plain files there", () => {
  // out/<domain> is the domain's proxies': a name there could be a link to a file of the
  // root's user's own, or a FIFO that would hold the read.
  const dir = at("out");
  fs.mkdirSync(dir);
  fs.writeFileSync(at("elsewhere.log"), `{"host":"elsewhere.example"}\n`);
  const lines = async () => {
    const all: unknown[] = [];
    for await (const entry of auditLines(dir)) all.push(entry);
    return all;
  };

  it("a plain log is read (the control); a link and a FIFO beside it are not, nor waited on", async () => {
    fs.writeFileSync(path.join(dir, "audit-3.log"), `{"host":"here.example"}\n`);
    fs.symlinkSync(at("elsewhere.log"), path.join(dir, "audit-1.log"));
    assert.equal(spawnSync("mkfifo", [path.join(dir, "audit-2.log")]).status, 0);
    const started = Date.now();
    assert.deepEqual(await lines(), [{ host: "here.example" }]);
    assert.ok(Date.now() - started < 5000);
  });
});

describe("T1 what the secrets proxy writes holds names, never values", () => {
  // The add-on's own request hooks, on a stand-in for mitmproxy's flow (mitmproxy itself is
  // not in T1). Its audit log and its log are read by the root's user: a secret's name in a
  // request's path, a header or the body is replaced by its value on the way out, and what
  // is written must be the name.
  const run = fs.mkdtempSync(path.join(work, "addon-"));
  const stub = path.join(run, "stub", "mitmproxy");
  fs.mkdirSync(stub, { recursive: true });
  fs.writeFileSync(path.join(stub, "__init__.py"), "");
  fs.writeFileSync(
    path.join(stub, "http.py"),
    "class Response:\n    @staticmethod\n    def make(code, body, headers):\n        r = Response(); r.status_code = code; r.body = body; return r\nclass HTTPFlow: pass\n",
  );
  const harness = path.join(run, "harness.py");
  fs.writeFileSync(
    harness,
    `import importlib.util, json, logging, os, sys
addon, run, case, out = sys.argv[1:5]
os.makedirs(f"{out}/audit")
os.environ.update(DESOLATE_SECRETS=f"{run}/values.json", DESOLATE_POLICY=f"{run}/policy.json",
                  DESOLATE_AUDIT=f"{out}/audit", DESOLATE_LINK_TOKEN=f"{run}/link-token")
json.dump({"domain": "a", "secrets": {"TELEGRAM-BOT-TOKEN": {"value": "123456:REAL-SECRET-VALUE", "hosts": ["api.telegram.org"]}}}, open(f"{run}/values.json", "w"))
sys.path.insert(0, f"{run}/stub")
said = []
class Keep(logging.Handler):
    def emit(self, record): said.append(record.getMessage())
logging.getLogger().addHandler(Keep()); logging.getLogger().setLevel(logging.DEBUG)
spec = importlib.util.spec_from_file_location("addon", addon)
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
class H:
    def __init__(s, items): s.l = list(items)
    def get(s, k, d=""): return next((v for kk, v in s.l if kk.lower() == k.lower()), d)
    def get_all(s, k): return [v for kk, v in s.l if kk.lower() == k.lower()]
    def items(s, multi=False): return list(s.l)
    def __setitem__(s, k, v): s.l = [(kk, vv) for kk, vv in s.l if kk.lower() != k.lower()] + [(k, v)]
    def __delitem__(s, k): s.l = [(kk, vv) for kk, vv in s.l if kk.lower() != k.lower()]
    def __contains__(s, k): return any(kk.lower() == k.lower() for kk, _ in s.l)
class O: pass
name = "TELEGRAM-BOT-TOKEN"
f = O(); f.client_conn = O(); f.client_conn.id = 1; f.client_conn.sni = "api.telegram.org"
f.server_conn = O(); f.server_conn.peername = ("149.154.167.220", 443)
r = O(); r.method = "POST"; r.authority = ""; r.host = "149.154.167.220"; r.port = 443
r.http_version = "HTTP/1.1"; r.is_http2 = False; r.path = "/send"; r.raw_content = b""
headers = [("Host", "api.telegram.org")]
if case == "path": r.path = f"/bot{name}/getMe"
if case == "header": headers.append(("Authorization", f"Bearer {name}"))
if case in ("body", "streamed"): r.raw_content = f'{{"token": "{name}"}}'.encode()
if case == "streamed": r.path = f"/bot{name}/up"; headers.append(("Transfer-Encoding", "chunked"))
else: headers.append(("Content-Length", str(len(r.raw_content))))
r.headers = H(headers); r.url = "https://api.telegram.org" + r.path; r.content = r.raw_content
f.request = r; f.metadata = {}; f.response = None; f.killable = True
a = m.addons[0]
a.tunnels[1] = {"workspace": "w1", "host": "api.telegram.org"}
if case == "streamed": a.requestheaders(f)
a.request(f)
logs = [open(f"{out}/audit/{n}").read() for n in sorted(os.listdir(f"{out}/audit"))]
print(json.dumps({"sent": r.path + " " + json.dumps(r.headers.l) + " " + (r.content or b"").decode(),
                  "audit": "".join(logs), "logs": said}))
`,
  );
  fs.writeFileSync(path.join(run, "link-token"), "ab".repeat(32) + "\n");
  const VALUE = "123456:REAL-SECRET-VALUE";
  const hooks = (addon: string, which: string) => {
    const out = fs.mkdtempSync(path.join(run, `${which}-`));
    const ran = spawnSync("python3", ["-I", harness, addon, run, which, out], {
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(ran.status, 0, ran.stderr);
    return JSON.parse(ran.stdout) as { sent: string; audit: string; logs: string[] };
  };

  for (const which of ["path", "header", "body", "streamed"])
    it(`the name in the ${which}: sent as the value, written as the name`, () => {
      const got = hooks(ADDON, which);
      assert.ok(got.sent.includes(VALUE), "control: the value went out");
      assert.match(got.audit, /"verdict": "substituted"/);
      assert.ok(!got.audit.includes(VALUE), got.audit);
      assert.ok(!got.logs.some((line) => line.includes(VALUE)), got.logs.join("\n"));
      if (which === "path" || which === "streamed")
        assert.match(got.audit, /"route": "\/botTELEGRAM-BOT-TOKEN\//);
    });
  // The control is made from this add-on, not read from another commit: a test that needs
  // the tree as it was passes only until its own change is merged.
  it("control: without the route kept from before the value was put in, the audit line holds the value", () => {
    const source = fs.readFileSync(ADDON, "utf8");
    const kept = 'flow.metadata.setdefault("desolate-route", flow.request.path)';
    assert.ok(source.includes(kept), "the add-on keeps the route as it was asked");
    const old = path.join(run, "old_addon.py");
    fs.writeFileSync(old, source.replace(kept, "pass"));
    assert.ok(hooks(old, "path").audit.includes(VALUE), "the old order wrote the value");
  });
});
