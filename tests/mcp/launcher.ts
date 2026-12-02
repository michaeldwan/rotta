import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { type Actor, createClient } from "./client.js";
import { hostedUser, inheritedEnv, startHosted } from "./hosted.js";

const cli = fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url));

/**
 * Runs the things CLI with `cliArgs` in `cwd` until it exits, without the
 * caller's THINGS_ settings. Pass `--dir` to store commands except when a
 * read-only test is specifically checking default store selection.
 */
export function things(cliArgs: string[], cwd: string, env: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(
      process.execPath,
      [cli, ...cliArgs],
      { cwd, env: { ...inheritedEnv(), ...env } },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    ),
  );
}

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const address = listener.address();
  if (address === null || typeof address === "string") throw new Error("No TCP port allocated");
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

// Every server startServer has started and not yet stopped. A beforeAll that
// times out leaves its startServer running, and the server it starts would
// then belong to no test; setup.ts stops them all when a test file ends, and
// refuses to start one after that.
const running = new Set<() => Promise<void>>();
let accepting = true;

export function acceptServers(): void {
  accepting = true;
}

export async function stopServers(): Promise<void> {
  accepting = false;
  await Promise.all([...running].map((stop) => stop()));
}

export interface TestServer {
  /** The MCP endpoint, `/mcp`; a request names its project in a header. */
  url: string;
  /** The project the tests work in, which exists from the start. */
  project: string;
  /** Every project that exists from the start. */
  projects: string[];
  /** The directory holding the Worker's local state and variables. */
  store: string;
  /** Loopback operator Worker for the hosted backup test. */
  operatorUrl?: string;
  stop(): Promise<void>;
}

/** The user authenticated on the test Worker. */
export const testOwner = hostedUser;

/** The actor of an MCP write by `agent` that sends no X-Things-* actor headers. */
export function agentActor(agent: string): Actor {
  return { user: testOwner, agent };
}

export interface ServerOptions {
  project?: string;
  otherProjects?: string[];
  /** Server config, such as models and hooks. */
  config?: Record<string, unknown>;
  backupOperator?: boolean;
}

export async function startServer(options: ServerOptions = {}): Promise<TestServer> {
  const project = options.project ?? "things";
  const projects = [project, ...(options.otherProjects ?? [])];
  for (let attempt = 1; ; attempt++) {
    let stop: (() => Promise<void>) | undefined;
    try {
      const server = await startHosted(
        await freePort(),
        await freePort(),
        projects,
        options.config ?? {},
        (s) => {
          stop = async () => {
            await s();
            running.delete(stop!);
          };
          running.add(stop);
        },
        options.backupOperator
          ? { port: await freePort(), inspectorPort: await freePort() }
          : undefined,
      );
      if (!accepting) throw new Error("the test file ended before its server started");
      await createClient(server.url, project).request("server/discover");
      return {
        ...server,
        project,
        projects,
        stop: stop!,
      };
    } catch (error) {
      await stop?.();
      // A port freePort found can be taken, by a parallel test file, before
      // cf dev binds it: start again on new ones.
      const taken = error instanceof Error && error.message.includes("Address already in use");
      if (!taken || attempt === 3 || !accepting) throw error;
    }
  }
}
