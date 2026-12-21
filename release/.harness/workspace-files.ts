// Harness for in-source tests of workspace code that looks at a checkout's files: what is too
// long to write out in a test. (A checkout with files in it is the DSL's TempDir.)
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { trustingSpec } from "../workspace/devcontainer.ts";

/** A devcontainer spec whose customizations.vscode.settings are exactly `bytes` bytes as
 *  JSON: one setting, with a value as long as that takes. */
export const specWithSettingsOf = (bytes: number): Record<string, unknown> => ({
  customizations: { vscode: { settings: { x: "y".repeat(bytes - '{"x":""}'.length) } } },
});

/** trustingSpec on `spec`, with its Dockerfile (if any) beside it in a folder of its own, and
 *  docker's part stood in for: every image is made into `desolate-trust:<image>` but busybox,
 *  which has no store; compose reads `services` (a build context of "DIR" is that folder).
 *  What it answers has that folder as "DIR", and the compose file of desolate's it wrote. */
export const specTrusted = async (
  spec: Record<string, unknown>,
  dockerfile?: string,
  services?: Record<string, { image?: string; build?: { context?: string } }> | null,
) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "spec-"));
  try {
    if (dockerfile !== undefined) fs.writeFileSync(path.join(folder, "Dockerfile"), dockerfile);
    const answer = await trustingSpec(
      spec,
      folder,
      folder,
      async (image) =>
        image === "busybox"
          ? { image, note: "busybox has no trust store" }
          : { image: `desolate-trust:${image}` },
      async () =>
        services === undefined || services === null
          ? null
          : JSON.parse(JSON.stringify(services).replaceAll('"DIR"', JSON.stringify(folder))),
    );
    const written = fs.readdirSync(folder).filter((f) => f.startsWith("trust-compose-"));
    return {
      ...(JSON.parse(JSON.stringify(answer).replaceAll(folder, "DIR")) as typeof answer),
      ...(written.length
        ? { written: JSON.parse(fs.readFileSync(path.join(folder, written[0]!), "utf8")) }
        : {}),
    };
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
};
