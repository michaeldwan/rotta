import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inject } from "vitest";
import { createClient, type Actor } from "./client.js";
import { exampleHost } from "./example.js";
import { hostedUser, inheritedEnv, seedProjects, testRuntime } from "./hosted.js";

const source = fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url));

/**
 * Runs the CLI without inheriting the caller's store or server settings: the
 * packed CLI against the example, else the checkout's source.
 */
export function rotta(cliArgs: string[], cwd: string, env: Record<string, string> = {}) {
  // The installed command, as a user runs it, or the source under this Node.
  const [command, args] = exampleHost
    ? [inject("installedCli"), cliArgs]
    : [process.execPath, [source, ...cliArgs]];
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(command, args, { cwd, env: { ...inheritedEnv(), ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

export const testOwner = hostedUser;

export function agentActor(agent: string): Actor {
  return { user: testOwner, agent };
}

export interface TestServer {
  url: string;
  project: string;
  projects: string[];
  runtime: ReturnType<typeof testRuntime>;
  stop(): Promise<void>;
}

interface ServerOptions {
  project?: string;
  otherProjects?: string[];
  config?: Record<string, unknown>;
  backupOperator?: boolean;
}

const running = new Set<() => Promise<void>>();

export async function stopServers(): Promise<void> {
  await Promise.all([...running].map((stop) => stop()));
}

export async function startServer(options: ServerOptions = {}): Promise<TestServer> {
  const project = options.project ?? "things";
  const projects = [project, ...(options.otherProjects ?? [])];
  const runtime = testRuntime(
    inject("workerBuild"),
    options.config ?? {},
    options.backupOperator ?? false,
  );
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= runtime.close().finally(() => running.delete(stop)));
  running.add(stop);
  try {
    const { url: base } = await runtime.listen();
    await seedProjects(base, projects);
    const url = new URL("/mcp", base).href;
    await createClient(url, project).request("server/discover");
    return { url, project, projects, runtime, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
