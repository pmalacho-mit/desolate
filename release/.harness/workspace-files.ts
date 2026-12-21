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

/** trustingSpec on `spec`, its Dockerfile (if any) beside it in a folder of its own, with
 *  docker's part (trustedBase) stood in for: every image is made into `desolate-trust:<image>`
 *  but busybox, which has no store. */
export const specTrusted = async (spec: Record<string, unknown>, dockerfile?: string) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "spec-"));
  try {
    if (dockerfile !== undefined) fs.writeFileSync(path.join(folder, "Dockerfile"), dockerfile);
    return await trustingSpec(spec, folder, async (image) =>
      image === "busybox"
        ? { image, note: "busybox has no trust store" }
        : { image: `desolate-trust:${image}` },
    );
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
};
