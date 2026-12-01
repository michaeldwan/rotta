import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";
import { exampleHost } from "./example.js";

/** Perform a real installation once per linked suite, outside this workspace. */
export default async function installExample(project: TestProject) {
  if (exampleHost === undefined) return;
  const source = fileURLToPath(new URL(`../../examples/${exampleHost}/`, import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "things-mcp-example-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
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
    try {
      await promisify(execFile)("pnpm", ["install", "--no-frozen-lockfile"], { cwd: dir });
    } catch (error) {
      // pnpm writes install errors to stdout.
      throw new Error(
        `Installing the ${exampleHost} example failed:\n${(error as { stdout?: string }).stdout ?? ""}`,
        { cause: error },
      );
    }
    if (exampleHost === "cloudflare") {
      // Exercise the production build from the outside install before cf dev.
      try {
        await promisify(execFile)(
          "pnpm",
          ["exec", "cf", "deploy", "--mode", "deploy", "--dry-run"],
          {
            cwd: dir,
          },
        );
      } catch (error) {
        const { stdout, stderr } = error as { stdout?: string; stderr?: string };
        throw new Error(
          `Building the Cloudflare example failed:\n${stdout ?? ""}\n${stderr ?? ""}`,
          {
            cause: error,
          },
        );
      }
    }
    project.provide("installedExample", dir);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
