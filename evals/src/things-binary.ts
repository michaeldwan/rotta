import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const evalsDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repoRoot = path.dirname(evalsDir);

let hostBinaryPromise: Promise<string> | undefined;

export function ensureHostThingsBinary(): Promise<string> {
  hostBinaryPromise ??= (async () => {
    const buildRoot = mkdtempSync(path.join(tmpdir(), "things-evals-host-"));
    process.once("exit", () => rmSync(buildRoot, { recursive: true, force: true }));

    const hostThingsBin = path.join(buildRoot, "things");
    try {
      await execFileAsync(
        "go",
        ["build", "-tags", "release", "-o", hostThingsBin, "./cmd/things"],
        {
          cwd: repoRoot,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
    } catch (error) {
      rmSync(buildRoot, { recursive: true, force: true });
      throw error;
    }

    return hostThingsBin;
  })();

  return hostBinaryPromise;
}
