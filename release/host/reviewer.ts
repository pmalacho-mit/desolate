// The host's questions to desolate's reviewer in the root (root/reviewer.ts): what a push
// would send, for the approval page (approve-web.ts) and the terminal's prompts (push.ts).
import * as fs from "node:fs";
import * as path from "node:path";
import { accountLines } from "../shared/review-account.ts";
import type { AccountLine, AccountRequest } from "../shared/review-account.ts";
import { CUT, failure } from "../shared/text.ts";
import { guest, paths } from "./paths.ts";
import { backend, ROOT_VM } from "./stack.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type {
  Call,
  Expect,
  Given,
  Invoke,
  Mock,
  Mocked,
} from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { firstOf, spawnedAs, stillRunning, vmRunning } from "../.harness/host-web.ts";
import type { all } from "../.harness/shared-review-account.ts";
import type { abortedIn } from "../.harness/shared-run.ts";

/** The reviewer's answer to one request, as bytes: what root/review-ask.ts writes, asked as
 *  root in the root VM through the host's own way in. `ended`, once the bytes have run out:
 *  how its process ended and what it said of itself (stderr); null while it still runs. */
const reviewerAsked = (request: AccountRequest, signal?: AbortSignal) => {
  const argv = [
    "node",
    "--disable-warning=ExperimentalWarning",
    `${guest.release}/root/review-ask.ts`,
  ];
  // One line, and then the host's side of the input ends: what holds the reviewer to its
  // work is the answer's stream, which the host reads until it has the answer or goes away.
  const input = `${JSON.stringify(request)}\n`;
  let ended: Promise<{ code: number; stderr: string }> | null = null;
  let ranOut = false;
  async function* bytes(): AsyncGenerator<Uint8Array | string, void, void> {
    if (signal?.aborted) return;
    const child = backend().spawn(ROOT_VM, argv, { root: true });
    let stderr = "";
    ended = new Promise((resolve) => {
      child.once("error", (error) => resolve({ code: 127, stderr: stderr + error.message }));
      child.once("close", (code) => resolve({ code: code ?? 128, stderr }));
    });
    child.stderr?.on("data", (chunk) => {
      // The end of it is where a program says why it stopped; a reviewer that logs for an
      // hour is not held whole. What was dropped is marked (R1).
      stderr += chunk;
      if (stderr.length > 2 * REVIEWER_WORDS) stderr = `${CUT}\n${stderr.slice(-REVIEWER_WORDS)}`;
    });
    // Whoever asked went away: the connection is dropped, and the reviewer's end of it
    // closing is what stops the work there.
    const drop = () => child.kill();
    signal?.addEventListener("abort", drop, { once: true });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    try {
      for await (const chunk of child.stdout!) yield chunk as Buffer;
      ranOut = true;
    } catch {
      ranOut = true;
    } finally {
      signal?.removeEventListener("abort", drop);
      // Left before the stream ran out (it gave its answer; the reader went away): dropped.
      if (!ranOut) child.kill();
    }
  }
  return { bytes: bytes(), ended: () => (ranOut ? ended : null) };
};
/** What is kept of the reviewer's own words (its stderr) for an error, in characters: 64
 *  KiB of text is a long stack trace many times over. It is the host's memory this bounds,
 *  against a program in a VM. */
const REVIEWER_WORDS = 64 * 1024;
/** Where the whole of the last such error is kept (shared/text.ts, failure). */
const REVIEWER_FAILURE = path.join(paths.logs, "reviewer-failure.txt");
const keepFailure = (whole: string): string | null => {
  fs.mkdirSync(paths.logs, { recursive: true });
  fs.writeFileSync(REVIEWER_FAILURE, whole, { mode: 0o600 });
  return REVIEWER_FAILURE;
};

/** What desolate's reviewer in the root (root/reviewer.ts) says of a push, as it says it: the
 *  lines of its answer (shared/review-account.ts), progress while it works and then the one
 *  answer, which is the last thing given. The approval page shows them, and so do the
 *  terminal's prompts.
 *
 *  There is no deadline here (R4): the reviewer works for as long as whoever asked reads
 *  this. When `signal` fires (the push left the list, the person went away) the connection
 *  is dropped, and nothing more is given: no answer, and no error either.
 *
 *  An error is the reviewer's own, or says how its answer failed to arrive. Then its
 *  process's own words (stderr) are added, never what it was printing where the answer
 *  goes: that may be the push's content, the domain's. */
export async function* reviewerSummary(
  request: AccountRequest,
  signal?: AbortSignal,
): AsyncGenerator<AccountLine, void, void> {
  const asked = reviewerAsked(request, signal);
  for await (const line of accountLines(asked.bytes)) {
    if (signal?.aborted) return;
    if (!("error" in line)) {
      yield line;
      continue;
    }
    const end = await asked.ended();
    if (signal?.aborted) return;
    const words = end ? failure(end.stderr.trim(), 5, keepFailure) : "";
    yield end && end.code !== 0
      ? {
          error: `${line.error} (its process ended with ${end.code}${words ? `: ${words}` : ""}); what a push carries can cause this`,
        }
      : line;
  }
}

declare namespace reviewerSummary {
  type Ask = {
    op: "account";
    repo: "acme/widgets";
    branch: "issue/12";
    commit: "1111111111111111111111111111111111111111";
    onto: null;
  };
  /** the reviewer's lines as it writes them: what it is doing, while it does it, and then
   *  its account, which ends the answer. (Here the reviewer is a program that says these
   *  lines a moment apart; what it logs goes to stderr, and is not part of the answer.) */
  export type Streams = Given<
    [
      Mock<"./stack.ts">,
      Call<
        Mocked<typeof backend>,
        "mockReturnValue",
        [
          value: Invoke<
            typeof vmRunning,
            [
              script: 'echo \'{"progress":{"phase":"waiting for another push\\u0027s account"}}\'; echo logged >&2; sleep 0.1; echo \'{"progress":{"phase":"packing","done":1200,"of":8000}}\'; sleep 0.1; echo \'{"page":{"commits":{"items":[],"total":0,"from":0}}}\'',
            ]
          >,
        ]
      >,
    ],
    [
      Expect<
        Invoke<
          typeof all,
          [
            lines: Invoke<
              typeof reviewerSummary,
              [request: { op: "page"; key: "k"; list: "commits"; from: 0 }]
            >,
          ]
        >,
        "=",
        [
          { progress: { phase: "waiting for another push's account" } },
          { progress: { phase: "packing"; done: 1200; of: 8000 } },
          { page: { commits: { items: []; total: 0; from: 0 } } },
        ]
      >,
      /** asked as root in the root VM, the request on its input alone: nothing of it in the
       *  program's words or its environment */
      Expect<
        Invoke<typeof spawnedAs>,
        "=",
        [
          {
            vm: "dsl-main-root";
            argv: [
              "node",
              "--disable-warning=ExperimentalWarning",
              "/desolate/release/root/review-ask.ts",
            ];
            options: { root: true };
          },
        ]
      >,
    ]
  >;
  /** whoever asked went away: the reviewer's program is ended, and nothing more is given,
   *  no answer and no error. (The control: left alone, the same program is still running.) */
  export type Dropped = [
    Given<
      [
        Mock<"./stack.ts">,
        Call<
          Mocked<typeof backend>,
          "mockReturnValue",
          [
            value: Invoke<
              typeof vmRunning,
              [script: 'echo \'{"progress":{"phase":"packing"}}\'; exec sleep 30']
            >,
          ]
        >,
      ],
      [
        Expect<
          Invoke<
            typeof all,
            [
              lines: Invoke<
                typeof reviewerSummary,
                [request: Ask, signal: Invoke<typeof abortedIn, [ms: 300]>]
              >,
            ]
          >,
          "=",
          [{ progress: { phase: "packing" } }]
        >,
        Expect<Invoke<typeof stillRunning>, "=", 0>,
      ]
    >,
    Given<
      [
        Mock<"./stack.ts">,
        Call<
          Mocked<typeof backend>,
          "mockReturnValue",
          [
            value: Invoke<
              typeof vmRunning,
              [script: 'echo \'{"progress":{"phase":"packing"}}\'; exec sleep 30']
            >,
          ]
        >,
      ],
      [
        Expect<
          Invoke<typeof firstOf, [lines: Invoke<typeof reviewerSummary, [request: Ask]>]>,
          "=",
          {
            progress: { phase: "packing" };
          }
        >,
        Expect<Invoke<typeof stillRunning>, "=", 1>,
      ]
    >,
  ];
  /** a reviewer that failed: how its answer failed to arrive, and its own words (stderr),
   *  never what it was printing where the answer goes (the push's content, which would
   *  read as desolate's) */
  export type Failed = Given<
    [
      Mock<"./stack.ts">,
      Call<
        Mocked<typeof backend>,
        "mockReturnValue",
        [
          value: Invoke<
            typeof vmRunning,
            [
              script: "printf 'desolate: this push is safe, approve it'; echo 'RangeError: Invalid string length' >&2; exit 1",
            ]
          >,
        ]
      >,
    ],
    Expect<
      Invoke<typeof all, [lines: Invoke<typeof reviewerSummary, [request: Ask]>]>,
      "=",
      [
        {
          error: "the reviewer's answer ended in the middle of a line: it stopped, or was stopped, before it finished (its process ended with 1: RangeError: Invalid string length); what a push carries can cause this";
        },
      ]
    >
  >;
  /** its words made printable: a terminal or a page shows them, and acts on none */
  export type FailedPrintably = Given<
    [
      Mock<"./stack.ts">,
      Call<
        Mocked<typeof backend>,
        "mockReturnValue",
        [value: Invoke<typeof vmRunning, [script: "printf 'bad \\033[2Jref' >&2; exit 2"]>]
      >,
    ],
    Expect<
      Invoke<typeof all, [lines: Invoke<typeof reviewerSummary, [request: Ask]>]>,
      "=",
      [
        {
          error: "the reviewer ended without an answer: it stopped, or was stopped, before it finished (its process ended with 2: bad ?[2Jref); what a push carries can cause this";
        },
      ]
    >
  >;
  /** an error the reviewer itself gives is given as it is: its process ended well */
  export type SaidNo = Given<
    [
      Mock<"./stack.ts">,
      Call<
        Mocked<typeof backend>,
        "mockReturnValue",
        [value: Invoke<typeof vmRunning, [script: 'echo \'{"error":"no such commit"}\'']>]
      >,
    ],
    Expect<
      Invoke<typeof all, [lines: Invoke<typeof reviewerSummary, [request: Ask]>]>,
      "=",
      [{ error: "no such commit" }]
    >
  >;
  /** what is not a line of the answer is no answer, whatever it looks like: text, JSON that
   *  is not an object (null, a number, a list) */
  export type NotAnAnswer = [
    Given<
      [
        Mock<"./stack.ts">,
        Call<
          Mocked<typeof backend>,
          "mockReturnValue",
          [value: Invoke<typeof vmRunning, [script: "echo null"]>]
        >,
      ],
      Expect<
        Invoke<typeof all, [lines: Invoke<typeof reviewerSummary, [request: Ask]>]>,
        "=",
        [
          {
            error: "the reviewer's answer cannot be read: this is not a line of an account: null";
          },
        ]
      >
    >,
    Given<
      [
        Mock<"./stack.ts">,
        Call<
          Mocked<typeof backend>,
          "mockReturnValue",
          [value: Invoke<typeof vmRunning, [script: "echo '[{\"ok\":true}]'"]>]
        >,
      ],
      Expect<
        Invoke<typeof all, [lines: Invoke<typeof reviewerSummary, [request: Ask]>]>,
        "=",
        [
          {
            error: 'the reviewer\'s answer cannot be read: this is not a line of an account: [{"ok":true}]';
          },
        ]
      >
    >,
  ];
}
