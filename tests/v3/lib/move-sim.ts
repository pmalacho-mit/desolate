// One end of a move with no stack under it, for host/move.ts as it is: what it takes from
// host/stack.ts and host/workspaces.ts, over a file for the root's records and mount views for
// VMs. Its own `node --import` puts it in their place; run, it is that end's `desolate`
// (tests/v3/t2/27-move-stages.test.ts makes the two ends, and the ssh between them).
//
//   desolate domain <d> ... | box-end ... | start <d>/<w> | running <vm> <yes|no>
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const HOST = "/desolate/release/host";
const END = process.env.DESOLATE_HOME!;
const SELF = import.meta.url;
registerHooks({
  resolve: (name, context, next) =>
    context.parentURL?.includes(`${HOST}/`) && /\/(stack|workspaces)\.ts$/.test(name)
      ? { url: SELF, shortCircuit: true }
      : next(name, context),
});
const move = () => import(`${HOST}/move.ts`);

type Vm = { status: string; labels: Record<string, string>; shares: Record<string, string> };
type Domain = { title: string; repos: string[]; workspaces: { workspace: string; vm: string }[] };
type Records = { domains: Record<string, Domain>; vms: Record<string, Vm> };
const FILE = `${END}/records.json`;
export const records = (change?: (r: Records) => void): Records => {
  const now = JSON.parse(fs.readFileSync(FILE, "utf8"));
  if (!change) return now;
  change(now);
  fs.writeFileSync(`${FILE}.${process.pid}`, JSON.stringify(now));
  fs.renameSync(`${FILE}.${process.pid}`, FILE);
  return now;
};
const waits = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Until the mover is being removed, which takes a second more: a program in it ends first. */
const dying = `${END}/dying`;

/** A command in a "VM": its own /workspaces, /desolate/cache and /tmp. */
const inVm = (name: string, argv: string[], root: boolean) => {
  const { shares } = records().vms[name]!;
  const tmp = `${END}/tmp/${name}`;
  fs.mkdirSync(tmp, { recursive: true });
  const mounts = Object.entries({ ...shares, "/tmp": tmp });
  const script = `${mounts.map(([at, from]) => `mount --bind '${from}' '${at}'`).join("; ")}; cd /
    ${root ? "" : 'exec setpriv --reuid=desolate --regid=desolate --clear-groups env HOME=/tmp "$@"'}
    exec "$@"`;
  return spawn("sudo", ["unshare", "-m", "bash", "-c", script, "_", ...argv]);
};
const vms = {
  kind: "fake",
  info: async (name: string) => ({
    name,
    status: records().vms[name]?.status ?? "missing",
    labels: records().vms[name]?.labels ?? {},
  }),
  list: async () => Promise.all(Object.keys(records().vms).map((name) => vms.info(name))),
  create: async (spec: { name: string; labels: Vm["labels"]; shares: Shares }) => {
    fs.rmSync(dying, { force: true });
    const shares = Object.fromEntries(spec.shares.map((s) => [s.guest, s.host]));
    records((r) => (r.vms[spec.name] = { status: "stopped", labels: spec.labels, shares }));
  },
  start: async (name: string) => void records((r) => (r.vms[name]!.status = "running")),
  stop: async (name: string) => void records((r) => (r.vms[name]!.status = "stopped")),
  destroy: async (name: string) => {
    if (process.env.SLOW) {
      fs.writeFileSync(dying, "");
      await waits(1000);
    }
    records((r) => delete r.vms[name]);
  },
  spawn: (name: string, argv: string[]) => inVm(name, argv, name === ROOT_VM),
  exec: async (name: string, argv: string[], options: { root?: boolean; input?: string } = {}) => {
    if (argv.join().includes("drop_caches")) return { code: 0, stdout: "", stderr: "" };
    while (process.env.SLOW && argv.includes("stayed") && !fs.existsSync(dying)) await waits(20);
    const child = inVm(name, argv, options.root ?? name === ROOT_VM);
    child.stdin.end(options.input ?? "");
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const code: number = await new Promise((done) => child.on("close", (c) => done(c ?? 1)));
    return { code, stdout, stderr };
  },
};
type Shares = { guest: string; host: string }[];

// host/stack.ts
export const ROOT_VM = "root";
export const backend = () => vms;
export const ensureProxyUser = async () => {};
export const changeSecrets = async () => {};
export const revealSecret = async () => "made-up";
type Asked = { slug?: string; domain?: string; title?: string; repo?: string; name?: string };
export const rootctl = async (op: string, asked: Asked) => {
  const of = asked.slug ?? asked.domain ?? "";
  if (op === "domain.list")
    return { domains: Object.entries(records().domains).map(([slug, d]) => ({ slug, ...d })) };
  if (op === "domain.show") return { slug: of, ...records().domains[of]! };
  if (op === "secret.list") return [];
  if (op === "net.policy") return { mode: "log", hosts: [], heldMiB: null };
  if (op === "domain.create") {
    fs.mkdirSync(`${END}/domains/${of}/repos`, { recursive: true });
    fs.mkdirSync(`${END}/domains/${of}/cache/carried`, { recursive: true });
    records((r) => (r.domains[of] = { title: asked.title!, repos: [], workspaces: [] }));
  }
  if (op === "domain.add-repo")
    records(({ domains }) => {
      const { repos } = domains[of]!;
      if (!repos.includes(asked.repo!)) repos.push(asked.repo!);
    });
  if (op === "workspace.plan") {
    const checkouts = [{ repo: "acme/web", kind: "main" }];
    const one = { workspace: asked.name!, vm: `vm-${asked.name}`, env: null, checkouts };
    records((r) => r.domains[of]!.workspaces.push(one));
  }
  return {};
};

// host/workspaces.ts
export const specOf = (w: { vm: string; domain: string; workspace: string }) => ({
  name: w.vm,
  labels: { domain: w.domain, title: `${w.domain}/${w.workspace}` },
  shares: [
    { guest: "/workspaces", host: `${END}/domains/${w.domain}/repos` },
    { guest: "/desolate/cache", host: `${END}/domains/${w.domain}/cache` },
  ],
});
export const stackDefaults = () => ({});
export const forgetLooks = () => fs.rmSync(`${END}/looks`, { force: true });
export const remove = async (target: string) => {
  const [domain, workspace] = target.split("/") as [string, string];
  records(({ domains }) => {
    const all = domains[domain]!.workspaces;
    domains[domain]!.workspaces = all.filter((w) => w.workspace !== workspace);
  });
};
export const stop = async (target: string) => vms.stop(`vm-${target.split("/")[1]}`);
export const start = async (target: string, out = (_: string) => {}) => {
  const [domain, workspace] = target.split("/") as [string, string];
  if (!records().domains[domain]) throw new Error(`there is no domain ${domain}`);
  (await move()).refuseAway(domain);
  if (fs.existsSync(`${END}/no-start`)) throw new Error("no room for it");
  await vms.create(specOf({ vm: `vm-${workspace}`, domain, workspace }));
  await vms.start(`vm-${workspace}`);
  out(`workspace ${target} is up`);
};
export const up = async (domain: string, { name }: { name: string }) => {
  await rootctl("workspace.plan", { domain, name });
  try {
    await start(`${domain}/${name}`);
  } catch (error) {
    records((r) => (r.domains[domain]!.workspaces = []));
    throw error;
  }
};

const main = async () => {
  const [verb, ...rest] = process.argv.slice(2);
  const say = (line: string) => console.log(line);
  try {
    if (verb === "list") return process.exit();
    if (verb === "status") say(records().vms[rest[0]!]!.status);
    else if (verb === "box-end") await (await move()).boxEnd(rest, say);
    else if (verb === "start") await start(rest[0]!, say);
    else if (verb === "running") await (rest[1] === "yes" ? vms.start : vms.stop)(rest[0]!);
    else
      await (
        await move()
      ).moveCommand(
        rest.filter((word) => !word.startsWith("--") && word !== "den"),
        {
          ...{ stop: true, to: rest.includes("--to") ? "den" : undefined },
          "without-box": rest.includes("--without-box"),
        },
        say,
      );
    process.exit();
  } catch (error) {
    const { message, fix, code } = error as Error & { fix?: string; code?: number };
    console.error(`desolate: ${message}\n  fix: ${fix}`);
    process.exit(typeof code === "number" ? code : 1);
  }
};
// (Not waited for here: what it imports waits for this file.)
if (process.argv[1] === fileURLToPath(SELF)) void main();
