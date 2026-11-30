# desolate v3: tests

```bash
tests/v3/run.sh t1     # static and unit: about 2 minutes, anywhere           (make test)
tests/v3/run.sh t2     # end to end on the fake backend: minutes; needs Docker (make e2e-fast)
tests/v3/run.sh affected   # T1, then the T2 suites a change since origin/main touches
tests/v3/run.sh t4     # t3/'s tests on a Mac's own VMs (vz): about 5 minutes on an M1 (make e2e-slow)
tests/v3/run.sh t1 tests/v3/t1/names.test.ts release/shared/names.ts   # only these (t2, t4: suites)
node --test --watch tests/v3/t1/names.test.ts      # again on each save (not vitest watch: stale)
```

A tier whose needs are not met fails and says what to install. It never skips.

T2 runs its suites three at a time, longest first, each on a stack of its own, and
`03-ports` alone after them (it asserts what listens on the whole machine's loopback). Each
suite's workspaces listen on ports no other suite uses: the host forwards a workspace's port
at the same number, so two suites on one port would take it from each other. It ends with
the slowest steps. `run.sh t2 <suite>...` runs those suites the same way. While developing,
`run.sh affected` is enough (`node tests/v3/affected.ts` says why each suite is there); the
whole of T2 is the check before a merge into main.

| Tier | Backend | Proves | Does not prove |
|---|---|---|---|
| **T1** `t1/` | none | names, the name sniffer, the root's reading of an outbox and of status files (links, swapped directories, fifos); types; shell syntax | |
| **T2** `t2/` | `fake`: each "VM" is a container | everything but the hypervisor boundary: bootstrap, the keyring and the push gate, mirrors and LFS, domains and checkouts, the port router, offers and pushes, the proxy and its rules, the editor, secrets, devcontainers, the dashboard, and what a hostile domain can send the root (`10-hostile-content`) | **any boundary a VM gives.** A T2 test is never taken as proof of one |
| **T4** `t3/` | `vz`: real VMs on a Mac, `tests/v3/run.sh t4` (the files keep the name of the tier that was) | read-only shares against root in the VM, forced egress against root in the VM, no path between domains; an offer, a dangerous tree and a linked outbox over a real share; and (`02-dev-stack`) a project's dev stack on the VM's Docker: a published port 80 from the VM and the Mac, a service calling another, Postgres in a named volume, a container calling a secret's host; ICMP | |

How the tests are built (move-to-vms.md section 13):

- **Every end-to-end test starts from `desolate bootstrap` on an empty home**, so
  bootstrapping is tested every time.
- **Every negative check sits beside a control.** "Root cannot write the mirror" is beside
  "the same write lands in the share root may write". A check with no control can pass by
  being broken, and several of this suite's first drafts did.
- **Transcripts.** Each test records every command it ran through the CLI and what it
  printed, scrubbed of paths and ids, and compares it with `transcripts/<name>.txt`. A changed
  message is a reviewed change: read the diff, then `UPDATE_TRANSCRIPTS=1`.
- **The stand-in forge** (`forge/`): a git server over ssh where keys are per repository and
  read-only or read-write, as GitHub's deploy keys are; an LFS server; a push hook standing in
  for a dependency's Action; and a web server standing in for "a host on the internet". No
  test talks to GitHub.
- **`lib/person.py` plays the person**: it runs a command on a pseudo-terminal and types the
  answer to a prompt. The tests' stacks use the `terminal` approver, whose prompt is on the
  host. That approver is the default everywhere; `docs/v3/decisions.md` says what it is
  for, why it cannot tell this from a real person, and what the opt-in Touch ID one adds.
- **Hostile content is made with plumbing** (`t2/10`): git's own commands refuse to make a
  tree with `.git` in it, so the test builds trees with `git mktree` and commits with
  `git commit-tree`, as an attacker would. Each dangerous object is offered alone, so each
  is refused for what it is.
- **Devcontainers need no registry**: `lib/devimage.sh` makes a small image inside a
  workspace VM from the VM's own files, under a name whose registry does not exist.
- **The editor is the real one**: the pinned VSCodium server in the base image. `t2/06`
  drives it over HTTP and WebSocket, and from headless Chrome.

## In-source tests (suede.nests)

Beside T1's node:test files, some of `release/` carries its tests in itself: `declare
namespace` blocks under a function, whose types say what it does (`release/shared/names.ts`,
`release/host/events.ts`, `release/host/notify.ts`):

```ts
declare namespace isBranch {
  export type Refuses = Table<typeof isBranch, [
    [args: [value: "--upload-pack=touch x"], expected: false],
    ...
  ]>;
}
```

They are [suede.nests](https://github.com/pmalacho-mit/suede.nests), a development dependency
at `suede.nests/`, and run by Vitest (`npm run test:nests`, and as part of `make test`); their
harness and conventions are in [`release/.harness`](../../release/.harness/README.md).
Node never sees them: a declared namespace and an `import type` are erased. The DSL must be
imported by its own path in each file (`../../suede.nests/dsl.import.meta.vitest.ts`), never
re-exported: that path is how Vitest finds the file. Vitest is pinned at 5.0.3 (5.1 hands
plugins root-relative ids, and the library's generated test modules are then "not found");
install with `npm install --legacy-peer-deps` (npm's peer resolution crashes on Vitest 5.0.3).

Their words are read too. `make claims-lint` (part of T1) runs the library's `docs lint` and
fails on a finding of a kind that is clean today (a `{@link}` to a test that no longer
exists); the other kinds are counted, not enforced. `make claims-diff` says what a branch does
to the claims since `origin/main` (`BASE=<ref>`; `CHECK=1` fails when one was removed,
changed or newly skipped). Both run on node 22.18 and up, as T1 does.

## What a machine needs

- **T1:** node >= 22.18, `npm install` (for TypeScript and Vitest). `shellcheck` if you have it.
- **T2:** also Docker, an ordinary user who can use it (not root), `git-lfs`, `python3`, `jq`,
  Chrome or Chromium (`DESOLATE_CHROME=<path>` if it is not in a usual place), and
  the base image `desolate/base:latest`:
  - on Linux: `sudo release/image/build.sh --out <dir>` (from the Ubuntu archive; imports it);
  - where Docker Hub is reachable: `docker build -t desolate/base:latest -f release/image/Dockerfile release`
    (works on an M1, arm64). It fetches the editor server from GitHub's releases, and fails
    when it cannot; where GitHub cannot be reached, add `--build-arg DESOLATE_IMAGE_EDITOR=none`
    (on Linux, `build.sh --no-editor`) for an image that says it has no editor.
- **T4:** a Mac, Lima >= 2.3, Docker for the stand-in forge (Colima works:
  `colima start --vm-type vz`), and the base image built as above. The forge publishes its
  ports on the Mac's loopback, including 80 and 443, which must be free.

### On a Mac, two things about TMPDIR

Run the end-to-end tiers with `TMPDIR` set to a **short** directory **under your home**:

```bash
mkdir -p ~/t && TMPDIR=~/t tests/v3/run.sh t4
```

- *Under home*: Colima shares only your home with its VM, so a bind mount from
  `/var/folders/...` (macOS's default `TMPDIR`) arrives in the forge's container empty, and
  every suite fails with "the stand-in forge did not start".
- *Short*: macOS limits a unix socket's path to 104 bytes, and Lima's ssh control socket
  lives under the test's home (`.../home/lima/<vm>/ssh.sock.<16 digits>`). With
  `~/tmp-desolate-tests` that was 106 bytes and Lima refused to start the base VM.

### T2 from a Mac: run it in a desolate workspace

T2 is Linux's tier. Its "VMs" are containers whose one way out is a unix socket on the host,
bind-mounted into a `--network none` container. Colima runs its containers in a Linux VM
that cannot connect to a socket made on the Mac, so under Colima every test that sends
traffic from a workspace (egress, secrets, the devcontainer's pulls) fails with "this
workspace's proxy is not answering" (123 of 142 passed there on 2026-11-17, every failure in
`05`, `07` or `08`).

So on a Mac, T2 runs where it was made to: in a workspace of desolate's own, on its VM's
Linux Docker. Once:

```bash
desolate clone pmalacho-mit/desolate --anonymous --domain desolate   # public: no keys
desolate up desolate --name t2 --cpus 4 --memory 12g --disk 60g
desolate exec desolate/t2 -- bash -lc 'npm install --legacy-peer-deps && docker build -t desolate/base:latest -f release/image/Dockerfile release'
```

Then, for a branch you pushed (about 20 minutes; it keeps running if you close the terminal):

```bash
desolate exec desolate/t2 -- bash -lc 'git fetch -q origin && git checkout -q --detach origin/<branch>'
desolate agent start desolate/t2 --name t2 -- bash -lc 'tests/v3/run.sh t2 > /desolate/scratch/t2.log 2>&1'
desolate exec desolate/t2 -- tail -5 /desolate/scratch/t2.log
```

T4, the boundary tier, stays on the Mac: it needs the Mac's hypervisor.

## Debugging a failure

`DESOLATE_KEEP=1` leaves the test's stack up and writes its environment to
`/tmp/desolate-kept.env`; source it and run `release/cli.sh` by hand. Remove it afterwards
with `release/cli.sh destroy --all` and `docker rm -f` of the forge container.
