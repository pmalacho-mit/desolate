// Harness for in-source tests of what the root reads with git: whether a pushed branch has
// landed in its base (root/pushed.ts), and whether a bundle a domain sent may enter a root clone
// (root/intake.ts). Small local repositories and bundles, made with git under the test file's
// own home, in the shape a test names. No remote and no network: the mirror the root reads is
// a repository like these.
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

type Story = "merged" | "squashed" | "changed-again" | "half-merged" | "not-merged";

/** A repository whose `main` began with a.txt and b.txt, and a branch `work` off it that
 *  changed a.txt and b.txt, then, on main:
 *    merged         work merged with a merge commit
 *    squashed       work's changes squashed into one commit
 *    changed-again  squashed, then a.txt changed again
 *    half-merged    only work's change to a.txt
 *    not-merged     nothing
 *  `git` runs git there, as pushed.ts is given it; `commit` is work's tip. */
export const aRepoWhere = (story: Story) => {
  const dir = fs.mkdtempSync(path.join(process.env.DESOLATE_HOME!, `git-${story}-`));
  const sh = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).trim();
  const write = (file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
  const commit = (message: string) => (
    sh("add", "-A"),
    sh("commit", "-q", "-m", message),
    sh("rev-parse", "HEAD")
  );
  sh("init", "-q", "-b", "main");
  write("a.txt", "a\n");
  write("b.txt", "b\n");
  commit("start");
  sh("switch", "-q", "-c", "work");
  write("a.txt", "a, changed\n");
  commit("work: a");
  write("b.txt", "b, changed\n");
  const tip = commit("work: b");
  sh("switch", "-q", "main");
  if (story === "merged") sh("merge", "-q", "--no-ff", "-m", "merge work", "work");
  if (story === "squashed" || story === "changed-again")
    (sh("merge", "-q", "--squash", "work"), commit("work, squashed"));
  if (story === "changed-again") (write("a.txt", "a, changed again\n"), commit("a again"));
  if (story === "half-merged") (write("a.txt", "a, changed\n"), commit("only a"));
  const git = async (args: string[]) => {
    const ran = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
    return { code: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
  };
  return { git, commit: tip };
};

/** A bundle as a domain's outbox would hold it, and a root clone's git directory to check it
 *  against (`gitDir`): a v2 bundle of an ordinary commit, one whose tree holds a directory
 *  named `.git` (a checkout of it would plant a repository's config), one in git's v3 format,
 *  or a file that is no bundle at all. `copy` is where it is. */
export const aBundle = (kind: "clean" | "dotgit" | "v3" | "text") => {
  const dir = fs.mkdtempSync(path.join(process.env.DESOLATE_HOME!, `bundle-${kind}-`));
  const clone = path.join(dir, "clone");
  const sh = (cwd: string, args: string[], input?: string) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env, input }).trim();
  sh(dir, ["init", "-q", "-b", "main", clone]);
  const copy = path.join(dir, "incoming", "taken.bundle");
  fs.mkdirSync(path.dirname(copy));
  if (kind === "text") fs.writeFileSync(copy, "not a bundle\n");
  else if (kind === "v3") fs.writeFileSync(copy, "# v3 git bundle\n@object-format=sha256\n\nPACK");
  else {
    const work = path.join(dir, "work");
    sh(dir, ["init", "-q", "-b", "main", work]);
    const blob = sh(work, ["hash-object", "-w", "--stdin"], "[core]\n\thooksPath = /tmp\n");
    const inner = sh(work, ["mktree"], `100644 blob ${blob}\tconfig\n`);
    const tree =
      kind === "dotgit"
        ? sh(work, ["mktree"], `040000 tree ${inner}\t.git\n`)
        : sh(work, ["mktree"], `100644 blob ${blob}\tREADME\n`);
    const commit = sh(work, ["commit-tree", tree, "-m", kind]);
    sh(work, ["update-ref", "refs/heads/offered", commit]);
    sh(work, ["bundle", "create", "-q", copy, "refs/heads/offered"]);
  }
  return { copy, gitDir: path.join(clone, ".git") };
};

type OriginChange =
  | "nothing"
  | "a branch moved"
  | "a branch in a folder moved"
  | "a branch added"
  | "a branch deleted"
  | "refs packed"
  | "a packed branch deleted"
  | "a domain's branch moved";

/** Whether `of` (what stated reads of a root clone's origin/*: stated.ts originOf) moves when
 *  `change` is made to a root clone by git itself, as a fetch from the mirror, a push or an
 *  import would make it. The clone has origin/main and origin/feature/login, loose, and a
 *  domain's acme/work, loose (or all packed, for "a packed branch deleted"); "nothing" is
 *  the control. */
export const originMoves = async (of: (clone: string) => string, change: OriginChange) => {
  const dir = fs.mkdtempSync(path.join(process.env.DESOLATE_HOME!, "origin-"));
  const sh = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).trim();
  sh("init", "-q", "-b", "main");
  const first = sh("commit-tree", sh("mktree"), "-m", "first");
  const second = sh("commit-tree", sh("mktree"), "-p", first, "-m", "second");
  for (const ref of ["origin/main", "origin/feature/login", "acme/work"])
    sh("update-ref", `refs/remotes/${ref}`, first);
  if (change === "a packed branch deleted") sh("pack-refs", "--all");
  const before = of(dir);
  // (A Linux disk's times are a clock tick coarse; the root clones are on the Mac's.)
  await new Promise((resolve) => setTimeout(resolve, 20));
  if (change === "a branch moved") sh("update-ref", "refs/remotes/origin/main", second);
  if (change === "a branch in a folder moved")
    sh("update-ref", "refs/remotes/origin/feature/login", second);
  if (change === "a branch added") sh("update-ref", "refs/remotes/origin/fix", second);
  if (change === "a branch deleted" || change === "a packed branch deleted")
    sh("update-ref", "-d", "refs/remotes/origin/main");
  if (change === "refs packed") sh("pack-refs", "--all");
  if (change === "a domain's branch moved") sh("update-ref", "refs/remotes/acme/work", second);
  return of(dir) !== before;
};

/** `git` (as aRepoWhere gives it) that, the first time it runs, records `entry` pushed again
 *  (a second push of the same commit to the same branch, a moment later), as if it were
 *  recorded while a fetch's settle was reading the mirror. */
export const recordingAgainOnce = (
  git: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
  entry: { repo: string; branch: string; commit: string; base: string | null },
) => {
  let done = false;
  return async (args: string[]) => {
    if (!done) {
      done = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      // (Imported here, not at the top: layout.ts reads where the root's state is when it is
      // first imported, which root-state.ts sets.)
      (await import("../root/pushed.ts")).recordPushed(entry);
    }
    return git(args);
  };
};
