import { copyFile, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { inject } from "vitest";

export const exampleHost =
  process.env["THINGS_TEST_HOST"] === "example-node"
    ? "node"
    : process.env["THINGS_TEST_HOST"] === "example-cloudflare"
      ? "cloudflare"
      : undefined;

declare module "vitest" {
  interface ProvidedContext {
    installedExample: string;
  }
}

/** Copy the deployment files and share only the dependencies installed outside the workspace. */
export async function copyExample(dir: string): Promise<void> {
  const installed = inject("installedExample");
  for (const entry of await readdir(installed, { withFileTypes: true })) {
    // The lockfile has served its purpose during installation.
    if (entry.isFile() && entry.name !== "pnpm-lock.yaml") {
      await copyFile(join(installed, entry.name), join(dir, entry.name));
    }
  }
  await symlink(join(installed, "node_modules"), join(dir, "node_modules"));
}
