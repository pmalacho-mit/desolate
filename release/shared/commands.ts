// Every desolate command, once: its words, what it is for, and what each of its arguments and
// flags names. The CLI reads its command lines by these (host/cli.ts), prints its help from
// them, and the dashboard's Commands page builds a form from each and shows the command line
// it makes (root/ui/commands.js, by way of root/stated.ts). The search over them is in
// command-search.ts.
//
// A command is written as its usage line, the help's own spelling, which `read` takes apart:
//   up <domain> [--name <workspace:name>] [--fetch] [--checkout <checkout>]... [-- <command>]
// a word is a word of the command; `<name>` or `<shown:kind>` is an argument (`[...]`: it may
// be left out; `...`: it may be given again); `--flag` is a flag, `--flag <shown:kind>` one
// that takes a value. A kind is what the value names (KINDS); `a|b` is one of those words.
import { parseArgs } from "node:util";
import { EXIT, Refusal } from "./exit.ts";
import { isRecord } from "./json.ts";
// In-source tests (suede.nests). Types only: erased when node runs this.
import type {
  Expect,
  Invoke,
  Repeat,
  Table,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { refusalOf } from "../.harness/refusal.ts";

/** What a value names, said to the person beside its field. The page offers the stack's own
 *  domains, workspaces, repositories, secret names and branches for those kinds (names only). */
export const KINDS = {
  domain: "a domain (desolate list names them)",
  workspace: "a workspace, as <domain>/<workspace>",
  place: "a domain, or one of its workspaces as <domain>/<workspace>",
  repo: "a repository, as owner/repo",
  branch: "a branch's name",
  commit: "a commit's id",
  ref: "a branch or a commit",
  secret: "a secret's name, as its domain's workspaces use it",
  host: "a host name, or *.example.com for every name under it",
  name: "a new name: lowercase letters, digits and single dashes",
  path: "a file's path on this Mac",
  size: "an amount, as 8g or 512m",
  number: "a whole number",
  duration: "a time, as 30m, 2h or 1d",
  checkout: "a repository and what to check out: owner/repo=main, or owner/repo=worktree:<branch>",
  setting: "a setting's name",
  id: "the id it was listed with",
  vm: "a VM's name, as desolate doctor names it",
  text: "any text",
  choice: "one of the words shown",
} as const;
export type Kind = keyof typeof KINDS;

/** An argument or a flag's value. `of`: for a secret, the field that names its domain. */
export type Value = {
  name: string;
  kind: Kind;
  shown: string;
  choices?: string[];
  of?: string;
};
export type Part =
  | { word: string }
  | (Value & { arg: true; optional: boolean; repeat: boolean })
  | { flag: string; value: Value | null; optional: boolean; repeat: boolean; hidden?: boolean }
  | { rest: string; optional: boolean };
export type Command = {
  /** How the page and the search name it: its words, and a flag that makes it another command. */
  id: string;
  /** The first word and any other spelling of it (`status | board`). */
  verbs: string[];
  group: string;
  parts: Part[];
  summary: string;
  about: string;
  /** Other words a person might search with. */
  aka: string;
  /** Takes --json. */
  json: boolean;
  /** Flags of which it needs one, and only one. */
  oneOf: string[];
};
const WORD = /^[a-z][a-z0-9-]*$/;

/** One placeholder, `<shown>`, `<shown:kind>` or either with `@field` (a secret's or a
 *  branch's domain is the value of that field): a known kind by its own name, `a|b` as those
 *  words, anything else text. */
const valueOf = (inner: string, name: string): Value => {
  const [, shown, kind = shown, of] = /^([^:@]+)(?::([^@]+))?(?:@(.+))?$/.exec(inner) ?? [];
  if (!shown || !kind) throw new Error(`'${inner}' is not a placeholder`);
  const ofField = of ? { of } : {};
  if (kind in KINDS) return { name, kind: kind as Kind, shown, ...ofField };
  if (kind.includes("|")) return { name, kind: "choice", shown, choices: kind.split("|") };
  if (inner.includes(":")) throw new Error(`'${kind}' is not a kind (commands.ts KINDS)`);
  return { name, kind: "text", shown, ...ofField };
};

/** A usage line, taken apart. Throws on a piece it cannot read: the table below is the only
 *  input, and a mistake in it is the code's. */
export const read = (use: string): Part[] =>
  (
    use.match(/\[[^\]]*\](?:\.\.\.)?|--?[\w-]*(?: <[^>]+>)?(?:\.\.\.)?|<[^>]+>(?:\.\.\.)?|\S+/g) ??
    []
  ).map((piece): Part => {
    const optional = piece.startsWith("[");
    const repeat = piece.endsWith("...");
    const inner = piece.replace(/\.\.\.$/, "").replace(/^\[(.*)\]$/, "$1");
    const rest = /^-- <([^>]+)>$/.exec(inner);
    if (rest) return { rest: rest[1]!, optional };
    const flag = /^--([a-z][\w-]*)(?: <([^>]+)>)?$/.exec(inner);
    if (flag)
      return {
        flag: flag[1]!,
        value: flag[2] ? valueOf(flag[2], `--${flag[1]}`) : null,
        optional,
        repeat,
      };
    const arg = /^<([^>]+)>$/.exec(inner);
    if (arg) {
      const value = valueOf(arg[1]!, arg[1]!.split(/[:@]/)[0]!);
      return { ...value, arg: true, optional, repeat };
    }
    if (WORD.test(inner) && !optional && !repeat) return { word: inner };
    throw new Error(`'${piece}' in '${use}' is not a word, an argument or a flag`);
  });

declare namespace read {
  /** words, arguments (left out or given again), flags with and without a value, and the
   *  command after `--` */
  export type Reads = Expect<
    Invoke<
      typeof read,
      [use: "domain <domain> net allow <host>... [--all] [--from <d:domain>] [-- <command>]"]
    >,
    "=",
    [
      { word: "domain" },
      {
        name: "domain";
        kind: "domain";
        shown: "domain";
        arg: true;
        optional: false;
        repeat: false;
      },
      { word: "net" },
      { word: "allow" },
      { name: "host"; kind: "host"; shown: "host"; arg: true; optional: false; repeat: true },
      { flag: "all"; value: null; optional: true; repeat: false },
      {
        flag: "from";
        value: { name: "--from"; kind: "domain"; shown: "d" };
        optional: true;
        repeat: false;
      },
      { rest: "command"; optional: true },
    ]
  >;
  /** `a|b` is one of those words; a secret names the field its domain is in */
  export type Kinds = [
    Expect<
      Invoke<typeof read, [use: "[--against <origin|domain>]"]>,
      "=",
      [
        {
          flag: "against";
          value: {
            name: "--against";
            kind: "choice";
            shown: "origin|domain";
            choices: ["origin", "domain"];
          };
          optional: true;
          repeat: false;
        },
      ]
    >,
    Expect<
      Invoke<typeof read, [use: "<NAME:secret@--from>"]>,
      "=",
      [
        {
          name: "NAME";
          kind: "secret";
          shown: "NAME";
          of: "--from";
          arg: true;
          optional: false;
          repeat: false;
        },
      ]
    >,
  ];
  /** a misspelt kind or a piece that is none of these is the table's mistake */
  export type Refuses = [
    Throws<Invoke<typeof read, [use: "up <domain:domian>"]>, "'domian' is not a kind">,
    Throws<Invoke<typeof read, [use: "up [show]"]>, "is not a word, an argument or a flag">,
  ];
}

// Every command, in the help's order, under its heading (`# ...`): its usage line (carried on at
// four spaces), then `= ` its summary, the help's line; what it does and when to use it, in the
// person's words; `aka:` other words a person might look for it by. `id:` names one whose words
// another has too, `also:` another spelling of its verb, `hidden:` flags it takes that its help
// line leaves out, `one of:` flags of which it needs exactly one. `[--json]`: it answers as JSON.
const SPECS = `
# Every day: a workspace, your work in it, and its push:

up <domain> [--name <workspace:name>] [--branch <branch>] [--fetch] [--base <ref>]
    [--cpus <n:number>] [--memory <8g:size>] [--disk <60g:size>] [--checkout <checkout>]...
    [-- <command>]
  hidden: [--started-by <workspace>]
  = a workspace: one VM, its checkouts (and a program in it, after --)
  Starts a new workspace in a domain: a VM of its own with a checkout of each of the domain's
  repositories, on a branch of its own, with an editor. Give a command after -- and it runs in the
  workspace once it is up, kept running like desolate agent start. Its size comes from this Mac, or
  the domain's size; --cpus, --memory and --disk change it for this one.
  aka: start new create make begin launch spin workspace vm task branch agent

list [<domain>] [--json]
  = every domain and workspace, and the branch each checkout is on
  Lists every domain and its workspaces: whether each is running, and the branch each checkout has
  now. Name a domain to see only its workspaces.
  aka: ls show workspaces all overview

editor <workspace> [--open] [--json]
  = the address of its editor, for your browser
  Prints the address of a workspace's editor (VS Code in the browser). --open opens it in your
  browser on this Mac.
  aka: vscode code ide open browser

editor defaults [--json]
  = every editor's default settings
  Shows the settings every workspace's editor starts from. An editor's own settings, the project's
  devcontainer and the repository's .vscode/settings.json override them.
  aka: vscode settings preferences theme

editor defaults set <setting> <value:text>
  = change one of every editor's default settings
  Sets one default setting for every workspace's editor, as VS Code names it (workbench.colorTheme,
  files.autoSave). Running editors take it when their tab is reloaded.
  aka: vscode theme color dark font autosave preference configure

editor defaults unset <setting>
  = remove one of every editor's default settings
  Takes one setting out of every workspace's editor's defaults.
  aka: vscode remove delete preference

editor defaults replace
  = every editor's default settings, from a JSON object on stdin
  Replaces every editor's default settings with the JSON object given on stdin, as in desolate
  editor defaults replace <<< '{"files.autoSave": "off"}'.
  aka: vscode settings json import

editor defaults reset
  = every editor's default settings, back to desolate's own
  Puts every editor's default settings back to the ones desolate comes with.
  aka: vscode restore original

exec <workspace> [--checkout <repo>] [--vm] -- <command>
  = a command in its devcontainer (bash: a shell there)
  Runs a command in a workspace's devcontainer, in its checkout, and gives you its output; bash
  gives you a shell there. --vm runs it in the workspace's VM itself instead, as does a workspace
  with no devcontainer. --checkout picks the checkout of one repository when the workspace has
  several.
  aka: run shell terminal ssh command bash inside console

ports [<workspace>] [--json]
  = what is forwarded, at which URL; what is reserved
  Lists each running workspace's forwarded ports: a dev server listening in it is reachable from
  your browser at the URL shown here. A port that could not be forwarded says why.
  aka: url address dev server forward listen localhost web preview

stop <workspace>
  = stop a workspace's VM (nothing is removed)
  Stops a workspace's VM. Its checkouts, commits and uncommitted work stay on your Mac; desolate
  start brings it back.
  aka: halt pause shut down suspend

start <workspace>
  = start a stopped workspace again
  Starts a stopped workspace, or makes its VM again from its checkouts when the VM is gone (after
  desolate destroy, or a VM removed by hand).
  aka: resume restart boot again

rm <workspace> [--if-clean] [--if-pushed]
  id: rm workspace
  = remove a workspace's VM (its branches stay in the domain)
  Removes a workspace's VM. Its branches stay in the domain's clones. --if-clean removes it only if
  nothing in it would be lost; --if-pushed, only if its commits are on the remote too.
  aka: remove delete workspace discard destroy throw away

resize <workspace> [--cpus <n:number>] [--memory <8g:size>] [--disk <60g:size>]
  = a stopped workspace's size (no flags: what it has, and its project asks)
  Changes a stopped workspace's CPUs, memory or disk. With no flags, says what it has and what its
  project asks for. A disk only grows.
  aka: bigger larger grow more memory ram cpu disk space size

ui [--open] [--link] [--json]
  = the dashboard's address; --open signs your browser in to every page
  Prints the addresses of the dashboard and the approval page. --open signs your browser in to all
  of desolate's pages at once and opens the dashboard; --link prints that sign-in link, for another
  browser.
  aka: dashboard web page browser sign in login website

offers [<domain>] [--json]
  = what workspaces have offered: needs you
  Lists the branches workspaces have offered for you to review and push: a git push in a workspace
  offers the branch, it does not reach the remote.
  aka: needs you waiting pushed git push review pending why

offers dismiss <domain> <repo> <branch@domain>
  = not this one: off "Needs you" (the branch stays)
  Takes an offered branch off "Needs you" without pushing it. The branch stays in the domain;
  offering it again brings it back.
  aka: ignore hide skip reject decline

branches [<domain>] [--json]
  = every branch each domain has (offered or not)
  Lists every branch each domain's clones have, offered or not, and what each is at.
  aka: git branch list refs

issues [--json]
  = GitHub issues workspaces offered: edit them on the dashboard
  Lists the GitHub issues workspaces have offered. Nothing reaches GitHub until you publish one.
  aka: github issue tickets bugs

issue publish <id>
  = create an offered issue on GitHub, as you
  Creates an offered issue on GitHub, as you, once you have read it.
  aka: github issue create file open

issue refuse <id>
  = drop an offered issue
  Drops an offered issue: nothing reaches GitHub.
  aka: github issue reject decline dismiss

review <domain> <repo> <branch@domain> [--diff] [--against <origin|domain>] [--json]
  = what a push would send; --diff: the diff itself
  Shows what pushing a branch would send: its commits and the files they change, against the
  remote's default branch as the mirror has it (--against domain: the domain's own copy of it).
  --diff shows the diff itself.
  aka: diff changes commits look inspect see what would send

push <domain> <repo> <branch@domain> --expect <commit> [--squash] [--replace]
  = to the remote; you approve it here, on your terminal
  Pushes a domain's branch to the remote, once you approve that exact commit on this Mac's terminal.
  --squash pushes its commits as one; --replace pushes a branch that does not build on the remote's,
  which it then replaces.
  aka: send upload publish github remote approve why cannot push

approve [--squash]
  = approve a push waiting for you, here on the terminal
  Approves a push that is waiting for you (from the dashboard, the git terminal or the root shell),
  on this Mac's terminal.
  aka: accept allow confirm waiting push

approve --web [--open]
  id: approve --web
  = the approval page's address, for one click
  Prints the address of the approval page, where a waiting push is approved with one click. --open
  opens it.
  aka: accept confirm browser page click

approve --selftest
  id: approve --selftest
  = check that approving works on this Mac
  Checks that this Mac can approve a push, without approving anything.
  aka: test check approver

git [<repo>] [--open]
  = a shell in the git VM, in your browser: your own clones, git only
  Opens a terminal in the git VM, in your browser: your own clones of your repositories, with git
  and nothing else. A push from there waits for your approval.
  aka: terminal shell clone commit rebase

status <place> [--json]
  also: board
  = how each checkout says its work is going
  Shows the status each checkout in a domain or a workspace has set (desolate status set, from
  inside it): what it is doing, and whether it needs you.
  aka: progress board how going state agent

# Your repositories and domains:

clone <repo> [--no-push] [--anonymous] [--domain <domain:name>] [--no-domain] [--keys-by-hand]
    [--json]
  = keys, a mirror (with LFS), a root clone, and a domain owner--repo
  Brings a GitHub repository into desolate: deploy keys, a mirror of it with its LFS files, the
  root's clone, and a domain named owner--repo for it (--domain: another name; --no-domain: none).
  --no-push registers a read key only; --anonymous, no key at all. --keys-by-hand prints the keys
  for the repository's admin to add.
  aka: add repository github import git lfs large files mirror

fetch <repo> [--json]
  = the remote, into the mirror
  Brings a repository's mirror up to date with its remote, LFS files included.
  aka: pull update refresh sync latest remote mirror

repos [--json]
  = the repositories desolate holds
  Lists the repositories desolate holds, and whether each can be pushed.
  aka: repositories list

keys [<repo>] [--json]
  = which keys the root holds; a key's public half
  Lists the deploy keys the root holds; name a repository to see its keys' public halves.
  aka: deploy key ssh github public

keys [<repo>] --check [--json]
  id: keys --check
  = ask GitHub (your gh) whether the repository has its keys
  Asks GitHub, through your gh, whether each repository has the deploy keys desolate holds for it: a
  push that fails for want of its key shows up here.
  aka: deploy key github verify why cannot push

keys <repo> --renew
  id: keys --renew
  = a new key pair for a repository, on GitHub too
  Makes a new pair of deploy keys for a repository in place of the old, on GitHub too.
  aka: rotate deploy key replace github

domain create <slug:name> [--title <title:text>] [--repo <repo>]... [--json]
  = a trust boundary: repositories and secrets
  Makes a new domain: a trust boundary whose workspaces share its repositories, secrets and network
  rules, and see nothing of another domain's. --repo puts repositories in it at once.
  aka: new make domain trust boundary

domain <domain> show [--json]
  = a domain's repositories and workspaces
  Shows a domain's title, its repositories and its workspaces.
  aka: info details

domain <domain> add --repo <repo>... [--json]
  hidden: [--secret <NAME>] [--hosts <hosts:text>] [--headers <headers:text>] [--anywhere]
  = give the domain a repository
  Puts another repository in a domain: every workspace made in it after this gets a checkout of it
  too.
  aka: another repository more include

domain <domain> remove --repo <repo> [--discard]
  = take a repository out, if nothing of it would be lost
  Takes a repository out of a domain, if nothing of it would be lost (its workspaces stopped).
  --discard loses what would be lost.
  aka: delete repository drop

domain <domain> size [--cpus <n:number>] [--memory <8g:size>] [--disk <60g:size>] [--clear] [--json]
  = what its new workspaces get (shown: the effective size)
  Sets the CPUs, memory and disk a domain's new workspaces get; --clear goes back to this Mac's
  defaults. Existing workspaces keep what they were made with.
  aka: more memory cpu disk default new workspaces

domain <domain> spawn [--max <n|none:text>] [--json]
  = limit the workspaces its workspaces start (none: no limit; 0: off)
  Limits how many workspaces a domain's workspaces (an agent in one) may have started at once. none:
  no limit, the default; 0: they cannot start any.
  aka: agents limit quota how many children

domain <domain> stats [--json]
  = its workspaces, who started each, its limit, this Mac
  Shows a domain's workspaces, which workspace started each, its limit, and this Mac's room.
  aka: statistics usage

domain <domain> env [--from <repo>] [--json]
  = whose devcontainer.json its workspaces run
  Says whose devcontainer.json a domain's workspaces run; --from picks one repository's for its new
  workspaces.
  aka: devcontainer environment docker image

domain <domain> net [--json]
  = the domain's network rules
  Shows a domain's network rules: open (any public host) or enforce (only the listed hosts), the
  hosts listed, and the services on the Mac it reaches.
  aka: network rules proxy firewall internet egress

domain <domain> net open
  = its workspaces reach any public host
  Lets a domain's workspaces reach any public host. They still reach nothing internal.
  aka: network internet unrestricted allow all

domain <domain> net enforce
  = its workspaces reach only the listed hosts
  Lets a domain's workspaces reach only the hosts on its list; everything else is refused.
  aka: network restrict lock down block only allowlist firewall

domain <domain> net allow <host>...
  = put hosts on its list
  Puts hosts on a domain's list, so its workspaces can reach them when the domain is enforced:
  registry.npmjs.org for npm, pypi.org for pip.
  aka: network reach let access permit npm pip registry internet host whitelist

domain <domain> net deny <host>...
  = take hosts off its list
  Takes hosts off a domain's list.
  aka: network block remove forbid

domain <domain> net hold <size|default:size>
  = how big a body its secrets proxy holds whole
  How big a request body a domain's secrets proxy holds whole to put secrets in; default goes back
  to the stack's.
  aka: network proxy body limit upload

domain <domain> net recommend [--all]
  = what it reached that is not on its list
  Lists the hosts a domain's workspaces reached, or tried to, that are not on its list.
  aka: network suggest hosts missing

domain <domain> net local <service:name> <port|off:text>
  = its workspaces reach the Mac's 127.0.0.1:<port> as http://<service>.mac.internal/
  Lets a domain's workspaces reach a service listening on this Mac's 127.0.0.1:<port>, as
  http://<service>.mac.internal/. off ends it.
  aka: network mac localhost service host machine database model

net log [<domain>] [--last <n:number>] [--json]
  = what each workspace asked to reach, and the verdict
  Shows what each workspace asked to reach on the network, and whether it was let through: where to
  look when something in a workspace cannot reach a host.
  aka: network requests blocked refused denied why cannot reach connect

domain <domain> secret set <NAME:secret> --hosts <hosts:text> [--headers <headers:text>]
    [--anywhere] [--json]
  one of: --headers --anywhere
  = a secret: the value on stdin, the name in workspaces
  Gives a domain a secret, such as an API key or a token: you paste the value, its workspaces use
  the name, and the proxy puts the value in place on the way to the hosts named (comma-separated),
  in the headers named (authorization), or --anywhere.
  aka: api key token password credential add new environment variable

domain <domain> secret copy <NAME:secret@--from> --from <domain> [--json]
  = one secret of another domain, copied inside the root
  Copies one secret from another domain to this one, inside the root: its value goes nowhere else.
  aka: duplicate share secret api key another domain

domain <domain> secret copy --all --from <domain> [--exclude <NAME:secret@--from>]... [--json]
  id: domain secret copy --all
  = every secret of another domain, copied inside the root
  Copies every secret of another domain to this one, inside the root (--exclude leaves some out),
  with the hosts each goes to. Refused whole if this domain already has one of the names.
  aka: duplicate share secrets all every another domain

domain <domain> secret list [--json]
  = the domain's secrets, by name
  Lists a domain's secrets by name, with the hosts each goes to and whether it is on.
  aka: secrets api keys tokens show

domain <domain> secret off <NAME:secret>
  = switch a secret off: its name is sent as it is, nothing put in its place
  Switches a secret off: its name is sent as it is, and nothing is put in its place, until it is
  on again.
  aka: disable pause stop secret temporarily

domain <domain> secret on <NAME:secret> [--ttl <30m:duration>]
  = switch a secret on (--ttl: for a while)
  Switches a secret on again; --ttl switches it off by itself after that long.
  aka: enable secret temporarily while

domain <domain> secret rm <NAME:secret>
  = remove a secret
  Removes a secret from a domain.
  aka: delete secret api key

domain <domain> secret show <NAME:secret> [--json]
  = a secret's value, to this terminal
  Prints a secret's value to this terminal: the one way back out of the root.
  aka: reveal print value read secret

domain <domain> secret import <.env:path> [--dry-run] [--print-env] [--in-place]
    [--choose <KEY=...:text>]...
  = a project's .env: its API keys become secrets, and the .env their names
  Reads a project's .env: its API keys become the domain's secrets, and the .env holds their names
  in place of their values (--print-env prints it, --in-place rewrites the file). --dry-run shows
  what it would do; --choose says what one key is, as KEY=secret:<host>[@<header>] or KEY=value.
  aka: dotenv env file environment variables api keys

rm <domain> [--discard]
  id: rm domain
  = the domain and its clones, only if nothing would be lost
  Removes a domain and its clones, only if nothing in them would be lost; --discard removes them
  anyway, losing what was not pushed.
  aka: remove delete domain force clone destroy

# Programs kept running in a workspace (a dev server, a watcher, a coding agent):

agent start <workspace> [--name <n:name>] [--checkout <repo>] -- <command> [--json]
  = a program kept running in a workspace, with its terminal; no tmux
  Starts a program that keeps running in a workspace (a dev server, a watcher, a coding agent), with
  a terminal you can attach to later. --name tells several apart.
  aka: run background keep running dev server watcher daemon coding agent claude

agent attach <workspace> [--name <n:name>]
  = your terminal on it; Ctrl-] detaches
  Puts your terminal on a kept-running program; Ctrl-] detaches and leaves it running.
  aka: connect terminal tmux screen

agent log <workspace> [--name <n:name>] [--all] [--lines <n:number>] [--since <10m|date:text>]
    [--raw]
  = what it printed; --raw keeps its escapes
  Shows what a kept-running program printed: the last lines, --all, or --since a time.
  aka: output logs printed see read

agent stop <workspace> [--name <n:name>] [--kill]
  = Ctrl-C, then asks; --kill ends it at once
  Stops a kept-running program: Ctrl-C first, then asks; --kill ends it at once.
  aka: kill end halt terminate

agent list [<place>] [--json]
  = the running ones; a workspace named: its every one
  Lists the kept-running programs, in every workspace or the one named.
  aka: running programs processes

# Hearing about it, and scripting it:

notify
  = notifications on this Mac: a push waiting, an offer, a workspace asking for you
  Shows a notification on this Mac when a push waits for you, a workspace offers a branch or asks
  for you, or a push is done, until stopped.
  aka: notification alert tell me waiting

events [--replay <n:number>]
  = what happens, as JSON lines, until stopped
  Prints what happens as JSON lines, until stopped, for a script to act on: pushed, offered, status,
  approval-waiting, workspace-up, and more.
  aka: script automation stream json watch hook

# Suede dependencies:

suede changed <repo> <commit> [--from <commit>] [--json]
  = which vendored suede dependencies a commit changed
  Says which vendored suede dependencies a commit changed.
  aka: vendored dependency

upstream <consumer:repo> <dependency-dir:path> <dependency:repo> [--from <domain/branch:text>]
    [--no-wait] [--remote <url:text>]
  = a consumer's change to a vendored suede dependency, proposed to it
  Proposes a consumer's change to a vendored suede dependency to the dependency itself, as a pull
  request: you approve the push, and it waits for the pull request.
  aka: suede vendored dependency pull request contribute

# The stack itself:

bootstrap [--forge <github:text>]
  hidden: [--forge-known-hosts <file:path>]
  = from nothing to a working stack (and after a git pull: the new code)
  Makes the whole stack from nothing, or brings it back after desolate down or a restart, and runs
  the new code after you update desolate with git pull.
  aka: install setup update upgrade restart begin first time

doctor [--json]
  = check it; every failure names its fix
  Checks the whole stack, and says what to run for each thing that is wrong.
  aka: check health diagnose broken fix works problem

version
  = which desolate this is: its commit, and whether it has local changes
  Says which desolate this is: its commit, and whether it has local changes.
  aka: commit release

down
  = stop every VM and the daemon; remove nothing
  Stops every VM and the daemon, and removes nothing; desolate bootstrap brings it back.
  aka: stop shut down all everything halt

destroy [--all]
  = remove the VMs (--all: and ~/.desolate)
  Removes every VM; your clones, keys and secrets stay, and the next bootstrap puts them back. --all
  removes ~/.desolate too: mirrors, clones and the root's keys.
  aka: uninstall remove delete everything wipe clean

settings [--json]
  = what depends on this Mac or on you: each one's value, default and why
  Lists the settings that depend on this Mac or on you (VM sizes, how many of things), each with its
  value, its default and why.
  aka: configuration config options preferences

settings set <setting> <value:text>
  = change a setting
  Changes one of desolate's settings on this Mac.
  aka: configure config option change

settings unset <setting>
  = a setting back to its default
  Puts one of desolate's settings back to its default.
  aka: configure reset default

root shell
  = the root's terminal: git on the root clones
  Opens a terminal in the root VM, with git on the root clones.
  aka: terminal shell admin

host-key <vm>
  = a VM whose ssh host key was lost: take the one it shows once, then a new one
  For a VM that holds no ssh host key desolate recorded: takes the key it shows, once, and gives it
  a new one. desolate doctor names such a VM.
  aka: ssh fingerprint known hosts

completion
  = tab completion for zsh and bash
  Prints tab completion for zsh and bash: echo 'source <(desolate completion)' >> ~/.zshrc names
  your domains and workspaces as you type.
  aka: tab complete shell zsh bash

help [<words:text>]...
  = this text; with words, the commands they find
  Prints this help; with words, only the commands that match them best.
  aka: usage commands find search
`;

/** Each command as the code takes it, read from SPECS. */
export const COMMANDS: Command[] = (() => {
  const all: Command[] = [];
  let group = "";
  for (const block of SPECS.trim().split(/\n\n+/)) {
    if (block.startsWith("# ")) {
      group = block.slice(2);
      continue;
    }
    const lines = block.split("\n");
    const said = (key: string) =>
      lines.find((line) => line.startsWith(`  ${key} `))?.slice(key.length + 3);
    const use = lines
      .filter((line) => !line.startsWith("  ") || line.startsWith("    "))
      .join(" ")
      .replace(/\s+/g, " ");
    const hidden = said("hidden:");
    const parts = [
      ...read(use.replace(" [--json]", "")),
      ...(hidden ? read(hidden).map((p) => ({ ...p, hidden: true }) as Part) : []),
    ];
    const words = parts.flatMap((p) => ("word" in p ? [p.word] : []));
    const also = said("also:");
    all.push({
      id: said("id:") ?? words.join(" "),
      verbs: [words[0]!, ...(also ? [also] : [])],
      group,
      parts,
      summary: said("=") ?? "",
      about: lines
        .filter(
          (line) => /^  [^ ]/.test(line) && !/^  (= |(?:id|also|hidden|aka|one of): )/.test(line),
        )
        .map((line) => line.trim())
        .join(" "),
      aka: said("aka:") ?? "",
      json: use.includes(" [--json]"),
      oneOf: said("one of:")?.split(" ") ?? [],
    });
  }
  return all;
})();

/** The verbs there are: any other is refused against them. T1 holds tab completion to the
 *  same list (tests/v3/t1/cli-flags.test.ts). */
export const VERBS = new Set(COMMANDS.flatMap((c) => c.verbs));

/** The usage line as the help shows it: a workspace as <domain>/<workspace>, a repository as
 *  <owner/repo>. */
const shown = (value: Value) =>
  value.kind === "workspace" && value.shown === "workspace"
    ? "<domain>/<workspace>"
    : value.kind === "place" && value.shown === "place"
      ? "<domain>[/<workspace>]"
      : value.kind === "repo" && value.shown === "repo"
        ? "<owner/repo>"
        : `<${value.shown}>`;
export const usage = (c: Command): string => {
  const pieces = c.parts.flatMap((p) => {
    if ("word" in p) return [p.word];
    if ("rest" in p) return [p.optional ? "[-- <command...>]" : "-- <command...>"];
    if ("hidden" in p && p.hidden) return [];
    const text = "flag" in p ? `--${p.flag}${p.value ? ` ${shown(p.value)}` : ""}` : shown(p);
    return [`${p.optional ? `[${text}]` : text}${p.repeat ? "..." : ""}`];
  });
  // --json is desolate's own, so it goes before a command's `--`.
  const rest = pieces.findIndex((piece) => piece.includes("-- <command"));
  if (c.json) pieces.splice(rest < 0 ? pieces.length : rest, 0, "[--json]");
  pieces[0] = c.verbs.join(" | ");
  return pieces.join(" ");
};

/** A command's lines of the help: `  desolate <usage>`, wrapped at 100 columns (each carried-on
 *  line indented, so it stays the command's), and its summary at column 65. */
export const helpLines = (c: Command): string[] => {
  const lines = [""];
  for (const piece of `desolate ${usage(c)}`.match(/\[(?:[^[\]]|\[[^\]]*\])*\](?:\.\.\.)?|\S+/g)!) {
    const last = lines[lines.length - 1]!;
    if (last && (lines.length === 1 ? 2 : 14) + last.length + 1 + piece.length > 100)
      lines.push(piece);
    else lines[lines.length - 1] = last ? `${last} ${piece}` : piece;
  }
  const said = lines.map((line, i) => `${" ".repeat(i === 0 ? 2 : 14)}${line}`);
  const end = said[said.length - 1]!;
  if (end.length <= 63 && 65 + c.summary.length <= 100)
    said[said.length - 1] = `${end.padEnd(65)}${c.summary}`;
  else said.push(`      ${c.summary}`);
  return said;
};

/** The help's lines for every command, under its group's heading. */
export const helpText = (): string =>
  [...new Set(COMMANDS.map((c) => c.group))]
    .map((group) =>
      [group, ...COMMANDS.filter((c) => c.group === group).flatMap(helpLines)].join("\n"),
    )
    .join("\n\n");

/** The help's lines for one verb's commands, or none. */
export const helpFor = (verb: string): string[] =>
  COMMANDS.filter((c) => c.verbs.includes(verb)).flatMap(helpLines);

declare namespace helpFor {
  /** each of the verb's commands, its other spelling too; an unknown verb has none */
  export type Picks = [
    Expect<
      Invoke<typeof helpFor, [verb: "fetch"]>,
      "=",
      [
        "  desolate fetch <owner/repo> [--json]                           the remote, into the mirror",
      ]
    >,
    Expect<
      Invoke<typeof helpFor, [verb: "board"]>,
      "=",
      [
        "  desolate status | board <domain>[/<workspace>] [--json]",
        "      how each checkout says its work is going",
      ]
    >,
    Expect<Invoke<typeof helpFor, [verb: "nope"]>, "=", []>,
  ];
  /** a long usage is carried on at column 14, its summary on a line of its own at 6 */
  export type Wraps = Expect<
    Invoke<typeof helpFor, [verb: "push"]>,
    "=",
    [
      "  desolate push <domain> <owner/repo> <branch> --expect <commit> [--squash] [--replace]",
      "      to the remote; you approve it here, on your terminal",
    ]
  >;
}

/** Whether the words a command line gave fit a command: each of its words where the command
 *  has one, and an argument anywhere it takes one. Fewer are a fit, and more: the command says
 *  itself what is missing or left over, and its flags are still its own. How many of its words
 *  were matched, or -1. */
const fit = (c: Command, given: string[]): number => {
  const slots = c.parts.filter((p) => "word" in p || "arg" in p).slice(1);
  let matched = 0;
  let at = 0;
  for (const slot of slots) {
    if (at >= given.length) return matched;
    if ("word" in slot) {
      if (slot.word !== given[at]) return -1;
      matched += 1;
      at += 1;
    } else at = slot.repeat ? given.length : at + 1;
  }
  return matched;
};

/** The flags of a verb's commands, for node's parseArgs: every command takes --json and
 *  --help. A flag is one kind of flag across the verb, a list if any of its commands takes it
 *  again: a command line narrowed to one command reads its values as the verb does. */
const optionsOf = (commands: Command[]) => {
  const options: Record<string, { type: "boolean" | "string"; multiple?: boolean }> = {
    json: { type: "boolean" },
    help: { type: "boolean" },
  };
  for (const c of commands)
    for (const p of c.parts)
      if ("flag" in p) {
        const type = p.value ? "string" : "boolean";
        const seen = options[p.flag];
        if (seen && seen.type !== type)
          throw new Error(`--${p.flag} is two kinds of flag in desolate ${c.verbs[0]}`);
        options[p.flag] = p.repeat || seen?.multiple ? { type, multiple: true } : { type };
      }
  return options;
};

export type Parsed = {
  values: Record<string, unknown>;
  /** The words after the verb. */
  positionals: string[];
  /** The words after `--`, for a verb that runs a command; null with no `--`. */
  rest: string[] | null;
};

/** A command line (`argv`, its verb first), read by its verb's commands: their flags, refused
 *  as a usage error (exit 64) that points at the verb's help when one is not theirs. The words
 *  it gives narrow it to the commands whose words they fit, whose flags alone it may give;
 *  words that fit none (`agent frob`) are left for the verb to refuse in its own words. The
 *  words are found by a first reading that refuses nothing, so a flag the command does not
 *  take is refused as unknown, not read as another command's. */
export const parse = (argv: string[]): Parsed => {
  const [verb = "", ...words] = argv;
  const all = COMMANDS.filter((c) => c.verbs.includes(verb));
  // `--` ends desolate's own flags for a verb that runs a command; for any other it is
  // parseArgs's, and the words after it are arguments.
  const dash = all.some((c) => c.parts.some((p) => "rest" in p)) ? words.indexOf("--") : -1;
  const own = dash >= 0 ? words.slice(0, dash) : words;
  const every = optionsOf(all);
  const flags = (commands: Command[]) => {
    const names = new Set(Object.keys(optionsOf(commands)));
    try {
      return parseArgs({
        args: own,
        options: Object.fromEntries(Object.entries(every).filter(([name]) => names.has(name))),
        allowPositionals: true,
        strict: true,
      }) as { values: Record<string, unknown>; positionals: string[] };
    } catch (error) {
      if (!(error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) throw error;
      // The fix is the verb's own lines of the help, not all of it.
      throw new Refusal(
        (error as Error).message,
        all.length ? `desolate ${verb} --help` : "desolate help",
        EXIT.usage,
      );
    }
  };
  const { positionals } = parseArgs({
    args: own,
    options: every,
    allowPositionals: true,
    strict: false,
  });
  const scored = all.map((c) => [c, fit(c, positionals)] as const);
  const best = Math.max(...scored.map(([, n]) => n));
  const fits = scored.filter(([, n]) => n >= 0 && n === best).map(([c]) => c);
  return { ...flags(fits.length ? fits : all), rest: dash >= 0 ? words.slice(dash + 1) : null };
};

declare namespace parse {
  /** every command takes --json and --help besides its own; a repeated flag is a list; the
   *  words after the verb are its positionals, and after `--`, a command's */
  export type Reads = [
    Expect<
      Invoke<
        typeof parse,
        [
          argv: [
            "up",
            "acme",
            "--name",
            "w1",
            "--checkout",
            "acme/web=main",
            "--checkout",
            "acme/api=main",
            "--json",
            "--",
            "npm",
            "--help",
          ],
        ]
      >,
      "=",
      {
        values: { name: "w1"; checkout: ["acme/web=main", "acme/api=main"]; json: true };
        positionals: ["acme"];
        rest: ["npm", "--help"];
      }
    >,
    Expect<
      Invoke<typeof parse, [argv: ["domain", "acme", "net", "allow", "a.com", "b.com"]]>,
      "=",
      { values: {}; positionals: ["acme", "net", "allow", "a.com", "b.com"]; rest: null }
    >,
  ];
  /** a flag no command of the verb takes is a usage error (exit 64) that points at the verb's
   *  help (all of it, for no verb), never a word passed on; a string flag with no value is not
   *  read as a boolean */
  export type Refuses = [
    Expect<
      Invoke<typeof refusalOf, [f: typeof parse, args: [argv: ["up", "acme", "--force"]]]>,
      "matches",
      { fix: "desolate up --help"; code: 64 }
    >,
    Throws<Invoke<typeof parse, [argv: ["up", "acme", "--force"]]>, "Unknown option '--force'">,
    Expect<
      Invoke<typeof refusalOf, [f: typeof parse, args: [argv: ["nope", "--force"]]]>,
      "matches",
      { fix: "desolate help"; code: 64 }
    >,
    Throws<Invoke<typeof parse, [argv: ["up", "acme", "--name"]]>, "argument missing">,
  ];
  /** the words narrow it: --ttl is a secret's, not a domain's show, with words after it or
   *  not; the control, the same flag on `secret on`, is read. A flag another command takes is
   *  unknown here, and its value no word of this one's. A word no command has (`frob`) keeps
   *  every flag of the verb, for the verb to refuse the word in its own way */
  export type Narrows = [
    Expect<
      Invoke<
        typeof refusalOf,
        [f: typeof parse, args: [argv: ["domain", "acme", "show", "--ttl", "30m"]]]
      >,
      "matches",
      { fix: "desolate domain --help"; code: 64 }
    >,
    Throws<
      Invoke<typeof parse, [argv: ["domain", "acme", "show", "--ttl", "30m"]]>,
      "Unknown option '--ttl'"
    >,
    Expect<
      Invoke<typeof parse, [argv: ["domain", "acme", "secret", "on", "KEY", "--ttl", "30m"]]>,
      "=",
      { values: { ttl: "30m" }; positionals: ["acme", "secret", "on", "KEY"]; rest: null }
    >,
    Throws<
      Invoke<typeof parse, [argv: ["domain", "acme", "show", "extra", "--ttl", "30m"]]>,
      "Unknown option '--ttl'"
    >,
    Throws<
      Invoke<typeof parse, [argv: ["agent", "attach", "acme/w", "--all", "v"]]>,
      "Unknown option '--all'"
    >,
    Throws<
      Invoke<typeof parse, [argv: ["editor", "defaults", "set", "k", "v", "--open", "x"]]>,
      "Unknown option '--open'"
    >,
    Throws<
      Invoke<typeof parse, [argv: ["agent", "start", "acme/w", "--kill", "extra", "--", "cmd"]]>,
      "Unknown option '--kill'"
    >,
    Throws<Invoke<typeof parse, [argv: ["agent", "list", "--name"]]>, "Unknown option '--name'">,
    Expect<
      Invoke<typeof parse, [argv: ["domain", "acme", "frob", "--ttl", "30m"]]>,
      "=",
      { values: { ttl: "30m" }; positionals: ["acme", "frob"]; rest: null }
    >,
  ];
}

/** Control characters, C0, DEL and C1: a newline would end the command line, and an escape
 *  (a bracketed paste's end, ESC[201~) is read by the terminal, not the shell. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** What makes the line shown another line than the one that runs: the bidi controls, which
 *  reorder what is shown, and the line and paragraph separators. */
const UNSEEN = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;

/** A value as a shell reads it back, always quoted: in single quotes, where `$`, a backquote and
 *  `!` are only themselves and a zsh global alias (`H='| head'`) is not expanded. A value with
 *  any character past ASCII is written as $'...', each byte of its UTF-8 but letters and digits
 *  as \xHH, which bash 3.2 and zsh read alike: bash 3.2's readline, in a locale that is not
 *  UTF-8, reads a byte from 0x80 up as Meta and a key (a pound sign is M-#, which comments the line out
 *  and runs it). So the line is ASCII. A control character, or one that reorders the line as
 *  shown, has no line: commandLine refuses it first. */
export const quote = (word: string): string => {
  if (CONTROL.test(word) || UNSEEN.test(word))
    throw new Error("a word to quote has a control character");
  if (/^[\x20-\x7e]*$/.test(word)) return `'${word.replaceAll("'", `'\\''`)}'`;
  let escaped = "";
  for (const byte of new TextEncoder().encode(word))
    escaped += /[A-Za-z0-9]/.test(String.fromCharCode(byte))
      ? String.fromCharCode(byte)
      : `\\x${byte.toString(16).padStart(2, "0")}`;
  return `$'${escaped}'`;
};

declare namespace quote {
  /** every value quoted, so nothing in it is read as anything else; past ASCII, its bytes */
  export type Quotes = Table<
    typeof quote,
    [
      [[word: "acme/w1"], "'acme/w1'"],
      [[word: "H"], "'H'"],
      [[word: "two words"], "'two words'"],
      [[word: "it's"], "'it'\\''s'"],
      [[word: "$HOME"], "'$HOME'"],
      [[word: "a`b`"], "'a`b`'"],
      [[word: "!!"], "'!!'"],
      [[word: "=ls"], "'=ls'"],
      [[word: ""], "''"],
      [[word: "Caf\u00e9 \u00a3"], "$'Caf\\xc3\\xa9\\x20\\xc2\\xa3'"],
      [[word: "\u00c5's!"], "$'\\xc3\\x85\\x27s\\x21'"],
    ]
  >;
  /** a control character, NUL among them, and a bidi control are not quoted */
  export type Refuses = [
    Throws<Invoke<typeof quote, [word: "a\u0000b"]>, "control character">,
    Throws<Invoke<typeof quote, [word: "a\u001b[201~b"]>, "control character">,
    Throws<Invoke<typeof quote, [word: "a\u202eb"]>, "control character">,
  ];
}

/** A command's fields, as the page's form gives them: an argument by its name, a flag by
 *  `--name`, the command after `--` by `--`. A list for one given again; true for a flag that
 *  takes no value. */
export type Fields = Record<string, string | string[] | boolean | undefined>;

/** Words for which the command after `--` must be a shell's line: run as a program's name,
 *  each is a shell's own word (cd, export, a loop) or nothing at all. */
const SHELL_WORDS = new Set(
  ". : alias bg builtin case cd command declare eval exec export fc fg for function getopts hash history if jobs let local popd pushd read readonly select set shift shopt source time times trap type typeset ulimit umask unalias unset until wait while { [[ !".split(
    " ",
  ),
);
/** What a value names, as the CLI tells them apart: `rm` removes a domain for a name without a
 *  slash, and a workspace for one with. */
const SHAPES: Partial<Record<Kind, [RegExp, string]>> = {
  domain: [/^[^/]+$/, "names a domain, which has no '/' (a workspace is <domain>/<workspace>)"],
  workspace: [/^[^/]+\/[^/]+$/, "names a workspace: <domain>/<workspace>, with one '/'"],
};

/** The command line a command's form makes, each value quoted for a shell, once it has every
 *  value it needs (null until then: what it still needs is listed, never put in the line); or
 *  why a value cannot be given. The command after `--` runs in the workspace: plain words go
 *  as its words, and anything a shell would read (`a; b`, `$(x)`, `FOO=1 npm test`, `cd x`)
 *  as one line for bash there, never for the Mac's shell. */
export const commandLine = (
  id: string,
  fields: Fields,
): { line: string | null; missing: string[] } | { error: string } => {
  const c = COMMANDS.find((each) => each.id === id);
  if (!c) return { error: `desolate has no command '${id}'` };
  const words: string[] = ["desolate"];
  const missing: string[] = [];
  const values = (key: string): string[] => {
    const given = fields[key];
    return (Array.isArray(given) ? given : typeof given === "string" ? [given] : []).filter(
      (v): v is string => typeof v === "string" && v !== "",
    );
  };
  for (const [key, value] of Object.entries(fields))
    for (const v of Array.isArray(value) ? value : [value])
      if (typeof v === "string" && (CONTROL.test(v) || UNSEEN.test(v)))
        return {
          error: `${key === "--" ? "the command after --" : key} has a character that is not text (a line break, a tab, an escape, a bidi control): give it as plain text on one line`,
        };
  // The words after the verb, as the CLI will read them, and which field gave each.
  const read: [word: string, key: string | null][] = [];
  for (const p of c.parts) {
    if ("word" in p) {
      words.push(p.word);
      if (words.length > 2) read.push([p.word, null]);
    } else if ("rest" in p) {
      const command = typeof fields["--"] === "string" ? fields["--"].trim() : "";
      const split = command.split(/\s+/);
      const plain = split.every((w) => /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/.test(w));
      if (!command) {
        if (!p.optional) missing.push("the command after --");
      } else if (!plain || SHELL_WORDS.has(split[0]!) || /^[A-Za-z_]\w*=/.test(split[0]!))
        words.push("--", "bash", "-lc", quote(command));
      else {
        // One at a time: a long command is many words, more than a call's arguments may be.
        words.push("--");
        for (const word of split) words.push(quote(word));
      }
    } else if ("flag" in p && !p.value) {
      if (fields[`--${p.flag}`] === true || (!p.optional && !p.hidden)) words.push(`--${p.flag}`);
    } else {
      const key = "flag" in p ? `--${p.flag}` : p.name;
      const given = values(key);
      const bad = given.find((v) => v.startsWith("-"));
      if (bad !== undefined)
        return { error: `${key} cannot start with '-': desolate would read '${bad}' as a flag` };
      const shape = SHAPES["flag" in p ? p.value!.kind : p.kind];
      if (shape && given.some((v) => !shape[0].test(v))) return { error: `${key} ${shape[1]}` };
      if ("arg" in p) for (const value of given) read.push([value, key]);
      if (!given.length && !p.optional) missing.push(key);
      for (const value of p.repeat ? given : given.slice(0, 1)) {
        if ("flag" in p) words.push(`--${p.flag}`);
        words.push(quote(value));
      }
    }
  }
  // A value where another command of the verb has a word (a domain named `create`), which fits
  // the line as well as this one: the CLI would read it as that command.
  const words_ = read.map(([word]) => word);
  for (const other of COMMANDS)
    if (other !== c && other.verbs[0] === c.verbs[0] && fit(other, words_) >= fit(c, words_)) {
      const theirs = other.parts.filter((p) => "word" in p || "arg" in p).slice(1);
      const taken = read.find(
        ([word, key], i) =>
          key !== null && (theirs[i] as { word?: string } | undefined)?.word === word,
      );
      if (taken)
        return {
          error: `${taken[1]} cannot be '${taken[0]}': desolate would read it as the command word '${taken[0]}'`,
        };
    }
  // One of these flags, and only one (`secret set`: --headers or --anywhere), each given as
  // what it takes: a value, or for a flag that takes none, true.
  const said = c.oneOf.filter((flag) =>
    c.parts.some((p) => "flag" in p && `--${p.flag}` === flag && !p.value)
      ? fields[flag] === true
      : values(flag).length > 0,
  );
  if (said.length > 1) return { error: `${c.oneOf.join(" or ")}, not both` };
  if (c.oneOf.length && !said.length) missing.push(c.oneOf.join(" or "));
  if (c.json && fields["--json"] === true) words.push("--json");
  return { line: missing.length ? null : words.join(" "), missing };
};

declare namespace commandLine {
  /** in the command's order, each value quoted; with a value missing, no line, and what is
   *  missing said */
  export type Makes = [
    Expect<
      Invoke<
        typeof commandLine,
        [
          id: "domain secret copy --all",
          fields: {
            domain: "acme";
            "--from": "old one";
            "--exclude": ["KEY", "it's"];
            "--json": true;
          },
        ]
      >,
      "=",
      {
        line: "desolate domain 'acme' secret copy --all --from 'old one' --exclude 'KEY' --exclude 'it'\\''s' --json";
        missing: [];
      }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "push", fields: { domain: "acme"; "--squash": true }]>,
      "=",
      { line: null; missing: ["repo", "branch", "--expect"] }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "approve --web", fields: {}]>,
      "=",
      { line: "desolate approve --web"; missing: [] }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "exec", fields: { workspace: "acme/w1"; "--": "  " }]>,
      "=",
      { line: null; missing: ["the command after --"] }
    >,
  ];
  /** the command after `--` runs in the workspace: plain words as its words, each quoted; a
   *  line with anything a shell reads (`;`, `&&`, `$(...)`), an assignment first or a shell's
   *  own word (cd) as one argument to bash there, so nothing of it runs on the Mac. A command
   *  of many words is still one line */
  export type InTheWorkspace = [
    Expect<
      Invoke<
        typeof commandLine,
        [id: "agent start", fields: { workspace: "acme/w1"; "--": "npm run dev -- --port 3000" }]
      >,
      "=",
      {
        line: "desolate agent start 'acme/w1' -- 'npm' 'run' 'dev' '--' '--port' '3000'";
        missing: [];
      }
    >,
    Expect<
      Invoke<
        typeof commandLine,
        [id: "exec", fields: { workspace: "acme/w1"; "--": "make && echo $(id); rm x" }]
      >,
      "=",
      { line: "desolate exec 'acme/w1' -- bash -lc 'make && echo $(id); rm x'"; missing: [] }
    >,
    Expect<
      Invoke<
        typeof commandLine,
        [id: "exec", fields: { workspace: "a/b"; "--": "FOO=1 npm test" }]
      >,
      "=",
      { line: "desolate exec 'a/b' -- bash -lc 'FOO=1 npm test'"; missing: [] }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "exec", fields: { workspace: "a/b"; "--": "cd web" }]>,
      "=",
      { line: "desolate exec 'a/b' -- bash -lc 'cd web'"; missing: [] }
    >,
    Expect<
      Invoke<
        typeof commandLine,
        [id: "exec", fields: { workspace: "a/b"; "--": `${Repeat<"a ", 150000>}a` }]
      >,
      "matches",
      { missing: [] }
    >,
  ];
  /** secret set needs --headers or --anywhere, and not both, as the command does; a flag given
   *  as what it does not take (--anywhere as text) is not given */
  export type OneOf = [
    Expect<
      Invoke<
        typeof commandLine,
        [id: "domain secret set", fields: { domain: "acme"; NAME: "KEY"; "--hosts": "api.x.com" }]
      >,
      "=",
      { line: null; missing: ["--headers or --anywhere"] }
    >,
    Expect<
      Invoke<
        typeof commandLine,
        [
          id: "domain secret set",
          fields: { domain: "acme"; NAME: "KEY"; "--hosts": "api.x.com"; "--anywhere": "yes" },
        ]
      >,
      "=",
      { line: null; missing: ["--headers or --anywhere"] }
    >,
    Expect<
      Invoke<
        typeof commandLine,
        [
          id: "domain secret set",
          fields: { domain: "acme"; NAME: "KEY"; "--hosts": "api.x.com"; "--anywhere": true },
        ]
      >,
      "=",
      {
        line: "desolate domain 'acme' secret set 'KEY' --hosts 'api.x.com' --anywhere";
        missing: [];
      }
    >,
    Expect<
      Invoke<
        typeof commandLine,
        [
          id: "domain secret set",
          fields: {
            domain: "acme";
            NAME: "KEY";
            "--hosts": "a";
            "--headers": "authorization";
            "--anywhere": true;
          },
        ]
      >,
      "=",
      { error: "--headers or --anywhere, not both" }
    >,
  ];
  /** what the command would read otherwise is refused: a value that starts with `-`; a control
   *  character or a bidi control in any field (a line break, a bracketed paste's escape); a
   *  domain with a '/' or a workspace without one (`rm` tells them apart by it); and a value
   *  that is another command's word where it stands. The controls, a word that is not one and
   *  a workspace with its '/', are taken. An unknown command is said */
  export type Refuses = [
    Expect<
      Invoke<typeof commandLine, [id: "fetch", fields: { repo: "--all" }]>,
      "=",
      { error: "repo cannot start with '-': desolate would read '--all' as a flag" }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "exec", fields: { workspace: "a/b"; "--": "ls\nrm -rf ~" }]>,
      "=",
      {
        error: "the command after -- has a character that is not text (a line break, a tab, an escape, a bidi control): give it as plain text on one line";
      }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "domain show", fields: { domain: "a\u001b[201~b" }]>,
      "=",
      {
        error: "domain has a character that is not text (a line break, a tab, an escape, a bidi control): give it as plain text on one line";
      }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "domain create", fields: { slug: "a"; "--title": "x‮y" }]>,
      "=",
      {
        error: "--title has a character that is not text (a line break, a tab, an escape, a bidi control): give it as plain text on one line";
      }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "rm workspace", fields: { workspace: "acme" }]>,
      "=",
      { error: "workspace names a workspace: <domain>/<workspace>, with one '/'" }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "rm domain", fields: { domain: "acme/w" }]>,
      "=",
      { error: "domain names a domain, which has no '/' (a workspace is <domain>/<workspace>)" }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "rm workspace", fields: { workspace: "acme/w" }]>,
      "=",
      { line: "desolate rm 'acme/w'"; missing: [] }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "domain show", fields: { domain: "create" }]>,
      "=",
      { error: "domain cannot be 'create': desolate would read it as the command word 'create'" }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "offers", fields: { domain: "dismiss" }]>,
      "=",
      { error: "domain cannot be 'dismiss': desolate would read it as the command word 'dismiss'" }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "domain show", fields: { domain: "created" }]>,
      "=",
      { line: "desolate domain 'created' show"; missing: [] }
    >,
    Expect<
      Invoke<typeof commandLine, [id: "frob", fields: {}]>,
      "=",
      { error: "desolate has no command 'frob'" }
    >,
  ];
}

/** What the Commands page asks the state service for (POST /commands/line), as the request's
 *  text: JSON of an object with a command's id and its fields is answered with its line, and
 *  anything else (not JSON, `null`, a list) with a 400. */
export const lineAsked = (
  text: string,
): [status: 200 | 400, answer: ReturnType<typeof commandLine>] => {
  let asked: unknown;
  try {
    asked = JSON.parse(text);
  } catch {
    asked = null;
  }
  return isRecord(asked) && typeof asked.id === "string" && isRecord(asked.fields)
    ? [200, commandLine(asked.id, asked.fields as Fields)]
    : [400, { error: "a command's id and its fields, as JSON" }];
};

declare namespace lineAsked {
  /** what is not JSON, null, a list or a string is a bad request, not a failure; the control,
   *  a whole one, is answered */
  export type Answers = Table<
    typeof lineAsked,
    [
      [[text: "{"], [400, { error: "a command's id and its fields, as JSON" }]],
      [[text: "null"], [400, { error: "a command's id and its fields, as JSON" }]],
      [[text: "[]"], [400, { error: "a command's id and its fields, as JSON" }]],
      [[text: '"approve"'], [400, { error: "a command's id and its fields, as JSON" }]],
      [
        [text: '{"id": "approve --web", "fields": null}'],
        [400, { error: "a command's id and its fields, as JSON" }],
      ],
      [
        [text: '{"id": "approve --web", "fields": {}}'],
        [200, { line: "desolate approve --web"; missing: [] }],
      ],
    ]
  >;
}

/** A command as JSON Schema (2020-12): an object whose properties are its arguments (by
 *  name), its flags (`--name`) and the command after `--` (`--`), each with its type and what
 *  it names (`x-kind`), and where the command line puts it (`x-usage`, in order). What the
 *  page builds its form from. */
export const jsonSchema = (id: string) => {
  const c = COMMANDS.find((each) => each.id === id);
  if (!c) throw new Error(`desolate has no command '${id}'`);
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  const order: string[] = [];
  const typed = (v: Value, repeat: boolean) => {
    const one = v.choices ? { type: "string", enum: v.choices } : { type: "string" };
    return {
      ...(repeat ? { type: "array", items: one } : one),
      title: v.shown,
      description: KINDS[v.kind],
      "x-kind": v.kind,
      ...(v.of ? { "x-of": v.of } : {}),
    };
  };
  for (const p of c.parts) {
    if ("word" in p) continue;
    if ("hidden" in p && p.hidden) continue;
    const key = "rest" in p ? "--" : "flag" in p ? `--${p.flag}` : p.name;
    order.push(key);
    if (!p.optional) required.push(key);
    properties[key] =
      "rest" in p
        ? {
            type: "string",
            title: "command",
            description: "what to run in the workspace, as you would type it in its terminal",
            "x-kind": "text",
          }
        : "flag" in p && !p.value
          ? { type: "boolean", title: `--${p.flag}` }
          : typed("flag" in p ? p.value! : p, p.repeat);
  }
  if (c.json) {
    order.push("--json");
    properties["--json"] = { type: "boolean", title: "--json", description: "its answer as JSON" };
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `desolate:${c.id}`,
    title: `desolate ${c.id}`,
    description: c.about,
    type: "object",
    properties,
    required,
    additionalProperties: false,
    "x-summary": c.summary,
    "x-usage": `desolate ${usage(c)}`,
    "x-order": order,
    "x-group": c.group.replace(/:$/, ""),
    ...(c.oneOf.length ? { oneOf: c.oneOf.map((flag) => ({ required: [flag] })) } : {}),
  };
};

declare namespace jsonSchema {
  /** each argument and flag a property, with its type, what it names and whether it is
   *  required; a secret's names come from the field named for its domain */
  export type Describes = [
    Expect<
      Invoke<typeof jsonSchema, [id: "domain secret on"]>,
      "matches",
      {
        title: "desolate domain secret on";
        required: ["domain", "NAME"];
        properties: {
          domain: { type: "string"; "x-kind": "domain" };
          NAME: { type: "string"; "x-kind": "secret" };
          "--ttl": { type: "string"; "x-kind": "duration" };
        };
        "x-order": ["domain", "NAME", "--ttl"];
      }
    >,
    Expect<
      Invoke<typeof jsonSchema, [id: "domain secret copy --all"]>,
      "matches",
      {
        required: ["domain", "--all", "--from"];
        properties: {
          "--all": { type: "boolean" };
          "--exclude": { type: "array"; items: { type: "string" }; "x-of": "--from" };
        };
      }
    >,
  ];
}
