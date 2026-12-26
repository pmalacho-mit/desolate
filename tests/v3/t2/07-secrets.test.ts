// T2 (fake backend). Phase 4 (section 4.3): a domain's secrets. A workspace holds a
// secret's NAME; the value is put in its place on the way out, by the domain's secrets
// proxy in the root, only toward the hosts the secret names. The cases are v2's
// (tests/unit/proxy/test_addon.py at commit 4f32c77), run here end to end through a workspace's own egress:
// redirect -> relay -> link -> its proxy -> the domain's secrets proxy -> a stand-in host.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { bootstrap, forgeReachable, git, newStack, REPO_ROOT } from "../lib/harness.ts";
import type { Stack } from "../lib/harness.ts";

let stack: Stack;
let forge = "";
const VALUE = "s3cr3t-value-0f9e8d7c";
const TOKEN = "tok-2b4d6f8a-second";
/** Made in the workspace's VM from its own files (lib/devimage.sh): no registry has it. */
const IMAGE = "registry.invalid/desolate-test/dev:1";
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
  stack.inVm(vmOf(target), ["bash", "-lc", script], { root });
/** curl as any program in the workspace would run it: the system's trust store, no proxy setting. */
const curl = (target: string, args: string) => inWs(target, `curl -sS -m 20 ${args} 2>&1`);
/** The CLI with a value on stdin: never in an argument. */
const withStdin = (input: string, ...args: string[]) => {
  const result = spawnSync(path.join(REPO_ROOT, "release", "cli.sh"), args, {
    env: stack.env,
    input,
    encoding: "utf8",
  });
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
};
type Seen = {
  scheme: string;
  host: string;
  path: string;
  authorization: string | null;
  apiKey: string | null;
  body: string;
  bytes: number;
  sha256: string;
};
const upstream = () => JSON.parse(stack.forge("upstream")) as Seen[];
const last = () => upstream().pop()!;
type Entry = {
  domain: string;
  workspace: string;
  host: string;
  verdict: string;
  reason?: string;
  secrets?: string[];
  via?: string;
};
const log = (domain: string) =>
  (
    JSON.parse(stack.quiet("net", "log", domain, "--last", "100000", "--json").stdout) as {
      items: Entry[];
    }
  ).items;

describe("T2 phase 4: a domain's secrets", () => {
  before(() => {
    stack = newStack("secrets");
    stack.seed("acme/app", (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "# app\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    // An image-based devcontainer whose feature fetches from a secret's host while the image
    // is built: what the docker-outside-of-docker feature does on github.com.
    stack.seed("acme/built", (dir) => {
      const feature = path.join(dir, ".devcontainer", "fetch");
      fs.mkdirSync(feature, { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".devcontainer", "devcontainer.json"),
        JSON.stringify({ image: IMAGE, features: { "./fetch": {} }, remoteUser: "dev" }),
      );
      fs.writeFileSync(
        path.join(feature, "devcontainer-feature.json"),
        JSON.stringify({ id: "fetch", version: "1.0.0", name: "fetch" }),
      );
      fs.writeFileSync(
        path.join(feature, "install.sh"),
        "#!/bin/sh\nset -e\ncurl -sS -m 20 https://api.example.test/feature -H 'Authorization: Bearer MYAPP-API-KEY' > /etc/fetched-in-the-build\n",
        { mode: 0o755 },
      );
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "seed");
    });
    forge = stack.env.DESOLATE_FORGE_SPEC!.replace(/^.*@/, "").replace(/:\d+$/, "");
    assert.equal(bootstrap(stack).code, 0);
    assert.equal(stack.quiet("clone", "acme/app", "--no-domain").code, 0);
    assert.equal(stack.quiet("clone", "acme/built", "--no-domain").code, 0);
    const crt = fs.readFileSync(path.join(stack.work, "forge-state", "upstream.crt"), "utf8");
    for (const domain of ["dev", "two"]) {
      assert.equal(stack.quiet("domain", "create", domain).code, 0);
      assert.equal(stack.quiet("domain", domain, "add", "--repo", "acme/app").code, 0);
      assert.equal(stack.quiet("up", domain).code, 0);
      forgeReachable(stack, domain);
      fs.writeFileSync(path.join(stack.home, "domains", domain, "repos", "upstream.crt"), crt);
    }
    // The stand-in internet host, as the ROOT resolves it and as the ROOT trusts it: the
    // secrets proxy checks the upstream's certificate against the root VM's own store.
    const prepared = stack.inRoot(
      [
        "bash",
        "-c",
        `printf '%s api.example.test other.example.test wrong.other.test\\n' ${forge} >> /etc/hosts && cat > /usr/local/share/ca-certificates/test-upstream.crt && update-ca-certificates >/dev/null 2>&1`,
      ],
      { root: true, input: crt },
    );
    assert.equal(prepared.code, 0, prepared.stderr);
  });
  after(() => stack.destroy());

  it("a secret is set with its value on stdin, and names the hosts it may go to", () => {
    stack.step("setting a secret");
    // Before: the name is only a name, and the workspace's TLS is end to end.
    const before = curl(
      "dev/w1",
      "--cacert /workspaces/upstream.crt https://api.example.test/before -H 'Authorization: Bearer MYAPP-API-KEY'",
    );
    assert.equal(before.stdout.trim(), "upstream https host=api.example.test path=/before");
    assert.equal(last().authorization, "Bearer MYAPP-API-KEY");
    // Refusals: a name that could be matched by accident, no allowlist, an allowlist that pins nothing.
    for (const [args, why] of [
      [
        ["KEY", "--hosts", "api.example.test", "--headers", "authorization"],
        /is not a placeholder name/,
      ],
      [["MYAPP-API-KEY", "--headers", "authorization"], /names the hosts it may be sent to/],
      [["MYAPP-API-KEY", "--hosts", "*", "--anywhere"], /does not pin a destination/],
      [["MYAPP-API-KEY", "--hosts", "*.test", "--anywhere"], /does not pin a destination/],
      [["MYAPP-API-KEY", "--hosts", "*example.test", "--anywhere"], /does not pin a destination/],
      // Where in a request it goes is said: neither --headers nor --anywhere is refused.
      [["MYAPP-API-KEY", "--hosts", "api.example.test"], /Name its headers, or say --anywhere/],
      [
        ["MYAPP-API-KEY", "--hosts", "api.example.test", "--headers", "not a header"],
        /is not a header name/,
      ],
    ] as [string[], RegExp][]) {
      const refused = withStdin(`${VALUE}\n`, "domain", "dev", "secret", "set", ...args);
      assert.notEqual(refused.code, 0, args.join(" "));
      assert.match(refused.stderr, why, args.join(" "));
    }
    assert.match(
      withStdin(
        "",
        "domain",
        "dev",
        "secret",
        "set",
        "MYAPP-API-KEY",
        "--hosts",
        "api.example.test",
        "--headers",
        "authorization",
      ).stderr,
      /a secret's value is one line, and not empty/,
    );
    const set = withStdin(
      `${VALUE}\n`,
      "domain",
      "dev",
      "secret",
      "set",
      "MYAPP-API-KEY",
      "--hosts",
      "api.example.test",
      "--headers",
      "Authorization",
    );
    assert.equal(set.code, 0, set.stderr);
    assert.match(
      set.stdout,
      /MYAPP-API-KEY is held in the root for the domain dev\. Its workspaces send the name; the value is put in its place on the way to: api\.example\.test \(in the header authorization only\)\./,
    );
    // The person on the Mac can have the value back, and only to stdout (secret show); a name
    // the domain does not hold is refused. (Not recorded in the transcript: it is a value.)
    const shown = stack.quiet("domain", "dev", "secret", "show", "MYAPP-API-KEY");
    assert.equal(shown.code, 0, shown.stderr);
    assert.equal(shown.stdout, `${VALUE}\n`);
    const unknown = stack.quiet("domain", "dev", "secret", "show", "MYAPP-NO-SUCH-KEY");
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.stderr, /the domain dev has no secret named MYAPP-NO-SUCH-KEY/);
    assert.match(
      withStdin(
        `${TOKEN}\n`,
        "domain",
        "dev",
        "secret",
        "set",
        "MYAPP-API-KEY-2",
        "--hosts",
        "api.example.test",
        "--headers",
        "authorization",
      ).stderr,
      /MYAPP-API-KEY-2 and MYAPP-API-KEY overlap/,
    );
    // The spec's own spelling (section 8) does the same thing.
    assert.equal(
      withStdin(
        `${TOKEN}\n`,
        "domain",
        "dev",
        "add",
        "--secret",
        "MYAPP-TOKEN-TWO",
        "--hosts",
        "*.example.test",
        // In the path and the body too: what the tests below of where it is put need.
        "--anywhere",
      ).code,
      0,
    );
    const listed = stack.desolate("domain", "dev", "secret", "list");
    assert.equal(
      listed.stdout.trim(),
      "MYAPP-API-KEY  ->  api.example.test  (headers: authorization)\nMYAPP-TOKEN-TWO  ->  *.example.test",
    );
    // Nothing that reads prints a value, and no workspace can find one.
    for (const text of [
      set.stdout,
      set.stderr,
      listed.stdout,
      stack.quiet("domain", "dev", "secret", "list", "--json").stdout,
    ])
      assert.doesNotMatch(text, new RegExp(`${VALUE}|${TOKEN}`));
    const inbox = inWs(
      "dev/w1",
      `cat /desolate/inbox/secrets.json; grep -rIl -e '${VALUE}' -e '${TOKEN}' /desolate /workspaces /etc /run 2>/dev/null | head -3; echo searched`,
      true,
    );
    assert.deepEqual(
      JSON.parse(inbox.stdout.slice(0, inbox.stdout.lastIndexOf("]") + 1)),
      [
        { name: "MYAPP-API-KEY", hosts: ["api.example.test"], headers: ["authorization"] },
        { name: "MYAPP-TOKEN-TWO", hosts: ["*.example.test"], headers: null },
      ],
      "a workspace is told the names, hosts and headers",
    );
    assert.match(inbox.stdout, /\]\s*searched\s*$/, "no file a workspace can read holds a value");
    assert.match(
      stack.inRoot(
        [
          "bash",
          "-c",
          "stat -c '%a %U %G' /var/lib/desolate-proxies/secrets/dev.json; grep -c s3cr3t /var/lib/desolate-proxies/secrets/dev.json",
        ],
        { root: true },
      ).stdout,
      /^640 root dsp-[0-9a-f]{10}\n1\n$/,
      "control: the root VM does hold it, in a file root wrote and only this domain's proxies read",
    );
    assert.notEqual(
      stack.inRoot(["cat", "/var/lib/desolate-proxies/secrets/dev.json"]).code,
      0,
      "and the root's own user, which parses what domains send, cannot read it",
    );
  });

  it("the name becomes the value on the way to the secret's host, in its headers, and nowhere else", () => {
    stack.step("substitution");
    // The running workspace was given the domain's CA when the first secret was set.
    assert.match(
      inWs("dev/w1", "echo $NODE_EXTRA_CA_CERTS; ls /usr/local/share/ca-certificates/").stdout,
      /desolate-domain\.crt\ndesolate-domain\.crt/,
    );
    const sent = curl(
      "dev/w1",
      "https://api.example.test/v1/models -H 'Authorization: Bearer MYAPP-API-KEY'",
    );
    assert.equal(
      sent.stdout.trim(),
      "upstream https host=api.example.test path=/v1/models",
      sent.stdout,
    );
    assert.equal(last().authorization, `Bearer ${VALUE}`, "the upstream received the value");
    // Confined to its header: the same name anywhere else in the request stays a name.
    curl(
      "dev/w1",
      "'https://api.example.test/v1?key=MYAPP-API-KEY' -H 'X-Api-Key: MYAPP-API-KEY' -d 'key=MYAPP-API-KEY'",
    );
    assert.deepEqual(
      [last().path, last().apiKey, last().body],
      ["/v1?key=MYAPP-API-KEY", "MYAPP-API-KEY", "key=MYAPP-API-KEY"],
    );
    // A secret with no header list: path, headers and body.
    curl(
      "dev/w1",
      "'https://api.example.test/v2?t=MYAPP-TOKEN-TWO' -H 'X-Api-Key: MYAPP-TOKEN-TWO' -d 'token=MYAPP-TOKEN-TWO'",
    );
    assert.deepEqual(
      [last().path, last().apiKey, last().body],
      [`/v2?t=${TOKEN}`, TOKEN, `token=${TOKEN}`],
    );
    // Its allowlist is *.example.test: toward other.example.test it goes too; MYAPP-API-KEY does not.
    curl(
      "dev/w1",
      "https://other.example.test/v3 -H 'Authorization: Bearer MYAPP-API-KEY' -H 'X-Api-Key: MYAPP-TOKEN-TWO'",
    );
    assert.deepEqual(
      [last().host, last().authorization, last().apiKey],
      ["other.example.test", "Bearer MYAPP-API-KEY", TOKEN],
      "a name sent toward a host its secret does not list arrives as a name",
    );
    // Never over plaintext: there is no proven destination.
    curl(
      "dev/w1",
      "http://api.example.test/plain -H 'Authorization: Bearer MYAPP-API-KEY' -H 'X-Api-Key: MYAPP-TOKEN-TWO'",
    );
    assert.deepEqual(
      [last().scheme, last().authorization, last().apiKey],
      ["http", "Bearer MYAPP-API-KEY", "MYAPP-TOKEN-TWO"],
    );
    // A server that reflects the value does not hand it to the workspace: body and headers are scrubbed.
    const echoed = curl(
      "dev/w1",
      "-i https://api.example.test/echo -H 'Authorization: Bearer MYAPP-API-KEY'",
    );
    assert.equal(last().authorization, `Bearer ${VALUE}`, "control: the value did go up");
    assert.match(echoed.stdout, /x-echo: Bearer MYAPP-API-KEY/i);
    assert.match(echoed.stdout, /path=\/echo authorization=Bearer MYAPP-API-KEY/);
    assert.doesNotMatch(echoed.stdout, new RegExp(VALUE));
  });

  it("no proof, no value: a request that names another host, or a connection opened for another name", () => {
    stack.step("requests that lie about where they go");
    const count = upstream().length;
    const host = curl(
      "dev/w1",
      "https://api.example.test/lie -H 'Host: other.example.test' -H 'Authorization: Bearer MYAPP-API-KEY'",
    );
    assert.match(
      host.stdout,
      /desolate: the request names \['other\.example\.test'\] as its destination, not only the TLS destination 'api\.example\.test'; refusing to substitute a secret/,
    );
    // A workspace that speaks to its link itself (it is root in its own VM) can open a
    // tunnel for the secret's host and then speak TLS for another name inside it.
    const tunnel = inWs(
      "dev/w1",
      `(socat TCP-LISTEN:18080,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/desolate/link/proxy.sock &) ; sleep 0.5; printf 'GET /lie2 HTTP/1.1\\r\\nHost: other.example.test\\r\\nAuthorization: Bearer MYAPP-TOKEN-TWO\\r\\nConnection: close\\r\\n\\r\\n' | timeout 20 openssl s_client -quiet -proxy 127.0.0.1:18080 -connect api.example.test:443 -servername other.example.test 2>/dev/null`,
    );
    assert.match(
      tunnel.stdout,
      /403 Forbidden[\s\S]*desolate: this connection was opened for api\.example\.test, not for other\.example\.test/,
      tunnel.stdout.slice(0, 400),
    );
    // CONTROL: the same hand-made tunnel with the names agreeing is served, value and all.
    const honest = inWs(
      "dev/w1",
      `printf 'GET /honest HTTP/1.1\\r\\nHost: api.example.test\\r\\nX-Api-Key: MYAPP-TOKEN-TWO\\r\\nConnection: close\\r\\n\\r\\n' | timeout 20 openssl s_client -quiet -proxy 127.0.0.1:18080 -connect api.example.test:443 -servername api.example.test 2>/dev/null`,
    );
    assert.match(
      honest.stdout,
      /upstream https host=api\.example\.test path=\/honest/,
      honest.stdout.slice(0, 400),
    );
    assert.equal(last().apiKey, TOKEN);
    assert.deepEqual(
      upstream()
        .slice(count)
        .map((seen) => seen.path),
      ["/honest"],
      "neither lie reached the upstream at all",
    );
    // The destination is proven by its certificate, checked in the root: a server that
    // cannot show a certificate for the secret's host gets no connection, and so no value.
    // (The stand-in's certificate does not cover wrong.other.test.)
    assert.equal(
      withStdin(
        "wrong-value-77\n",
        "domain",
        "dev",
        "secret",
        "set",
        "MYAPP-WRONG-HOST",
        "--hosts",
        "wrong.other.test",
        "--headers",
        "x-api-key",
      ).code,
      0,
    );
    const wrong = curl(
      "dev/w1",
      "-i https://wrong.other.test/wrong -H 'X-Api-Key: MYAPP-WRONG-HOST'",
    );
    assert.match(
      wrong.stdout,
      /502 Bad Gateway[\s\S]*[Cc]ertificate verify failed/,
      wrong.stdout.slice(0, 500),
    );
    assert.deepEqual(
      upstream()
        .slice(count)
        .map((seen) => seen.path),
      ["/honest"],
      "the server that could not prove its name received nothing",
    );
    assert.equal(stack.quiet("domain", "dev", "secret", "rm", "MYAPP-WRONG-HOST").code, 0);
  });

  it("a secret is its domain's: another domain's workspaces send the name and get no CA", () => {
    stack.step("another domain");
    const other = curl(
      "two/w1",
      "--cacert /workspaces/upstream.crt https://api.example.test/two -H 'Authorization: Bearer MYAPP-API-KEY' -H 'X-Api-Key: MYAPP-TOKEN-TWO'",
    );
    assert.equal(
      other.stdout.trim(),
      "upstream https host=api.example.test path=/two",
      "its TLS is end to end, with the upstream's own certificate",
    );
    assert.deepEqual(
      [last().authorization, last().apiKey],
      ["Bearer MYAPP-API-KEY", "MYAPP-TOKEN-TWO"],
    );
    assert.equal(
      inWs(
        "two/w1",
        "cat /desolate/inbox/secrets.json 2>/dev/null; ls /desolate/inbox/ca.pem /usr/local/share/ca-certificates/ 2>&1 | grep -c desolate-domain; true",
      ).stdout.trim(),
      "[]\n0",
    );
    assert.equal(
      stack.desolate("domain", "two", "secret", "list").stdout.trim().split("\n")[0],
      "the domain two has no secrets. To add one: set <NAME> --hosts <host>[,...] --headers <header>[,...] (or --anywhere)",
    );
  });

  it("an image's build trusts its domain's CA: a feature's fetch from a secret's host is inspected and substituted, as everything else (control: the image itself does not trust it)", () => {
    stack.step("a devcontainer's build, behind a secret");
    assert.equal(stack.quiet("domain", "create", "built").code, 0);
    assert.equal(stack.quiet("domain", "built", "add", "--repo", "acme/built").code, 0);
    // The first up has no image to build from (none is in a registry): the VM is made, then
    // the image in it, as T2 08 does, from the VM's own store, before the domain has a CA.
    assert.equal(stack.quiet("up", "built").code, 0);
    forgeReachable(stack, "built");
    const made = stack.inVm(vmOf("built/w1"), ["bash", "-s", "--", IMAGE], {
      root: true,
      input: fs.readFileSync(path.join(REPO_ROOT, "tests/v3/lib/devimage.sh"), "utf8"),
    });
    assert.equal(made.code, 0, made.stderr.slice(-400));
    const set = withStdin(
      `${VALUE}\n`,
      "domain",
      "built",
      "secret",
      "set",
      "MYAPP-API-KEY",
      "--hosts",
      "api.example.test",
      "--headers",
      "authorization",
    );
    assert.equal(set.code, 0, set.stderr);
    // CONTROL: the project's image as it is does not trust the domain's CA, so the same fetch
    // in a plain build of it fails its certificate check.
    const plain = inWs(
      "built/w1",
      `printf 'FROM ${IMAGE}\\nRUN curl -sS -m 20 https://api.example.test/plain-build\\n' | docker build --no-cache --progress=plain - 2>&1; echo "exit $?"`,
    );
    assert.match(plain.stdout, /SSL certificate problem/, plain.stdout.slice(-600));
    assert.match(plain.stdout, /exit [1-9]/);
    assert.equal(stack.quiet("stop", "built/w1").code, 0);
    const count = upstream().length;
    const started = stack.quiet("start", "built/w1");
    assert.match(
      started.stdout,
      new RegExp(`^  devcontainer up \\(${IMAGE.replace(/[./]/g, "\\$&")}, user dev\\)$`, "m"),
      `${started.stdout}${inWs("built/w1", "head -c 3000 ~/.desolate-devcontainer/up.log; ls -la ~/.desolate-devcontainer ~/.desolate-devcontainer/trust; cat /desolate/inbox/secrets.json; head -2 /desolate/inbox/ca.pem; docker image ls").stdout}`,
    );
    const container = "$(jq -r .containerId /run/desolate/devcontainer.json)";
    const fetched = inWs("built/w1", `docker exec ${container} cat /etc/fetched-in-the-build`);
    assert.equal(fetched.stdout.trim(), "upstream https host=api.example.test path=/feature");
    assert.deepEqual(
      upstream()
        .slice(count)
        .filter((seen) => seen.path === "/feature")
        .map((seen) => seen.authorization),
      [`Bearer ${VALUE}`],
      "the build's fetch went through the secrets proxy, which put the value in",
    );
    assert.ok(
      log("built").some(
        (e) =>
          e.verdict === "substituted" &&
          e.host === "api.example.test" &&
          e.secrets?.join() === "MYAPP-API-KEY",
      ),
      "and it is in the domain's audit as any substitution is",
    );
    // What went into the image is the inbox's certificate, and no key is beside it.
    const image = inWs(
      "built/w1",
      `docker run --rm --entrypoint sh $(docker inspect -f '{{.Image}}' ${container}) -c 'cat /usr/local/share/ca-certificates/desolate-domain.crt; grep -rl PRIVATE /usr/local/share/ca-certificates /etc/ssl/certs; true'`,
    );
    assert.equal(image.stdout, inWs("built/w1", "cat /desolate/inbox/ca.pem").stdout);
    // A Dockerfile: its bases get named build contexts, but for two it cannot be sure of,
    // built as main builds them: one a FROM gives a platform, one a stage is named after
    // (BuildKit would take the context in place of that stage, and skip its steps, so the
    // later stage's check of the file it made would fail).
    const spec = inWs(
      "built/w1",
      [
        `docker tag ${IMAGE} devplat:1 && docker tag ${IMAGE} devbase`,
        "cd $(jq -r .checkout /run/desolate/devcontainer.json)/.devcontainer",
        `echo '{"build": {"dockerfile": "Dockerfile"}, "remoteUser": "dev"}' > devcontainer.json`,
        "cat > Dockerfile <<'D'",
        "FROM --platform=$BUILDPLATFORM devplat:1 AS plat",
        "RUN touch /plat",
        "FROM devbase AS devbase",
        "RUN touch /made",
        "FROM devbase AS checked",
        "RUN test -f /made",
        `FROM ${IMAGE}`,
        "COPY --from=plat /plat /plat",
        "COPY --from=checked /made /made",
        "RUN curl -sS -m 20 https://api.example.test/dockerfile -H 'Authorization: Bearer MYAPP-API-KEY' > /etc/fetched-in-the-build",
        "D",
      ].join("\n"),
    );
    assert.equal(spec.code, 0, spec.stderr);
    assert.equal(stack.quiet("stop", "built/w1").code, 0);
    const rebuilt = stack.quiet("start", "built/w1");
    assert.match(
      rebuilt.stdout,
      /^  devcontainer up \([^)]*, user dev\); note: its base devplat:1 is built as it is, without the domain's CA \(a FROM of it names a platform\).*; its base devbase is built as it is, without the domain's CA \(a stage has its name\)/m,
      `${rebuilt.stdout}${inWs("built/w1", "tail -c 3000 ~/.desolate-devcontainer/up.log").stdout}`,
    );
    assert.equal(
      inWs("built/w1", `docker exec ${container} cat /etc/fetched-in-the-build`).stdout.trim(),
      "upstream https host=api.example.test path=/dockerfile",
    );
    assert.equal(last().authorization, `Bearer ${VALUE}`, "its RUN's fetch was substituted");
    assert.equal(stack.quiet("rm", "built/w1").code, 0);
  });

  it("a body past the domain's hold bound streams: whole if it names no secret, refused if it does, its value taken out on the way back", () => {
    stack.step("bodies past the hold bound");
    const held = stack.desolate("domain", "dev", "net", "hold", "1m");
    assert.equal(held.code, 0, held.stderr);
    assert.match(held.stdout, /its secrets proxy holds a body whole up to 1 MiB/);
    // An upload of 8 MiB, over the bound, that names no secret in its body: it arrives whole,
    // its header's name put in as before.
    const up = inWs(
      "dev/w1",
      "head -c 8388608 /dev/urandom | tr -d 'A-Z' > /tmp/big; sha256sum < /tmp/big | cut -c1-64; wc -c < /tmp/big; curl -sS -m 120 https://api.example.test/upload -H 'Authorization: Bearer MYAPP-API-KEY' --data-binary @/tmp/big 2>&1",
    );
    const [sha, size, answer] = up.stdout.trim().split("\n");
    assert.equal(answer, "upstream https host=api.example.test path=/upload", up.stdout);
    assert.deepEqual(
      [last().bytes, last().sha256, last().authorization],
      [Number(size), sha, `Bearer ${VALUE}`],
      "every byte arrived, streamed, and the header still got its value",
    );
    assert.ok(Number(size) > 1024 * 1024 * 7, "control: the body is past the 1 MiB bound");
    // The same size naming a secret in its body: to put a value in a body it must be held,
    // and this one is over what may be: refused, and the name never reaches the host.
    const before = upstream().length;
    const named = inWs(
      "dev/w1",
      "{ printf 'token=MYAPP-TOKEN-TWO&'; head -c 2097152 /dev/zero; } > /tmp/named; curl -sS -m 60 https://api.example.test/upload --data-binary @/tmp/named; echo curl=$?",
    );
    assert.match(named.stdout, /curl=(52|56|92)/, named.stdout);
    const reached = upstream().slice(before);
    assert.ok(
      reached.every((r) => !r.body.includes("MYAPP-TOKEN-TWO") && !r.body.includes(TOKEN)),
      "neither the name nor the value reached the host",
    );
    // Under the bound the same name in a body is put in, as it always was (the control).
    curl("dev/w1", "https://api.example.test/small -d 'token=MYAPP-TOKEN-TWO'");
    assert.equal(last().body, `token=${TOKEN}`);
    // A download of 3 MiB, over the bound, that reflects the value: streamed, and the value
    // taken out before the workspace sees it.
    const down = inWs(
      "dev/w1",
      "curl -sS -m 60 'https://api.example.test/download?n=3145728&at=2097252' -H 'Authorization: Bearer MYAPP-API-KEY' -o /tmp/down; echo curl=$? size=$(wc -c < /tmp/down) name=$(grep -ac 'Bearer MYAPP-API-KEY' /tmp/down)",
    );
    assert.equal(
      last().authorization,
      `Bearer ${VALUE}`,
      "control: the value went up, and came back",
    );
    assert.equal(
      down.stdout.trim(),
      `curl=0 size=${3145728 - VALUE.length + "MYAPP-API-KEY".length} name=1`,
    );
    assert.equal(
      inWs("dev/w1", `grep -ac '${VALUE}' /tmp/down`).stdout.trim(),
      "0",
      "the workspace never holds the value",
    );
    assert.ok(
      log("dev").some(
        (e) =>
          e.verdict === "refused" &&
          /is over the 1 MiB this domain's secrets proxy holds whole/.test(e.reason ?? ""),
      ),
      "the refusal is on record, with why",
    );
    assert.equal(stack.desolate("domain", "dev", "net", "hold", "default").code, 0);
  });

  it("the audit names the workspace and the secret, and holds no value", () => {
    stack.step("the audit");
    const entries = log("dev");
    const substituted = entries.filter((e) => e.verdict === "substituted");
    assert.ok(substituted.length >= 4);
    assert.ok(
      substituted.every((e) => e.domain === "dev" && e.workspace === "w1"),
      "attributed by the link the connection arrived on",
    );
    assert.ok(
      substituted.some(
        (e) => e.host === "api.example.test" && e.secrets?.join() === "MYAPP-API-KEY",
      ),
    );
    assert.ok(
      entries.some(
        (e) =>
          e.verdict === "leak-suspect" &&
          e.host === "other.example.test" &&
          e.secrets?.join() === "MYAPP-API-KEY",
      ),
      "the name sent toward a host it is not for is on record",
    );
    assert.ok(
      entries.some(
        (e) => e.verdict === "refused" && /refusing to substitute a secret/.test(e.reason ?? ""),
      ),
    );
    assert.ok(
      entries.some(
        (e) => e.verdict === "allowed" && e.via === "secrets" && e.host === "api.example.test",
      ),
    );
    assert.ok(
      log("two").every((e) => e.via === undefined && e.verdict !== "substituted"),
      "the other domain's connections never went near a secrets proxy",
    );
    // Each request is logged by the workspace's proxy and the secrets proxy, whichever first.
    const shown = stack.unordered("net", "log", "dev");
    assert.doesNotMatch(shown.stdout + JSON.stringify(entries), new RegExp(`${VALUE}|${TOKEN}`));
    const logs = stack.inRoot([
      "bash",
      "-c",
      `grep -rl -e '${VALUE}' -e '${TOKEN}' /var/lib/desolate/proxy /var/lib/desolate-proxies/out /desolate/domains 2>/dev/null; echo searched`,
    ]);
    assert.equal(logs.stdout.trim(), "searched", "no log, audit or inbox file holds a value");
  });

  it("a secret can be switched off, and on for a while: off, its name passes as it is, never its value", async () => {
    stack.step("switching a secret off and on");
    const off = stack.desolate("domain", "dev", "secret", "off", "MYAPP-API-KEY");
    assert.match(
      off.stdout,
      /MYAPP-API-KEY is OFF: its value goes nowhere, and a request that carries its name toward api\.example\.test is sent with the name as it is/,
    );
    assert.match(
      stack.desolate("domain", "dev", "secret", "list").stdout,
      /^MYAPP-API-KEY {2}-> {2}api\.example\.test {2}\(headers: authorization\) {2}\[OFF\]$/m,
    );
    // An agent's conversation that holds the name sends it on every turn: it goes on as a name.
    curl("dev/w1", "https://api.example.test/off -H 'Authorization: Bearer MYAPP-API-KEY'");
    assert.deepEqual(
      [last().path, last().authorization],
      ["/off", "Bearer MYAPP-API-KEY"],
      "the name reached the upstream, and not the value",
    );
    // CONTROL: the other secret, still on, is substituted on the same host; and a request
    // that carries no secret's name goes through.
    curl("dev/w1", "https://api.example.test/still-on -H 'X-Api-Key: MYAPP-TOKEN-TWO'");
    assert.deepEqual([last().path, last().apiKey], ["/still-on", TOKEN]);
    // On for a while.
    const on = stack.desolate("domain", "dev", "secret", "on", "MYAPP-API-KEY", "--ttl", "4s");
    assert.match(on.stdout, /MYAPP-API-KEY is on for \d s more, then off\./);
    curl(
      "dev/w1",
      "https://api.example.test/on-for-a-while -H 'Authorization: Bearer MYAPP-API-KEY'",
    );
    assert.deepEqual([last().path, last().authorization], ["/on-for-a-while", `Bearer ${VALUE}`]);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    curl("dev/w1", "https://api.example.test/expired -H 'Authorization: Bearer MYAPP-API-KEY'");
    assert.deepEqual([last().path, last().authorization], ["/expired", "Bearer MYAPP-API-KEY"]);
    assert.match(
      stack.quiet("domain", "dev", "secret", "list").stdout,
      /MYAPP-API-KEY .*\[OFF\]/,
      "the list says so too, with nothing having been switched",
    );
    for (const bad of [
      ["on", "MYAPP-API-KEY", "--ttl", "soon"],
      ["off", "MYAPP-API-KEY", "--ttl", "5m"],
      ["on", "NO-SUCH-SECRET"],
    ])
      assert.notEqual(stack.quiet("domain", "dev", "secret", ...bad).code, 0, bad.join(" "));
    assert.match(
      stack.desolate("domain", "dev", "secret", "on", "MYAPP-API-KEY").stdout,
      /^MYAPP-API-KEY is on\.$/m,
    );
    curl("dev/w1", "https://api.example.test/on-again -H 'Authorization: Bearer MYAPP-API-KEY'");
    assert.deepEqual([last().path, last().authorization], ["/on-again", `Bearer ${VALUE}`]);
    assert.ok(
      log("dev").some(
        (e) =>
          e.verdict === "passed" &&
          /is switched off/.test(e.reason ?? "") &&
          e.secrets?.join() === "MYAPP-API-KEY",
      ),
      "the name passed is on record, by name",
    );
  });

  it("a .env imported: its API keys become secrets, what the app uses itself stays, its .env holds names, and no value is ever printed", () => {
    stack.step("import a .env");
    const file = path.join(stack.work, "project.env");
    const upstreamValue = "imported-value-7c1e5a";
    const openai = `sk-proj-${"q".repeat(32)}`;
    // OPENAI_API_KEY2 beside OPENAI_API_KEY: names where one contains the other, which the
    // root refuses (the owner's .env had them): the import keeps them apart.
    const env = (a: string, b: string, c: string) =>
      `# the project's keys\nUPSTREAM_TOKEN=${a}\nOPENAI_API_KEY="${b}"\nOPENAI_API_KEY2=${c}\nJWT_SECRET_KEY=dev-only-jwt\nPORT=3000\n`;
    const openai2 = `sk-proj-${"r".repeat(32)}`;
    fs.writeFileSync(file, env(upstreamValue, openai, openai2));
    // The plan, first: nothing set.
    const dry = stack.desolate("domain", "dev", "secret", "import", file, "--dry-run");
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(
      dry.stdout,
      /^ {2}secret {2}OPENAI_API_KEY -> OPENAI-API-KEY-1 {2}to api\.openai\.com \(in authorization only\): an OpenAI key/m,
    );
    assert.match(dry.stdout, /^ {2}stays {3}JWT_SECRET_KEY: this app signs with it/m);
    assert.match(
      dry.stdout,
      /^ {2}out\? {4}UPSTREAM_TOKEN: looks like a secret, but where it goes is not known/m,
    );
    assert.ok(
      !stack.quiet("domain", "dev", "secret", "list").stdout.includes("UPSTREAM-TOKEN"),
      "a dry run sets nothing",
    );
    // The import, with where the unknown one goes; the new .env alone on stdout.
    const imported = stack.quiet(
      "domain",
      "dev",
      "secret",
      "import",
      file,
      "--print-env",
      "--choose",
      "UPSTREAM_TOKEN=secret:api.example.test@authorization",
    );
    assert.equal(imported.code, 0, imported.stderr);
    assert.equal(imported.stdout, env("UPSTREAM-TOKEN", "OPENAI-API-KEY-1", "OPENAI-API-KEY2"));
    assert.match(imported.stderr, /: 3 secrets held in the root/);
    for (const value of [upstreamValue, openai, openai2])
      assert.ok(!(imported.stdout + imported.stderr).includes(value), "no value is printed");
    // It is a secret like any other: the name goes out, the value arrives.
    const sent = curl(
      "dev/w1",
      "--cacert /workspaces/upstream.crt https://api.example.test/imported -H 'Authorization: Bearer UPSTREAM-TOKEN'",
    );
    assert.equal(sent.stdout.trim(), "upstream https host=api.example.test path=/imported");
    assert.equal(last().authorization, `Bearer ${upstreamValue}`);
    // What the person chose is remembered for the domain: the next import asks nothing.
    const again = stack.desolate("domain", "dev", "secret", "import", file, "--dry-run");
    assert.match(
      again.stdout,
      /^ {2}secret {2}UPSTREAM_TOKEN -> UPSTREAM-TOKEN {2}to api\.example\.test \(in authorization only\): as you chose before$/m,
    );
    // --in-place: the file itself, names in place of values.
    const copy = path.join(stack.work, "project-copy.env");
    fs.writeFileSync(copy, env(upstreamValue, openai, openai2));
    assert.equal(stack.quiet("domain", "dev", "secret", "import", copy, "--in-place").code, 0);
    assert.equal(
      fs.readFileSync(copy, "utf8"),
      env("UPSTREAM-TOKEN", "OPENAI-API-KEY-1", "OPENAI-API-KEY2"),
    );
    for (const name of ["UPSTREAM-TOKEN", "OPENAI-API-KEY-1", "OPENAI-API-KEY2"])
      assert.equal(stack.quiet("domain", "dev", "secret", "rm", name).code, 0);
  });

  it("fail closed: with the secrets proxy down its hosts are refused, not passed around it; a removed secret is a name again", async () => {
    stack.step("the secrets proxy stops; a secret is removed");
    const count = upstream().length;
    // (It runs as the proxies' user under sudo, whose pid is the one recorded: as root, end
    // the proxy itself.)
    assert.equal(
      stack.inRoot(
        [
          "bash",
          "-c",
          'pkill -TERM -P $(node -e \'console.log(JSON.parse(require("fs").readFileSync("/var/lib/desolate-proxies/domains/dev/secrets-proxy.json")).pid)\') && sleep 1',
        ],
        { root: true },
      ).code,
      0,
    );
    const down = curl(
      "dev/w1",
      "https://api.example.test/down -H 'Authorization: Bearer MYAPP-API-KEY'",
    );
    assert.notEqual(down.code, 0);
    // The proxy answers before it writes its log line: wait for the line, a few seconds at most.
    const onRecord = () =>
      log("dev").some(
        (e) => e.verdict === "refused" && /secrets proxy is not running/.test(e.reason ?? ""),
      );
    for (let i = 0; i < 20 && !onRecord(); i++) await new Promise((r) => setTimeout(r, 250));
    assert.ok(
      onRecord(),
      `refused, with the reason on record; the log's last entries: ${JSON.stringify(log("dev").slice(-4))}`,
    );
    assert.equal(
      upstream().length,
      count,
      "nothing reached the upstream: not the value, and not the name in its place",
    );
    // A workspace start brings the domain's secrets proxy back, though the port it would have is
    // taken as it starts (on every address, where a look at loopback alone does not see it): the
    // next free one, at once.
    const taken = "TCP4-LISTEN:22000,reuseaddr,fork";
    stack.inRoot(["bash", "-c", `setsid socat ${taken} /dev/null >/dev/null 2>&1 & sleep 1`]);
    assert.equal(stack.quiet("stop", "dev/w1").code, 0);
    assert.equal(stack.quiet("start", "dev/w1").code, 0);
    curl("dev/w1", "https://api.example.test/back -H 'Authorization: Bearer MYAPP-API-KEY'");
    assert.deepEqual([last().path, last().authorization], ["/back", `Bearer ${VALUE}`]);
    const its = stack.inRoot(
      [
        "bash",
        "-c",
        `cat /var/lib/desolate-proxies/domains/dev/secrets-proxy.json; grep -c '127.0.0.1:22000.*already in use' /var/lib/desolate/proxy/logs/secrets-dev.log; pkill -f '[T]CP4-LISTEN:22000'`,
      ],
      { root: true },
    ).stdout;
    assert.match(
      its,
      /"port": ?22(?!000)\d{3}\b[^]*^1$/m,
      "control: the first one ended on the taken port",
    );
    assert.match(
      stack.inRoot(
        ["bash", "-c", "grep -c wrong-value /var/lib/desolate-proxies/secrets/dev.json; true"],
        { root: true },
      ).stdout,
      /^0/,
    );
    for (const name of ["MYAPP-API-KEY", "MYAPP-TOKEN-TWO"])
      assert.match(
        stack.desolate("domain", "dev", "secret", "rm", name).stdout,
        /is no longer held for the domain dev/,
      );
    assert.match(stack.quiet("domain", "dev", "secret", "list").stdout, /has no secrets/);
    assert.equal(
      stack.inRoot(
        [
          "bash",
          "-c",
          "grep -c s3cr3t /var/lib/desolate-proxies/secrets/dev.json; ls /var/lib/desolate-proxies/domains/dev/secrets-proxy.json 2>&1 | grep -c 'No such file'",
        ],
        { root: true },
      ).stdout,
      "0\n1\n",
      "the value is gone from the root, and the secrets proxy with it",
    );
    const after = curl(
      "dev/w1",
      "--cacert /workspaces/upstream.crt https://api.example.test/after -H 'Authorization: Bearer MYAPP-API-KEY'",
    );
    assert.equal(
      after.stdout.trim(),
      "upstream https host=api.example.test path=/after",
      "end-to-end TLS again",
    );
    assert.equal(last().authorization, "Bearer MYAPP-API-KEY");
  });

  it("a removed domain's secrets and network rules go with it: one made again with its name has none", () => {
    stack.step("a removed domain's secrets and rules");
    const files = () =>
      stack
        .inRoot(
          [
            "bash",
            "-c",
            "ls /var/lib/desolate-proxies/secrets/gone.json /var/lib/desolate-proxies/secrets/gone.index.json /var/lib/desolate-proxies/domains/gone/policy.json 2>/dev/null | wc -l",
          ],
          { root: true },
        )
        .stdout.trim();
    assert.equal(stack.quiet("domain", "create", "gone").code, 0);
    const set = withStdin(
      `${VALUE}\n`,
      "domain",
      "gone",
      "secret",
      "set",
      "MYAPP-GONE-KEY",
      "--hosts",
      "api.example.test",
      "--headers",
      "authorization",
    );
    assert.equal(set.code, 0, set.stderr);
    assert.equal(stack.quiet("domain", "gone", "net", "allow", "api.example.test").code, 0);
    assert.equal(files(), "3", "control: its secret, its index and its rules are in the root");
    const removed = stack.desolate("rm", "gone");
    assert.equal(removed.code, 0, removed.stderr);
    assert.equal(files(), "0");
    assert.equal(stack.quiet("domain", "create", "gone").code, 0);
    assert.match(
      stack.quiet("domain", "gone", "secret", "list").stdout,
      /^the domain gone has no secrets\./,
    );
    const rules = JSON.parse(stack.quiet("domain", "gone", "net", "show", "--json").stdout);
    assert.deepEqual([rules.mode, rules.hosts], ["open", []], "the default rules");
    assert.equal(
      stack.inRoot(["test", "-f", "/var/lib/desolate-proxies/secrets/dev.index.json"], {
        root: true,
      }).code,
      0,
      "control: another domain's secrets stay",
    );
    assert.equal(stack.quiet("rm", "gone").code, 0);
  });

  it("a domain's secrets copied to another whole: refused whole on a name it has, then every one but those excluded, values never leaving the root", () => {
    stack.step("copying every secret of a domain to another");
    const COPIED = "c0pied-value-7a6b5c4d";
    const set = (domain: string, name: string, value: string, host: string) =>
      withStdin(
        `${value}\n`,
        "domain",
        domain,
        "secret",
        "set",
        name,
        "--hosts",
        host,
        "--headers",
        "authorization",
      );
    assert.equal(stack.quiet("domain", "create", "src").code, 0);
    assert.equal(set("src", "MYAPP-COPY-KEY", COPIED, "api.example.test").code, 0);
    assert.equal(set("src", "MYAPP-COPY-OFF", COPIED, "other.example.test").code, 0);
    assert.equal(stack.quiet("domain", "src", "secret", "off", "MYAPP-COPY-OFF").code, 0);
    assert.equal(set("src", "MYAPP-COPY-HELD", COPIED, "api.example.test").code, 0);
    assert.equal(set("two", "MYAPP-COPY-HELD", VALUE, "api.example.test").code, 0);
    const names = (domain: string) =>
      (
        JSON.parse(stack.quiet("domain", domain, "secret", "list", "--json").stdout) as {
          name: string;
        }[]
      )
        .map((secret) => secret.name)
        .join(" ");
    // Refused whole: a name the domain holds, an excluded name the other does not have, the
    // same domain. Each leaves its secrets as they were.
    const held = stack.desolate("domain", "two", "secret", "copy", "--all", "--from", "src");
    assert.equal(held.code, 1, held.stdout);
    assert.match(held.stderr, /has a secret named MYAPP-COPY-HELD already, so nothing was copied/);
    const typo = stack.desolate(
      "domain",
      "two",
      "secret",
      "copy",
      "--all",
      "--from",
      "src",
      "--exclude",
      "MYAPP-COPY-HELT",
    );
    assert.equal(typo.code, 1, typo.stdout);
    assert.match(
      typo.stderr,
      /the domain src has no secret named MYAPP-COPY-HELT, so nothing was copied/,
    );
    const same = stack.desolate("domain", "two", "secret", "copy", "--all", "--from", "two");
    assert.equal(same.code, 64, same.stdout);
    assert.match(same.stderr, /'two' is not another domain/);
    assert.equal(names("two"), "MYAPP-COPY-HELD", "nothing was copied by a refusal");
    // Every one but the one excluded: its own value stays, the others carry theirs, and an
    // off one stays off.
    const copied = stack.desolate(
      "domain",
      "two",
      "secret",
      "copy",
      "--all",
      "--from",
      "src",
      "--exclude",
      "MYAPP-COPY-HELD",
    );
    assert.equal(copied.code, 0, copied.stderr);
    assert.ok(
      !copied.stdout.includes(COPIED) && !copied.stderr.includes(COPIED),
      "no value printed",
    );
    assert.equal(names("two"), "MYAPP-COPY-HELD MYAPP-COPY-KEY MYAPP-COPY-OFF");
    assert.equal(
      stack.quiet("domain", "two", "secret", "show", "MYAPP-COPY-HELD").stdout.trim(),
      VALUE,
    );
    assert.equal(
      stack.quiet("domain", "two", "secret", "show", "MYAPP-COPY-KEY").stdout.trim(),
      COPIED,
    );
    assert.match(
      stack.quiet("domain", "two", "secret", "list").stdout,
      /^MYAPP-COPY-OFF {2}-> {2}other\.example\.test {2}\(headers: authorization\) {2}\[OFF\]$/m,
    );
    // The copy is the domain's own: its running workspace sends the name and the host gets the value.
    const sent = curl(
      "two/w1",
      "https://api.example.test/copied -H 'Authorization: Bearer MYAPP-COPY-KEY'",
    );
    assert.equal(
      sent.stdout.trim(),
      "upstream https host=api.example.test path=/copied",
      sent.stdout,
    );
    assert.equal(
      last().authorization,
      `Bearer ${COPIED}`,
      "the upstream received the copied value",
    );
    assert.equal(stack.quiet("rm", "src").code, 0);
  });

  it("the transcript reads as reviewed", () => {
    stack.checkTranscript("t2-07-secrets");
  });
});
