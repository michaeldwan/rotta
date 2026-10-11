// Running the cf CLI from the Node scripts.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cfBin = fileURLToPath(new URL("../../../node_modules/.bin/cf", import.meta.url));
const execFileAsync = promisify(execFile);

/**
 * Runs `cf <args>`, passing `body` as a JSON file (`--body @file`) so a
 * secret in it never reaches the process list, and returns its parsed JSON
 * output: what the API's `result` held, or null for none. cf gets no THINGS_
 * variable, so a secret one never reaches it either.
 */
export const cf = async (
  args: ReadonlyArray<string>,
  body?: Record<string, unknown>,
): Promise<unknown> => {
  const dir = body === undefined ? undefined : mkdtempSync(join(tmpdir(), "things-cf-"));
  const argv = [...args];
  if (dir !== undefined) {
    const file = join(dir, "body.json");
    writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
    argv.push("--body", `@${file}`);
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("THINGS_")),
  );
  try {
    const { stdout } = await execFileAsync(cfBin, argv, {
      env: { ...env, NO_COLOR: "1" },
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.trim() === "" ? null : JSON.parse(stdout);
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`cf ${args.join(" ")} failed${stderr ? `:\n${stderr}` : ""}`, {
      cause: error,
    });
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
};
