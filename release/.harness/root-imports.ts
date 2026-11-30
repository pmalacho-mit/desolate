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
  | "refused, then written again";

// A folder's time moves only as far as its disk's clock does: a moment between two writes.
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);

/** How many imports `run` (importChanged) starts for acme's acme/app in ten seconds of its
 *  passes, one every 250 ms as rootd's loop makes them, in `story`:
 *    succeeds                     a list and a bundle, imported
 *    fails once                   the same, the first import failing (a lock held)
 *    fails always                 every import failing
 *    bundle after the list        the list, and its bundle only after the first import
 *    refused                      every import failing, the helper noting a refusal
 *    refused, then written again  that, and the list written again at five seconds */
export const importsFor = async (
  run: (
    slug: string,
    repos: string[],
    fetch: (slug: string, repo: unknown) => Promise<void>,
  ) => Promise<void>,
  story: Story,
): Promise<number> => {
  emptyRoot();
  aDomain("acme", ["acme/app"]);
  const sync = "acme/outbox/sync/acme/app";
  const bundle = () => writeJsonIn("domains", `${sync}/m1-7.bundle`, "a bundle");
  writeJsonIn("domains", `${sync}/refs.json`, { refs: { main: "c1" } });
  if (story !== "bundle after the list") bundle();
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  let now = Date.parse("2026-11-29T12:00:00.000Z");
  let imports = 0;
  const fetch = async () => {
    imports++;
    const refused = story.startsWith("refused");
    if (refused)
      writeJsonIn("state", "refused/acme.json", [
        { domain: "acme", repo: "acme/app", at: new Date(now).toISOString(), why: "refused" },
      ]);
    if (refused || story === "fails always" || (story === "fails once" && imports === 1))
      throw new Error("the import failed");
    const folder = pathIn("domains", sync);
    for (const name of fs.readdirSync(folder))
      if (name.endsWith(".bundle")) fs.rmSync(path.join(folder, name));
  };
  for (let pass = 0; pass < 40; pass++, now += 250) {
    vi.setSystemTime(now);
    if (story === "bundle after the list" && pass === 1) (pause(), bundle());
    if (story === "refused, then written again" && pass === 20)
      (pause(), writeJsonIn("domains", `${sync}/refs.json`, { refs: { main: "c2" } }));
    await run("acme", ["acme/app"], fetch);
  }
  return imports;
};
