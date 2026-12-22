// `--open`: one of desolate's addresses in a browser on this Mac. (Not in cli.ts: `desolate
// settings` imports each file that declares a setting, and cli.ts is still running then.)
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { refuse } from "../shared/exit.ts";
import { define, valueOf } from "../shared/settings.ts";
import { paths } from "./paths.ts";

/** Chrome or Firefox if there is one: Safari cannot find desolate's *.localhost names. */
const BROWSER = define<string | null>({
  name: "browser.app",
  env: "DESOLATE_BROWSER",
  side: "host",
  default: () =>
    ["Google Chrome", "Firefox", "Chromium", "Brave Browser", "Microsoft Edge"]
      .map((app) => `/Applications/${app}.app`)
      .find((app) => fs.existsSync(app)) ?? null,
  parse: Object.assign(
    (text: string) => (/^[^\s\p{Cc}-][^\p{Cc}]*$/u.test(text.trim()) ? text.trim() : null),
    { takes: "an application's name in /Applications (Firefox), or its path" },
  ),
  why: "The browser --open opens desolate's pages in; unset, the first of Chrome, Firefox, Chromium, Brave and Edge in /Applications (Safari cannot open *.localhost addresses).",
});

/** The group that owns /Applications, by macOS's design: its members install applications. */
const ADMIN = 80;
/** Whether `uid` is root, the person, or an admin of this Mac. */
const isAdmin = (uid: number) =>
  uid === 0 ||
  uid === process.getuid!() ||
  (spawnSync("/usr/bin/id", ["-G", String(uid)], { encoding: "utf8" }).stdout ?? "")
    .split(/\s+/)
    .includes(String(ADMIN));
/** Why a user who is not an admin of this Mac could have changed `dir`, or null. An admin can
 *  replace any application, by macOS's design, and nothing desolate can check stops that: this
 *  refuses only what someone less could have changed. (`s`: its stat, given only by a test.) */
export const changeable = (
  dir: string,
  s: Pick<fs.Stats, "mode" | "uid" | "gid"> = fs.statSync(dir),
): string | null => {
  if (s.mode & 0o002) return `${dir} may be changed by every user of this Mac`;
  if (s.mode & 0o020 && s.gid !== ADMIN && s.gid !== 0)
    return `${dir} may be changed by its group (${s.gid}), which is not admin`;
  return isAdmin(s.uid) ? null : `${dir} belongs to a user who is not an admin (${s.uid})`;
};

/** The application `--open` gives the page to, by the path that was checked (`open -a <name>`
 *  lets LaunchServices pick any copy it knows of by that name). */
export const browserApp = (named = valueOf(BROWSER)): string => {
  const fix = "desolate settings set browser.app <path>, as /Applications/Firefox.app";
  if (!named) refuse("no Chrome or Firefox found (Safari cannot open *.localhost addresses)", fix);
  let app = named.startsWith("/") ? named : `/Applications/${named}.app`;
  try {
    app = fs.realpathSync(app);
  } catch {
    refuse(`${app} is not there`, fix);
  }
  const why = changeable(app) ?? changeable(path.dirname(app));
  if (why)
    refuse(
      `${why}: desolate's sign-in pages go only to a browser no other user could have replaced`,
      fix,
    );
  return app;
};

/** The page `--open` leaves for the browser, for an address that signs in with `code`: in a
 *  folder only the person's user may list (0700), named by the code's digest, so the name says
 *  nothing of it and the page that takes the code removes it (approve-web.ts). */
export const openedPage = (code: string) =>
  path.join(paths.state, "open", `${createHash("sha256").update(code).digest("hex")}.html`);

/** Every macOS user reads every process's arguments (`ps -axo args`, measured on Darwin 23.5),
 *  and desolate's addresses carry credentials. So the address goes in a file of the person's
 *  own (0600) that sends the browser on, and `open` is given its path.
 *  LaunchServices hands the browser the file by an Apple Event: neither Chrome nor a Firefox it
 *  started had the path or the address in its own arguments (measured, ps sampled every 30 ms).
 *  `open` by its own path, not PATH's (a test run puts a stand-in for it first on PATH). */
export const openInBrowser = async (address: () => string | Promise<string>) => {
  // The checks and the hand-over below are macOS's (/Applications, LaunchServices).
  if (process.platform !== "darwin")
    refuse(
      "--open hands desolate's pages to a browser on macOS only",
      "run the same command without --open, and open the address it prints (desolate ui --link prints the dashboard's)",
    );
  // The browser first: a sign-in code is made only for a browser that will be given it.
  const app = browserApp();
  const url = await address();
  const dir = path.dirname(openedPage(""));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const code = new URL(url).searchParams.get("signin");
  // An editor's address carries its own token, which its server in the VM takes: nothing on
  // the Mac sees it spent, so no event removes its file. The last one goes when another is
  // written, and every one at the daemon's start (approve-web.ts).
  if (!code)
    for (const old of fs.readdirSync(dir))
      if (old.startsWith("editor-")) fs.rmSync(path.join(dir, old), { force: true });
  const page = code
    ? openedPage(code)
    : path.join(dir, `editor-${randomBytes(16).toString("hex")}.html`);
  const to = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  fs.writeFileSync(page, `<!doctype html><meta http-equiv="refresh" content="0;url=${to}">\n`, {
    mode: 0o600,
    flag: "wx",
  });
  const open = process.env.DESOLATE_TEST_RUN === "1" ? "open" : "/usr/bin/open";
  if (spawnSync(open, ["-a", app, page], { stdio: "ignore" }).status !== 0)
    refuse(`${app} did not open`, `open ${page} in your browser`);
};
