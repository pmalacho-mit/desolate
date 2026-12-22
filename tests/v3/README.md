# desolate v3: tests

This file is where the tiers' commands, times and needs are written down; the other documents
point here.

```bash
tests/v3/run.sh t1         # T1: types, format, shell, in-source and node tests. About two minutes, anywhere (make test)
tests/v3/run.sh affected   # T1, then the T2 suites a change since origin/main touches
tests/v3/run.sh t2         # T2: end to end on the fake backend; needs Docker. 12 to 18 minutes in a workspace (make e2e-fast)
tests/v3/run.sh t4         # T4: t3/'s suites on the Mac's own VMs (vz). 13 to 19 minutes (make e2e-slow)
```

Times are the owner's M1 Max (T1 on 2026-11-30, the others on 2026-11-29). How many tests
there are is not written here, where it would go stale: each tier says how many it ran as it
ends (Vitest's `Tests` line for the in-source tests, node's `ℹ tests` for the rest).

**One thing at a time.** `run.sh t1|t2|t4 <files>` runs only those, and each tier refuses a
file that is not its own:

```bash
tests/v3/run.sh t1 tests/v3/t1/names.test.ts       # one T1 file's node tests: under a second
tests/v3/run.sh t1 release/shared/names.ts         # one file's in-source tests (or a folder's): seconds
node_modules/.bin/vitest run release/shared/names.ts -t isBranch   # one namespace of them
node --test --watch tests/v3/t1/names.test.ts      # a T1 file again on each save
tests/v3/run.sh t2 tests/v3/t2/04-offers.test.ts   # one T2 suite: minutes
tests/v3/run.sh t4 tests/v3/t3/05-host-keys.test.ts    # one T4 suite, on the Mac
```

Not `vitest watch`: after an edit it reruns the in-source tests it made before it, and passes.
Which suites cover which code, and which docs describe it: `tests/v3/features.ts`;
`node tests/v3/affected.ts` says why each suite of a change is there.

A tier whose needs are not met fails and says what to install. It never skips.

T2 runs its suites three at a time, longest first, each on a stack of its own, and
`03-ports` alone after them (it asserts what listens on the whole machine's loopback). Each
suite's workspaces listen on ports no other suite uses: the host forwards a workspace's port
at the same number, so two suites on one port would take it from each other. It ends with
the slowest steps. While developing, `run.sh affected` is enough; the whole of T2 is the
check before a merge into main, and T4 too for a change to a boundary.

| Tier | Backend | Proves | Does not prove |
|---|---|---|---|
| **T1** `t1/`, and `release/`'s in-source tests | none | each function's contract (its `declare namespace`); parsers of what crosses a side (an outbox, status files, the root's answers, a request); the pages' scripts; types, format and shell syntax | anything that needs a second process on another side |
| **T2** `t2/` | `fake`: each "VM" is a container | everything but the hypervisor boundary: bootstrap, the keyring and the push gate, mirrors and LFS, domains and checkouts, the port router, offers and pushes, the proxy and its rules, the editor, secrets, devcontainers, the dashboard, and what a hostile domain can send the root (`10-hostile-content`) | **any boundary a VM gives.** A T2 test is never taken as proof of one |
| **T4** `t3/` | `vz`: real VMs on a Mac, `tests/v3/run.sh t4` (the files keep the name of the tier that was) | read-only shares against root in the VM, forced egress against root in the VM, no path between domains; an offer, a dangerous tree and a linked outbox over a real share; and (`02-dev-stack`) a project's dev stack on the VM's Docker: a published port 80 from the VM and the Mac, a service calling another, Postgres in a named volume, a container calling a secret's host; ICMP | |

How the tests are built:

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
  answer to a prompt: the approver's, which is on the host's terminal.
  `docs/v3/decisions.md` says what it is for, and why it cannot tell this from a real person.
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
  the base image `desolate/base:latest`, built from the checkout (90 s on the M1, kept in
  Docker): `docker build -t desolate/base:latest -f release/image/Dockerfile release`. It fetches
  the editor server from GitHub's releases, and fails when it cannot; where GitHub cannot be
  reached, add `--build-arg DESOLATE_IMAGE_EDITOR=none` for an image that says it has no editor.
- **T4:** a Mac, Lima >= 2.3, Docker for the stand-in forge (Colima works:
  `colima start --vm-type vz`), and the base image built as above. The forge publishes its
  ports on the Mac's loopback, including 80 and 443, which must be free.
- **T4 on Linux** (a prototype): Ubuntu 24.04 x64 with KVM, QEMU, virtiofsd, Lima >= 2.3 and the
  one admin step `desolate doctor` prints. GitHub runs it on a push to `mac/linux-host`
  (`.github/workflows/linux-t4.yml`, one suite a job); its transcripts are the `.linux.txt` ones.
  A job beside them, with no VM, runs `tests/v3/linux/confine-test.py`: what a VM's QEMU and
  virtiofsd may reach, tried by a stand-in under the real wrappers beside the same stand-in
  unconfined (its top says how to run it by hand).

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
workspace's proxy is not answering" (every failure in `05`, `07` or `08`).

So on a Mac, T2 runs where it was made to: in a workspace of desolate's own, on its VM's
Linux Docker. Once:

```bash
desolate clone pmalacho-mit/desolate --anonymous --domain desolate   # public: no keys
desolate up desolate --name t2 --cpus 4 --memory 12g --disk 60g
desolate exec desolate/t2 -- bash -lc 'npm install --legacy-peer-deps && docker build -t desolate/base:latest -f release/image/Dockerfile release'
```

Then, for a branch you pushed (it keeps running if you close the terminal):

```bash
desolate exec desolate/t2 -- bash -lc 'git fetch -q origin && git checkout -q --detach origin/<branch>'
desolate agent start desolate/t2 --name t2 -- bash -lc 'tests/v3/run.sh t2 > /desolate/scratch/t2.log 2>&1'
desolate exec desolate/t2 -- tail -5 /desolate/scratch/t2.log
```

T4, the boundary tier, stays on the Mac: it needs the Mac's hypervisor.

## Debugging a failure

- **A transcript that changed** fails its suite and leaves `<name>.txt.actual` beside it. Read
  the diff; if it is right, run again with `UPDATE_TRANSCRIPTS=1`.
- **A failed T2 or T4 suite keeps its stack's logs** before it takes the stack down, and says
  where: `$TMPDIR/desolate-kept-logs/<time>-<label>-<instance>/`, with the Mac's `logs/` and,
  under each VM's name, its services' logs (the last MiB of each; the newest 30 stacks are
  kept). Which log is which: "Reading a stack's logs" in
  [developing-desolate.md](../../release/docs/developing-desolate.md).
- **`DESOLATE_KEEP=1`**, with one suite named, leaves its stack up and writes
  `/tmp/desolate-kept.env`: `source /tmp/desolate-kept.env`, then `release/cli.sh ...` reaches
  the kept stack (its home, instance, backend and forge). The file's last line says how to
  remove it afterwards (`release/cli.sh destroy --all` and `docker rm -f -v` of its forge).
