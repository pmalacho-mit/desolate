// What a command needs of the host daemon (daemon.ts): a line sent to it and its answer, and
// starting it (again, when the code on disk is not what it runs) or stopping it. Apart from
// the daemon, so that a command sending it one line loads a few small modules, not its fifty.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { connect } from "node:net";
import * as path from "node:path";
import { refuse } from "../shared/exit.ts";
import { machineHolder } from "../shared/lock.ts";
import { editorHostPort, ROOT_HOSTNAME } from "../shared/names.ts";
import type { WorkspacePlan } from "../shared/plan.ts";
import { sleep, waitFor } from "../shared/run.ts";
import { printable } from "../shared/text.ts";
import type { PortView } from "./forward.ts";
import { paths, RELEASE_DIR } from "./paths.ts";
// In-source tests (suede.nests: `npm run test:nests`). Types only: erased when node runs this.
import type { Expect, Given, Invoke } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { daemonAnswering } from "../.harness/host-daemon.ts";
import type { refusalOf } from "../.harness/refusal.ts";

export const SOCKET = path.join(paths.state, "daemon.sock");
export const DAEMON_LOCK = path.join(paths.state, "daemon.lock");
export const LOG = path.join(paths.logs, "daemon.log");
/** The running daemon's pid, removed when it is told to stop: one left with no daemon
 *  answering is a daemon that ended without being told (killed, crashed, or the Mac
 *  restarted). */
export const PIDFILE = path.join(paths.state, "daemon.pid");

/** What code the daemon runs: the host's and the shared files, hashed as it starts (daemon.ts,
 *  CODE) and by a command that would use it (ensureDaemon). An updated desolate means nothing
 *  to a daemon still running the old (a fix to the link's handshake, say). */
export const codeOf = () => {
  const hash = createHash("sha256");
  for (const dir of ["host", "host/vm", "shared"])
    for (const name of fs
      .readdirSync(path.join(RELEASE_DIR, dir))
      .filter((n) => n.endsWith(".ts"))
      .sort())
      hash.update(name).update(fs.readFileSync(path.join(RELEASE_DIR, dir, name)));
  return hash.digest("hex").slice(0, 16);
};

const ask = (
  request: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const connection = connect(SOCKET);
    let buffer = "";
    const timer = setTimeout(() => {
      connection.destroy();
      reject(new Error("the host daemon did not answer"));
    }, timeoutMs);
    connection.on("connect", () => connection.write(JSON.stringify(request) + "\n"));
    connection.on("data", (chunk) => (buffer += chunk));
    connection.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer));
      } catch {
        reject(new Error("the host daemon sent no answer"));
      }
    });
    connection.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

/** What the running daemon says it runs (`code`, which every daemon answers); null: none. */
const running = () => ask({ op: "code" }, 3000).catch(() => null);
export const alive = async () => (await running()) !== null;

/** Tell `desolate events` of an approval given at a terminal. Best effort: no daemon, no event. */
export const announceApproved = (message: string) =>
  ask({ op: "approved", message }, 3000).catch(() => ({}));

declare namespace announceApproved {
  /** best effort: with no daemon there is no event, and the approval it follows is not undone */
  export type NoDaemon = Expect<
    Invoke<typeof announceApproved, [message: "desolate-approve v1 ..."]>,
    "=",
    {}
  >;
}

/** How long a command waits for the host daemon it asked to end, or found ending, to have let
 *  go of the home (its lock: state/daemon.lock) before it says so. A stop is the daemon
 *  closing its listeners and ending its connections for channels, well under a second; a
 *  daemon still there a minute on is stuck. */
const STOPPING_MS = 60_000;

/** Until no live process holds the daemon's lock (the one asked to end has), or, with
 *  `orUp`, until a daemon answers (another command started one meanwhile: it holds the lock
 *  before it answers). Its holder gone is not an event any file shows (the lock stays, its
 *  holder dead), so it is looked at four times a second, for at most STOPPING_MS. Past
 *  that, refused, naming the pid that holds it. */
const letGo = async (orUp = false) => {
  const free = () => machineHolder(DAEMON_LOCK) === null;
  if (await waitFor(async () => free() || (orUp && (await alive())), STOPPING_MS, 250)) return;
  const holder = machineHolder(DAEMON_LOCK);
  if (holder)
    throw new Error(
      `the host daemon for ${paths.home} (pid ${holder.pid}) has not ended ${STOPPING_MS / 1000} s after it was asked to: end it (kill ${holder.pid}) and run this again`,
    );
};

export const ensureDaemon = async (again = true): Promise<void> => {
  const said = await running();
  if (said) {
    // (Once only after a wait: the one another command started is taken as it is.)
    if (said.code === codeOf() || !again) return;
    // Started from other code: stopped, and started again below (it registers every
    // running workspace again as it starts).
    await stopForwarder();
  }
  // One still ending (asked by another command), or one another command is starting: waited
  // for, so that the one started here is not refused the home and gone (it was started
  // after 10 s whatever, and found the lock held).
  await letGo(true);
  if (await alive()) return ensureDaemon(false);
  // Said, so that a daemon's end is not silent: until it runs again, every page is refused
  // and every workspace's connections are reset, while `desolate list` says each is running.
  if (fs.existsSync(PIDFILE))
    process.stderr.write("desolate: started the host daemon: it was not running\n");
  fs.mkdirSync(paths.logs, { recursive: true });
  const log = fs.openSync(LOG, "a");
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", path.join(import.meta.dirname, "daemon.ts"), "serve"],
    // Its port is the one it is started with, for its life: what it listens on is what every
    // address and origin it checks names, whatever `desolate settings set` stores meanwhile.
    {
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, DESOLATE_EDITOR_PORT: String(editorHostPort()) },
    },
  );
  child.unref();
  if (!(await waitFor(alive, 20_000, 100)))
    throw new Error(`the host daemon did not start; see ${LOG}`);
};

export const connectWorkspace = async (plan: WorkspacePlan & { proxy?: string | null }) => {
  await ensureDaemon();
  const reply = await ask({
    op: "register",
    vm: plan.vm,
    domain: plan.domain,
    workspace: plan.workspace,
    proxy: plan.proxy ?? null,
    checkouts: plan.checkouts,
  });
  if (reply.ok !== true)
    throw new Error(`the host daemon refused the workspace: ${String(reply.error)}`);
};

export const disconnectWorkspace = async (vm: string) => {
  if (await alive()) await ask({ op: "unregister", vm });
};

/** A domain's service on the Mac set at a port, taken away (port null), or every one of the
 *  domain's taken away (name null). The daemon writes the rules (local-services.ts) and ends
 *  what was carried under the name, so it is started first if it is not running. Throws the
 *  daemon's reason. */
export const setLocal = async (domain: string, name: string | null, port: number | null) => {
  await ensureDaemon();
  const reply = await ask({ op: "local", domain, name, port });
  if (reply.ok !== true) throw new Error(String(reply.error).replace(/^Error: /, ""));
};

/** Refuses unless this daemon says it holds its port on both loopback addresses: an address
 *  with a token in it is printed only then (else it would be sent to whatever holds it). Not
 *  known is not held (P6): a daemon that does not answer refuses too. */
export const tokenAddressesSafe = async () => {
  const held = await editorPortError();
  if (held === null)
    refuse(
      "not printed: the host daemon did not say it holds its port, and this address carries a token",
      "desolate doctor",
    );
  if (held)
    refuse(
      `not printed: ${held}, and this address carries a token`,
      "stop what holds it, or give this stack another port: desolate settings set editor.port <port>, desolate down, then desolate bootstrap",
    );
};

declare namespace tokenAddressesSafe {
  /** the daemon holds its port on both loopback addresses: an address with a token may be printed */
  export type Held = Given<
    Invoke<typeof daemonAnswering, [reply: { ok: true; editor: { port: 31581; error: "" } }]>,
    Expect<Invoke<typeof refusalOf, [run: typeof tokenAddressesSafe]>, "=", null>
  >;
  /** another program has [::1] on that port, where browsers look first: it would be sent the token */
  export type HeldByAnother = Given<
    Invoke<
      typeof daemonAnswering,
      [
        reply: {
          ok: true;
          editor: {
            port: 31581;
            error: "a program on this machine holds [::1]:31581, where browsers look first";
          };
        },
      ]
    >,
    Expect<
      Invoke<typeof refusalOf, [run: typeof tokenAddressesSafe]>,
      "=",
      {
        message: "not printed: a program on this machine holds [::1]:31581, where browsers look first, and this address carries a token";
        fix: "stop what holds it, or give this stack another port: desolate settings set editor.port <port>, desolate down, then desolate bootstrap";
        code: 1;
      }
    >
  >;
  /** no daemon: not known is not held */
  export type NoDaemon = Expect<
    Invoke<typeof refusalOf, [run: typeof tokenAddressesSafe]>,
    "=",
    {
      message: "not printed: the host daemon did not say it holds its port, and this address carries a token";
      fix: "desolate doctor";
      code: 1;
    }
  >;
  /** a daemon that answers without saying (an older one, or a refusal) is not known either */
  export type NotSaid = Given<
    Invoke<typeof daemonAnswering, [reply: { ok: false; error: "unknown request" }]>,
    Expect<
      Invoke<typeof refusalOf, [run: typeof tokenAddressesSafe]>,
      "matches",
      { fix: "desolate doctor" }
    >
  >;
}
/** What the daemon says of its editors' port and the root's state; null when none answers. */
const editorSaid = async () =>
  (await alive()) ? await ask({ op: "editor" }, 10_000).catch(() => null) : null;

/** The address of the editor of a workspace on a box, as its token was last heard, or undefined. */
export const boxEditor = async (vm: string) => {
  await ensureDaemon();
  return (await ask({ op: "editor", vm })).address as string | undefined;
};
/** Whether what desolate runs on a box is reached through its sshd, as its ports are. */
export const boxAnswers = async (box: string) => {
  await ensureDaemon();
  return (await ask({ op: "box", box })).ok === true;
};
/** That the daemon looks at a box now, and not when it next would. One of older code is asked as it
 *  is: ended for that, it would lose the dashboard's click that this command may be of. */
export const lookAtBox = async (box: string) => {
  if (await alive()) await ask({ op: "box", box }).catch(() => {});
  else await ensureDaemon();
};

/** Why the daemon could not take the editors' port ("" when it holds it), or null when the
 *  daemon does not answer. Asked without starting a daemon: doctor reports, it does not fix. */
export const editorPortError = async (): Promise<string | null> => {
  const reply = await editorSaid();
  if (reply?.ok !== true) return null;
  const editor = reply.editor as { port?: unknown; error?: unknown } | undefined;
  // The daemon keeps the port it started with: one stored since is not held, and an address
  // on it would go to whatever holds that one.
  if (editor?.port !== editorHostPort())
    return `the host daemon holds port ${printable(editor?.port, 20)}, not ${editorHostPort()} (editor.port changed since it started: desolate down, then desolate bootstrap)`;
  return String(editor?.error ?? "");
};

declare namespace editorPortError {
  /** asked without starting a daemon: none running is null, not "" */
  export type NoDaemon = Expect<Invoke<typeof editorPortError>, "=", null>;
  /** a daemon on another port than this command's (editor.port stored since it started) */
  export type Elsewhere = Given<
    Invoke<typeof daemonAnswering, [reply: { ok: true; editor: { port: 40000; error: "" } }]>,
    Expect<
      Invoke<typeof editorPortError>,
      "=",
      "the host daemon holds port 40000, not 31581 (editor.port changed since it started: desolate down, then desolate bootstrap)"
    >
  >;
  /** "" when the daemon holds the port, else its reason, as it said it */
  export type Said = [
    Given<
      Invoke<typeof daemonAnswering, [reply: { ok: true; editor: { port: 31581; error: "" } }]>,
      Expect<Invoke<typeof editorPortError>, "=", "">
    >,
    Given<
      Invoke<
        typeof daemonAnswering,
        [
          reply: {
            ok: true;
            editor: { port: 31581; error: "a program on this machine holds port 31581" };
          },
        ]
      >,
      Expect<Invoke<typeof editorPortError>, "=", "a program on this machine holds port 31581">
    >,
  ];
  /** a daemon that refused the question has not said, so null */
  export type Refused = Given<
    Invoke<typeof daemonAnswering, [reply: { ok: false; error: "unknown request" }]>,
    Expect<Invoke<typeof editorPortError>, "=", null>
  >;
}

/** How near the root's state is to what this host reads of it (daemon.ts,
 *  STATE_ANSWER_BYTES): the largest answer the running daemon has had, and the bound, in
 *  bytes; null when no daemon answers, or an older one that does not say. For doctor. */
export const stateRoom = async (): Promise<{ largest: number; most: number } | null> => {
  const reply = await editorSaid();
  const state = reply?.state as { largest?: unknown; most?: unknown } | undefined;
  return reply?.ok === true &&
    Number.isSafeInteger(state?.largest) &&
    Number.isSafeInteger(state?.most)
    ? { largest: state!.largest as number, most: state!.most as number }
    : null;
};

declare namespace stateRoom {
  /** asked without starting a daemon: none running is null */
  export type NoDaemon = Expect<Invoke<typeof stateRoom>, "=", null>;
  /** what the daemon said, or null from one that does not say */
  export type Said = [
    Given<
      Invoke<
        typeof daemonAnswering,
        [reply: { ok: true; state: { largest: 2202009; most: 16777216 } }]
      >,
      Expect<Invoke<typeof stateRoom>, "=", { largest: 2202009; most: 16777216 }>
    >,
    Given<
      Invoke<typeof daemonAnswering, [reply: { ok: true; editor: { port: 31580; error: "" } }]>,
      Expect<Invoke<typeof stateRoom>, "=", null>
    >,
  ];
}

/** The daemon's ports, and the host port every editor is on (and why not, if it is not). */
const portsSaid = async () => {
  await ensureDaemon();
  const reply = await ask({ op: "ports" });
  if (reply.ok !== true) throw new Error(String(reply.error));
  return reply as { ports: PortView[]; editor: { port: number; error: string } };
};
export const ports = async () => (await portsSaid()).ports;
export const editorPort = async () => (await portsSaid()).editor;

/** The dashboard's address, with the token that lets a browser in (the root's state
 *  service exchanges it for a cookie). Like an editor's address, it is the person's to
 *  open, and not to paste anywhere else. */
export const ui = async (): Promise<{ dashboard: string; approvals: string }> => {
  await ensureDaemon();
  let token = "";
  try {
    token = fs.readFileSync(path.join(paths.state, "ui-token"), "utf8").trim();
  } catch {
    /* not bootstrapped */
  }
  if (!/^[0-9a-f]{48}$/.test(token))
    refuse("this stack has no dashboard credential yet", "desolate bootstrap");
  // An address with a token in it is printed only when this daemon holds its port, on both
  // loopback addresses: else it would be sent to whatever does.
  await tokenAddressesSafe();
  const { approveAddress } = await import("./approve-web.ts");
  return {
    dashboard: `http://${ROOT_HOSTNAME}:${editorHostPort()}/?tkn=${token}`,
    approvals: approveAddress(),
  };
};

/** `desolate ui --open`: one address that signs a browser in to the approval page, the git
 *  terminal and the dashboard, then shows the dashboard (signin.ts). Good once, for a minute.
 *  `to`: the page it stops on instead (`approve --web --open`, `git --open`). */
export const signinAddress = async (to?: "approvals" | "git", repo?: string): Promise<string> => {
  await ensureDaemon();
  await tokenAddressesSafe();
  // Only `ui --open`'s chain asks the root (for the dashboard's code): the other two sign in
  // while the root is down.
  const reply = await ask({ op: "signin", to, repo }, 30_000).catch((error: Error) => ({
    error: error.message,
  }));
  if (!("address" in reply) || typeof reply.address !== "string")
    refuse(
      `no sign-in link: ${String(reply.error ?? "the host daemon did not make one")}`,
      "desolate doctor (and desolate bootstrap, if it says the root is not running)",
    );
  return reply.address;
};

/** Bootstrap, once the pages' tokens are new: the daemon ends every connection open to them. */
export const signedOut = async () => {
  const reply = await ask({ op: "signed-out" }, 30_000).catch((error: Error) => ({
    error: error.message,
  }));
  if (!("ok" in reply) || reply.ok !== true)
    refuse(
      `the pages' tokens are new, but what a browser had open on them was not ended: ${String(reply.error ?? "the host daemon did not say")}`,
      "desolate down, then desolate bootstrap",
    );
};

/** `desolate events`: the daemon's events, as they come, to `onLine`, for as long as this
 *  process runs (a daemon that restarts is connected to again; what it missed meanwhile is
 *  not replayed, but `replay` asks for the last ones the daemon still holds). */
export const followEvents = async (
  replay: number,
  onLine: (line: string) => boolean | void,
  drained?: (resume: () => void) => void,
): Promise<never> => {
  for (let first = true; ; first = false) {
    // The daemon is started once, here. A daemon that went away later (desolate down,
    // destroy) is waited for, never started again: a listener left running must not bring
    // back a stack that was taken down (found: one did, in a home destroy then deleted).
    if (first) await ensureDaemon();
    else while (!(await alive())) await sleep(2000);
    await new Promise<void>((resolve) => {
      const connection = connect(SOCKET);
      let buffer = "";
      connection.setEncoding("utf8");
      connection.on("connect", () =>
        connection.write(JSON.stringify({ op: "events", replay: first ? replay : 0 }) + "\n"),
      );
      connection.on("data", (chunk: string) => {
        buffer += chunk;
        let full = false;
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          if (onLine(buffer.slice(0, end)) === false) full = true;
          buffer = buffer.slice(end + 1);
        }
        // Where the lines go is full: read no more until it drains.
        if (full && drained) {
          connection.pause();
          drained(() => connection.resume());
        }
      });
      connection.on("close", () => resolve());
      connection.on("error", () => resolve());
    });
    await sleep(1000);
  }
};

/** Ask the host daemon to end, and wait until it has let go of the home (letGo): what comes
 *  next (a new daemon, VMs stopped or removed, the home removed) never meets it still there. */
export const stopForwarder = async () => {
  if (await alive()) await ask({ op: "stop" }).catch(() => {});
  await letGo();
};
