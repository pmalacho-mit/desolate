# Developing desolate inside desolate

desolate can be developed from a desolate workspace: you, or an agent you hand a task to,
work on its code there, run its tests there, and push the branch from the Mac like any
other project. What still needs the Mac is short: the vz tests (T4) and running the new code
for real. A private copy of this repository stood in for it when this was first tried.

## What runs where

| | In a workspace | On the Mac |
|---|---|---|
| **T1** (tsc, node tests, in-source tests) | yes | yes |
| **T2** (the fake backend: the whole stack in containers) | yes, on the workspace VM's own Docker | in a workspace, as here ([how](https://github.com/pmalacho-mit/desolate/blob/main/tests/v3/README.md#t2-from-a-mac-run-it-in-a-desolate-workspace)); under Colima, `05`, `07` and `08` cannot pass |
| **An inner stack** (`desolate bootstrap` on the fake backend) | yes, and its dashboard, approval page and editors open in your Mac's browser | n/a |
| **T4** (real VMs, vz) | no: it needs the Mac's hypervisor | yes, from your checkout |
| **An agent on it** | yes, as for any repository (`recipes/claude.sh`, or any other) | |

How long each tier takes, how to run one test or one suite, and what a failed suite leaves
to read: [tests/v3/README.md](https://github.com/pmalacho-mit/desolate/blob/main/tests/v3/README.md). To run only the tests, a clone with no keys is enough
(`--anonymous`: the repository is public).

## Once: a workspace for desolate

```bash
desolate clone pmalacho-mit/desolate --domain desolate
desolate domain desolate size --cpus 6 --memory 16g --disk 60g     # T2 runs a stack inside it
```

- **`--domain desolate`**: the name this guide and the repository's `AGENTS.md` use. The
  default would be `pmalacho-mit--desolate` (owner--repo).
- **Deploy keys need an admin of the repository.** If the `gh` on this Mac is not one (it is
  `mitdesolate`, with push but not admin), add `--keys-by-hand`. It prints the two public keys;
  the owner adds them under Settings, then Deploy keys (the write one with "Allow write
  access"); then run the same command again.
- Claude: `recipes/claude.sh` copies the token from another domain, or asks for it the first
  time it runs in your terminal ([agents.md](agents.md)).

The repository's own devcontainer gives the workspace what the tests need: Node, Python,
docker-outside-of-docker (the VM's Docker, which T2 drives), git-lfs, and
`.devcontainer/setup-test-tools.sh` run when the container is made (shellcheck, jq,
TypeScript, and an arm64 Chromium from Playwright, since Ubuntu's is a snap). Once per
workspace VM, the base image T2 needs (kept in the VM's Docker):

```bash
desolate exec desolate/<workspace> -- docker build -t desolate/base:latest -f release/image/Dockerfile release
```

`tests/v3/run.sh` puts the tests' homes on `/desolate/scratch` in a workspace: the VM's own
disk, at the same path for the VM's Docker as for the container. (`/workspaces` is a share,
where `chmod` on a socket fails; `/tmp` is the container's, which the VM's Docker cannot
bind; and a socket's path must stay under 108 bytes.)

## The loop

**1. Work in the workspace, and push from the Mac.** Yourself:

```bash
desolate up desolate --name push-label --branch mac/push-label
desolate editor desolate/push-label --open     # change it, `make test`, commit
```

then `git push` in the workspace (or `desolate offer`), which offers the branch for `main`.
Or hand it to an agent:

```bash
recipes/claude.sh desolate "Make the dashboard's Push button say which commit it pushes" --branch mac/push-label
```

It works on the branch, runs `make test` and `tests/v3/run.sh t2` inside, commits, and offers
it for `main` (the repository's [`AGENTS.md`](../../AGENTS.md), which agents working on desolate
read, says to). Then, on the Mac:

```bash
desolate ui --open      # Review the offer, then Push, and approve the exact commit
```

or `desolate push desolate pmalacho-mit/desolate mac/push-label --expect <commit>`
in a terminal. A push to the default branch (`main` here) works the same way, and the review
says loudly that it is the default branch: keep to pushing `mac/<topic>` branches yourself.
desolate does not know your rule about `release` either, so the approval, which names the
branch, is where that is kept.
Then the pull request. Once the push lands, desolate gives GitHub's page for opening it, filled
in with the branch and its base: "Open pull request" on the dashboard, or the line `open a pull
request into main, in your browser, as yourself: https://github.com/...` after `desolate push`.
You create it there, signed in as yourself: desolate holds no token that could. Or with your
own `gh`:

```bash
gh pr create --repo pmalacho-mit/desolate --head mac/push-label
```

Once the pull request is merged (by a merge, a squash or a rebase), the root notices within 15
minutes, or at the next `desolate fetch`: the dashboard marks the workspace's checkout "merged
into main", and the workspace "Its work is merged", with how to stop or remove it.

**2. Pull it on the Mac,** in the checkout desolate runs from (the one `which desolate` leads to),
on `main`:

```bash
git pull        # once the PR is merged into main
```

To try a branch before it is merged: `git fetch origin mac/push-label && git checkout mac/push-label`
there, and back with `git checkout main`.

**3. Run the new code.** Whether that means a quick restart or taking everything down depends
on what changed:

| What changed | Run | What happens |
|---|---|---|
| the pages: `root/ui/`, `host/approve-ui/`, `host/git-ui/`, `shared/ui/` | reload the browser tab | Each page's files are read from the checkout on every request. |
| `host/`, `host/vm/` (the Mac's code) | `desolate ui` | A command that needs the daemon (`ui`, `ports`, `up`, `start`, `git`, `approve --web`, `bootstrap`) restarts it when it runs other code (a hash of `host/`, `host/vm/` and `shared/`). Every command itself runs the new code at once. |
| `root/`, `shared/` | `desolate bootstrap` | The daemon and the root's services restart on the new code: 9 s. Running workspaces and agents keep running, the one you developed in included. |
| `release/workspace/desolate`, `status`, or the git remote helpers (`git-remote-desolate-offer`, `-mirror`) | nothing more than the pull | A workspace reads `release/` from the Mac's checkout as it is now: the VM links to these, and a devcontainer runs them through `workspace/entry`, so the next command in it runs the new code. A devcontainer made before `entry` existed still holds them as binds of single files, which go stale on an upgrade: stop and start it once. |
| the rest of `release/workspace/` (what runs in a workspace) | then `desolate stop desolate/<w>` and `desolate start desolate/<w>` | 24 s. Its agents end, and its devcontainer starts again. It is made again if desolate's mounts or environment for it changed (`overrideOf` in `devcontainer.ts`): what was installed in it by hand goes (put it in the devcontainer's `postCreateCommand`). A change to `workspace/entry` itself reaches a devcontainer only this way. Checkouts and uncommitted work stay. |
| `pins.env`, `image/` | `desolate bootstrap` | The base and root VMs are provisioned again in place (35 s here, once); templates are rebuilt on the next `up`. Workspaces keep their older tools until remade. |
| `tests/` only | nothing | |

**Down and back up**, all of it:

```bash
desolate down                     # every VM and the daemon stop; nothing is removed
desolate bootstrap                # back, on whatever the checkout now holds
desolate start desolate/<w>       # each workspace you want
```

**If the new code is broken,** go back to the commit that worked and run it:

```bash
git checkout <the commit before>     # in that same checkout
desolate bootstrap
```

**Run T4** from the Mac checkout for anything that touches a boundary (the VMs, shares,
egress): `TMPDIR=~/t tests/v3/run.sh t4` (Colima must be running for its stand-in forge;
[tests/v3/README.md](https://github.com/pmalacho-mit/desolate/blob/main/tests/v3/README.md) has why `TMPDIR`, and how long it takes).

## Trying new code beside the real stack

A second checkout runs a second stack, with its own home, VM names and port:

```bash
git clone https://github.com/pmalacho-mit/desolate ~/desolate-next
cd ~/desolate-next && git checkout mac/push-label
DESOLATE_HOME=~/.desolate-next release/cli.sh settings set editor.port 31681   # kept in that home
DESOLATE_INSTANCE=next DESOLATE_HOME=~/.desolate-next release/cli.sh bootstrap
```

It shares nothing with the real stack. `desolate doctor` fails if a stack's daemon could not
take its port, or if a stack's VMs run another checkout's code than the one you are running.
When it looks right, pull in the real checkout and `desolate bootstrap` there;
`DESOLATE_INSTANCE=next DESOLATE_HOME=~/.desolate-next release/cli.sh destroy --all` removes
the second one.

## An inner stack, and its pages in your browser

To work on the dashboard, the approval page or anything else a browser shows, run a stack
inside the workspace (on the tests' fake backend, which isolates nothing; it is for development,
and is loaded from this checkout's `tests/`, which an install does not have):

```bash
# in the workspace (desolate exec desolate/<w> -- bash, or its editor's terminal)
export NODE_OPTIONS=--import=$PWD/tests/v3/lib/fake-backend.ts DESOLATE_TEST_RUN=1 DESOLATE_INSTANCE=inner \
       DESOLATE_HOME=/desolate/scratch/inner DESOLATE_EDITOR_PORT=32581 \
       DESOLATE_HOSTNAME_SUFFIX=$DESOLATE_DEV_HOSTNAME
release/cli.sh bootstrap
release/cli.sh ui        # http://desolate.<this workspace's dev name>:32581/?tkn=...
```

`DESOLATE_TEST_RUN=1` also makes `--open` call whatever `open` comes first on PATH (the tests put
a stand-in there), so set it only in a shell for tests or an inner stack, never in the shell you
use desolate from. Open what `ui` prints in Chrome or Firefox on the Mac. The outer stack forwards the port and
routes every name under the workspace's dev name to it, so the inner stack's dashboard,
approval page and editors each keep a name of their own. `DESOLATE_DEV_HOSTNAME` is set in
every devcontainer. After changing the code: `release/cli.sh bootstrap` again (inner) and
reload.

## The pages, with no stack

`node tests/v3/demo/preview.ts 4791` serves the dashboard (`http://desolate.localhost:4791/`,
`?review` with an offer's review open) and the approval page (`desolate-approve.localhost`)
from `tests/v3/demo/fixtures/`: the fastest way to work on how a page looks. Reload after an edit.

## Reading a stack's logs

There is no single command for this yet. Each service appends to a file of its own:

| Where | Log | Written by |
|---|---|---|
| the Mac, `~/.desolate/logs/` | `daemon.log` | the host daemon |
| | `failures/<time>-<what>.txt` | the whole of what another layer said when it failed (the newest 100; `desolate doctor` names the last) |
| | `git-vm-<step>.txt` | a step in the git VM that failed (the git VM keeps no log of its own) |
| root VM, `/var/lib/desolate/` | `rootd.log`, `stated.log`, `rootctl.log` | the request channel, the state service, the CLI channel |
| | `proxy/proxy.log`, `proxy/logs/secrets-<domain>.log` | the workspaces' proxies; a domain's secrets proxy |
| root VM, `/var/lib/desolate-root/` | `keyring.log`, `pusher.log`, `reviewer.log` | the keyring, the pusher, the reviewer |
| root VM, `/var/lib/desolate-proxies/out/<domain>/` | `audit-<n>.log` | what each workspace asked to reach: read it with `desolate net log <domain>` |
| a workspace VM, `/var/lib/desolate/` | `wsd.log`, `dockerd.log`, `egress.log` | the workspace daemon, the VM's Docker, the egress relay |
| | `~/.desolate-editor/server.log`, `gate.log` | the editor's server and its gate |
| | an agent's output | `desolate agent log <domain>/<workspace> --name <n>` reads it |

The root VM's files are read as root, the way the host reaches it (its login user has no
sudo); a workspace VM's through Lima, with sudo. A workspace's VM name is in
`desolate status --json`. For another stack, put its home and instance in place of
`~/.desolate` and `main`:

```bash
ssh -F ~/.desolate/lima/dsl-main-root/ssh.config -o ControlPath=none -l root lima-dsl-main-root \
  tail -n 200 /var/lib/desolate/stated.log
LIMA_HOME=~/.desolate/lima limactl shell dsl-main-<10 hex> sudo tail -n 200 /var/lib/desolate/wsd.log
```

A failed T2 or T4 suite keeps these for you before it takes its stack down
([tests/v3/README.md](https://github.com/pmalacho-mit/desolate/blob/main/tests/v3/README.md#debugging-a-failure)).

## A map of the code

Paths are under `release/` unless they say otherwise. Which suites and docs cover each file:
`tests/v3/features.ts`. T1 checks that every path named here exists.

**Four sides, and who runs what.** Every process below is started by the host, or by a
script the host runs.

| Side | Process | Code | As |
|---|---|---|---|
| the Mac | the CLI, and the host daemon (forwarder, the workspaces' links, the approval page, the git terminal) | `cli.sh`, `host/cli.ts`, `host/daemon.ts` | you |
| root VM | its start, at bootstrap and every start: users, sudo rule, wall, services | `root/start.sh`, `root/kept.sh`, `root/wall.sh` | root, over the host's ssh |
| | the keyring: the only holder of private deploy keys | `root/keyring.ts` | `desolate-keyring` |
| | a repository's keys renewed (`desolate keys --renew`), a step at a time | `root/keyring-renew.ts`, run by the host's root command | `desolate-keyring` |
| | the pusher: the one user that can use a write key | `root/pusher.ts` | `desolate-pusher` |
| | the reviewer: what a push would send | `root/reviewer.ts`, `root/review-ask.ts` (root, for the host) | `desolate-reviewer` |
| | the request channel, the state service, the CLI channel | `root/rootd.ts`, `root/stated.ts`, `root/rootctl.ts` | the VM's login user ("the root's user") |
| | each workspace's proxy, and a domain's secrets proxy | `root/proxy/proxy.ts`, `root/proxy/secrets_addon.py`, started by `root/proxy/as-proxy.ts` | the domain's own `dsp-<hash>` |
| | a secret's value, written | `root/proxy/secret-store.ts` | root, run by the host |
| git VM | the person's shell in a browser tab, and `git push` | `git/terminal.py`, `git/desolate.ts`, `git/git-remote-desolate-out.ts` | the VM's login user |
| workspace VM | its start: network, Docker, the daemon | `workspace/start.sh`, `workspace/net/up.sh` | root |
| | the workspace daemon, the devcontainer, the editor, agents | `workspace/wsd.ts`, `workspace/devcontainer.ts`, `workspace/editor.sh`, `workspace/agent-holder.py` | the VM's login user (the domain's trust) |
| | the egress relay | `workspace/net/egress.ts` | root |

**Boundaries, and what proves them.** Each is tried beside a control.

| Boundary | Where it is kept | Proved by |
|---|---|---|
| a share is read-only, and only a VM's own shares reach it | `host/vm/lima.ts` (virtiofs, the sandbox profile) | `tests/v3/t3/01-boundaries.test.ts` |
| a workspace's one way out is its proxy; root in the VM reaches nothing else | `host/vm/lima.ts`, `host/daemon.ts` (the link), `root/proxy/` | `tests/v3/t3/01-boundaries.test.ts`, `tests/v3/t2/05-egress.test.ts` |
| no path between domains; a domain's proxies reach only its own secrets | `root/proxy/as-proxy.ts`, `root/proxy-user.sh` | `tests/v3/t3/01-boundaries.test.ts`, `tests/v3/t2/07-secrets.test.ts` |
| what a domain sends the root is data, checked before use | `root/outbox.ts`, `root/intake.ts`, `root/rootd.ts`, `host/replies.ts` | `tests/v3/t2/10-hostile-content.test.ts`, `tests/v3/t2/24-requests.test.ts`, `tests/v3/t1/outbox.test.ts` |
| a push needs a person, on the Mac, naming the commit | `host/approver.ts`, `host/approve-web.ts`, `shared/approval.ts`, `root/keyring.ts`, `root/pusher.ts` | `tests/v3/t2/04-offers.test.ts`, `tests/v3/t1/approve-web.test.ts`, `tests/v3/t1/pusher.test.ts`, `tests/v3/t3/01-boundaries.test.ts` |
| what a push sends is the reviewer's pack, not the root's user's | `root/reviewer-packs.ts`, `root/reviewer-account.ts` | `tests/v3/t3/01-boundaries.test.ts`, `tests/v3/t3/04-root-reviewer.test.ts` |
| the root VM does not reach the Mac's loopback; each VM's host key is its own | `root/wall.sh`, `host/vm/lima.ts` | `tests/v3/t3/01-boundaries.test.ts`, `tests/v3/t3/05-host-keys.test.ts` |
| an agent's output cannot drive your terminal | `host/terminal-filter.ts` | `tests/v3/t1/terminal-filter.test.ts` |

**Folders, and each file over about 500 lines.**

- `host/`: the Mac. `cli.ts` parses every command and holds the help; `daemon.ts` is the
  host daemon (forwarder, links, page server); `daemon-client.ts` starts it and talks to it.
  - `bootstrap.ts`: bootstrap, doctor, destroy. `stack.ts`: the backend, the root VM, the CLI
    channel to it. `replies.ts`: one parser per root operation, for every answer the Mac reads.
  - `workspaces.ts`: up, list, stop, rm, exec. `domains.ts`: `desolate domain ...` (repos,
    size, net, secrets, env). `repos.ts`: clone, fetch, keys. `spawn.ts`: workspaces that
    start workspaces. `agent.ts`: `desolate agent`. `issues.ts`: issues offered and published.
  - `push.ts`: offers, review, push and approve, the host's part. `approver.ts`: the key
    that approves. `approve-web.ts`: the approval page. `envfile.ts`: a `.env` into secrets.
  - `forward.ts`: the forwarder's decisions, as pure functions. `terminal-filter.ts`: what of
    an agent's output reaches your terminal.
  - `git-vm.ts`: the git VM, made and kept. `git-web.ts`: its terminal page. `upstream.ts`:
    `desolate upstream` on the Mac.
  - `vm/lima.ts`: the vz backend (shares, egress, ssh, the VMs' lifecycle); `vm/` also has the
    shares' and streams' plumbing. `approve-ui/`, `git-ui/`: the pages (`approve.js` draws
    the approval page and arms its buttons).
- `root/`: the root VM. `ops.ts`: every operation the host may ask, a fixed table.
  - `keyring.ts`, `keyring-renew.ts` (a renewal's steps, which the host runs as root, handed to
    the keyring's user), `pusher.ts`, `push.ts` (prepare and send), `pushed.ts` (landed or not).
  - `reviewer-account.ts`: what a push would send, worked out from commit ids alone.
  - `offers.ts`: taking an offer into the root clone, and the review and diff.
    `outbox.ts`: a domain's outbox read as data. `domains.ts`: domains, workspaces,
    checkouts. `git.ts`: git, only in the root's own repositories. `repos.ts`: keys,
    mirrors, root clones.
  - `rootd.ts`: the request channel. `stated.ts`: the state service and the dashboard's
    server; `ui/dashboard.js` draws the dashboard.
  - `proxy/`: egress. `proxy.ts`, a workspace's proxy; `secrets_addon.py`, mitmproxy's part
    that puts secrets in; `secret-store.ts`, their values; `as-proxy.ts`, the launcher that
    runs them as the domain's user.
- `workspace/`: a workspace VM. `wsd.ts`: its daemon (branches out, listeners, bridges).
  `sync.ts`: branches written to the outbox. `devcontainer.ts`: the project's devcontainer.
  `editor-gate.ts`: what stands before the editor. `desolate.ts`: `desolate` inside (fetch,
  offer, sync). `agent-holder.py`: a program kept running and attachable. `net/`: the
  relay and the VM's network.
- `git/`: the git VM. `upstream.ts`: suede's upstream there. `git-remote-desolate-out.ts`:
  `git push origin` handed to the Mac for approval.
- `shared/`: every side. `names.ts`: one spelling of each name. `approval.ts`: the text a
  person signs. `actions.ts`: what the dashboard may ask the host. `status.ts`: checkouts'
  status files. `events.ts`: state into events. `spawn.ts`: who vouches for a spawn.
  `lock.ts`: locks held by something alive. `run.ts`: running programs, always an argv.
  `settings.ts`: every setting, declared once. `size.ts`: a VM's size. `sniff.ts`: SNI and
  Host from a connection's first bytes. `ui/`: the pages' shared scripts.
- `image/`: the base image (`provision.sh`; `Dockerfile` for T2's). `recipes/`: scripts of
  ordinary commands. `docs/`: what ships to users. `.harness/`: the in-source tests' fixtures.
- `tests/v3/`: the tiers (`tests/v3/README.md`). `tests/v3/run.sh` runs them;
  `tests/v3/lib/harness.ts` makes a stack and plays the person; `tests/v3/lib/fake-backend.ts`
  stands containers in for VMs; `tests/v3/forge/` stands in for GitHub; `tests/v3/demo/`
  takes the docs' screenshots and previews the pages.

## Backups: what lives where

- `~/.desolate` on the Mac: the mirrors, each domain's clones (every workspace's checkout,
  uncommitted work included), the root clones, your git VM's clones, the approver's key.
  Time Machine covers it.
- The root VM's own disk (inside `~/.desolate/lima`): the deploy keys, the repository list,
  each domain's secrets and network rules. `desolate destroy` (without `--all`) takes these
  out first and the next `bootstrap` puts them back; a running VM's disk is not a reliable
  backup, so `desolate down` before Time Machine runs if you rely on it for these.
- GitHub: whatever you pushed.

## What this could not do, or did not try

- **Approve a real push of desolate's own repository.** The copy's push stopped where it
  should, at the approval, which is yours. Its pull and restart were done by applying the
  reviewed diff to the Mac checkout instead.
- **The workspace's own editor on desolate's code** was not opened in a browser in this run;
  it is the same editor as any project's.
