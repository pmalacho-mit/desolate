// Harness for in-source tests of workspace code that looks at a checkout's files: what is too
// long to write out in a test. (A checkout with files in it is the DSL's TempDir.)
import type { RunResult } from "../shared/run.ts";

/** A devcontainer spec whose customizations.vscode.settings are exactly `bytes` bytes as
 *  JSON: one setting, with a value as long as that takes. */
export const specWithSettingsOf = (bytes: number): Record<string, unknown> => ({
  customizations: { vscode: { settings: { x: "y".repeat(bytes - '{"x":""}'.length) } } },
});

/** devcontainer.ts's upThenCommands with a stand-in CLI that records each run, and whether
 *  the window was held then: held, its `up` succeeds (container c1); or its `up` throws; or
 *  the window cannot be held. With the log's first line.
 *  @standsIn the devcontainer CLI, and the relay's window (net/egress.ts) */
export const upRecorded = async (
  upThenCommands: (
    cli: (verb: string, more: string[]) => Promise<RunResult>,
    hold: () => Promise<{ destroy: () => void } | null>,
    more: string[],
  ) => Promise<{ code: number; log: string; result: unknown }>,
  how: "held" | "throws" | "unheld",
) => {
  const said: string[] = [];
  let held = false;
  const hold = async () => {
    said.push("hold");
    if (how === "unheld") return null;
    held = true;
    return { destroy: () => (said.push("let go"), (held = false)) };
  };
  const cli = async (verb: string, more: string[]) => {
    said.push(`${verb} ${more.join(" ")}${held ? " (held)" : ""}`);
    if (how === "throws") throw new Error("the CLI could not be run");
    const result = verb === "up" ? { containerId: "c1" } : { result: "done" };
    return { code: 0, stdout: JSON.stringify({ outcome: "success", ...result }), stderr: "" };
  };
  try {
    const { code, log, result } = await upThenCommands(cli, hold, []);
    return { said, code, result, log: log.split("\n")[0] };
  } catch {
    return { said, code: "threw" };
  }
};
