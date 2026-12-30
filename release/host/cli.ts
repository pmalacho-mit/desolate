// The desolate command, on the host. It drives everything, holds no deploy key, and runs no
// git on desolate's repositories (P4).
import { forTerminal } from "../shared/text.ts";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  COMMANDS,
  helpFor,
  helpLines,
  helpText,
  parse,
  riskLines,
  VERBS,
} from "../shared/commands.ts";
import { EXIT, meant, Refusal, refuse } from "../shared/exit.ts";
import { parseRepo } from "../shared/names.ts";
import { openInBrowser } from "./browser.ts";
import type {
  Expect,
  Given,
  Invoke,
  Table,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { emptyHome, writeState } from "../.harness/home.ts";
import type { printed } from "../.harness/host-cli.ts";
import type { refusalOf } from "../.harness/refusal.ts";

const HELP = `desolate: develop in VMs of their own. A workspace per task, an editor inside it, every push through you.
On macOS only, for now: its VMs are Apple's (Lima's vz), on a Mac with Apple silicon.

${helpText()}

Recipes (scripts of these commands, for tasks you do often: an agent on a task, Claude Code, issues):
  ~/desolate/recipes/README.md. Tab completion names your domains and workspaces: echo 'source <(desolate completion)' >> ~/.zshrc

<command> --help shows that command's lines of this text, and runs nothing.
Every command that reads takes --json. Exit codes: 0 ok, 1 failed, 64 usage, 75 busy,
78 no person confirmed the push, 79 --expect did not match. (On the dashboard, an action
that ended 77 is a workspace's spawn or close the host refused.)`;

// Every line the CLI prints passes here: text another wrote (a branch, a path in a commit, a
// VM's error) never reaches the terminal as something it would act on (shared/text.ts).
const out = (line: string) => process.stdout.write(`${forTerminal(line)}\n`);
// (For the dashboard, by the one stream: why it failed is then read after all it said. What waits
// in stdout is passed by stderr, though both be one pipe.)
const err = (line: string) =>
  process[process.env.DESOLATE_PROGRESS === "dashboard" ? "stdout" : "stderr"].write(
    `${forTerminal(line)}\n`,
  );

/** Whether a command line asks for help: `--help` or `-h` anywhere before a `--`. Asked, the
 *  command does not run. (Every verb's flags take `--help`, and none acted on it: `desolate
 *  destroy --help` destroyed the stack.) After `--` the words are another program's, as in
 *  `desolate agent start acme/w1 -- npm --help`. */
const askedForHelp = (argv: string[]): boolean => {
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).some(
    (word) => word === "--help" || word === "-h",
  );
};

declare namespace askedForHelp {
  /** before `--` only */
  export type Reads = Table<
    typeof askedForHelp,
    [
      [[argv: ["destroy", "--help"]], true],
      [[argv: ["rm", "acme/w1", "-h"]], true],
      [[argv: ["domain", "acme", "net", "--help", "allow"]], true],
      [[argv: ["agent", "start", "acme/w1", "--name", "web", "--", "npm", "--help"]], false],
      [[argv: ["exec", "acme/w1", "--", "ls", "-h"]], false],
      [[argv: ["list", "--json"]], false],
      [[argv: ["domain", "create", "acme", "--title", "help"]], false],
    ]
  >;
}

const main = async (argv: string[]): Promise<number> => {
  const [first, ...rest] = argv;
  // What a Mac asks of a box as it moves a domain: a program's words, and no command of a person's.
  if (first === "box-end") {
    await (await import("./move.ts")).boxEnd(rest, out);
    return Number(process.exitCode ?? EXIT.ok);
  }
  const verb = first === "--version" ? "version" : first;
  // The command line, read by the verb's commands (shared/commands.ts).
  const read = () => parse([verb ?? "", ...rest]);
  // `desolate help <words>`: the commands those words find (shared/command-search.ts). With no
  // word to search by (`help -h`, `help the`), all of the help.
  const asked = verb === "help" ? rest.filter((word) => !word.startsWith("-")).join(" ") : "";
  const finding = asked ? await import("../shared/command-search.ts") : null;
  if (finding && finding.terms(asked).length) {
    const { search } = finding;
    const found = search(asked, 3);
    if (!found.length)
      refuse(
        `no command matches '${asked}'`,
        "desolate help   (every command, with what each is for)",
        EXIT.usage,
      );
    for (const c of found.map((id) => COMMANDS.find((each) => each.id === id)!))
      for (const line of [...helpLines(c), ...riskLines(c)]) out(line);
    return EXIT.ok;
  }
  if (!verb || verb === "help" || verb === "--help" || verb === "-h") {
    out(HELP);
    return verb ? EXIT.ok : EXIT.usage;
  }
  if (verb === "task" || verb === "factory")
    // Recipes now: scripts of ordinary desolate commands, to read, run and change.
    refuse(
      `'desolate ${verb}' is a recipe now`,
      verb === "task"
        ? 'release/recipes/claude.sh <domain> "<what to do>"   (or agent.sh, for any other program; see release/recipes/README.md)'
        : "release/recipes/issues.sh or release/recipes/suede.sh   (see release/recipes/README.md)",
      EXIT.usage,
    );
  if (!VERBS.has(verb))
    refuse(`desolate has no command '${verb}'${meant(verb, VERBS)}`, "desolate help", EXIT.usage);
  if (askedForHelp(rest)) {
    for (const line of helpFor(verb)) out(line);
    return EXIT.ok;
  }
  if (verb === "version") {
    read();
    out((await import("./bootstrap.ts")).versionOf());
    return EXIT.ok;
  }
  // Never bootstrapped: no stack to ask, and each command would say the root did not answer.
  // Bootstrap writes the config (stack.ts); a stack only stopped (down, a restart) has it.
  if (
    !["bootstrap", "doctor", "destroy", "settings", "completion"].includes(verb) &&
    (await import("./stack.ts")).config() === null
  )
    refuse(
      "desolate is not set up on this Mac yet: it was never bootstrapped here",
      "desolate bootstrap   (5 to 10 minutes the first time)",
    );
  if (verb === "box") {
    const { positionals, rest: command } = read();
    return (await import("./boxes.ts")).boxCommand(positionals, command, out);
  }
  // What is asked of a workspace whose domain is on a box is asked there.
  if (["start", "stop", "exec", "agent"].includes(verb)) {
    const target = String(read().positionals[verb === "agent" ? 1 : 0] ?? "");
    const { elsewhere } = await import("./move.ts");
    const code = await elsewhere(target.split("/")[0]!, [verb, ...rest], out);
    if (code !== null) return code;
  }
  if (verb === "bootstrap") {
    const { values } = read();
    const { bootstrap } = await import("./bootstrap.ts");
    await bootstrap(
      {
        forge: values.forge as string | undefined,
        forgeKnownHosts: values["forge-known-hosts"] as string | undefined,
      },
      out,
    );
    return EXIT.ok;
  }
  if (verb === "doctor") {
    const { values } = read();
    const { doctor } = await import("./bootstrap.ts");
    return (await doctor(out, values.json === true)) === 0 ? EXIT.ok : EXIT.failed;
  }
  if (verb === "destroy") {
    const { values } = read();
    const { destroy } = await import("./bootstrap.ts");
    return (await destroy({ all: values.all === true }, out)).length === 0 ? EXIT.ok : EXIT.failed;
  }
  if (verb === "clone") {
    const { values, positionals } = read();
    const { clone } = await import("./repos.ts");
    if (values.domain !== undefined && values["no-domain"] === true)
      refuse("--domain and --no-domain say opposite things", "give one of them", EXIT.usage);
    await clone(
      positionals[0],
      {
        push: values["no-push"] !== true && values.anonymous !== true,
        anonymous: values.anonymous === true,
        domain: values["no-domain"] === true ? false : (values.domain as string | undefined),
        byHand: values["keys-by-hand"] === true,
      },
      out,
      values.json === true,
    );
    return EXIT.ok;
  }
  if (verb === "fetch") {
    const { values, positionals } = read();
    const { fetch } = await import("./repos.ts");
    await fetch(positionals[0], out, values.json === true);
    return EXIT.ok;
  }
  if (verb === "keys") {
    const { values, positionals } = read();
    const { checkKeys, keys, renewKeys } = await import("./repos.ts");
    if (values.check === true && values.renew === true)
      refuse("--check and --renew are two commands", "give one of them", EXIT.usage);
    if (values.renew === true) {
      await renewKeys(positionals[0], out);
      return EXIT.ok;
    }
    if (values.check === true)
      return (await checkKeys(positionals[0], out, values.json === true)) ? EXIT.ok : EXIT.failed;
    await keys(positionals[0], out, values.json === true);
    return EXIT.ok;
  }
  if (verb === "repos") {
    const { values } = read();
    const { repos } = await import("./repos.ts");
    await repos(out, values.json === true);
    return EXIT.ok;
  }
  if (verb === "domain") {
    const { values, positionals } = read();
    const { domainCommand } = await import("./domains.ts");
    await domainCommand(positionals, values, out);
    return EXIT.ok;
  }
  if (verb === "net" && rest[0] === "log") {
    const { values, positionals } = read();
    const { netLog } = await import("./domains.ts");
    await netLog(positionals[1], values, out);
    return EXIT.ok;
  }
  if (verb === "up") {
    // `--` ends desolate's own flags: everything after it is an agent's command, started in
    // the workspace once it is up.
    const { values, positionals, rest: command } = read();
    const { up, sizeFlags } = await import("./workspaces.ts");
    await up(
      positionals[0],
      {
        name: values.name as string | undefined,
        checkouts: (values.checkout as string[] | undefined) ?? [],
        branch: values.branch as string | undefined,
        base: values.base as string | undefined,
        fetch: values.fetch === true,
        size: sizeFlags(values),
        startedBy: values["started-by"] as string | undefined,
        command: command ?? [],
      },
      out,
      values.json === true,
    );
    return EXIT.ok;
  }
  if ((verb === "status" || verb === "board") && rest.some((arg) => !arg.startsWith("-"))) {
    const { values, positionals } = read();
    const { status } = await import("./status.ts");
    await status(positionals[0], out, values.json === true, async () => {
      const { ports } = await import("./daemon-client.ts");
      return new Map((await ports().catch(() => [])).map((w) => [w.workspace, w.notes]));
    });
    return EXIT.ok;
  }
  if (verb === "list" || verb === "status" || verb === "board") {
    const { values, positionals } = read();
    const { list } = await import("./workspaces.ts");
    await list(out, values.json === true, positionals[0]);
    return EXIT.ok;
  }
  if (verb === "resize") {
    const { values, positionals } = read();
    const { resize, sizeFlags } = await import("./workspaces.ts");
    await resize(
      positionals[0],
      sizeFlags(values as { cpus?: string; memory?: string; disk?: string }),
      out,
    );
    return EXIT.ok;
  }
  if (verb === "stop" || verb === "start" || verb === "rm") {
    const { values, positionals } = read();
    const workspaces = await import("./workspaces.ts");
    if (verb === "rm")
      await workspaces.remove(positionals[0], out, {
        ifClean: values["if-clean"] === true,
        ifPushed: values["if-pushed"] === true,
        discard: values.discard === true,
      });
    else await (verb === "stop" ? workspaces.stop : workspaces.start)(positionals[0], out);
    return EXIT.ok;
  }
  if (verb === "offers") {
    const { values, positionals } = read();
    if (positionals[0] === "dismiss") {
      const [, domain, repo, branch] = positionals;
      if (!domain || !repo || !branch)
        refuse(
          "dismiss which offer?",
          "desolate offers dismiss <domain> <owner/repo> <branch>   (see desolate offers)",
          EXIT.usage,
        );
      const { rootctl } = await import("./stack.ts");
      await rootctl("offers.dismiss", { domain, repo, branch }, { quiet: true });
      out(
        `dismissed: ${domain} ${repo} ${branch} is no longer under "Needs you". The branch stays (desolate branches ${domain}); offering it again brings it back.`,
      );
      return EXIT.ok;
    }
    const { offers } = await import("./push.ts");
    await offers(positionals[0], out, values.json === true);
    return EXIT.ok;
  }
  if (verb === "branches") {
    const { values, positionals } = read();
    const { branches } = await import("./push.ts");
    await branches(positionals[0], out, values.json === true);
    return EXIT.ok;
  }
  if (verb === "review") {
    const { values, positionals } = read();
    if (values.against !== undefined && values.against !== "origin" && values.against !== "domain")
      refuse(
        `--against '${String(values.against)}' is not understood`,
        "--against origin (the remote's default branch, as the mirror has it) or --against domain (the domain's own copy of it)",
        EXIT.usage,
      );
    const { review } = await import("./push.ts");
    await review(
      values.diff === true ? [...positionals, "--diff"] : positionals,
      out,
      values.json === true,
      values.against === "domain" ? "domain" : "origin",
    );
    return EXIT.ok;
  }
  if (verb === "push") {
    read();
    const { push } = await import("./push.ts");
    return push(rest);
  }
  if (verb === "ui") {
    const { values } = read();
    const { ui, signinAddress } = await import("./daemon-client.ts");
    // One link for all three pages (signin.ts), each signed in until the browser quits: opened
    // (--open), or printed for a browser of your choosing (--link). Good once, for a minute.
    if (values.link === true) {
      out(await signinAddress());
      return EXIT.ok;
    }
    const shown = await ui();
    if (values.json === true) out(JSON.stringify(shown));
    else
      out(
        `dashboard    ${shown.dashboard}\napprovals    ${shown.approvals}\nto sign this browser in to every page at once: desolate ui --open (or --link, to print the link)`,
      );
    if (values.open === true) await openInBrowser(signinAddress);
    return EXIT.ok;
  }
  if (verb === "down") {
    if (read().positionals.length > 0)
      refuse(
        "desolate down takes no arguments: it stops every VM (and removes nothing)",
        "desolate down",
        EXIT.usage,
      );
    const { down } = await import("./bootstrap.ts");
    await down(out);
    return EXIT.ok;
  }
  if (verb === "settings") {
    const { values, positionals } = read();
    const { settings } = await import("./settings.ts");
    await settings(positionals, values.json === true, out);
    return EXIT.ok;
  }
  if (verb === "completion") {
    const fs = await import("node:fs");
    const { RELEASE_DIR } = await import("./paths.ts");
    process.stdout.write(fs.readFileSync(`${RELEASE_DIR}/completion.bash`, "utf8"));
    return EXIT.ok;
  }
  if (verb === "editor" && rest[0] === "defaults") {
    // desolate editor defaults [--json] | set <key> <value> | unset <key> | replace (stdin) | reset
    const { values, positionals } = read();
    const d = await import("./editor-defaults.ts");
    const [, action, key, ...value] = positionals;
    const how =
      "desolate editor defaults [--json] | set <setting> <value> | unset <setting> | replace (a JSON object on stdin) | reset";
    const said = async (settings: Record<string, unknown>) => {
      const done = await d.setDefaults(settings);
      out(
        `editor defaults saved: ${Object.keys(done.settings).length} setting(s); ${done.applied} of ${done.running} running editor(s) have them now (an open editor takes them when its tab is reloaded).`,
      );
    };
    if (action === undefined) {
      const now = d.editorDefaults();
      if (values.json === true) out(JSON.stringify(now));
      else {
        out(
          "Every workspace's editor starts from these. Its own settings, the project's devcontainer and the repository's .vscode/settings.json override them.",
        );
        for (const [k, v] of Object.entries(now)) out(`  ${k}: ${JSON.stringify(v)}`);
        if (!Object.keys(now).length) out("  (none)");
        out(`change: ${how}`);
      }
      return EXIT.ok;
    }
    if (action === "set") {
      if (!key || value.length === 0)
        refuse(
          "set which setting, to what?",
          "desolate editor defaults set workbench.colorTheme Dark+",
          EXIT.usage,
        );
      await said({ ...d.editorDefaults(), [key]: d.valueOf(value.join(" ")) });
      return EXIT.ok;
    }
    if (action === "unset") {
      if (!key)
        refuse("unset which setting?", "desolate editor defaults unset files.autoSave", EXIT.usage);
      const now = d.editorDefaults();
      delete now[key];
      await said(now);
      return EXIT.ok;
    }
    if (action === "replace") {
      let text = "";
      for await (const chunk of process.stdin) text += chunk;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        refuse(
          "that is not JSON",
          'desolate editor defaults replace <<< \'{"files.autoSave": "off"}\'',
          EXIT.usage,
        );
      }
      await said(d.checkDefaults(parsed));
      return EXIT.ok;
    }
    if (action === "reset") {
      await said({ ...d.BUILT_IN });
      return EXIT.ok;
    }
    refuse(`'editor defaults ${action}' is not understood`, how, EXIT.usage);
  }
  if (verb === "editor") {
    const { values, positionals } = read();
    const { editor } = await import("./workspaces.ts");
    let url = "";
    await editor(
      positionals[0],
      (line) => {
        url = /(http:\/\/\S+)/.exec(line)?.[1] ?? url;
        out(line);
      },
      values.json === true,
    );
    // The editor's token is its server's own, in the VM: no code here can stand for it, so
    // the address goes to the browser by a file (browser.ts), never by a command line.
    if (values.open === true && url) await openInBrowser(() => url);
    return 0;
  }
  if (verb === "approve") {
    const { values } = read();
    if (values.selftest === true) return (await import("./approver.ts")).selftest(out);
    if (values.web === true) {
      // The page's address carries this stack's token: it is the person's to open in a
      // browser on this Mac, and not to paste anywhere else.
      const { ensureDaemon, tokenAddressesSafe, signinAddress } =
        await import("./daemon-client.ts");
      await ensureDaemon();
      await tokenAddressesSafe();
      const address = (await import("./approve-web.ts")).approveAddress();
      out(`approvals    ${address}`);
      if (values.open === true) await openInBrowser(() => signinAddress("approvals"));
      return EXIT.ok;
    }
    const { approve } = await import("./push.ts");
    return approve(out, { squash: values.squash === true, replace: true });
  }
  if (verb === "events") {
    // JSON lines, one per event, until stopped: for a script to act on (events.ts says how
    // far each kind of event can be believed).
    const { values } = read();
    const replay = values.replay === undefined ? 0 : Number(values.replay);
    if (!Number.isInteger(replay) || replay < 0)
      refuse("--replay takes a number", "desolate events --replay 20", EXIT.usage);
    const { followEvents } = await import("./daemon-client.ts");
    // (A reader that stops reading is let go by the daemon, with a "lagged" line: this
    // process does not pile lines up either, it stops when stdout does.)
    process.stdout.on("error", () => process.exit(0));
    await followEvents(
      replay,
      (line) => process.stdout.write(`${forTerminal(line)}\n`),
      (resume) => process.stdout.once("drain", resume),
    );
    return EXIT.ok;
  }
  if (verb === "issues" || verb === "issue") {
    const { values, positionals } = read();
    const issues = await import("./issues.ts");
    if (verb === "issues") await issues.list(out, values.json === true);
    else if (positionals[0] === "publish" || positionals[0] === "refuse")
      await issues.decide(positionals[0], positionals[1], out);
    else
      refuse(
        "desolate issue what?",
        "desolate issues | desolate issue publish <id> | desolate issue refuse <id>",
        EXIT.usage,
      );
    return EXIT.ok;
  }
  if (verb === "agent") {
    // `--` ends desolate's own flags: everything after it is the agent's command.
    const agents = await import("./agent.ts");
    const { values, positionals, rest: command } = read();
    const [sub, where] = positionals;
    if (sub === "start")
      await agents.start(
        where,
        {
          name: values.name as string | undefined,
          checkout: values.checkout as string | undefined,
        },
        command ?? [],
        out,
        values.json === true,
      );
    else if (sub === "attach")
      return agents.attach(where, { name: values.name as string | undefined });
    else if (sub === "list") await agents.list(where, out, values.json === true);
    else if (sub === "stop")
      await agents.stop(
        where,
        { name: values.name as string | undefined, kill: values.kill === true },
        out,
      );
    else if (sub === "log")
      await agents.log(where, {
        name: values.name as string | undefined,
        all: values.all === true,
        lines: values.lines as string | undefined,
        since: values.since as string | undefined,
        raw: values.raw === true,
      });
    else
      refuse(
        "desolate agent what?",
        "desolate agent start|attach|list|log|stop <domain>/<workspace> [--name <n>]",
        EXIT.usage,
      );
    return EXIT.ok;
  }
  if (verb === "suede" && rest[0] === "changed") {
    const { values, positionals } = read();
    const { rootctl } = await import("./stack.ts");
    const changed = await rootctl(
      "suede.changed",
      { repo: positionals[1], to: positionals[2], from: values.from ?? null },
      { quiet: true },
    );
    if (values.json === true) out(JSON.stringify(changed));
    else
      for (const c of changed)
        out(
          `  ${c.dir}  ${c.remote ?? "(no remote)"} ${c.branch}  ${c.files.length ? `${c.files.length} file(s) changed` : "unchanged"}`,
        );
    return EXIT.ok;
  }
  if (verb === "upstream") {
    // suede's upstream, desolate's pinned copy, in the git VM; the push waits for approval.
    const { values, positionals } = read();
    const { upstreamCommand } = await import("./upstream.ts");
    return upstreamCommand(positionals, values, out);
  }
  if (verb === "notify") {
    read();
    await (await import("./notify.ts")).notify(out);
    return EXIT.ok;
  }
  if (verb === "git") {
    // A shell in the git VM, in a browser tab: the address carries this stack's token, and
    // is the person's to open on this Mac.
    const { values: gitValues, positionals: gitArgs } = read();
    const repo = gitArgs[0];
    if (repo !== undefined && !parseRepo(repo))
      refuse(`'${repo}' is not a repository`, "desolate git <owner/repo>", EXIT.usage);
    const { ensureGitVm, ensureGitClone } = await import("./git-vm.ts");
    await ensureGitVm(err);
    if (repo) await ensureGitClone(parseRepo(repo)!);
    const { ensureDaemon, tokenAddressesSafe, signinAddress } = await import("./daemon-client.ts");
    await ensureDaemon();
    await tokenAddressesSafe();
    const address = (await import("./git-web.ts")).gitAddress(repo);
    out(`git          ${address}`);
    if (gitValues.open === true) await openInBrowser(() => signinAddress("git", repo));
    return EXIT.ok;
  }
  if (verb === "host-key") {
    const { positionals } = read();
    if (!positionals[0])
      refuse(
        "which VM?",
        "desolate host-key <vm>   (desolate doctor names each VM whose key is not right)",
        EXIT.usage,
      );
    const { backend } = await import("./stack.ts");
    const b = backend();
    const vm = (await b.list()).find(
      (each) => each.name === positionals[0] || each.labels.title === positionals[0],
    );
    if (!vm || !b.forgetHostKey)
      refuse(
        `'${positionals[0] ?? ""}' is not one of this stack's VMs`,
        "desolate doctor (it names each VM whose key is not right)",
        EXIT.usage,
      );
    const title = vm.labels.title ?? vm.name;
    const target =
      vm.labels.domain && vm.labels.workspace ? `${vm.labels.domain}/${vm.labels.workspace}` : null;
    const workspaces = await import("./workspaces.ts");
    // A workspace is stopped and started as any is (the daemon lets go of its connections
    // and takes them up again); the root and git VMs are stopped by `down`.
    const up = vm.status === "running";
    if (up && !target)
      refuse(`${title} is running`, `desolate down, then desolate host-key ${title}`);
    if (up) await workspaces.stop(target!, out);
    await b.forgetHostKey(vm.name);
    out(
      `${title}: its ssh host key record forgotten. Its next start takes, once, the key it shows through its own Lima process, and gives it a new one, made in it`,
    );
    if (up) await workspaces.start(target!, out);
    else
      out(
        `start it: ${target ? `desolate start ${target}` : vm.labels.role === "git" ? "desolate git" : "desolate bootstrap"}`,
      );
    return EXIT.ok;
  }
  if (verb === "root" && rest[0] === "shell") {
    read();
    const { rootShell } = await import("./push.ts");
    return rootShell();
  }
  if (verb === "ports") {
    const { values, positionals } = read();
    const [only] = positionals;
    const { ports } = await import("./daemon-client.ts");
    const view = (await ports()).filter((w) => !only || w.workspace === only);
    if (only && !view.length)
      refuse(`no running workspace is named '${only}'`, "desolate ports   (each running one)");
    if (values.json === true) out(JSON.stringify(view));
    else if (view.length === 0) out("no workspace is running.");
    else
      for (const w of view) {
        out(w.workspace);
        if (w.forwarded.length === 0)
          out("  nothing is listening yet: start a dev server in it and its URL appears here");
        for (const f of w.forwarded) out(`  ${f.url}`);
        for (const r of w.reserved)
          out(
            `  port ${r.port} ${r.why.startsWith("listening in the workspace") ? "is NOT forwarded" : "is kept taken here"}: ${r.why}`,
          );
        for (const note of w.notes) out(`  note: ${note}`);
      }
    return EXIT.ok;
  }
  if (verb === "exec") {
    const { values, positionals, rest: command } = read();
    const { exec } = await import("./workspaces.ts");
    return exec(positionals[0], command ?? positionals.slice(1), {
      checkout: values.checkout as string | undefined,
      vm: values.vm === true,
    });
  }
  // A verb the help names, with a subcommand it does not (`desolate net frob`).
  refuse(`'desolate ${argv.join(" ")}' is not understood`, `desolate ${verb} --help`, EXIT.usage);
};

declare namespace main {
  /** the help, asked for (exit 0) or for want of a verb (exit 64, a usage error) */
  export type Help = [
    Expect<Invoke<typeof printed, [run: typeof main, args: [argv: ["help"]]]>["value"], "=", 0>,
    Expect<
      Invoke<typeof printed, [run: typeof main, args: [argv: ["help"]]]>["stdout"],
      "startsWith",
      "desolate: develop in VMs of their own."
    >,
    Expect<Invoke<typeof printed, [run: typeof main, args: [argv: []]]>["value"], "=", 64>,
    Expect<
      Invoke<typeof printed, [run: typeof main, args: [argv: ["help", "--help"]]]>["stdout"],
      "startsWith",
      "desolate: develop in VMs of their own."
    >,
    Expect<
      Invoke<typeof printed, [run: typeof main, args: [argv: ["help", "the"]]]>["stdout"],
      "startsWith",
      "desolate: develop in VMs of their own."
    >,
  ];
  /** `help <words>`: the commands they find, or a usage error that says how to see them all */
  export type HelpFinds = [
    Expect<
      Invoke<
        typeof printed,
        [run: typeof main, args: [argv: ["help", "import", "my", ".env"]]]
      >["stdout"],
      "startsWith",
      "  desolate domain <domain> secret import"
    >,
    Expect<
      Invoke<
        typeof printed,
        [
          run: typeof main,
          args: [argv: ["help", "remove", "a", "domain", "with", "its", "secrets"]],
        ]
      >["stdout"],
      "includes",
      "      ! cannot be undone: Deletes the domain's clones"
    >,
    Expect<
      Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["help", "zebra", "quartz"]]]>,
      "=",
      {
        message: "no command matches 'zebra quartz'";
        fix: "desolate help   (every command, with what each is for)";
        code: 64;
      }
    >,
  ];
  /** what is refused before anything is asked of a VM or the root, on a stack bootstrapped
   *  once: each a usage error (exit 64) that names the spelling that works */
  export type Refuses = Given<
    [Invoke<typeof writeState, [name: "config.json", text: "{}"]>],
    [
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["nosuchverb"]]]>,
        "=",
        { message: "desolate has no command 'nosuchverb'"; fix: "desolate help"; code: 64 }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["ls", "--help"]]]>,
        "=",
        {
          message: "desolate has no command 'ls': did you mean list?";
          fix: "desolate help";
          code: 64;
        }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["host-key"]]]>,
        "=",
        {
          message: "which VM?";
          fix: "desolate host-key <vm>   (desolate doctor names each VM whose key is not right)";
          code: 64;
        }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["net", "frob"]]]>,
        "=",
        { message: "'desolate net frob' is not understood"; fix: "desolate net --help"; code: 64 }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["list", "--frobnicate"]]]>,
        "matches",
        { fix: "desolate list --help"; code: 64 }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof main, args: [argv: ["push", "acme", "acme/web", "main", "--force"]]]
        >,
        "matches",
        { fix: "desolate push --help"; code: 64 }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof main, args: [argv: ["clone", "acme/web", "--domain", "web", "--no-domain"]]]
        >,
        "=",
        {
          message: "--domain and --no-domain say opposite things";
          fix: "give one of them";
          code: 64;
        }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [
            f: typeof main,
            args: [argv: ["review", "acme", "acme/web", "main", "--against", "upstream"]],
          ]
        >,
        "matches",
        { message: "--against 'upstream' is not understood"; code: 64 }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["git", "../etc"]]]>,
        "=",
        { message: "'../etc' is not a repository"; fix: "desolate git <owner/repo>"; code: 64 }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["offers", "dismiss", "acme"]]]>,
        "matches",
        { message: "dismiss which offer?"; code: 64 }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["down", "now"]]]>,
        "matches",
        {
          message: "desolate down takes no arguments: it stops every VM (and removes nothing)";
          code: 64;
        }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["events", "--replay=lots"]]]>,
        "=",
        { message: "--replay takes a number"; fix: "desolate events --replay 20"; code: 64 }
      >,
      Expect<
        Invoke<
          typeof refusalOf,
          [f: typeof main, args: [argv: ["up", "acme", "--memory", "lots"]]]
        >,
        "matches",
        { message: "--memory 'lots' is not an amount"; code: 64 }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["issue", "frob"]]]>,
        "matches",
        { message: "desolate issue what?"; code: 64 }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["task"]]]>,
        "matches",
        { message: "'desolate task' is a recipe now"; code: 64 }
      >,
    ]
  >;
  /** never bootstrapped (no config: a home alone is not enough, the daemon makes one): every
   *  command that needs the stack says to bootstrap; help and version still answer. The
   *  control: the same command on a stack bootstrapped once goes on past this check */
  export type BeforeBootstrap = Given<
    [Invoke<typeof emptyHome>],
    [
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["list"]]]>,
        "=",
        {
          message: "desolate is not set up on this Mac yet: it was never bootstrapped here";
          fix: "desolate bootstrap   (5 to 10 minutes the first time)";
          code: 1;
        }
      >,
      Expect<
        Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["list", "--frobnicate"]]]>,
        "matches",
        { message: "desolate is not set up on this Mac yet: it was never bootstrapped here" }
      >,
      Expect<
        Invoke<typeof printed, [run: typeof main, args: [argv: ["list", "--help"]]]>["value"],
        "=",
        0
      >,
      Expect<
        Invoke<typeof printed, [run: typeof main, args: [argv: ["--version"]]]>["stdout"],
        "startsWith",
        "desolate "
      >,
      Given<
        [Invoke<typeof writeState, [name: "config.json", text: "{}"]>],
        Expect<
          Invoke<typeof refusalOf, [f: typeof main, args: [argv: ["list", "--frobnicate"]]]>,
          "matches",
          { fix: "desolate list --help"; code: 64 }
        >
      >,
    ]
  >;
  /** after `--`, the words are the agent's command, not desolate's flags */
  export type DashDash = Expect<
    Invoke<
      typeof refusalOf,
      [f: typeof main, args: [argv: ["agent", "frob", "--", "--force", "--json"]]]
    >,
    "=",
    {
      message: "desolate agent what?";
      fix: "desolate agent start|attach|list|log|stop <domain>/<workspace> [--name <n>]";
      code: 64;
    }
  >;
}

// Run only as the command (cli.sh runs this file; realpath, since cli.sh is reached through
// the `desolate` link), never when a test imports it.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Piped into something that stops reading (`desolate list | head -1`): done, not a crash.
  process.stdout.on("error", (error: NodeJS.ErrnoException) =>
    process.exit(error.code === "EPIPE" ? 0 : EXIT.failed),
  );
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof Refusal) {
      err(`desolate: ${error.message}`);
      if (error.fix) err(`  fix: ${error.fix}`);
      process.exitCode = error.code;
    } else {
      err(`desolate: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      process.exitCode = EXIT.failed;
    }
  }
}
