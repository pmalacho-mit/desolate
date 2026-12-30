# A domain on another machine: `desolate box`

A domain can work on a Linux machine of yours (a "box") for a while and come back: its
repositories with the work no commit holds, and its conversations with an agent. It is on one
machine at a time. Fetching, offers, pushing and the keys stay on your Mac: a box holds no
key, so commit there, and offer the branch here once the domain is home.

```bash
desolate box add den you@192.168.1.20            # once: sets the machine up, over your own ssh
desolate domain acme send --to den --stop        # its workspaces are stopped here, and start there
desolate exec acme/w1 -- claude --continue        # runs there, on this terminal
desolate domain acme bring --stop                # back, with what was done there
```

`box add` needs Ubuntu 24.04 or newer on x86_64, with KVM, and your sudo there (it asks for
your password in your own terminal). After that the Mac reaches the box with a key of its own.
A server you have yet to choose: [from the start](#a-new-server-from-the-start), below.
Both ends must be of one version: after you update desolate on the Mac, the next `send` or `bring`
brings the box's up to it, and says when that needs `box add` once more (your sudo there).

**`exec`, `agent`, `start`, `stop` and `domain acme net` are the same words as at home**: for a
domain that is on a box they run there. What else would use it is refused, and says where it is.
`desolate box run den -- ...` gives the box's own desolate any command.

Once there is a box, the **dashboard** does the last two as well: a domain's card has **Send to
den...**, which says what goes, what stays and what is stopped before you press Send; how far a move
is, one begun in a terminal too; where the domain is, with **Start** and **Stop** for its workspaces
there; and **Bring back...**. A move that stopped says why on the card, and the button there goes on
with it. Adding a box, changing what goes along, marking a secret and `--without-box` are for your
terminal alone: a workspace's data passes through the dashboard, so it may not ask for those.

**You can go on working while it goes.** `send` first copies everything as your workspaces run,
then stops them, copies what changed since, and starts them there. Later trips take only what
changed. A devcontainer is built anew on the box, which takes its minutes the first time. So does
a large repository: its history goes first, and how much of it has gone is said on the way.

**Its editor and dev servers open in this Mac's browser**, at the addresses they have at home: on
the workspace's row of the card, and with `desolate ports` and `desolate editor acme/w1`. Nothing of
the box is open on its network for it: the Mac reaches them over its one ssh connection, which it
holds while a domain is there. When the line goes, the pages stop and come back with it, by
themselves. A server that speaks first and names nobody (a database) is reached on the Mac at its
port only while no workspace on the Mac has that port. Until `desolate start acme/w1` has started it
there, there is no editor. If the box's sshd forbids it (`AllowStreamLocalForwarding` or
`DisableForwarding`), `box add` says so, and only this does not work.

**If it stops halfway** (the line went, the lid closed), your Mac's copy is as it was. Run the
same command again: it goes on from there. At no moment do both ends take the domain for theirs.
From when its workspaces are stopped until the other end has all of it, neither does; if `send`
itself was killed then, run it again, or stay with `desolate domain acme bring --without-box`. Once
your Mac has all that was on the box, `bring` has only to tell the box so.

While the domain is away the Mac keeps its files, and every command that would use them says which
box has it. What comes back is put together beside them and takes their place once whole; the copy
it replaced stays in `repos.before` until the next `send`. What is left on the box can go, to free
its disk: `desolate box run den -- rm acme/w1`, then `desolate box run den -- rm acme --discard`.
Without `box run den --` they would remove the domain that is home, on your Mac.

**If the box restarts**, nothing on it starts again by itself: its workspaces, and the agents in
them, stay stopped, with their files as they were. The dashboard and `desolate ports` say so.
**Start** on the dashboard, or `desolate start acme/w1`, starts desolate there too. While the box
does not answer at all, they say that instead: it may only be the line, and the work there may be
going on.

**If the box is lost**, `desolate domain acme bring --without-box` gives you this Mac's copy again
as it was when you sent it, or with what had all come back; it says which, and when that was. What
was done on the box since is not in it. If the box comes back, a `send` to it is refused until you
have looked at the work left there and removed it: nothing puts the two together for you.

## A new server, from the start

Any machine you may install on with `sudo` will do, at home or rented. Of a rented one:

1. **Choose it.** An Intel or AMD (x64) processor; Ubuntu 24.04 or newer; an address your Mac can
   reach by ssh; and virtualization. A bare-metal server has that. A cloud server is a VM itself:
   it has it only where the provider offers "nested virtualization", and is slower. A workspace
   takes 4 CPUs and 8 GiB of memory unless you say otherwise.
2. **Give it your ssh key** as you order it: the public half (`~/.ssh/id_ed25519.pub`, say) of the
   Mac account that runs desolate.
3. **Log in once, and look for KVM.** This is also where ssh asks whether the machine is the one
   you mean:

   ```bash
   ssh ubuntu@203.0.113.10 ls /dev/kvm
   ```

   It prints `/dev/kvm`. If there is no such file, turn virtualization on in the machine's BIOS, or
   take another server: desolate's VMs there need it.
4. **Add it,** by a short name of your choosing. The first time takes several minutes:

   ```bash
   desolate box add den ubuntu@203.0.113.10
   ```

Leave Ubuntu's automatic security updates on: the setup keeps them from restarting a VM that is
running. A new kernel is used once you restart the machine yourself.

**When you are done with it,** bring its domains home, look that they are (`desolate list`), and
forget it here:

```bash
desolate domain acme bring --stop
desolate box remove den
```

Then delete the server at its provider, and look that its address went with it: many go on charging
for a server that is only turned off. On a machine you keep, run `desolate box run den -- destroy
--all` before `box remove`, which takes desolate's domains and VMs off it.

## What goes, and what stays

- **Goes:** every file git does not ignore, committed or not, stashes, branches, worktrees; the
  domain's network rules; the name and email you commit with.
- **Stays, at both ends:** what git ignores. `node_modules` built on an arm64 Mac is no use on
  x64, and the Mac's own is still there when the domain comes home. (One exception, as in a git
  checkout: a file or a folder that the other end has and does not ignore takes the place of one
  ignored here.)
- **Secrets stay** unless you mark them. `send` names those that stayed.
- Programs that run in a workspace end when it stops (`send` names the agents at work first).
  Workspaces you make on the box stay there; the branches and worktrees of theirs come.
- Two places git cannot be asked about, so what it ignores there goes with the rest: a worktree
  whose repository is outside `/workspaces`, and a repository in a folder whose name is not UTF-8.
- A file outside the repositories that both ends have keeps the mode it has at each, but for
  whether it can be run. In a repository, and in what is carried, modes go too.
- On a Mac's disk `Foo` and `foo` are one file. Two such files from a box are named at the end.

## Conversations, and other files outside the repositories

```bash
desolate domain acme carry                              # the list, and what stayed the last time
desolate domain acme carry add '~/notes'                # a path in each workspace
desolate domain acme carry add acme/web/.env            # a file git ignores
desolate domain acme carry add secret:ACME-API-KEY      # a secret's value
desolate domain acme carry remove '~/.claude'
```

The list begins with `~/.claude`, where Claude Code keeps its conversations and settings, so
`claude --continue` in the same checkout goes on where the other machine stopped. Its sign-in
(`.credentials.json`) and its caches are left out (`!` before a path leaves it out), and so is
`.claude.json`, which may hold an API key: on a new machine Claude Code asks its first
questions again, and signs in there with a token you give that domain.

They are copied out of a workspace once it has stopped, and into it by its container's own user
when it starts at the other end: added and replaced, never deleted. Between the two they are in
the domain's cache folder, which every workspace of the domain can read.

## What a box is trusted with

The box holds the domain's files, and the secrets you marked: whoever has root there has them.
Your Mac takes nothing from it on trust. What comes back is unpacked in a VM of that domain, so
a box that lies can do what a workspace of the domain can do, and no more; look at what comes
home as you would at any offer. That includes `~/.claude`: hooks in the settings that come back
run in that domain's workspace on your Mac when you next use Claude Code there.

Its pages in your browser are the box's to write, each at the address of its own workspace, as a
workspace's are at home: another workspace's pages, the dashboard and the approval page are other
sites to them, and another domain's WebSockets are refused them. As any site you open can, they can
send your other dev servers a request whose answer they cannot read, unless that server lets any
site read it (CORS): do not leave an untrusted box's pages open beside a server that acts on one. What the box says of a workspace is taken as numbers alone: which ports, and the
word that opens the editor. It has no way to call the Mac, and none to its root. What its pages
left in the browser (cookies, storage, a service worker) stays at that address when the domain is
home again: if you no longer trust the box, clear the site's data for it.

Not yet: workspaces made on the box from the Mac's browser, one box for two Macs, and arm64 boxes.
