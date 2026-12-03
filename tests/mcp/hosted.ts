import { readdir } from "node:fs/promises";
import { createTestServer } from "@cloudflare/test-server";

/** The user every loopback test request is authenticated as. */
export const hostedUser = "suite@example.com";

/** Strip the caller's ROTTA_ settings from build and CLI subprocesses. */
export function inheritedEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("ROTTA_")),
  );
}

async function migrations(): Promise<Array<[number, string]>> {
  const dir = new URL("../../packages/core/src/schema/migrations/", import.meta.url);
  return (await readdir(dir))
    .map((file) => file.match(/^(\d+)_(.+)\.ts$/))
    .filter((match) => match !== null)
    .map((match): [number, string] => [Number(match[1]), match[2]!])
    .sort(([a], [b]) => a - b);
}

/** A local Worker exercising the real BackupAdmin service binding. */
const backupOperator = {
  miniflareConfig: {
    name: "backup-operator",
    compatibilityDate: "2026-08-15",
    env: { ADMIN: { type: "worker", worker: "rotta", exportName: "BackupAdmin" } },
    manifest: {
      mainModule: "operator.js",
      modules: {
        "operator.js": {
          type: "esm",
          contents: `export default {
            async fetch(request, env) {
              const { project, key } = await request.json();
              return Response.json(await env.ADMIN.restoreProject(project, key));
            }
          };`,
        },
      },
    },
  },
} as const;

export function testRuntime(
  projectDir: string,
  config: Record<string, unknown>,
  withBackupOperator: boolean,
) {
  return createTestServer({
    workers: [
      {
        projectDir,
        envOverrides: { ROTTA_CONFIG: { type: "text", value: JSON.stringify(config) } },
      },
      ...(withBackupOperator ? [backupOperator] : []),
    ],
  });
}

export async function seedProjects(base: URL, projects: string[]): Promise<void> {
  const snapshot = { migrations: await migrations(), tables: {} };
  for (const project of projects) {
    const response = await fetch(new URL("/_/import", base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, snapshot }),
    });
    if (!response.ok) {
      throw new Error(`import ${project}: HTTP ${response.status}: ${await response.text()}`);
    }
    await response.body?.cancel();
  }
}
