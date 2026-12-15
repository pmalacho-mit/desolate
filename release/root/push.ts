// The push (section 6.4): root clone -> remote, approved by a person ON THE HOST, pinned to
// the commit they reviewed. The host's `desolate push` runs this twice:
//
//   node push.ts prepare <domain> <owner/repo> <branch> --expect <commit>
//       every refusal that needs no person (not pushable, no --expect, the commit moved,
//       nothing to send), then the keyring's challenge for exactly
//       this push. Prints one JSON object.
//   node push.ts run <same arguments> --message <base64> --signature <base64>
//       the challenge, signed by the host's approver. The keyring files the approval if
//       the signature verifies, held by this process until the pusher claims it; then LFS
//       objects go up, then the commit; the approval goes when the pusher is done. The write
//       key signs none of it without that approval.
//
// Nothing here can make the signature: the approver's key is not in this VM (P2).
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSigned } from "../shared/approval.ts";
import { EXIT, Refusal, refuse } from "../shared/exit.ts";
import { isCommit, parseRepo } from "../shared/names.ts";
import { isDownstream } from "../shared/suede.ts";
import { withLock } from "../shared/lock.ts";
import { ask, hold } from "./keyring-client.ts";
import { git } from "./git.ts";
import { clonePath, KEYRING, ROOT } from "./layout.ts";
import { review } from "./offers.ts";
import type { Review } from "./offers.ts";
import * as repos from "./repos.ts";
import { remoteTip } from "./repos.ts";
import { pushed } from "./raw-push.ts";
import { submitForReview } from "./review-client.ts";
import { send } from "./send.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { refusalOf } from "../.harness/refusal.ts";

/** The command line, read: which half (`prepare` or `run`), the push it names, and the flags.
 *  The approval's text arrives in base64 and is decoded here. */
export const argsOf = (argv: string[]) => {
  const [mode, ...args] = argv;
  const valued = ["--expect", "--message", "--signature"];
  const positional = args.filter(
    (arg, index) => !arg.startsWith("--") && !valued.includes(args[index - 1] ?? ""),
  );
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const [domain, repoArg, branch] = positional;
  if ((mode !== "prepare" && mode !== "run") || !domain || !repoArg || !branch)
    refuse(
      "push what?",
      "desolate push <domain> <owner/repo> <branch> --expect <commit>",
      EXIT.usage,
    );
  return {
    mode: mode as "prepare" | "run",
    domain: domain!,
    repoArg: repoArg!,
    branch: branch!,
    expect: value("--expect"),
    message: Buffer.from(value("--message") ?? "", "base64").toString("utf8"),
    signature: value("--signature") ?? "",
  };
};

declare namespace argsOf {
  /** the host's two calls: `prepare` names the push and the commit reviewed; `run` adds the
   *  approver's text (base64, decoded here) and signature */
  export type Prepare = Expect<
    Invoke<
      typeof argsOf,
      [
        argv: [
          "prepare",
          "acme",
          "acme/app",
          "fix",
          "--expect",
          "0123456789abcdef0123456789abcdef01234567",
        ],
      ]
    >,
    "=",
    {
      mode: "prepare";
      domain: "acme";
      repoArg: "acme/app";
      branch: "fix";
      expect: "0123456789abcdef0123456789abcdef01234567";
      message: "";
      signature: "";
    }
  >;
  export type Run = Expect<
    Invoke<
      typeof argsOf,
      [
        argv: [
          "run",
          "acme",
          "acme/app",
          "main",
          "--expect",
          "0123456789abcdef0123456789abcdef01234567",
          "--message",
          "ZGVzb2xhdGUgcHVzaCBhcHByb3ZhbCB2MwpyZXBvOiBhY21lL2FwcApicmFuY2g6IGZpeApjb21taXQ6IDAxMjM0NTY3ODlhYmNkZWYwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1NjcKb250bzogbm9uZQpzcXVhc2hlczogbm9uZQpwYWNrOiBlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlCmxmczogMCBlM2IwYzQ0Mjk4ZmMxYzE0OWFmYmY0Yzg5OTZmYjkyNDI3YWU0MWU0NjQ5YjkzNGNhNDk1OTkxYjc4NTJiODU1Cm5vbmNlOiAwMDExMjIzMzQ0NTU2Njc3ODg5OWFhYmJjY2RkZWVmZgo=",
          "--signature",
          "c2ln",
        ],
      ]
    >,
    "matches",
    {
      mode: "run";
      branch: "main";
      message: "desolate push approval v3\nrepo: acme/app\nbranch: fix\ncommit: 0123456789abcdef0123456789abcdef01234567\nonto: none\nsquashes: none\npack: eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nlfs: 0 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nnonce: 00112233445566778899aabbccddeeff\n";
      signature: "c2ln";
    }
  >;
  /** a flag's value is never read as the push's names: `--expect main` does not make main the branch */
  export type FlagValues = Expect<
    Invoke<typeof argsOf, [argv: ["prepare", "acme", "--expect", "main", "acme/app", "fix"]]>,
    "matches",
    { repoArg: "acme/app"; branch: "fix"; expect: "main" }
  >;
  /** not one of the two halves, or a push with a name missing: usage, and what to type */
  export type PushWhat = [
    Expect<
      Invoke<
        typeof refusalOf,
        [f: typeof argsOf, args: [argv: ["push", "acme", "acme/app", "fix"]]]
      >,
      "=",
      {
        message: "push what?";
        fix: "desolate push <domain> <owner/repo> <branch> --expect <commit>";
        code: 64;
      }
    >,
    Expect<
      Invoke<typeof refusalOf, [f: typeof argsOf, args: [argv: ["prepare", "acme", "acme/app"]]]>,
      "=",
      {
        message: "push what?";
        fix: "desolate push <domain> <owner/repo> <branch> --expect <commit>";
        code: 64;
      }
    >,
  ];
}

/** Every refusal that needs no person, of the branch as the review found it: a repository the
 *  root holds no write key for, a push that does not name the commit reviewed (or names one
 *  the branch has moved from), nothing to send. The default branch is pushed like any other
 *  (the dashboard says so, loudly). */
export const refusePush = (
  r: Pick<Review, "repo" | "commit" | "pushable" | "isDefault" | "commits">,
  domain: string,
  branch: string,
  expect: string | undefined,
) => {
  const again = `desolate review ${domain} ${r.repo} ${branch}`;
  if (!r.pushable)
    refuse(
      `${r.repo} is not pushable: the root holds no write key for it`,
      `it was cloned --no-push. To make it pushable: desolate clone ${r.repo}`,
    );
  if (!isCommit(expect))
    refuse(
      "a push names the commit you reviewed",
      `${again}, then: desolate push ${domain} ${r.repo} ${branch} --expect ${r.commit}`,
      EXIT.usage,
    );
  if (expect !== r.commit)
    refuse(
      `${branch} is at ${r.commit.slice(0, 12)}, not the ${expect!.slice(0, 12)} that was reviewed: it moved since`,
      `review it again (${again}), then push with --expect ${r.commit}`,
      EXIT.expectMismatch,
    );
  if (r.commits.total === 0) refuse(`${branch} has nothing the remote lacks`, again);
};

declare namespace refusePush {
  // The branch fix of acme/app, as the review found it: at 0123456789ab, one commit to send.
  type Reviewed = {
    repo: "acme/app";
    commit: "0123456789abcdef0123456789abcdef01234567";
    pushable: true;
    isDefault: false;
    commits: {
      items: [{ commit: "0123456789abcdef0123456789abcdef01234567"; subject: "fix" }];
      total: 1;
      from: 0;
    };
  };
  /** the commit the person reviewed, on a branch that is not the default, with something to send */
  export type Passes = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof refusePush,
        args: [
          r: Reviewed,
          domain: "acme",
          branch: "fix",
          expect: "0123456789abcdef0123456789abcdef01234567",
        ],
      ]
    >,
    "=",
    null
  >;
  /** each refusal says what to run, with the exit code a script tells apart
   *  @principle P6 */
  export type Refuses = [
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof refusePush,
          args: [
            r: {
              repo: "acme/app";
              commit: "0123456789abcdef0123456789abcdef01234567";
              pushable: false;
              isDefault: false;
              commits: { items: []; total: 0; from: 0 };
            },
            domain: "acme",
            branch: "fix",
            expect: "0123456789abcdef0123456789abcdef01234567",
          ],
        ]
      >,
      "=",
      {
        message: "acme/app is not pushable: the root holds no write key for it";
        fix: "it was cloned --no-push. To make it pushable: desolate clone acme/app";
        code: 1;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof refusePush,
          args: [r: Reviewed, domain: "acme", branch: "fix", expect: undefined],
        ]
      >,
      "=",
      {
        message: "a push names the commit you reviewed";
        fix: "desolate review acme acme/app fix, then: desolate push acme acme/app fix --expect 0123456789abcdef0123456789abcdef01234567";
        code: 64;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof refusePush,
          args: [
            r: Reviewed,
            domain: "acme",
            branch: "fix",
            expect: "89abcdef0123456789abcdef0123456789abcdef",
          ],
        ]
      >,
      "=",
      {
        message: "fix is at 0123456789ab, not the 89abcdef0123 that was reviewed: it moved since";
        fix: "review it again (desolate review acme acme/app fix), then push with --expect 0123456789abcdef0123456789abcdef01234567";
        code: 79;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof refusePush,
          args: [
            r: {
              repo: "acme/app";
              commit: "0123456789abcdef0123456789abcdef01234567";
              pushable: true;
              isDefault: false;
              commits: { items: []; total: 0; from: 0 };
            },
            domain: "acme",
            branch: "fix",
            expect: "0123456789abcdef0123456789abcdef01234567",
          ],
        ]
      >,
      "=",
      {
        message: "fix has nothing the remote lacks";
        fix: "desolate review acme acme/app fix";
        code: 1;
      }
    >,
  ];
  /** the default branch is pushed like any other (2026-11-18: one way to push, learned once;
   *  the dashboard says loudly that it is the default branch) */
  export type DefaultBranch = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof refusePush,
        args: [
          r: {
            repo: "acme/app";
            commit: "0123456789abcdef0123456789abcdef01234567";
            pushable: true;
            isDefault: true;
            commits: {
              items: [{ commit: "0123456789abcdef0123456789abcdef01234567"; subject: "fix" }];
              total: 1;
              from: 0;
            };
          },
          domain: "acme",
          branch: "main",
          expect: "0123456789abcdef0123456789abcdef01234567",
        ],
      ]
    >,
    "=",
    null
  >;
}

/** The signature is over the keyring's text; this is the check that the text is about the push
 *  this command is about to make. */
export const refuseOtherApproval = (
  message: string,
  r: Pick<Review, "repo" | "commit">,
  domain: string,
  branch: string,
) => {
  const named = parseSigned(message);
  if (
    !named ||
    named.repo !== r.repo ||
    named.branch !== branch ||
    (named.squashes ?? named.commit) !== r.commit
  )
    refuse(
      "the approval is not for this push",
      `run it again: desolate push ${domain} ${r.repo} ${branch} --expect ${r.commit}`,
      EXIT.unconfirmed,
    );
};

declare namespace refuseOtherApproval {
  type Reviewed = { repo: "acme/app"; commit: "0123456789abcdef0123456789abcdef01234567" };
  /** the approval names this repository, this branch and this commit
   *  @principle P2 */
  export type Ours = Expect<
    Invoke<
      typeof refusalOf,
      [
        f: typeof refuseOtherApproval,
        args: [
          message: "desolate push approval v3\nrepo: acme/app\nbranch: fix\ncommit: 0123456789abcdef0123456789abcdef01234567\nonto: none\nsquashes: none\npack: eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nlfs: 0 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nnonce: 00112233445566778899aabbccddeeff\n",
          r: Reviewed,
          domain: "acme",
          branch: "fix",
        ],
      ]
    >,
    "=",
    null
  >;
  /** one signed for another branch, another commit, or text that is no approval, pushes nothing
   *  @principle P2 */
  export type Others = [
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof refuseOtherApproval,
          args: [
            message: "desolate push approval v3\nrepo: acme/app\nbranch: fix\ncommit: 0123456789abcdef0123456789abcdef01234567\nonto: none\nsquashes: none\npack: eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nlfs: 0 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nnonce: 00112233445566778899aabbccddeeff\n",
            r: Reviewed,
            domain: "acme",
            branch: "main",
          ],
        ]
      >,
      "=",
      {
        message: "the approval is not for this push";
        fix: "run it again: desolate push acme acme/app main --expect 0123456789abcdef0123456789abcdef01234567";
        code: 78;
      }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof refuseOtherApproval,
          args: [
            message: "desolate push approval v3\nrepo: acme/app\nbranch: fix\ncommit: 0123456789abcdef0123456789abcdef01234567\nonto: none\nsquashes: none\npack: eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\nlfs: 0 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\nnonce: 00112233445566778899aabbccddeeff\n",
            r: { repo: "acme/app"; commit: "89abcdef0123456789abcdef0123456789abcdef" },
            domain: "acme",
            branch: "fix",
          ],
        ]
      >,
      "matches",
      { message: "the approval is not for this push"; code: 78 }
    >,
    Expect<
      Invoke<
        typeof refusalOf,
        [
          f: typeof refuseOtherApproval,
          args: [message: "approve", r: Reviewed, domain: "acme", branch: "fix"],
        ]
      >,
      "matches",
      { message: "the approval is not for this push"; code: 78 }
    >,
  ];
}

/** The forge's words (pusher.ts gives its ssh's last lines with the error) that mean it did
 *  not accept the repository's write key: registered read-only, deleted, or another
 *  repository's. They only choose among the fixed lines below: none of the forge's text is
 *  ever in a fix. */
const KEY_REFUSED = [
  /denied to deploy key/i,
  /marked as read only/i,
  /permission denied \(publickey\)/i,
];
/** What to do about a write key the forge did not accept. */
const keyFix = (repo: string) =>
  `compare desolate keys ${repo} with the repository's deploy keys on GitHub (the write key needs write access); desolate clone ${repo} --no-domain registers the same keys again`;

/** What to do after a push the pusher did not make, by why. {@link pushFix.ByReason} */
export const pushFix = (
  failed: { moved?: boolean; error: string },
  repo: string,
  branch: string,
) =>
  failed.moved
    ? `the remote's ${branch} has moved: desolate fetch ${repo}, then rebase in the workspace and offer again`
    : KEY_REFUSED.some((words) => words.test(failed.error))
      ? keyFix(repo)
      : "try the push again; desolate doctor";

declare namespace pushFix {
  type Key =
    "compare desolate keys acme/app with the repository's deploy keys on GitHub (the write key needs write access); desolate clone acme/app --no-domain registers the same keys again";
  /** a remote that moved; a write key the forge refused, in each of its words (any case);
   *  the control: anything else is tried again */
  export type ByReason = Table<
    typeof pushFix,
    [
      [
        args: [
          failed: { moved: true; error: "non-fast-forward" },
          repo: "acme/app",
          branch: "main",
        ],
        expected: "the remote's main has moved: desolate fetch acme/app, then rebase in the workspace and offer again",
      ],
      [
        args: [
          failed: {
            error: "the forge ended the conversation early (ssh: ERROR: Permission to acme/app.git denied to deploy key): nothing was pushed";
          },
          repo: "acme/app",
          branch: "main",
        ],
        expected: Key,
      ],
      [
        args: [
          failed: {
            error: "the forge ended the conversation early (ssh: ERROR: The key you are authenticating with has been marked as read only.): nothing was pushed";
          },
          repo: "acme/app",
          branch: "main",
        ],
        expected: Key,
      ],
      [
        args: [
          failed: {
            error: "the forge ended the conversation early (ssh: git@github.com: PERMISSION DENIED (PUBLICKEY).): nothing was pushed";
          },
          repo: "acme/app",
          branch: "main",
        ],
        expected: Key,
      ],
      [
        args: [
          failed: {
            error: "the forge ended the conversation early (ssh: Connection reset): nothing was pushed";
          },
          repo: "acme/app",
          branch: "main",
        ],
        expected: "try the push again; desolate doctor",
      ],
    ]
  >;
}

const main = async () => {
  // When this push was asked for: an offer of the branch taken after it is not one it
  // superseded (raw-push.ts, isMoot).
  const asked = new Date().toISOString();
  const { mode, domain, repoArg, branch, expect, message, signature } = argsOf(
    process.argv.slice(2),
  );
  const r = await review(domain, repoArg, branch);
  const repo = parseRepo(r.repo)!;
  refusePush(r, domain, branch, expect);
  // A suede proposal: its own workflows run on the remote when it lands (shared/suede.ts).
  if (isDownstream(branch)) {
    const why = await repos.downstreamCheck(repo, r.commit);
    if (why)
      refuse(
        `${branch} is a suede proposal, and ${why}`,
        "change it in the workspace and offer it again",
      );
  }

  if (mode === "prepare") {
    // What the person is shown at the prompt is the reviewer's account (host/push.ts): it is
    // sent the commit first, as a raw push sends it (raw-push.ts). Until this, a branch never
    // pushed raw was described as "the reviewer could not say" (found by T2 04).
    // It also makes the pack the push sends, which the approval names: a push it was not
    // sent cannot be approved.
    const unreviewed = await submitForReview(repo, r.commit);
    if (unreviewed)
      refuse(
        `the reviewer was not sent this push (${unreviewed}), and a push is approved only as the reviewer describes it`,
        "desolate doctor",
      );
    // What the remote's branch is now, as the mirror last saw it: the push moves it from
    // exactly this (pusher.ts). If the remote moved since, the push is refused, not forced.
    const reply = await ask(KEYRING.control, {
      op: "challenge",
      repo: r.repo,
      ref: branch,
      commit: r.commit,
      onto: await remoteTip(repo, branch),
    });
    if (reply.ok !== true)
      refuse(String(reply.error ?? "the keyring gave no challenge"), "desolate doctor");
    const summary = `${r.commits.total} commit(s), ${r.stat || "no file changes"}${r.lfsObjects ? `, ${r.lfsObjects} LFS object(s)` : ""}`;
    process.stdout.write(
      JSON.stringify({
        repo: r.repo,
        branch,
        commit: r.commit,
        summary,
        warnings: r.warnings,
        message: reply.message,
      }) + "\n",
    );
    return;
  }

  refuseOtherApproval(message, r, domain, branch);

  // One push to a repository at a time, held by this process for as long as it pushes: a
  // lock whose holder is gone is taken, one whose holder lives is never (shared/lock.ts).
  const lock = path.join(ROOT.state, "push-locks", r.repo.replace("/", "--"));
  // What goes: the approved commit (the reviewed one, or its squash) onto what the remote had.
  const signed = parseSigned(message)!;
  await withLock(
    lock,
    async () => {
      // The approval is held by this connection until the pusher claims it: it goes with this
      // process if the push never began.
      const held = await hold(KEYRING.control, { op: "approve", message, signature, hold: true });
      try {
        if (held.answer.ok !== true)
          throw new Refusal(
            `the keyring did not accept the approval (${String(held.answer.error)}), so nothing was pushed`,
            "desolate doctor, then push again",
            EXIT.unconfirmed,
          );
        const failed = await send(repo, String(held.answer.id), { pack: signed.pack }, (line) =>
          process.stderr.write(`${line}\n`),
        );
        if (failed) throw new Refusal(failed.error, pushFix(failed, r.repo, branch));
      } finally {
        await held.release();
      }
    },
    {
      wait: false,
      busy: (holder) =>
        `another push to ${r.repo} is in progress (process ${holder.pid}, since ${holder.since})`,
    },
  ).catch((error: Error & { holder?: unknown }) => {
    if (error.holder) refuse(error.message, "try again when it is done", EXIT.busy);
    throw error;
  });
  // What every push does once the forge took it, a raw push too (raw-push.ts): the record
  // first, then what the person is told of it, then the rest.
  const say = (line: string) => process.stdout.write(`${line}\n`);
  await pushed(repo, r.commit, branch, signed.commit, say, {
    domain,
    at: asked,
    // How many went: those the remote's branch did not have (r.commits counts from the
    // default branch, more when part of the branch was pushed before), and the LFS objects
    // the signed text names: the counts the person was shown (the reviews of #169). Both
    // ends are in the root clone before any fetch: the reviewed commit, and what the mirror
    // had of the branch. (Not known, it is "its commits": git() refuses a clone that is not
    // the root's before it runs, by throwing.)
    recorded: async () => {
      let sent = signed.onto ? null : r.commits.total;
      try {
        if (signed.onto)
          sent =
            Number(
              (
                await git(clonePath(repo), ["rev-list", "--count", r.commit, `^${signed.onto}`])
              ).stdout.trim(),
            ) || null;
      } catch {
        sent = null;
      }
      const commits = sent ? `${sent} commit(s)` : "its commits";
      const lfs = signed.lfs.count ? `, ${signed.lfs.count} LFS object(s) first` : "";
      say(
        signed.squashes
          ? `pushed ${r.repo} ${branch} at ${signed.commit}: ${commits} squashed into one${lfs}.`
          : `pushed ${r.repo} ${branch} at ${signed.commit} (${commits}${lfs}).`,
      );
    },
  });
};

// Run by the host's `desolate push` (host/push.ts: node with this file's path); imported, it
// does nothing.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname)
  try {
    await main();
  } catch (error) {
    if (error instanceof Refusal) {
      process.stderr.write(
        `desolate: ${error.message}\n${error.fix ? `  fix: ${error.fix}\n` : ""}`,
      );
      process.exit(error.code);
    }
    process.stderr.write(`desolate: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
