// The Linux machines a domain can be sent to (`desolate box`): each runs a desolate of its own
// (host/box/setup.sh), as the ordinary user `desolate`. It is set up once over the person's own
// ssh; after that it is reached with a key made for it here, and the host key it had that once,
// and with nothing else of the person's.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, meant, refuse } from "../shared/exit.ts";
import { readJson, writeJson } from "../shared/json.ts";
import { isSlug } from "../shared/names.ts";
import { printable, printableLines } from "../shared/text.ts";
import { because as shown } from "./failures.ts";
import { paths, RELEASE_DIR } from "./paths.ts";
import { retiredAt } from "./retired.ts";
import { attachFiltered } from "./vm/attach.ts";
import { channelsIn } from "./vm/lima.ts";
import { runStreamed } from "./vm/stream.ts";
import type { Expect, Invoke } from "../../suede.nests/dsl.import.meta.vitest.ts";

type Out = (line: string) => void;
/** `release`: which desolate it was last brought up to. */
type Box = { host: string; port: string; target: string; release?: string };
/** `because`, each line of the other end's, or of a file's name, marked as said by another: one that
 *  begins as desolate's own ("desolate: ", "  fix: ") is not read for it, here or on the card. */
export const because = (...of: Parameters<typeof shown>) => shown(...of).replaceAll("\n", "\n  | ");

const DIR = path.join(paths.state, "boxes");
const at = (name: string, file: string) => path.join(DIR, name, file);
const names = () => (fs.existsSync(DIR) ? fs.readdirSync(DIR).sort() : []);
const boxOf = (name: string) => readJson<Box | null>(at(name, "box.json"), null);
/** Those a domain can be sent to, by name alone. */
export const boxesReady = () => names().filter((name) => boxOf(name));

/** How ssh reaches a box: a person's ssh configuration, keys, agent and known hosts have no part in
 *  it. `shared`: the name of a connection that others of that name may use. */
const optionsOf = (name: string, box = boxOf(name), shared = "") => {
  if (!box)
    refuse(
      `there is no box '${name}'${meant(name, names())}`,
      `desolate box add ${name} <user>@<host>`,
      EXIT.usage,
    );
  return {
    ...{ HostName: box!.host, Port: box!.port, User: "desolate" },
    ...{ IdentityFile: at(name, "key"), IdentitiesOnly: "yes", IdentityAgent: "none" },
    ...{ UserKnownHostsFile: at(name, "host"), GlobalKnownHostsFile: "/dev/null" },
    ...{ StrictHostKeyChecking: "yes", HostKeyAlias: "box", BatchMode: "yes" },
    ...(shared ? { ControlPath: at(name, shared) } : {}),
    // A line that has gone is known in half a minute, and what waits on it ends.
    ...{ ConnectTimeout: "20", ServerAliveInterval: "10", ServerAliveCountMax: "3" },
  };
};
export const sshTo = (name: string, box = boxOf(name), shared = ""): string[] => [
  ...["-F", "none"],
  ...Object.entries(optionsOf(name, box, shared)).flatMap(([k, v]) => ["-o", `${k}="${v}"`]),
  "box",
];

/** The daemon's held connection to each box (lima.ts channelsIn, as to a VM), and the one thing it
 *  reaches there: the socket of the box's own daemon, whose user setup.sh makes. */
export const boxChannels = () =>
  channelsIn(
    DIR,
    () => process.env,
    10_000,
    async (name) =>
      [
        `Host lima-${name}`,
        ...Object.entries(optionsOf(name)).map(([key, value]) => `  ${key} "${value}"`),
        // (An editor's page is 30 MB of scripts as its server sends it, a third of that so.)
        "  Compression yes",
        "",
      ].join("\n"),
    true,
  );
export const BOX_DAEMON = "/var/lib/desolate/.desolate/state/daemon.sock";

/** `desolate`'s arguments as one line for the box's shell. */
export const quoted = (args: string[]) =>
  args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");

declare namespace quoted {
  export type Words = Expect<
    Invoke<typeof quoted, [["a b", "$x", "it's"]]>,
    "=",
    "'a b' '$x' 'it'\\''s'"
  >;
}

/** The box's desolate, as its shell is to run it: told when editors' tokens were last retired here,
 *  so that one started there is made after that (retired.ts). */
export const DESOLATE = () => `${retiredAt() ? `DESOLATE_RETIRED=${retiredAt()} ` : ""}desolate`;

/** What a box said, a line each, marked as its own; but for each thing its doctor found right. */
const said = (name: string, out: Out) => (line: string) =>
  /^\s*(ok\s|$)/.test(line) || out(`  ${name}: ${printable(line, 500)}`);
/** A command there, its lines shown as they come (few: more is no box of ours), or why it failed. */
const told = async (name: string, command: string, out: Out, stdinFrom?: string) => {
  const how = { lines: said(name, out), maxBytes: 1 << 20, stdinFrom };
  return runStreamed("ssh", [...sshTo(name), command], how);
};

const inRelease = (dir: string) =>
  (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((file) => !file.startsWith(".git/") && fs.lstatSync(path.join(dir, file)).isFile())
    .sort();
const sumOf = (dir: string, named = "") => {
  const sum = createHash("sha256");
  for (const file of inRelease(dir))
    sum.update(named && `${file}\0`).update(fs.readFileSync(path.join(dir, file)));
  return sum.digest("hex");
};
/** This desolate: every file of it. */
export const releaseSum = () => sumOf(RELEASE_DIR, "named");
/** What setup.sh installs, as it says it (`cat * | sha256sum`). */
export const setupSum = () => sumOf(path.join(RELEASE_DIR, "host/box"));

const packed = (name: string) => {
  const archive = at(name, "release.tar.gz");
  const did = spawnSync("tar", ["-czf", archive, "--exclude", "./.git", "-C", RELEASE_DIR, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (did.status !== 0) refuse(because("desolate was not packed", "tar", `${did.stderr}`), "df -h");
  return archive;
};

/** A box's desolate, up: after a restart nothing runs there. (Two asked at once are one's turn.) */
const UP = `flock ~/.up sh -c 'desolate list >/dev/null 2>&1 || desolate bootstrap'`;

/** The box ready to be asked for a move: its desolate up, and brought up to this Mac's if it is
 *  not, as desolate's own user there, with no sudo, unless what that installs has changed. The
 *  workspaces there run on. `lost`: what else there is to do, if it is not reached. */
export const ready = async (name: string, out: Out, lost = "") => {
  const [is, box] = [releaseSum(), boxOf(name)];
  const old = box?.release !== is;
  if (old) out(`bringing desolate on ${name} up to this Mac's (minutes, if its VMs' base is new)`);
  const archive = old ? packed(name) : undefined;
  // (A line that goes leaves half an archive, which is not opened.)
  const put = `[ "$(cut -d' ' -f3 /usr/local/share/desolate/setup)" = ${setupSum()} ] || exit 9; cat >~/release && tar -tzf ~/release >/dev/null && tar -xzf ~/release -C /srv/desolate/release && rm ~/release && desolate bootstrap`;
  const did = await told(name, old ? put : UP, out, archive);
  if (archive) fs.rmSync(archive);
  if (did.code === 255)
    refuse(
      because(`the box ${name} was not reached`, "box", did.stderr),
      `the same again, once it is${lost}`,
    );
  if (old && did.code === 9)
    refuse(
      `this desolate sets a box up otherwise than ${name} was, which takes your sudo there`,
      `desolate box add ${name} ${box!.target}, then the same again`,
    );
  if (did.code !== 0)
    refuse(because(`desolate on ${name} did not come up`, "box", did.stderr), "the same again");
  if (old) writeJson(at(name, "box.json"), { ...boxOf(name), release: is });
};

/** What is asked of a workspace whose domain is on a box (move.ts `boxWith`), asked there by the
 *  same words. */
export const there = async (name: string, args: string[], out: Out) => {
  if (args[0] === "exec" || args[0] === "agent") return run(name, args);
  const starts = args[0] === "start";
  const did = await told(name, `${starts ? `${UP} && ` : ""}${DESOLATE()} ${quoted(args)}`, out);
  if (did.code !== 0)
    refuse(because(`the box ${name}`, "box", did.stderr), "the same again, once that is right");
  // (So that the dashboard has it at once, and not when it next looks.)
  if (starts) await (await import("./daemon-client.ts")).boxAnswers(name);
  return EXIT.ok;
};

/** The person's own ssh, but with none of their agent or display to use from there. */
const ALONE = ["-a", "-x"];
const add = async (name: string, target: string, out: Out) => {
  if (!isSlug(name) || !/^[A-Za-z0-9_][\w.-]*@[A-Za-z0-9][\w.:-]*$/.test(target))
    refuse("which box, and where?", "desolate box add den you@192.168.1.20", EXIT.usage);
  fs.mkdirSync(path.join(DIR, name), { recursive: true, mode: 0o700 });
  const key = at(name, "key");
  if (!fs.existsSync(key))
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "desolate", "-f", key]);
  const failed = () => refuse(`${target} was not set up`, `desolate box add ${name} ${target}`);
  out(`sending desolate to ${target}, as you`);
  const archive = packed(name);
  const file = fs.openSync(archive, "r");
  const unpack =
    "rm -rf ~/desolate-setup && mkdir ~/desolate-setup && tar -xz -C ~/desolate-setup && cat /etc/ssh/ssh_host_ed25519_key.pub";
  const did = spawnSync("ssh", [...ALONE, target, unpack], {
    ...{ stdio: [file, "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 },
  });
  if (did.stderr) out(printableLines(did.stderr.trim()));
  const hostKey = /^ssh-ed25519 [A-Za-z0-9+/=]+/.exec(did.stdout ?? "");
  fs.closeSync(file);
  fs.rmSync(archive);
  if (!hostKey) failed();
  out(`setting it up: its sudo may ask for your password there, which desolate does not see`);
  const pub = fs.readFileSync(`${key}.pub`, "utf8").trim();
  const setup = [
    "cd ~/desolate-setup && sudo bash host/box/setup.sh",
    "sudo -u desolate mkdir -p -m 700 /var/lib/desolate/.ssh",
    `echo 'restrict,pty,port-forwarding ${pub}' | sudo -u desolate tee /var/lib/desolate/.ssh/authorized_keys >/dev/null`,
  ].join(" && ");
  if ((await attachFiltered("ssh", [...ALONE, "-t", target, setup])) !== 0) failed();
  const real = spawnSync("ssh", ["-G", target], { encoding: "utf8" }).stdout;
  const told = (word: string) => new RegExp(`^${word} (.+)$`, "m").exec(real)![1]!;
  fs.writeFileSync(at(name, "host"), `box ${hostKey![0]}\n`);
  writeJson(at(name, "box.json"), { host: told("hostname"), port: told("port"), target });
  await ready(name, out);
  if (!(await (await import("./daemon-client.ts")).boxAnswers(name)))
    out(
      `! its editors and dev servers will not open in this Mac's browser: what desolate runs on ${name} was not reached through its sshd. If /etc/ssh/sshd_config there has AllowStreamLocalForwarding or DisableForwarding, change that, then the same again`,
    );
  out(`the box ${name} is ready. next: desolate domain <domain> send --to ${name}`);
};

/** The box's own desolate, on this terminal. */
const run = (name: string, args: string[]) =>
  attachFiltered("ssh", [
    ...(process.stdin.isTTY && process.stdout.isTTY ? ["-t"] : []),
    ...[...sshTo(name), `${DESOLATE()} ${quoted(args)}`],
  ]);

export const boxCommand = async (
  [verb, name = "", target = ""]: string[],
  rest: string[] | null,
  out: Out,
): Promise<number> => {
  if (verb === "add") await add(name, target, out);
  else if (verb === "run") return run(name, rest ?? []);
  else if (verb === "remove") {
    const { target: was } = boxOf(name) ?? (sshTo(name) as never);
    const { awayOn } = await import("./move.ts");
    const there = awayOn(name);
    if (there.length)
      refuse(`${there.join(", ")} is there`, `desolate domain ${there[0]} bring`, EXIT.busy);
    fs.rmSync(path.join(DIR, name), { recursive: true });
    out(`forgot ${name}. What is on ${was} stays: desolate destroy --all there removes it.`);
  } else {
    for (const box of names()) out(`${box}  ${boxOf(box)?.target ?? "(not set up)"}`);
    if (!names().length) out("no boxes. Add one: desolate box add <name> <user>@<host>");
  }
  return EXIT.ok;
};
