import { execFile } from "node:child_process";
import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Install the example outside the workspace as a separate deployment would. */
export async function installExample(dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  const source = fileURLToPath(new URL("../../examples/cloudflare/", import.meta.url));
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name === "pnpm-workspace.yaml")) {
      await copyFile(join(source, entry.name), join(dir, entry.name));
    }
  }

  const pkg = JSON.parse(await readFile(join(source, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const [name, spec] of Object.entries(pkg.dependencies)) {
    if (spec.startsWith("link:")) {
      pkg.dependencies[name] = `link:${resolve(source, spec.slice("link:".length))}`;
    }
  }
  await writeFile(join(dir, "package.json"), JSON.stringify(pkg));
  await exec("pnpm", ["install", "--no-frozen-lockfile"], { cwd: dir, env });
  await exec("pnpm", ["exec", "cf", "deploy", "--mode", "deploy", "--dry-run"], { cwd: dir, env });
}
