// One push a person asked for with git itself, not with `desolate push`: a raw `git push
// origin` in the root's terminal (git-remote-desolate-push.ts), or a `git push` in the git
// VM, which the host hands to the root (ops.ts, `git.push`). Both end here, and both wait
// for the person's approval on the host (the approval page, or `desolate approve`).
//
// The commit is in the root clone by now. What goes out is decided by the approval
// (pusher.ts); what the person is shown is the reviewer's (reviewer.ts).
import * as fs from "node:fs";
import * as path from "node:path";
import { catchUp, parseApproval, squashedFrom } from "../shared/approval.ts";
import { isBranch, isCommit, repoId } from "../shared/names.ts";
import { isDownstream } from "../shared/suede.ts";
import type { Repo } from "../shared/names.ts";
import { git } from "./git.ts";
import { startOf } from "../shared/lock.ts";
import { hold } from "./keyring-client.ts";
import { APPROVALS, clonePath, KEYRING } from "./layout.ts";
import { allOffers, withdraw } from "./offers.ts";
import { afterPush } from "./pushed.ts";
import * as repos from "./repos.ts";
import { submitForReview } from "./review-client.ts";
import { send } from "./send.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Expect,
  Given,
  Invoke,
  Mock,
  Throws,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { aCloneOfAcmeApp, offered } from "../.harness/root-offers.ts";
import type { pushedList, waiting } from "./pushed.ts";
import type {
  aDomain,
  aRegistry,
  emptyRoot,
  mirrorsAndClonesHere,
} from "../.harness/root-state.ts";

/** Returns null when pushed, or why not (one line). `say` is for the person waiting.
 *  It waits for the person for as long as it is waited for (R4): until they approve or refuse
 *  it on the host, or `signal` fires (whoever asked went away), or this process ends. Its
 *  request to the keyring is held on a connection of this process's, so whichever ends it,
 *  the request is gone with it, and nothing can approve it after (keyring.ts). */
export const pushCommit = async (
  repo: Repo,
  commit: string,
  branch: string,
  forced: boolean,
  from: string,
  say: (line: string) => void,
  signal?: AbortSignal,
): Promise<string | null> => {
  const name = repoId(repo);
  const clone = clonePath(repo);
  if (!isBranch(branch)) return "desolate pushes branches";
  if (!repos.recordOf(repo).pushable)
    return `${name} is not pushable: the root holds no write key for it`;
  // A suede proposal: its own workflows run on the remote when it lands (shared/suede.ts).
  if (isDownstream(branch)) {
    const why = await repos.downstreamCheck(repo, commit);
    if (why) return `${branch} is a suede proposal, and ${why}`;
  }
  // The approval names what the remote's branch is now, as the mirror last saw it: the push
  // moves it from exactly that, or not at all (pusher.ts). Like git, an update that does
  // not build on it needs a `+`; the person approving sees which it is.
  const onto = await repos.remoteTip(repo, branch);
  if (
    onto &&
    !forced &&
    (await git(clone, ["merge-base", "--is-ancestor", onto, commit])).code !== 0
  ) {
    // After a squashed push, the remote's branch is the squash: say how to build on it.
    const squashed = await squashedFrom((args) => git(clone, args), onto, commit).catch(() => null);
    return squashed
      ? `the remote's ${branch} is the squash of ${squashed.slice(0, 12)}, a commit of this branch, pushed before. To build on it, run \`${catchUp(branch, squashed)}\` in the workspace, on the branch you pushed, then push again; or push with + to replace it`
      : `the remote's ${branch} has commits this does not (non-fast-forward): fetch and rebase, or push with + to replace it`;
  }
  // What the approval page shows of this push is the reviewer's (reviewer.ts): it gets the
  // objects first. It makes the pack the push sends, too, which the approval names: a
  // reviewer that cannot be reached stops the push.
  const unreviewed = await submitForReview(repo, commit);
  if (unreviewed)
    return `the reviewer was not sent this push (${unreviewed}), and a push is approved only as the reviewer describes it: desolate doctor`;
  // A caller that cannot yet say when its asker went away (ops.ts's `git.push`, the remote
  // helper) waits as long as the longest asker does: the git VM's push helper, which gives up
  // after 20 minutes (git/git-remote-desolate-out.ts). Past that nobody waits, said or not.
  signal ??= AbortSignal.timeout(UNSAID_MS);
  if (signal.aborted) return GONE;
  const heard: { approved?: Approved; dropped?: string; ended?: boolean } = {};
  let wake = () => {};
  const held = await hold(
    KEYRING.control,
    { op: "challenge", repo: name, ref: branch, commit, onto, hold: true },
    (line) => {
      const said = line.approved as Record<string, unknown> | undefined;
      if (said && typeof said === "object" && typeof said.id === "string")
        heard.approved = { id: said.id, commit: String(said.commit), pack: String(said.pack) };
      else if (line.dropped) heard.dropped = String(line.error ?? "the keyring dropped it");
      wake();
    },
  );
  try {
    const nonce = parseApproval(held.answer.message)?.nonce;
    if (held.answer.ok !== true || !nonce)
      return String(held.answer.error ?? "the keyring gave no challenge");
    void held.ended.then(() => ((heard.ended = true), wake()));
    const request = path.join(APPROVALS, `${nonce}.json`);
    // Whole or not at all: a half-written request read as broken would be thrown away, and
    // this push would take that for a refusal. It names this process: the list shows it while
    // the process lives (approvals.ts).
    fs.writeFileSync(
      `${request}.tmp`,
      JSON.stringify({
        message: held.answer.message,
        summary: from,
        at: new Date().toISOString(),
        pid: process.pid,
        start: startOf(process.pid),
      }),
      { mode: 0o600 },
    );
    fs.renameSync(`${request}.tmp`, request);
    say(
      `desolate: this push needs your approval, given on the host, outside every VM.\n  ${name}  ${branch}  ${commit}\n  On the host: the approval page (desolate approve --web prints it), or run  desolate approve\n  waiting for it for as long as this push waits; stopping the push takes it off the list ...`,
    );
    let refused = false;
    const onAbort = () => wake();
    signal?.addEventListener("abort", onAbort);
    try {
      // The approval comes on the held connection; a refusal on the page removes the request
      // (ops.ts, approvals.refuse), which is looked for every half second.
      while (!heard.approved && !heard.dropped && !heard.ended && !signal?.aborted) {
        if (!fs.existsSync(request)) {
          refused = true;
          break;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          wake = () => (clearTimeout(timer), resolve());
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      fs.rmSync(request, { force: true });
    }
    const approval = heard.approved;
    if (!approval) {
      if (refused) return "refused on the host, so nothing was pushed";
      if (signal?.aborted) return GONE;
      if (heard.dropped) return `${heard.dropped}, so nothing was pushed`;
      return "the keyring stopped holding this push's request (it was restarted), so nothing was pushed: push again";
    }
    // The approval is this connection's until the pusher claims it; released below, it goes
    // if the push never began.
    const failed = await send(repo, approval.id, { pack: approval.pack }, (line) =>
      say(`desolate: ${line}`),
    );
    if (failed) return failed.error.replace(/\n/g, " ");
    // (After `desolate push`, the host says how to carry on from a squash: host/push.ts.)
    if (approval.commit !== commit) {
      say(
        `desolate: pushed squashed into one commit, ${approval.commit}. The branch you pushed still has the commits that were squashed, so its next push would replace the remote's. To carry on from the squash, in the workspace, on that branch (what you committed since is kept, on top):`,
      );
      say(`desolate:   ${catchUp(branch, commit)}`);
    }
    await pushed(repo, commit, branch, approval.commit, say);
    return null;
  } finally {
    await held.release();
  }
};

type Approved = { id: string; commit: string; pack: string };
const GONE = "whoever asked for this push stopped waiting, so nothing was pushed";
const UNSAID_MS = 20 * 60_000;

/** After the forge took the push of `sent` (`commit`, or the squash of it the person chose),
 *  however it was asked for (a raw push, above; `desolate push`, push.ts): the root's records,
 *  and the pull request's page. It decides nothing about what was pushed.
 *
 *  Moot now, and withdrawn: every domain's offer of this branch whose commit is `commit` or
 *  an ancestor of it, its work on the remote now (one left under "Needs you" asked the person
 *  to approve what was already pushed). An offer of the branch at a commit `commit` does not
 *  contain (other work, or newer work made while the push ran), and one on another branch,
 *  are still the person's to push: they stay. So does one whose commit the root clone lacks,
 *  or that git could not place: never withdrawn on doubt, it stays until dismissed or offered
 *  again. (A squash is compared by the commit squashed: its work is on the remote.)
 *  The pull request's base is the first such offer's `--base`, in domain order. */
export const pushed = async (
  repo: Repo,
  commit: string,
  branch: string,
  sent: string,
  say: (line: string) => void,
): Promise<void> => {
  const name = repoId(repo);
  const contained = async (offered: string) =>
    offered === commit ||
    (isCommit(offered) &&
      (
        await git(clonePath(repo), ["merge-base", "--is-ancestor", offered, commit]).catch(() => ({
          code: 1,
        }))
      ).code === 0);
  const moot = [];
  for (const o of allOffers())
    if (o.repo === name && o.branch === branch && (await contained(o.commit))) moot.push(o);
  const base = moot[0]?.base ?? repos.registry().repos[name]?.defaultBranch ?? null;
  // Recorded first: a push whose commit the mirror has not been seen to hold is fetched again
  // at rootd's landed check (pushed.ts, `waiting`), so a fetch below that fails is made again.
  const link = afterPush({ repo: name, branch, commit: sent, base }, say);
  for (const o of moot)
    await withdraw(o.domain, name, branch, o.commit).catch((error: Error) =>
      say(
        `desolate: pushed, but ${o.domain}'s offer of it was not withdrawn (${error.message}): dismiss it`,
      ),
    );
  // What the remote now has, the mirror has: origin/* in every clone follows.
  await repos.fetch(repo).catch(() => {});
  if (link)
    say(`desolate: open a pull request into ${base}, in your browser, as yourself: ${link}`);
};

declare namespace pushed {
  /** whichever way it was asked for, a push of b withdraws every domain's offer of the branch
   *  that b contains: acme's of a (b is on a), as after its agent committed b on top, and
   *  beta's of a. The controls stay: gamma's of s (beside b, on a), acme's of b on another
   *  branch, and delta's of a commit the root clone does not have (no error). Its fetch fails
   *  here (there is no forge): the push is recorded first, for a base, so rootd fetches the
   *  repository again (`waiting`) */
  export type Withdraws = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Invoke<typeof emptyRoot>,
      Invoke<typeof aCloneOfAcmeApp>,
      Invoke<typeof aRegistry, [repos: { "acme/app": {} }]>,
      Invoke<typeof aDomain, [slug: "acme", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "beta", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "delta", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "gamma", repos: ["acme/app"]]>,
      Invoke<
        typeof offered,
        [
          domain: "acme",
          offers: [
            ["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5"],
            ["fix-2", "e9a7226230fa87012e3b560af804587d2acddd4b"],
          ],
        ]
      >,
      Invoke<
        typeof offered,
        [domain: "beta", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5"]]]
      >,
      Invoke<
        typeof offered,
        [domain: "delta", offers: [["fix", "89abcdef0123456789abcdef0123456789abcdef"]]]
      >,
      Invoke<
        typeof offered,
        [domain: "gamma", offers: [["fix", "5e5c3a3bfbb8d98659033947215f87d96f5f0ea4"]]]
      >,
      Invoke<
        typeof pushed,
        [
          repo: { owner: "acme"; name: "app" },
          commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
          branch: "fix",
          sent: "e9a7226230fa87012e3b560af804587d2acddd4b",
          say: typeof console.error,
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof allOffers>,
        "matches",
        [
          { domain: "acme"; branch: "fix-2"; commit: "e9a7226230fa87012e3b560af804587d2acddd4b" },
          { domain: "delta"; branch: "fix"; commit: "89abcdef0123456789abcdef0123456789abcdef" },
          { domain: "gamma"; branch: "fix"; commit: "5e5c3a3bfbb8d98659033947215f87d96f5f0ea4" },
        ]
      >,
      Expect<
        Invoke<typeof pushedList>,
        "matches",
        [
          {
            repo: "acme/app";
            branch: "fix";
            commit: "e9a7226230fa87012e3b560af804587d2acddd4b";
            base: "main";
          },
        ]
      >,
      Expect<Invoke<typeof waiting>, "=", ["acme/app"]>,
    ]
  >;
}

declare namespace pushCommit {
  type Fresh = Invoke<typeof emptyRoot>;
  type Registry = Invoke<
    typeof aRegistry,
    [repos: { "acme/app": { defaultBranch: "main" }; "acme/docs": { pushable: false } }]
  >;
  /** refused before anything is asked of the keyring or the person: a ref that is not a
   *  branch, and a repository the root holds no write key for. (The default branch is pushed
   *  like any other, since 2026-11-18.) (A push that passes these waits for the
   *  person's approval on the host: T2's and T4's.) */
  export type Refuses = Given<
    [Fresh, Registry],
    [
      Expect<
        Invoke<
          typeof pushCommit,
          [
            repo: { owner: "acme"; name: "app" },
            commit: "0123456789abcdef0123456789abcdef01234567",
            branch: "refs/tags/v1..x",
            forced: false,
            from: "a raw git push",
            say: typeof console.error,
          ]
        >,
        "=",
        "desolate pushes branches"
      >,
      Expect<
        Invoke<
          typeof pushCommit,
          [
            repo: { owner: "acme"; name: "docs" },
            commit: "0123456789abcdef0123456789abcdef01234567",
            branch: "fix",
            forced: false,
            from: "a raw git push",
            say: typeof console.error,
          ]
        >,
        "=",
        "acme/docs is not pushable: the root holds no write key for it"
      >,
    ]
  >;
  /** and one the root never cloned is not a push at all */
  export type Unknown = Given<
    [Fresh, Registry],
    Throws<
      Invoke<
        typeof pushCommit,
        [
          repo: { owner: "acme"; name: "other" },
          commit: "0123456789abcdef0123456789abcdef01234567",
          branch: "fix",
          forced: false,
          from: "a raw git push",
          say: typeof console.error,
        ]
      >,
      "acme/other is not cloned into the root"
    >
  >;
}
