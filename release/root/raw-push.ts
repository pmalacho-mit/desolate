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
import { allOffers, offersOf, withdraw } from "./offers.ts";
import type { Offer } from "./offers.ts";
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
  Table,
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
 *  the request is gone with it, and nothing can approve it after (keyring.ts). `domain` is
 *  the domain whose branch this is, when one is (the dashboard's Push): its own offer gives
 *  the pull request's base (pushed, below). */
export const pushCommit = async (
  repo: Repo,
  commit: string,
  branch: string,
  forced: boolean,
  from: string,
  say: (line: string) => void,
  signal?: AbortSignal,
  domain: string | null = null,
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
    await pushed(repo, commit, branch, approval.commit, say, domain);
    return null;
  } finally {
    await held.release();
  }
};

type Approved = { id: string; commit: string; pack: string };
const GONE = "whoever asked for this push stopped waiting, so nothing was pushed";
const UNSAID_MS = 20 * 60_000;

/** Yes, no, or not known: what git said, or that it could not say. */
type Answer = boolean | null;

/** Whether a landed push makes an offer of its repository and branch moot, so it is withdrawn.
 *  `own`: the offer is the pushing domain's. `inPushed`: the offered commit is the pushed one
 *  (the one squashed, for a squash) or under it. `pushedIn`: the pushed one is under the
 *  offered one, newer work (asked of the pushing domain's offer only). Not known is never
 *  moot. Another domain's offer is moot only when its commit went to the remote, which a
 *  squash puts none of there. The pushing domain's own is moot unless it is newer work: one
 *  rewritten since it was offered could only be dismissed, as "moved since it was offered".
 *  {@link isMoot.Every} */
export const isMoot = (
  own: boolean,
  squashed: boolean,
  inPushed: Answer,
  pushedIn: Answer,
): boolean =>
  own
    ? inPushed === true || (inPushed === false && pushedIn === false)
    : !squashed && inPushed === true;

declare namespace isMoot {
  /** every combination: true withdraws the offer */
  export type Every = Table<
    typeof isMoot,
    [
      [args: [own: true, squashed: false, inPushed: true, pushedIn: true], expected: true],
      [args: [own: true, squashed: false, inPushed: true, pushedIn: false], expected: true],
      [args: [own: true, squashed: false, inPushed: true, pushedIn: null], expected: true],
      [args: [own: true, squashed: false, inPushed: false, pushedIn: true], expected: false],
      [args: [own: true, squashed: false, inPushed: false, pushedIn: false], expected: true],
      [args: [own: true, squashed: false, inPushed: false, pushedIn: null], expected: false],
      [args: [own: true, squashed: false, inPushed: null, pushedIn: true], expected: false],
      [args: [own: true, squashed: false, inPushed: null, pushedIn: false], expected: false],
      [args: [own: true, squashed: false, inPushed: null, pushedIn: null], expected: false],
      [args: [own: true, squashed: true, inPushed: true, pushedIn: true], expected: true],
      [args: [own: true, squashed: true, inPushed: true, pushedIn: false], expected: true],
      [args: [own: true, squashed: true, inPushed: true, pushedIn: null], expected: true],
      [args: [own: true, squashed: true, inPushed: false, pushedIn: true], expected: false],
      [args: [own: true, squashed: true, inPushed: false, pushedIn: false], expected: true],
      [args: [own: true, squashed: true, inPushed: false, pushedIn: null], expected: false],
      [args: [own: true, squashed: true, inPushed: null, pushedIn: true], expected: false],
      [args: [own: true, squashed: true, inPushed: null, pushedIn: false], expected: false],
      [args: [own: true, squashed: true, inPushed: null, pushedIn: null], expected: false],
      [args: [own: false, squashed: false, inPushed: true, pushedIn: true], expected: true],
      [args: [own: false, squashed: false, inPushed: true, pushedIn: false], expected: true],
      [args: [own: false, squashed: false, inPushed: true, pushedIn: null], expected: true],
      [args: [own: false, squashed: false, inPushed: false, pushedIn: true], expected: false],
      [args: [own: false, squashed: false, inPushed: false, pushedIn: false], expected: false],
      [args: [own: false, squashed: false, inPushed: false, pushedIn: null], expected: false],
      [args: [own: false, squashed: false, inPushed: null, pushedIn: true], expected: false],
      [args: [own: false, squashed: false, inPushed: null, pushedIn: false], expected: false],
      [args: [own: false, squashed: false, inPushed: null, pushedIn: null], expected: false],
      [args: [own: false, squashed: true, inPushed: true, pushedIn: true], expected: false],
      [args: [own: false, squashed: true, inPushed: true, pushedIn: false], expected: false],
      [args: [own: false, squashed: true, inPushed: true, pushedIn: null], expected: false],
      [args: [own: false, squashed: true, inPushed: false, pushedIn: true], expected: false],
      [args: [own: false, squashed: true, inPushed: false, pushedIn: false], expected: false],
      [args: [own: false, squashed: true, inPushed: false, pushedIn: null], expected: false],
      [args: [own: false, squashed: true, inPushed: null, pushedIn: true], expected: false],
      [args: [own: false, squashed: true, inPushed: null, pushedIn: false], expected: false],
      [args: [own: false, squashed: true, inPushed: null, pushedIn: null], expected: false],
    ]
  >;
}

/** Whether `older` is `newer` or under it, in the root clone: not known when either is not a
 *  commit id, git cannot find one, or git cannot run there. */
const under = async (repo: Repo, older: string, newer: string): Promise<Answer> => {
  if (older === newer) return true;
  if (!isCommit(older) || !isCommit(newer)) return null;
  try {
    const { code } = await git(clonePath(repo), ["merge-base", "--is-ancestor", older, newer]);
    return code === 0 ? true : code === 1 ? false : null;
  } catch {
    return null;
  }
};

/** After the forge took the push of `sent` (`commit`, or the squash of it the person chose),
 *  however it was asked for (a raw push, above; `desolate push`, push.ts), of `domain`'s
 *  branch when it is one: the root's records, the offers it made moot (isMoot), and the pull
 *  request's page. It decides nothing about what was pushed. The record comes first, and
 *  nothing after it can stop it or make the push look failed: each later step that fails is
 *  said, and leaves things as they were. Another domain decides nothing here: the base is
 *  the pushing domain's own offer's `--base`, else the default branch. */
export const pushed = async (
  repo: Repo,
  commit: string,
  branch: string,
  sent: string,
  say: (line: string) => void,
  domain: string | null = null,
): Promise<void> => {
  const name = repoId(repo);
  const squashed = sent !== commit;
  let base: string | null = null;
  try {
    base =
      (domain && offersOf(domain).find((o) => o.repo === name && o.branch === branch)?.base) ||
      repos.registry().repos[name]?.defaultBranch ||
      null;
  } catch (error) {
    say(`desolate: pushed; its pull request's base could not be read: ${(error as Error).message}`);
  }
  // A push whose commit the mirror has not been seen to hold is fetched again at rootd's
  // landed check (pushed.ts, `waiting`), so a fetch below that fails is made again.
  const link = afterPush({ repo: name, branch, commit: sent, base }, say);
  let offers: Offer[] = [];
  try {
    offers = allOffers().filter((o) => o.repo === name && o.branch === branch);
  } catch (error) {
    say(
      `desolate: pushed, but the offers it answers could not be read (${(error as Error).message}): dismiss them`,
    );
  }
  for (const o of offers) {
    const own = o.domain === domain;
    const inPushed = await under(repo, o.commit, commit);
    const pushedIn = own ? await under(repo, commit, o.commit) : null;
    if (isMoot(own, squashed, inPushed, pushedIn))
      await withdraw(o.domain, name, branch, o.commit).catch((error: Error) =>
        say(
          `desolate: pushed, but ${o.domain}'s offer of it was not withdrawn (${error.message}): dismiss it`,
        ),
      );
    else if (
      (inPushed === null || (own && pushedIn === null)) &&
      isMoot(own, squashed, true, false)
    )
      say(
        `desolate: pushed; whether ${o.domain}'s offer of ${branch} went with it could not be told, so it stays: dismiss it if it did`,
      );
  }
  // What the remote now has, the mirror has: origin/* in every clone follows.
  await repos
    .fetch(repo)
    .catch((error: Error) =>
      say(
        `desolate: pushed, but the root's mirror did not follow (${error.message.split("\n")[0]}): the root fetches it again later; to now: desolate fetch ${name}`,
      ),
    );
  if (link)
    say(`desolate: open a pull request into ${base}, in your browser, as yourself: ${link}`);
};

declare namespace pushed {
  // The root clone's commits (aCloneOfAcmeApp): a, b on a, s on a beside b, c on b; and one it
  // does not have. Each push is of b to fix.
  /** acme's push of b withdraws its own offer of a, under b (its agent offered a and committed
   *  b on top), and beta's of a. The controls stay: gamma's of s (beside b), acme's of b on
   *  another branch, delta's of a commit the root clone does not have. With no base (the
   *  default branch is not known), it waits only to be fetched: its fetch fails here (there
   *  is no forge), and it was recorded first */
  export type Withdraws = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Invoke<typeof emptyRoot>,
      Invoke<typeof aCloneOfAcmeApp>,
      Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: null } }]>,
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
          domain: "acme",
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
            base: null;
            fetched: false;
          },
        ]
      >,
      Expect<Invoke<typeof waiting>, "=", ["acme/app"]>,
    ]
  >;
  /** the pushing domain's own offer, rewritten since (s, beside b), is withdrawn: it could
   *  only be dismissed, "moved since it was offered". Another domain's offer of s stays */
  export type OwnRewritten = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Invoke<typeof emptyRoot>,
      Invoke<typeof aCloneOfAcmeApp>,
      Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
      Invoke<typeof aDomain, [slug: "acme", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "beta", repos: ["acme/app"]]>,
      Invoke<
        typeof offered,
        [domain: "acme", offers: [["fix", "5e5c3a3bfbb8d98659033947215f87d96f5f0ea4"]]]
      >,
      Invoke<
        typeof offered,
        [domain: "beta", offers: [["fix", "5e5c3a3bfbb8d98659033947215f87d96f5f0ea4"]]]
      >,
      Invoke<
        typeof pushed,
        [
          repo: { owner: "acme"; name: "app" },
          commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
          branch: "fix",
          sent: "e9a7226230fa87012e3b560af804587d2acddd4b",
          say: typeof console.error,
          domain: "acme",
        ]
      >,
    ],
    Expect<
      Invoke<typeof allOffers>,
      "matches",
      [{ domain: "beta"; branch: "fix"; commit: "5e5c3a3bfbb8d98659033947215f87d96f5f0ea4" }]
    >
  >;
  /** the control: its own offer of newer work (c, on b), made while the push ran, stays */
  export type OwnNewer = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Invoke<typeof emptyRoot>,
      Invoke<typeof aCloneOfAcmeApp>,
      Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
      Invoke<typeof aDomain, [slug: "acme", repos: ["acme/app"]]>,
      Invoke<
        typeof offered,
        [domain: "acme", offers: [["fix", "c6a024330e803e1fb6b0f4c073cd717da6ecfe98"]]]
      >,
      Invoke<
        typeof pushed,
        [
          repo: { owner: "acme"; name: "app" },
          commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
          branch: "fix",
          sent: "e9a7226230fa87012e3b560af804587d2acddd4b",
          say: typeof console.error,
          domain: "acme",
        ]
      >,
    ],
    Expect<
      Invoke<typeof allOffers>,
      "matches",
      [{ domain: "acme"; branch: "fix"; commit: "c6a024330e803e1fb6b0f4c073cd717da6ecfe98" }]
    >
  >;
  /** a squash puts none of the offered commits on the remote: another domain's offer of a
   *  (under the commit squashed) stays; the pushing domain's own is withdrawn */
  export type Squashed = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Invoke<typeof emptyRoot>,
      Invoke<typeof aCloneOfAcmeApp>,
      Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
      Invoke<typeof aDomain, [slug: "acme", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "beta", repos: ["acme/app"]]>,
      Invoke<
        typeof offered,
        [domain: "acme", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5"]]]
      >,
      Invoke<
        typeof offered,
        [domain: "beta", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5"]]]
      >,
      Invoke<
        typeof pushed,
        [
          repo: { owner: "acme"; name: "app" },
          commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
          branch: "fix",
          sent: "0123456789abcdef0123456789abcdef01234567",
          say: typeof console.error,
          domain: "acme",
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof allOffers>,
        "matches",
        [{ domain: "beta"; branch: "fix"; commit: "2c83d89d0b5ed236b41958f40c75658e1695b4a5" }]
      >,
      Expect<
        Invoke<typeof pushedList>,
        "matches",
        [
          {
            repo: "acme/app";
            branch: "fix";
            commit: "0123456789abcdef0123456789abcdef01234567";
            base: "main";
          },
        ]
      >,
    ]
  >;
  /** the base is the pushing domain's own offer's, never another domain's: one that sorts
   *  first, with a base of its own, offering a commit under the pushed one */
  export type OwnBase = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Invoke<typeof emptyRoot>,
      Invoke<typeof aCloneOfAcmeApp>,
      Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
      Invoke<typeof aDomain, [slug: "aaa", repos: ["acme/app"]]>,
      Invoke<typeof aDomain, [slug: "dev", repos: ["acme/app"]]>,
      Invoke<
        typeof offered,
        [domain: "aaa", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5", "evil"]]]
      >,
      Invoke<
        typeof offered,
        [domain: "dev", offers: [["fix", "e9a7226230fa87012e3b560af804587d2acddd4b", "develop"]]]
      >,
      Invoke<
        typeof pushed,
        [
          repo: { owner: "acme"; name: "app" },
          commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
          branch: "fix",
          sent: "e9a7226230fa87012e3b560af804587d2acddd4b",
          say: typeof console.error,
          domain: "dev",
        ]
      >,
    ],
    Expect<
      Invoke<typeof pushedList>,
      "matches",
      [
        {
          repo: "acme/app";
          branch: "fix";
          commit: "e9a7226230fa87012e3b560af804587d2acddd4b";
          base: "develop";
        },
      ]
    >
  >;
  /** with no base on its own offer, the default branch; and so for a push of no domain's
   *  branch (the root's terminal, the git VM) */
  export type DefaultBase = [
    Given<
      [
        Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
        Invoke<typeof emptyRoot>,
        Invoke<typeof aCloneOfAcmeApp>,
        Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
        Invoke<typeof aDomain, [slug: "aaa", repos: ["acme/app"]]>,
        Invoke<typeof aDomain, [slug: "dev", repos: ["acme/app"]]>,
        Invoke<
          typeof offered,
          [domain: "aaa", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5", "evil"]]]
        >,
        Invoke<
          typeof offered,
          [domain: "dev", offers: [["fix", "e9a7226230fa87012e3b560af804587d2acddd4b"]]]
        >,
        Invoke<
          typeof pushed,
          [
            repo: { owner: "acme"; name: "app" },
            commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
            branch: "fix",
            sent: "e9a7226230fa87012e3b560af804587d2acddd4b",
            say: typeof console.error,
            domain: "dev",
          ]
        >,
      ],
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
      >
    >,
    Given<
      [
        Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
        Invoke<typeof emptyRoot>,
        Invoke<typeof aCloneOfAcmeApp>,
        Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
        Invoke<typeof aDomain, [slug: "aaa", repos: ["acme/app"]]>,
        Invoke<
          typeof offered,
          [domain: "aaa", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5", "evil"]]]
        >,
        Invoke<
          typeof pushed,
          [
            repo: { owner: "acme"; name: "app" },
            commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
            branch: "fix",
            sent: "e9a7226230fa87012e3b560af804587d2acddd4b",
            say: typeof console.error,
            domain: null,
          ]
        >,
      ],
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
      >
    >,
  ];
  /** with no root clone to ask, nothing is known: the push is recorded, it does not fail,
   *  and the offer stays */
  export type Unplaceable = Given<
    [
      Mock<"./layout.ts", typeof mirrorsAndClonesHere>,
      Invoke<typeof emptyRoot>,
      Invoke<typeof aRegistry, [repos: { "acme/app": { defaultBranch: "main" } }]>,
      Invoke<typeof aDomain, [slug: "acme", repos: ["acme/app"]]>,
      Invoke<
        typeof offered,
        [domain: "acme", offers: [["fix", "2c83d89d0b5ed236b41958f40c75658e1695b4a5"]]]
      >,
      Invoke<
        typeof pushed,
        [
          repo: { owner: "acme"; name: "app" },
          commit: "e9a7226230fa87012e3b560af804587d2acddd4b",
          branch: "fix",
          sent: "e9a7226230fa87012e3b560af804587d2acddd4b",
          say: typeof console.error,
          domain: "acme",
        ]
      >,
    ],
    [
      Expect<
        Invoke<typeof allOffers>,
        "matches",
        [{ domain: "acme"; branch: "fix"; commit: "2c83d89d0b5ed236b41958f40c75658e1695b4a5" }]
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
