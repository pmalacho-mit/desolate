// Harness for in-source tests of rootd's import of a domain's branches (root/rootd.ts,
// importChanged): a domain's outbox with a list of branches and bundles beside it, and an
// import that stands in for offers.ts fetchDomain, taking the bundles as the remote helper
// does, or failing, or failing with a refusal noted as the helper notes one. Run on a clock
// of the test's own, so a gap of seconds between imports takes no time.
import * as fs from "node:fs";
import * as path from "node:path";
import { emptyRoot, aDomain, pathIn, writeJsonIn } from "./root-state.ts";
import { onTestFinished, vi } from "./vitest.ts";

type Story =
  | "succeeds"
  | "fails once"
  | "fails always"
  | "bundle after the list"
  | "refused"
  | "refused, then written again"
  | "fails, then written again";

// A folder's time moves only as far as its disk's clock does: a moment between two writes.
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);

type Run = (
  slug: string,
  repos: string[],
  fetch: (slug: string, repo: unknown) => Promise<void>,
) => Promise<void>;

/** When `run` (importChanged) starts an import of acme's acme/app, in ms from the start, over
 *  `seconds` of its passes, one every 250 ms as rootd's loop makes them, in `story`:
 *    succeeds                     a list and a bundle, imported
 *    fails once                   the same, the first import failing (a lock held)
 *    fails always                 every import failing
 *    bundle after the list        the list, and its bundle only after the first import
 *    refused                      every import failing, the helper noting a refusal
 *    refused, then written again  that, and the list written again at five seconds
 *    fails, then written again    every import failing, the list written again at 190 s */
const triesIn = async (run: Run, story: Story, seconds: number): Promise<number[]> => {
  emptyRoot();
  aDomain("acme", ["acme/app"]);
  const sync = "acme/outbox/sync/acme/app";
  const bundle = () => writeJsonIn("domains", `${sync}/m1-7.bundle`, "a bundle");
  const list = (main: string) => writeJsonIn("domains", `${sync}/refs.json`, { refs: { main } });
  list("c1");
  if (story !== "bundle after the list") bundle();
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const start = Date.parse("2026-11-29T12:00:00.000Z");
  let now = start;
  const tries: number[] = [];
  const fetch = async () => {
    tries.push(now - start);
    const refused = story.startsWith("refused");
    if (refused)
      writeJsonIn("state", "refused/acme.json", [
        { domain: "acme", repo: "acme/app", at: new Date(now).toISOString(), why: "refused" },
      ]);
    if (
      story === "fails once"
        ? tries.length === 1
        : story !== "succeeds" && story !== "bundle after the list"
    )
      throw new Error("the import failed");
    const folder = pathIn("domains", sync);
    for (const name of fs.readdirSync(folder))
      if (name.endsWith(".bundle")) fs.rmSync(path.join(folder, name));
  };
  for (; now - start < seconds * 1000; now += 250) {
    vi.setSystemTime(now);
    if (story === "bundle after the list" && now - start === 250) (pause(), bundle());
    if (story === "refused, then written again" && now - start === 5000) (pause(), list("c2"));
    if (story === "fails, then written again" && now - start === 190_000) (pause(), list("c2"));
    await run("acme", ["acme/app"], fetch);
  }
  return tries;
};

/** How many imports `run` starts in `seconds`, in `story` (triesIn). */
export const importsFor = async (run: Run, story: Story, seconds: number) =>
  (await triesIn(run, story, seconds)).length;

/** How long after the list is written again (at 190 s, every import failing until then) `run`
 *  starts its next import, in ms. */
export const nextTryAfterTheList = async (run: Run) =>
  (await triesIn(run, "fails, then written again", 200)).find((at) => at >= 190_000)! - 190_000;
