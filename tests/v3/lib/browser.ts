// A page as a real browser leaves it, for the tiers' checks: headless Chrome driven over its
// DevTools protocol. It replaced `chrome --headless --dump-dom`, which Chrome 157.0.8103.79
// (2026-11-16) crashes in on macOS (exit 139, "Mach rendezvous failed"), even on a data: URL,
// so every check that read a page saw an empty one. The same Chrome over DevTools works.
//
// What comes back keeps the shape the checks were written against: `stdout` is the page's DOM,
// serialized (what --dump-dom printed), and `stderr` holds what the page said, one line each,
// as Chrome's own log wrote it: `INFO:CONSOLE ...` for the console, `Uncaught ...` for an
// exception, and the browser's own messages (a Content Security Policy refusal among them).
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** Playwright's Chromium, where .devcontainer/setup-test-tools.sh put it (the newest first). */
const playwrightChromes = () =>
  [
    "/desolate/scratch/playwright",
    path.join(process.env.HOME ?? "/", ".cache", "ms-playwright"),
  ].flatMap((dir) => {
    try {
      return fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("chromium-"))
        .sort()
        .reverse()
        .map((name) => path.join(dir, name, "chrome-linux", "chrome"));
    } catch {
      return [];
    }
  });

/** Chrome or Chromium on this machine (DESOLATE_CHROME first), or "" if there is none.
 *  Playwright's before the distribution's: arm64 Ubuntu's `chromium-browser` is a stub for a
 *  snap, which does not start in a container ("did not start": a suite run without run.sh,
 *  which looked there itself, 2026-11-17). */
export const findChrome = () =>
  [
    process.env.DESOLATE_CHROME,
    ...playwrightChromes(),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((file) => file && fs.existsSync(file)) ?? "";

/** What has the focus, as a person would name it: its tag, class and first words, the card
 *  (a section with a .branch) it is in, and whether the page itself has the focus. */
const FOCUSED = `((e) => { const branch = e.closest("section")?.querySelector(".branch"); return (e === document.body ? "body" : e.tagName.toLowerCase() + "." + e.className + " " + JSON.stringify((e.textContent || "").trim().slice(0, 24)) + (branch ? " in " + branch.textContent : "")) + (document.hasFocus() ? "" : " (page unfocused)"); })(document.activeElement || document.body)`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The most one DevTools call may take before it fails. */
const CDP_MS = 120_000;

export type Loaded = { stdout: string; stderr: string };
export type LoadOptions = { until?: RegExp; ms?: number; settle?: number; screenshot?: string };

/** A headless Chrome with the profile `profile`, kept running: what one page is given (a
 *  cookie) the next page it loads has, as in a person's browser. `close` when done. */
export const openBrowser = async (
  chrome: string,
  profile: string,
  size: { width?: number; height?: number; resolve?: string } = {},
) => {
  // `resolve`: more of Chrome's own rules for names, before the one that is always there.
  const { width = 1280, height = 900, resolve = "" } = size;
  fs.mkdirSync(profile, { recursive: true });
  const portFile = path.join(profile, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      // Its shared memory in the temporary folder, not /dev/shm: in the test workspace that
      // is docker's 64 MiB, shared by every Chrome the T2 lanes run at once. With 1 MiB of
      // it left, a page's request failed after the server had answered it ("Failed to
      // fetch", ERR_INSUFFICIENT_RESOURCES); with none, the browser stopped answering DevTools.
      "--disable-dev-shm-usage",
      `--user-data-dir=${profile}`,
      `--host-resolver-rules=${resolve}MAP *.localhost 127.0.0.1`,
      "--remote-debugging-port=0",
      `--window-size=${width},${height}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let ended = "";
  const exited = new Promise((resolve) => browser.once("exit", resolve));
  browser.once("exit", (code, signal) => (ended = `it ended: ${signal ?? code}`));
  let ws: WebSocket;
  try {
    // Chrome writes the port it chose into the profile. (On a runner with 4 processors, beside
    // the stack's containers, it was not there within 10 s.)
    let port = "";
    for (let i = 0; i < 600 && !port && !ended; i++) {
      await sleep(100);
      if (fs.existsSync(portFile)) port = fs.readFileSync(portFile, "utf8").split("\n")[0]!.trim();
    }
    if (!port)
      throw new Error(`Chrome (${chrome}) did not start: ${ended || "nothing from it in 60 s"}`);
    const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
      webSocketDebuggerUrl: string;
    };
    ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("DevTools did not answer")), {
        once: true,
      });
    });
  } catch (error) {
    browser.kill();
    await exited;
    throw error;
  }

  let nextId = 1;
  const pending = new Map<number, (result: Record<string, unknown>) => void>();
  type Listener = (method: string, params: Record<string, any>) => void;
  const listeners = new Map<string, Listener>(); // by session
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message: string };
      method?: string;
      params?: Record<string, any>;
      sessionId?: string;
    };
    if (message.id !== undefined) {
      pending.get(message.id)?.(message.result ?? { error: message.error?.message });
      pending.delete(message.id);
    } else if (message.method && message.sessionId)
      listeners.get(message.sessionId)?.(message.method, message.params ?? {});
  });
  // Every call is bounded: a browser that stops answering fails the test that asked, rather
  // than holding the suite (a 40-minute hang in 19-journeys' resize, 2026-11-22). Long enough
  // for an evaluate that awaits the page.
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      // (Where it was asked from: the error is made in a timer, whose stack names no step.)
      const asked = new Error().stack?.split("\n").slice(2).join("\n") ?? "";
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error(`the browser did not answer ${method} in ${CDP_MS / 1000} s`);
        error.stack = `${error.message}\n${asked}`;
        reject(error);
      }, CDP_MS);
      timer.unref(); // (one the browser never answers as it closes holds nothing open)
      pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  /** Load `url` in a tab of its own and give back its DOM and what it said. It waits until
   *  `until` matches the DOM or what the page said, else for the page to load and `ms` to
   *  pass, as --virtual-time-budget did; then, if `settle` is given, that long more, for what
   *  the page does after (a worker's colours). `screenshot`: a PNG of the page, there, too. */
  const load = async (url: string, options: LoadOptions = {}): Promise<Loaded> => {
    const { until, ms = 6000, settle = 0 } = options;
    const { targetId } = (await send("Target.createTarget", { url: "about:blank" })) as {
      targetId: string;
    };
    const { sessionId } = (await send("Target.attachToTarget", { targetId, flatten: true })) as {
      sessionId: string;
    };
    const said: string[] = [];
    let loaded = false;
    listeners.set(sessionId, (method, p) => {
      if (method === "Runtime.consoleAPICalled")
        said.push(
          `INFO:CONSOLE(${p.type}) ${(p.args as { value?: unknown; description?: string }[]).map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? ""))).join(" ")}`,
        );
      else if (method === "Runtime.exceptionThrown")
        said.push(
          `Uncaught ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "exception"}`,
        );
      else if (method === "Log.entryAdded")
        said.push(
          `${String(p.entry?.level ?? "").toUpperCase()}:${p.entry?.source ?? "browser"} ${p.entry?.text ?? ""}`,
        );
      else if (method === "Page.loadEventFired") loaded = true;
    });
    try {
      for (const domain of ["Page", "Runtime", "Log"])
        await send(`${domain}.enable`, {}, sessionId);
      await send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      await send("Page.navigate", { url }, sessionId);
      const dom = async () =>
        String(
          (
            (await send(
              "Runtime.evaluate",
              {
                expression: "document.documentElement ? document.documentElement.outerHTML : ''",
                returnByValue: true,
              },
              sessionId,
            )) as { result?: { value?: unknown } }
          ).result?.value ?? "",
        );
      let html = "";
      for (const end = Date.now() + ms; ; await sleep(250)) {
        html = await dom();
        if (until && (until.test(html) || until.test(said.join("\n")))) break;
        if (Date.now() >= end && (loaded || Date.now() >= end + ms)) break;
      }
      if (settle) {
        await sleep(settle);
        html = await dom();
      }
      if (options.screenshot) {
        const shot = (await send("Page.captureScreenshot", { format: "png" }, sessionId)) as {
          data?: string;
        };
        if (shot.data) fs.writeFileSync(options.screenshot, Buffer.from(shot.data, "base64"));
      }
      return { stdout: html, stderr: said.join("\n") };
    } finally {
      listeners.delete(sessionId);
      await send("Target.closeTarget", { targetId });
    }
  };
  /** A tab that stays open, driven as a person drives a page: the pointer moves to what it
   *  clicks, keys are typed, and a confirm() is answered yes. For the dashboard's journeys
   *  (t2/19-journeys): what a person does there, not the requests it makes. */
  const tab = async (url: string) => {
    const { targetId } = (await send("Target.createTarget", { url: "about:blank" })) as {
      targetId: string;
    };
    const { sessionId } = (await send("Target.attachToTarget", { targetId, flatten: true })) as {
      sessionId: string;
    };
    const said: string[] = [];
    let loads = 0;
    listeners.set(sessionId, (method, p) => {
      if (method === "Page.loadEventFired") loads++;
      else if (method === "Page.javascriptDialogOpening")
        void send("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => {});
      else if (method === "Runtime.exceptionThrown")
        said.push(
          `Uncaught ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? ""}`,
        );
    });
    for (const domain of ["Page", "Runtime"]) await send(`${domain}.enable`, {}, sessionId);
    await send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    const evaluate = async <T = unknown>(expression: string): Promise<T> => {
      const r = (await send(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
        sessionId,
      )) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
      if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.text}`);
      return r.result?.value as T;
    };
    /** A key pressed and let go where the focus is, as a person's: Tab (Shift+Tab, with
     *  `shift`) or Enter. */
    const pressKey = async (key: "Tab" | "Enter", shift = false) => {
      const code = key === "Tab" ? 9 : 13;
      const base = {
        key,
        code: key,
        windowsVirtualKeyCode: code,
        nativeVirtualKeyCode: code,
        modifiers: shift ? 8 : 0,
      };
      await send(
        "Input.dispatchKeyEvent",
        key === "Enter"
          ? { type: "keyDown", ...base, text: "\r", unmodifiedText: "\r" }
          : { type: "rawKeyDown", ...base },
        sessionId,
      );
      // (Answered once the page has handled it: no wait after.)
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sessionId);
    };
    let pointer = { x: width / 2, y: height / 2 };
    const self = {
      said,
      evaluate,
      /** The page loaded again, as a person's reload does, and once it has: not on a timer
       *  in the page, where a reload under a question asked of it lost the answer ("Failed
       *  to fetch") or left it unanswered for 120 s (T2 11, 2026-11-23). */
      reload: async () => {
        const before = loads;
        await send("Page.reload", {}, sessionId);
        for (const end = Date.now() + 30_000; loads === before; await sleep(50))
          if (Date.now() > end) throw new Error("the page did not load again in 30 s");
      },
      /** `to` loaded, and once it has (its deferred scripts run): a jump within the page loads
       *  nothing, and is waited for by nothing. */
      goto: async (to: string) => {
        const before = loads;
        const { loaderId } = await send("Page.navigate", { url: to }, sessionId);
        for (const end = Date.now() + 30_000; loaderId && loads === before; await sleep(50))
          if (Date.now() > end) throw new Error(`${to} did not load in 30 s`);
      },
      /** The value of `expression` once it is truthy; or a failure that says what the page
       *  showed. */
      until: async <T = unknown>(expression: string, what: string, ms = 30_000): Promise<T> => {
        for (const end = Date.now() + ms; ; await sleep(250)) {
          const value = await evaluate<T>(expression).catch(() => undefined);
          if (value) return value;
          if (Date.now() > end)
            throw new Error(
              `the page never showed ${what}: ${String(await evaluate("document.body ? document.body.innerText : ''")).slice(0, 1500)}`,
            );
        }
      },
      /** The first element matching `selector` (and holding `text`, if given), clicked: the
       *  pointer moves there, presses and lets go (holding shift, if asked). `atOnce`: in one
       *  move, pressed straight after, unchecked: a click as the pointer arrives, which the
       *  eight moves and the check take too long to be under load (T2 04, 2026-11-22). */
      click: async (
        selector: string,
        text = "",
        options: { shift?: boolean; atOnce?: boolean } = {},
      ) => {
        // Where it is, and that it is what the pointer would press there: a page that moved
        // under the pointer (a diff loading above a button) is measured again.
        const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((n) => n.innerText.includes(${JSON.stringify(text)}))`;
        // In front first, as the tab a person clicks in is: a tab the page opened (the
        // dashboard's Push opens the approval page) puts this one behind it, where Chrome
        // answers each pointer move after 5 s, and every click took 40 s (T2 19, 2026-11-22).
        await send("Page.bringToFront", {}, sessionId);
        let at: { x: number; y: number } | null = null;
        for (let tries = 0; tries < 10; tries++) {
          at = await evaluate<{ x: number; y: number } | null>(`(() => {
            const e = ${find};
            if (!e) return null;
            e.scrollIntoView({ block: "center" });
            const r = e.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })()`);
          if (!at) throw new Error(`nothing to click: ${selector} ${text}`);
          if (options.atOnce) {
            await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at }, sessionId);
            pointer = at;
            break;
          }
          for (let i = 1; i <= 8; i++) {
            const p = {
              x: pointer.x + ((at.x - pointer.x) * i) / 8,
              y: pointer.y + ((at.y - pointer.y) * i) / 8,
            };
            await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p }, sessionId);
          }
          pointer = at;
          const there = await evaluate<boolean>(
            `(() => { const e = ${find}; const hit = document.elementFromPoint(${at.x}, ${at.y}); return !!(e && hit && (hit === e || e.contains(hit))); })()`,
          );
          if (there) break;
          await sleep(300);
        }
        if (!at) throw new Error(`nothing to click: ${selector} ${text}`);
        await send(
          "Input.dispatchMouseEvent",
          {
            type: "mousePressed",
            ...at,
            button: "left",
            clickCount: 1,
            modifiers: options.shift ? 8 : 0,
          },
          sessionId,
        );
        await send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            ...at,
            button: "left",
            clickCount: 1,
            modifiers: options.shift ? 8 : 0,
          },
          sessionId,
        );
        await sleep(300);
      },
      /** The pointer moved, in eight steps, to `selector`'s middle (holding `text`, if given),
       *  shifted by `dx` and `dy`: nothing pressed. Where it went. */
      move: async (selector: string, text = "", dx = 0, dy = 0) => {
        // (Drawn ones only: a hidden element's innerText is its text.)
        const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((n) => n.offsetParent && n.innerText.includes(${JSON.stringify(text)}))`;
        await send("Page.bringToFront", {}, sessionId);
        const at = await evaluate<{ x: number; y: number } | null>(`(() => {
          const e = ${find};
          if (!e) return null;
          const r = e.getBoundingClientRect();
          return { x: r.x + r.width / 2 + ${dx}, y: r.y + r.height / 2 + ${dy} };
        })()`);
        if (!at) throw new Error(`nothing to move to: ${selector} ${text}`);
        for (let i = 1; i <= 8; i++)
          await send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseMoved",
              x: pointer.x + ((at.x - pointer.x) * i) / 8,
              y: pointer.y + ((at.y - pointer.y) * i) / 8,
            },
            sessionId,
          );
        pointer = at;
        return at;
      },
      /** The pointer moved to a point of the window, in eight steps (or `steps`): nothing
       *  pressed. One step is one event, as the browser sends when it brings its hover up to
       *  date. */
      moveTo: async (x: number, y: number, steps = 8) => {
        for (let i = 1; i <= steps; i++)
          await send(
            "Input.dispatchMouseEvent",
            {
              type: "mouseMoved",
              x: pointer.x + ((x - pointer.x) * i) / steps,
              y: pointer.y + ((y - pointer.y) * i) / steps,
            },
            sessionId,
          );
        pointer = { x, y };
      },
      /** A press and release where the pointer is, without moving it: a person clicking again
       *  with a hand that stayed still. */
      pressHere: async () => {
        for (const type of ["mousePressed", "mouseReleased"])
          await send(
            "Input.dispatchMouseEvent",
            { type, ...pointer, button: "left", clickCount: 1 },
            sessionId,
          );
        await sleep(300);
      },
      key: pressKey,
      /** Tab pressed until the focus is on `element` (an expression), at most 50 times, each
       *  press waited on until the focus moved. The focus is let go first, so that it comes to
       *  `element` by a Tab; Tab goes on from where it was (past the last element it may leave
       *  the page for a press, then comes back at the top: Chromium 131, Chrome 158). If it
       *  never comes, it says where the focus went. */
      tabTo: async (element: string) => {
        await evaluate("document.activeElement?.blur(); true");
        const went: string[] = [];
        for (let i = 0; i < 50; i++) {
          const [at, there] = (await evaluate<[string, boolean]>(
            `(window.tabbedFrom = document.activeElement, [${FOCUSED}, document.activeElement === ${element}])`,
          )) ?? ["no answer from the browser", false];
          if (there) return;
          await pressKey("Tab");
          let moved = false;
          for (const end = Date.now() + 2000; !moved && Date.now() < end; await sleep(50))
            moved = await evaluate<boolean>("document.activeElement !== window.tabbedFrom");
          went.push(moved ? at : `${at} (Tab moved nothing in 2 s)`);
        }
        // (The first dozen, and the last: where it started, and whether it went round.)
        throw new Error(
          `Tab never reached ${element}. The focus, press by press: ${[...went.slice(0, 12), ...(went.length > 12 ? ["...", went.at(-1)] : [])].join(" | ")}`,
        );
      },
      /** This tab brought in front of the others, as a person's click on it does. */
      front: async () => {
        await send("Page.bringToFront", {}, sessionId);
        await sleep(300);
      },
      /** Where the pointer is. */
      pointer: () => ({ ...pointer }),
      /** Text typed where the focus is. */
      type: async (text: string) => {
        await send("Input.insertText", { text }, sessionId);
      },
      text: () => evaluate<string>("document.body ? document.body.innerText : ''"),
      shot: async (file: string) => {
        const shot = (await send("Page.captureScreenshot", { format: "png" }, sessionId)) as {
          data?: string;
        };
        if (shot.data) fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
      },
      close: async () => {
        listeners.delete(sessionId);
        await send("Target.closeTarget", { targetId });
      },
    };
    await self.goto(url);
    return self;
  };
  const close = async () => {
    await Promise.race([send("Browser.close").catch(() => {}), sleep(5000)]);
    ws.close();
    await Promise.race([exited, sleep(5000)]);
    browser.kill();
    await exited;
  };
  /** The pages open now (tabs a page opened among them), and the text one of them shows. */
  const pages = async () =>
    (
      (await send("Target.getTargets")) as {
        targetInfos?: { targetId: string; type: string; url: string }[];
      }
    ).targetInfos?.filter((t) => t.type === "page") ?? [];
  const textOf = async (targetId: string) => {
    const { sessionId } = (await send("Target.attachToTarget", { targetId, flatten: true })) as {
      sessionId: string;
    };
    try {
      const r = (await send(
        "Runtime.evaluate",
        { expression: "document.body ? document.body.innerText : ''", returnByValue: true },
        sessionId,
      )) as { result?: { value?: string } };
      return r.result?.value ?? "";
    } finally {
      await send("Target.detachFromTarget", { sessionId });
    }
  };
  /** A page closed (a tab a page opened, once it is done with). */
  const closePage = async (targetId: string) => {
    await send("Target.closeTarget", { targetId });
  };
  return { load, tab, pages, textOf, closePage, close };
};

/** One page in a Chrome of its own, with the profile `profile`, closed after. */
export const loadPage = async (
  chrome: string,
  profile: string,
  url: string,
  options: LoadOptions & { width?: number; height?: number } = {},
): Promise<Loaded> => {
  const browser = await openBrowser(chrome, profile, options);
  try {
    return await browser.load(url, options);
  } finally {
    await browser.close();
  }
};
