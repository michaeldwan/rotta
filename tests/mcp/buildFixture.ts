import { execFile } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";
import { exampleHost } from "./example.js";
import { hostedUser, inheritedEnv } from "./hosted.js";
import { installCli, installExample, packedTarballs } from "./installExample.js";

const exec = promisify(execFile);
const cf = fileURLToPath(new URL("../../node_modules/.bin/cf", import.meta.url));
const devProject = fileURLToPath(
  new URL("../../packages/worker/scripts/devProject.ts", import.meta.url),
);

declare module "vitest" {
  interface ProvidedContext {
    workerBuild: string;
    /** The packed CLI's bin, installed outside the workspace with its binary, when testing the example. */
    installedCli: string;
  }
}

/**
 * Build once, then let each test file run the output with isolated storage.
 * The example is built from the packed worker tarball, and the packed CLI is
 * installed beside it.
 */
export default async function buildFixture(project: TestProject) {
  const dir = await mkdtemp(join(tmpdir(), "rotta-mcp-worker-"));
  const cliDir = await mkdtemp(join(tmpdir(), "rotta-mcp-cli-"));
  const cleanup = async () => {
    await Promise.all([dir, cliDir].map((d) => rm(d, { recursive: true, force: true })));
  };
  const env = {
    ...inheritedEnv(),
    WRANGLER_LOG_PATH: join(dir, "wrangler.log"),
    WRANGLER_SEND_METRICS: "false",
  };
  try {
    if (exampleHost) {
      const tarballs = await packedTarballs();
      const [, cli] = await Promise.all([
        installExample(dir, env, tarballs.worker),
        installCli(cliDir, env, tarballs),
      ]);
      project.provide("installedCli", cli);
    } else {
      await exec(process.execPath, [devProject, dir], { env });
    }

    // The test server accepts only declared bindings. Add the loopback
    // identity to this scratch build, after the example's deploy dry run.
    const config = join(dir, "cloudflare.config.ts");
    await rename(config, join(dir, "fixture.config.ts"));
    await writeFile(
      config,
      `import config from "./fixture.config.ts";
export default {
  ...config,
  async worker(context) {
    const worker = await config.worker(context);
    return {
      ...worker,
      env: { ...worker.env, ROTTA_DEV_EMAIL: { type: "text", value: ${JSON.stringify(hostedUser)} } },
    };
  },
};`,
    );

    // The example's deployment dry run checks deploy mode. Use dev mode for
    // the test build so its bindings stay local and Workers AI is omitted.
    const command = exampleHost ? join(dir, "node_modules", ".bin", "cf") : cf;
    await exec(command, ["build", "--mode", "dev"], { cwd: dir, env });
    project.provide("workerBuild", dir);
    return cleanup;
  } catch (error) {
    await cleanup();
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    throw new Error(`Preparing the MCP Worker failed:\n${stdout ?? ""}\n${stderr ?? ""}`, {
      cause: error,
    });
  }
}
