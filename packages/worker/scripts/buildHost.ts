import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const primeModule = fileURLToPath(new URL("./primeModule.ts", import.meta.url));

const run = (program: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    // Send tool output to stderr so cf can still emit machine-readable stdout.
    const child = spawn(program, args, { cwd: checkout, stdio: ["ignore", 2, 2] });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`${program} failed: ${signal ?? code}`)),
    );
  });

/** Rebuild the modules bundled by the Worker from the linked checkout. */
export const buildHost = async (): Promise<void> => {
  // Linked apps may build the same checkout in parallel. Vite clears its
  // output directory, so give each build its own staging directory. Vite 8
  // also refuses a second build of the same project while one runs, unless
  // told to bypass that lock; each build writes the assets module through a
  // rename, so a concurrent one never reads half of it.
  const site = await mkdtemp(join(tmpdir(), "things-worker-dashboard-"));
  try {
    await run("pnpm", [
      "--filter",
      "@things/dashboard",
      "run",
      "build",
      "--outDir",
      site,
      "--bypass-lock",
    ]);
    await run(process.execPath, [primeModule]);
  } finally {
    await rm(site, { recursive: true, force: true });
  }
};
