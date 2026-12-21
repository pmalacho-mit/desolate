# Getting started with desolate

From nothing to working on one of your repositories in a VM of its own: its code, its
dependencies and its dev servers run there, in the project's devcontainer, with an editor in
your browser, and none of your credentials. What you commit is reviewed by you and pushed with
one click. Under half an hour, most of it waiting for the first VM images to download.
Handing a task to a coding agent is the same workspace, with a program working in it instead
of you (step 6). One of desolate's first users? Read [dogfooding.md](dogfooding.md) first.

![The dashboard: what needs you on top, then each domain's workspaces and their live branches](assets/dashboard.png)

## What you need

- **A Mac with Apple silicon** (M1 or later). desolate runs its VMs with Apple's
  Virtualization.framework, through Lima; an Intel Mac is not supported.
- **Apple's Command Line Tools** (`xcode-select --install`; installing Homebrew installs
  them, and Xcode includes them). desolate uses two of the programs they provide on the Mac:
  `git`, and `/usr/bin/python3`, which `desolate doctor` uses to ask macOS whether each VM
  is sandboxed. Without them, both are placeholders that offer to install the tools, and
  that doctor check fails.
- **Homebrew**, and from it: `brew install lima node gh jq` (`jq` is for the recipes in step 6)
  - Lima **2.3 or newer** (`limactl --version`): older versions let a confined VM's pings out.
  - node **22.18 or newer**: desolate is TypeScript that node runs directly.
  - GitHub's CLI, signed in (`gh auth login`) as someone who can add deploy keys to the
    repositories you want to work on: that is admin on the repository. Without it, see step
    3 (`--keys-by-hand`, or `--no-push`).
- **Chrome or Firefox.** desolate's pages live at names under `localhost`
  (`desolate.localhost`, `desolate-git.localhost`, ...). Those browsers resolve them; Safari
  does not.
- About 15 GB of disk for the VM images and your repositories' mirrors.

You do **not** need Docker on your Mac: the projects' devcontainers run inside the VMs.

## 1. Install

```bash
git clone --branch release https://github.com/pmalacho-mit/desolate ~/desolate
mkdir -p ~/.local/bin && ln -sf ~/desolate/cli.sh ~/.local/bin/desolate
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc
desolate help
```

Leave the clone where it is: every VM reads desolate's code from it. Tab completion (TAB
completes commands, and your domains and workspaces by name):

```bash
echo 'source <(desolate completion)' >> ~/.zshrc && source ~/.zshrc
```

(In bash, `~/.bashrc` instead.)

## 2. Bootstrap the stack

```bash
desolate bootstrap
```

This makes the **root VM**, which holds every deploy key and your repositories' mirrors and
never runs any repository's code, then starts the host daemon, then runs `desolate doctor`. The
first time it downloads a base image and takes 5 to 10 minutes; after that, seconds. It ends
with every check passed:

```
  ok   root: the Mac's loopback is walled off: the root's own user cannot reach a port that answers on the Mac's 127.0.0.1, ...
doctor: all checks passed.
```

If macOS asks whether `limactl` may accept incoming network connections, **click Deny**:
desolate listens only on your Mac's loopback ([why](reference.md#on-a-mac-if-macos-asks-about-limactl-and-incoming-connections)).

**Your browser.** Most of desolate is pages in your browser, all served on your Mac at
`*.localhost` names (Chrome; Safari cannot open `*.localhost`). One command signs your browser
in to all of them:

```bash
desolate ui --open
```

Run it the first time, and again after you quit the browser: quitting signs the browser out of
every page, a clean slate. (`desolate ui --link` prints the link instead, for a browser of your
choosing.)

| Page | What it is for |
|---|---|
| **Dashboard** | domains, workspaces, review, push |
| **Approval page** | approving each push; **Push** on the dashboard opens it |
| **Secrets**, **Editor defaults** | a domain's secrets, and every editor's defaults; linked from the dashboard |
| **Git terminal** | Open in git, from a review |
| **Editors** | each workspace's VSCodium; **Open editor** carries its own token |
| **Dev servers** | your app, at its workspace's name; no sign-in |

The link goes through the approval page, then the git terminal, then the dashboard, where it
stops. Each page trades a code that works once, for a minute, for a cookie only that page's own
name gets, and a key only that page's own address keeps. The pages are separate on purpose: each is its own site, so no page can act as
another.
- **The dashboard can never approve a push, see a secret's value, or type in your git
  terminal.** It is served by the root VM's ordinary user, which reads everything domains
  send. So the link starts on your Mac's own pages, and the root sees only the dashboard's
  code, after the other two are spent.
- **The approval page, the secrets page and the editor defaults are your Mac's.** They hold
  what decides what leaves desolate.
- **A page without its cookie says which command to run.** Each page still has its own command,
  `desolate approve --web --open` and `desolate git --open`, which signs in to that page alone.

Treat the addresses these commands print like passwords: whoever opens one is signed in.

## 3. Clone a repository: it is a domain

```bash
desolate clone you/app                        # makes a read and a write deploy key, registers them with gh
```

```
  read key: registered
  write key: registered (it asks you before every push)
cloned you/app: 2 branch(es), default main, 2 LFS object(s); pushable.
domain you--app: made for you/app.
next: desolate up you--app   (a workspace: a VM with its checkout, its devcontainer and an editor)
```

- `clone` keeps the keys in the root VM, where nothing a workspace runs can reach them, and
  mirrors the repository (with its LFS files). The keys are deploy keys on GitHub, titled
  `desolate read (host ...)` and `desolate write (host ...)`.
- Not an admin of the repository? `--keys-by-hand` prints the two keys for an admin to add
  (then run the same command again). `--no-push` registers a read key only: you work on it
  and review its branches, but desolate cannot push it. `--anonymous` registers no key at
  all, for a public repository.
- A clone that does not finish (GitHub refused a key, `--keys-by-hand` before the keys are
  added, a fetch that failed) keeps its keys for the next try, but the repository is not
  cloned yet: `desolate repos` says so, with the command that finishes it, and no domain or
  workspace takes it until a `desolate clone` of it finishes. That one decides anew from its
  own flags (`--anonymous`, `--no-push`).
- A push GitHub refuses ("denied to deploy key", "read only")? `desolate keys you/app --check`
  asks GitHub, with your `gh`, for the repository's deploy keys and says of each key the root
  holds whether it is there (the write key with write access), and names any old desolate key
  on the repository the root no longer holds, each with what to do. It needs admin rights on
  the repository; without them it says so, and nothing is wrong with the stack.
  `desolate keys you/app --renew` replaces each of the stack's keys that is on the repository
  with a new one (a key the repository does not have is left alone, and said): the new ones
  are registered first, the root's keyring switches to them, then the old ones are removed
  from GitHub (only those whose key is the old one). It needs admin rights on the repository
  too. A run that stops anywhere is finished by running it again. A fetch under way during a renewal may fail, and is run again; a push
  under way may fail, and is then pushed and approved again.
  Keys are the repository's, so every domain with it uses the new ones.
- A **domain** is a trust boundary: its repositories, its network rules, its secrets.
  Workspaces in one domain can see each other's branches; workspaces in different domains
  see none of each other's checkouts, branches or secrets (what domains do share is in the
  [README](../README.md#the-shape-of-it)). `clone` makes one per repository, named
  `owner--repo` (`you--app`): the repository's **home domain**, for it alone (the dashboard marks it). Repositories that work
  together go in a domain of their own: **New domain** on the dashboard, ticking them, or
  `desolate domain create you--work --repo you/app --repo you/lib`. `--no-domain` makes none.
  `desolate domain you--work add --repo you/api` adds one later: a workspace made before gets
  its checkout of it at its next start (`desolate stop you--work/w1 && desolate start
  you--work/w1`), and `start` says what it added.

## 4. Start a workspace

On the dashboard (`desolate ui --open`), a domain with no workspaces offers **Workspace on
main**: one on the default branch, the domain's own checkout of each repository. **New
workspace** on its card makes another, with the name you type (`w1`, `w2`... if none), each
repository on a new branch of that name from its default branch; the line under it says so
before you click, and whose `devcontainer.json` it runs: when more than one repository has
one, choose there (the default is the domain's, which `desolate domain <d> env --from <repo>`
sets). Both fetch each repository from the remote first (`--fetch`, a few seconds each), so
the workspace starts from the remote as it is now; untick **Fetch first** under New workspace
to start from what the root already has, as when the remote cannot be reached. `desolate up`
fetches only with `--fetch`. Or, for a branch you name:

```bash
desolate up you--app --name greet --branch feature/greet-by-name
```

```
workspace you--app/greet is up
  you/app  worktree feature/greet-by-name from main  /workspaces/you/app/.worktrees/feature-greet-by-name
  devcontainer up (mcr.microsoft.com/devcontainers/javascript-node:1-22-bookworm, user node)
  ...
the start took 81.9 s: template 63.7 s, asked the root 0.2 s, VM booted 9.6 s, services, checkouts, devcontainer and editor 8.2 s
next: desolate editor you--app/greet --open      its editor, in your browser
      desolate exec you--app/greet -- <command>     a command in its devcontainer (bash, for a shell)
```

A workspace is a VM with a worktree of each repository, on the branch you named. Each
repository can have its own branch: `--checkout you/lib=worktree:fix/token` for that one
(repeat it per repository), `--branch` for the rest, `--checkout you/lib=main` for a
repository's main checkout. A repository you name in neither gets its main checkout if no
other workspace holds it, else none. The first repository you name with `--checkout`
chooses the environment: its `devcontainer.json`, if it has one.

**Its size.** By default a workspace gets half your Mac's cores (2 to 4), a quarter of its
memory (3 to 8 GiB) and 30 GiB of disk; `desolate bootstrap` says what that comes to on your
Mac. A project can say what it needs in its `devcontainer.json`, and its workspaces get it:

```jsonc
"customizations": { "desolate": { "cpus": 4, "memory": "16g", "disk": "60g" } }
```

The spec's own `hostRequirements` (`"cpus"`, `"memory": "16gb"`, `"storage": "64gb"`, what
Codespaces reads) works too; `customizations.desolate` wins where both say. Your own choices
come first: for a domain, or for one workspace, they override the project's, and `up` says
which decided:

```bash
desolate domain you--app size --cpus 4 --memory 12g --disk 60g    # its new workspaces
desolate up you--app --name big --memory 16g                       # this one
```

A project's size is its repository's word, so it is kept within your Mac: no more CPUs than
it has cores, and no more than three quarters of its memory. `up` says what it lowered, and
what it could not read.

**Resizing one.** Stop it, then:

```bash
desolate resize you--app/greet --memory 16g    # or --cpus 6, or --disk 80g (a disk only grows)
desolate start you--app/greet
```

Or use **Resize...** on its row on the dashboard. It is off while the workspace runs, and the
row shows when the project asks for more than the workspace has. Its files, containers and
volumes stay. `desolate resize you--app/greet` with no flags says what it has, and what its
project asks for.

What it costs: CPUs are shares of your Mac's time (an idle VM uses almost none); memory is a
ceiling the VM fills as it uses it (and macOS is slow to take back); disk grows as it is
written. `desolate list` shows each workspace's size. If the
first repository (or the first you name with `--checkout`) has a `devcontainer.json`, it
runs inside the VM, as written. The first
workspace of a domain builds the domain's environment (the "template" above); the next ones
start from it in about 20 seconds. It is built again once the project's devcontainer or
desolate's own VM image (after an upgrade) has changed.

The workspace has **no credentials and no network** but its own proxy (HTTP and HTTPS to
named hosts; `desolate domain you--app net enforce` limits even that to a list).

## 5. Work in it

```bash
desolate editor you--app/greet --open        # VSCodium, running in the workspace's VM, in a browser tab
desolate exec you--app/greet -- bash         # or a shell in its devcontainer, in your own terminal
```

![The workspace's editor: both repositories in one window, and a terminal inside the devcontainer](assets/editor.png)

It is a development environment as you know it: the project's devcontainer, its tools, a
terminal, extensions. What is different is what it cannot reach: no key, no token, your Mac's
files only as its own checkouts, and the network only through its own proxy, on ports 80
and 443 ([what that means for registries and builds](reference.md)).

- **Your editor settings, everywhere.** Every workspace's editor starts from your defaults:
  `desolate editor defaults set workbench.colorTheme Dark+`, or **Editor defaults...** at
  the top of the dashboard (a page of your Mac's, with a theme and an auto-save choice and
  any setting as JSON). desolate's own default turns the web editor's auto-save off. They
  are the editor's lowest layer: what you set in an editor, the project's devcontainer
  (`customizations.vscode.settings`) and the repository's `.vscode/settings.json` all
  override them. A change reaches running editors at once; reload an open tab to see it.
- **Run it.** Start a dev server in the editor's terminal (`npm run dev`, or anything that
  listens) and open the address `desolate ports` prints:
  `http://you--app-greet-<id>.localhost:<the same port>`. Nothing to declare: a port is
  forwarded as soon as something listens on it, and each workspace's has a name of its own,
  so two workspaces can both use 3000. The `http://localhost:5173` a dev server prints works
  too: clicked, it is sent on to that address. Inside the devcontainer the name is
  `$DESOLATE_DEV_HOSTNAME`, for what needs its own address (an OAuth callback, a public URL).
- **Commit** as usual, from the terminal or the editor's Source Control. Your commits carry
  your own name and email (your Mac's `git config --global user.name` and `user.email`).
- **`git pull` and `git fetch`** get what GitHub has now: the workspace asks the root to
  refresh its copy first (a second or two), and fetches from it. Offering a branch makes
  GitHub's branch of that name its upstream, so once it is pushed `git pull` on it works
  (until then `git status` calls the upstream "gone": GitHub does not have it yet). Once its
  pull request is merged, start the next change from the default branch:
  `git fetch && git switch --no-track -c <next-branch> origin/main`.
- **`git push`** (or the editor's Sync) hands your branch to the root, which is as far as
  anything in a workspace can push through desolate. It says so:

  ```
  offered you/app feature/greet-by-name at 3f2a91c0d4e1.
  It is under "Needs you" on the dashboard now (desolate ui, on the Mac), where the person reviews it and pushes it. ...
  The offer is of this commit: after more commits, offer again (git push, or desolate offer), ...
  git reports this push as rejected below, on purpose: ...
  Nothing more is needed now: do not retry the push or look for another way to push.
   ! [remote rejected] feature/greet-by-name -> feature/greet-by-name (offered for review, not pushed: this is the expected result, ...)
  ```

  Nothing reached GitHub yet: that is step 7, from the root, and only once you approve it.
  (`desolate offer` in the workspace does the same.)

  **The error at the end is expected.** `git push` reports the branch as rejected, and exits
  with an error, on purpose. If git counted it as pushed, it would record `origin/<branch>`,
  and `git status`, the editor and every other tool would then say GitHub has a branch it
  does not have. The editor's Publish Branch and Sync show a red "Can't push refs to remote.
  Try running Pull first" dialog for the same reason, and the button still says Publish
  Branch until the push lands. Close the dialog: the branch was offered. Show Command Output has the
  `offered ... at ...` line, and the dashboard lists the branch. Pushing again only offers it
  again (the newer offer replaces the older one), so it does no harm. Do push again after
  more commits: an offer is of the commit offered, and the dashboard shows one that moved
  since as "Moved since it was offered", not pushable until it is offered again.

Every commit on every branch reaches the root within seconds, offered or not; offering says
"this one is ready".

## 6. Or hand it to an agent

A coding agent works in a workspace the way you do, and runs with the same limits: what it
can break is its own VM. desolate has no agent built in. It keeps a program running in a
workspace with its own terminal, whether or not you are watching:

```bash
desolate agent start you--app/greet -- <command>    # any program: an agent, a watcher, a long test run
desolate agent attach you--app/greet                # your terminal on it; Ctrl-] lets go, it keeps running
```

and its **recipes** ([`recipes/`](../recipes/README.md)) put the steps for a whole task in
one script you can read: a workspace on its own branch, the agent, and what to tell it. For
Claude Code, a subscription token, held in the root VM and never in a workspace: the first time
you run the recipe below in your terminal, it asks you to paste one, which `claude
setup-token` prints (on your Mac, in another terminal); other domains get a copy. To set or
replace it yourself:

```bash
desolate domain you--app secret set CLAUDE-OAUTH --hosts api.anthropic.com --headers authorization   # paste it
```

(Or **Add a secret...** on the domain's card on the dashboard: the secrets page, which is your
Mac's, like the approval page. The value goes from it to the root and is never shown on a page
again; `desolate domain you--app secret show CLAUDE-OAUTH` shows it in your terminal.)

A project with a `.env` full of keys: `desolate domain you--app secret import path/to/.env
--print-env > workspace.env` makes its API keys secrets and writes the `.env` the workspace
uses, with their names (or **Import a .env** on the secrets page). A key it cannot place,
such as a GitHub token, is left out of that `.env` unless you choose. The reference says what
can be a secret and what cannot. Another domain with the same repository takes every secret
with `desolate domain <new> secret copy --all --from <old>`, and the same `.env` works there.

then, for each task:

```bash
~/desolate/recipes/claude.sh you--app "Greet the user by name, with a test"
```

The workspace holds the name `CLAUDE-OAUTH`, which its proxy replaces on the way to
api.anthropic.com. Another agent is the same recipe with its own credential and install
steps: [`recipes/README.md`](../recipes/README.md). The agent reads
[`AGENTS.md`](../AGENTS.md) (in every workspace at `/desolate/release/AGENTS.md`): it commits,
says how it is going with `desolate status set <colour> "<message>"`, and offers its branch
when it is done. Running agents, watching them and several at once: [agents.md](agents.md).

## 7. Review

```bash
desolate ui --open                           # the dashboard
```

Everything committed in a workspace reaches the root within seconds. The dashboard shows
what needs you on top (offers, a workspace asking for help), then each domain as a card:

- **each workspace's state** as a pill (running, stopped, or what the dashboard is doing to
  it: being made, starting, stopping, deleting, with the step it is at);
- **each checkout's branch** as it changes, and whether its commits are on the remote (or
  squashed there, with the command that carries the branch on from the squash);
- **each workspace's agents** (`desolate agent start`, step 6), running or ended: hover one
  for its command, when it last printed, and how to attach to it;
- **every branch of the domain** under **Branches**:

![Every branch a domain has, offered or not, with Review and Open in git](assets/dashboard-branches.png)

Cards fold to a line, and the domains filter by name or repository; hover a pill for what it
means.

**Review** (or a checkout's **Diff**) opens a panel on the right, the window's height, as wide
as you drag it. It shows what a push would send: the commits, the files changed (each with
its lines added and removed; filter them, and click one to go to it in the diff), and the
diff, made by git in the root VM, from the objects alone (nothing in the branch runs), against
the remote's default branch as last fetched (**Fetch now** fetches it).
- **One commit at a time:** click a commit to see its changes alone, and shift-click another
  for a run of them; the files and the diff follow, and the list says how many of the commits
  you are seeing. **Show all** goes back. **Push** always sends the whole branch.
- **Who wrote a commit, and its whole message:** a commit's **Message** shows them, made
  safe as its subject is. A file whose name only looks like one that runs on the forge, or
  like `README.md` (a Cyrillic Е, a division slash), says "its name has letters that look
  like others".
- **Names carry an icon in their kind's colour:** a locked shield for a **domain**, a screen
  for a **workspace**, and for a **repository**, a **branch** and a **commit** GitHub's own icons.
  Hover one for its kind. Click a domain or a workspace to go to its card or row.

![Reviewing an offer with one of its three commits picked: the files that commit changes, and its diff as text](assets/review.png)

## 8. Push it

Two ways, and both end with you approving the exact commit:

- From the dashboard: **Push exactly <commit>**. It opens the approval page in a new tab,
  where you approve exactly that commit. (Your browser is signed in to it by `desolate ui --open`:
  step 2. Or approve with `desolate approve` in a terminal.)
  Once it is pushed, the workspace's row and the branch's row under **Branches** say
  **pushed**, with **Open pull request** (GitHub's page for it, in your browser, as you).
  When the pull request is merged, **Fetch now** beside it shows it at once (the root also
  looks every 15 minutes): the row then says **merged into main**, and how to carry on in
  each checkout that is merged: `git fetch && git switch --no-track -c <next-branch> origin/main`.
  The default branch is pushed the same way: the review says so in red at its top, since a
  push there changes it on the remote with no pull request first.
- **Open in git**, in the review: the git terminal, on that branch as the workspace has it
  (`git status` says how far ahead of the remote it is), where `git push` sends it.
- From the **git terminal**, which is git as you use it anywhere, in a VM of its own with no
  network and no keys:

```bash
desolate git you/app --open
```

```bash
desolate fetch                                  # in the git terminal: refresh this clone and its domains' others from GitHub
git log --oneline you--app/feature/greet-by-name    # each domain is a remote
git push origin you--app/feature/greet-by-name:refs/heads/feature/greet-by-name
```

A shell in the git terminal stays open when its tab closes (or the laptop sleeps): open the
terminal again and it offers the shell back, as you left it, each by a number and its last
line; a reload goes straight back to the tab's own shell. `exit` ends one. At most six are
open at once (the setting `git.shells`, `DESOLATE_GIT_SHELLS`; the lines a tab keeps to scroll
back through are `git.scrollbackLines`). `git push` and `desolate fetch` wait for as long as
you do, and say what the host is doing meanwhile; Ctrl-C withdraws a push until it is handed
to the root, after which you decline it on the approval page.

The push waits for you, and the approval opens beside the terminal: what the push names, and
what it would send, worked out in the root. **Approve** arms once the pointer has rested
on it for a second while nothing on the page changed: rest it on the button, then click (a
click before that does nothing, and the line under the buttons says why). One click, and the root pushes exactly that commit, and nothing else:
the pack that goes is the one desolate's reviewer made of its commits, and what you approve
names it. The card then says it is being pushed, and goes once the root's pusher reports the
remote has it: a line under **Pushed** says so, with **Open a pull request** (GitHub's page,
into the repository's default branch). A push that fails keeps its card, saying why in the
pusher's words, until you dismiss it; one not heard of in three minutes says that, and where
to look. Once nothing else waits, the keys go back to the shell.

What the approval page shows, and the two choices it may add:

- **Files changed in between.** The file list is the net change. Each commit is pushed,
  though, so a file one commit added and a later one took out again is in the history. The
  page lists those files, and **Show each commit whole** shows every commit on its own
  (one commit too): who wrote it, when, its whole message and its diff.
- **Names and messages read as they are.** What would reorder or hide text (a right-to-left
  override, a zero-width space, a newline, an escape) is shown as `?` in a name and named
  (`⟨U+202E⟩`) in a message or diff; a name that starts or ends in a space is quoted, as git
  quotes it; a name that only looks like a workflow or `README.md` says so.
- **Nothing is cut.** A long list shows a page and a **Show more** for the rest; a long
  diff, a page and **Show more of it**. Every warning, and every file that changes what runs
  on the forge, is shown before you approve. A large push takes the reviewer a while: the
  page says what it is doing ("packing (1,200 of 8,000), 2 min") and waits as long as you
  do. Approve arms once it has said what the push sends.
- **Approve, squashed into one commit.** With two commits or more, this pushes them as one:
  the last commit's files, on what the branch builds on, titled by the last commit's subject,
  with a message listing every commit. Nothing that was in between reaches the remote. The workspace's branch still has
  the commits that were squashed, so to carry on, move it onto the squash. After the push,
  the Mac prints the command, to run in the workspace:

  ```bash
  git fetch && git rebase --rebase-merges --autostash --onto origin/<branch> <the commit squashed> <branch>
  ```

  It keeps anything you committed since (a merge stays a merge), and sets aside and puts
  back what you have not committed. Forget, and the next push says the remote's branch is
  the squash, and names the command again.
  From a terminal: `desolate push ... --squash`, or `desolate approve --squash`.
- **Replacing a branch.** A push that does not build on the remote's branch replaces it, and
  drops the commits only the remote has. The page says so in red, and approves it only once
  you type the branch's name. `desolate push` needs `--replace` for it, and the terminal asks
  you to type `replace <branch>`.

![A push from the git terminal, waiting for approval beside it](assets/git-approve.png)

## 9. Hear about it

```bash
desolate notify            # macOS notifications: a push waiting, an offer, a workspace asking for you
desolate events            # the same, as JSON lines, for your own scripts
```

The [reference](reference.md#approving-pushing-and-the-pages-desolate-serves) ("Your own scripts") has a script that opens a pull request for
every branch desolate pushes.

## Day to day

| | |
|---|---|
| `desolate list` | every domain and workspace, with the branch each checkout is on now |
| `desolate branches [<domain>]` | every branch the domains have, offered or not |
| `desolate review <domain> <repo> <branch> [--diff]` | what a push would send |
| `desolate stop / start / rm <domain>/<workspace>` | a workspace's VM; `rm` removes the VM (its branches stay in the domain's clones). The dashboard's **Delete** does it only when nothing in it would be lost and its commits are on the remote; hover it to see why it is off |
| `desolate fetch <repo>` | refresh a mirror from its remote |
| `desolate doctor` | every check, with what to do about each that fails |
| `desolate down` | stop every VM and the daemon; remove nothing |
| `desolate bootstrap`, then `desolate start <domain>/<workspace>` | bring it back after `down` or a restart of the Mac |
| `git pull`, then `desolate bootstrap` | upgrade desolate (see [Upgrading desolate](#upgrading-desolate)) |

## Upgrading desolate

```bash
git -C <your desolate checkout> pull
desolate bootstrap
```

That is the whole of it; nothing of yours is touched. `bootstrap` restarts the host daemon
and the root's services on the new code. When the new desolate changes the VMs' image
(`pins.env`, a lock, `image/provision.sh`), it also provisions the base and the root VM
again, in place: a few minutes, once, and the root's keys and secrets stay where they are.
The git VM is made again (your clones in it are on your Mac), and a domain's template on its
next `up`.

- **Running workspaces keep going** on the code and tools they started with. `desolate stop`
  then `desolate start` gives one the new code. (A devcontainer made before 2026-11-16 can
  read `desolate` and `/desolate/status` half-replaced after an upgrade, until that stop and
  start makes it again.) One made before an image change keeps its
  older tools until it is made again: `desolate rm <d>/<w>`, then `desolate up <d> --name <w>
  --branch <its branch>` (its checkouts, committed or not, are on your Mac and are kept).
- **One checkout per stack.** The VMs run desolate from the folder they were made from. Run
  desolate from that folder; `desolate doctor` fails if the stack's VMs run another
  checkout's code. To move a stack to another checkout: `desolate destroy`, then
  `desolate bootstrap` from the new one.
- **`desolate destroy` keeps everything but the VMs**, keys included: the root's keys,
  repository list, secrets and network rules are taken out of the root VM first
  (`~/.desolate/root-kept`), and the next `bootstrap` puts them into the new root and
  deletes that copy. `desolate start <d>/<w>` then makes a workspace's VM again, on its
  checkouts.

## Removing it

```bash
desolate rm you--app/greet            # a workspace's VM (its branches stay); or Delete on the dashboard
desolate rm you--app                   # a domain and its clones, if nothing in them would be lost (--discard: lose it)
desolate domain you--app remove --repo you/lib   # one repository out of a domain (its workspaces stopped)
desolate destroy                  # every VM; your clones, keys and secrets stay (the next bootstrap puts them back)
desolate destroy --all            # and ~/.desolate: mirrors, clones, the root's keys
```

What each of these removes from `~/.desolate` is in [home.md](home.md#what-removes-what).

Then, on GitHub, delete the deploy keys titled `desolate read (host ...)` and
`desolate write (host ...)` from each repository you cloned.

## When something is wrong

- **`desolate doctor`** says what is wrong and what to run. Every refusal desolate prints
  ends with a `fix:` line.
- **A page "cannot be found"**: open it in Chrome or Firefox, not Safari.
- **Something in a workspace cannot reach a host**: that is usually the point. Its requests,
  and why each was refused, are in `desolate net log you--app`; `desolate domain you--app net
  allow <host>` lets one through.
- **A devcontainer does not come up**, or a tool in it is refused permission: the line `up`
  prints names the step that failed and the command that reads its whole log. Why a spec
  that works on your own machine can fail in a workspace, and what to do, is under "When a
  devcontainer does not come up" in the [reference](reference.md).
- **The editor says "Can't push refs to remote"** after Publish Branch or Sync, or `git push`
  ends with `! [remote rejected] ... (offered for review, not pushed ...)`: the branch was
  offered, which is all a workspace can do. Review and push it from the dashboard. See
  [step 5](#5-work-in-it).
- **A push was refused at approval**, or timed out: a `git push` waits for you for as long as
  it runs (stop it, and it is off the approval page); `desolate push` waits two minutes for
  your answer at its prompt. Run it again.
- What desolate has got wrong before, and how it was found: [`incidents.md`](incidents.md).
