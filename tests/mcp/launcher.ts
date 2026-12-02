import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type Actor, createClient } from "./client.js";
import { hostedUser, inheritedEnv, startHosted } from "./hosted.js";

/**
 * The compiled things THINGS_TEST_SERVER names, by an absolute path since the
 * server runs in its store, or undefined to test the source.
 */
export const compiled: string | undefined = process.env["THINGS_TEST_SERVER"] || undefined;

const cli = fileURLToPath(new URL("../../packages/cli/src/main.ts", import.meta.url));

/**
 * Runs the things CLI with `cliArgs` in `cwd` until it exits, without the
 * caller's THINGS_ settings. Pass `--dir` to store commands except when a
 * read-only test is specifically checking default store selection.
 */
export function things(cliArgs: string[], cwd: string, env: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(
      compiled ?? process.execPath,
      compiled === undefined ? [cli, ...cliArgs] : cliArgs,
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
  /** The store directory the server serves. */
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

/** Starts only the compiled executable, for its dedicated suite. */
export async function startLocalServer(options: ServerOptions = {}): Promise<TestServer> {
  if (compiled === undefined) throw new Error("THINGS_TEST_SERVER is required");
  const project = options.project ?? "things";
  const projects = [project, ...(options.otherProjects ?? [])];
  const port = await freePort();
  const store = await mkdtemp(join(tmpdir(), "things-mcp-store-"));
  let cleanup: (() => Promise<void>) | undefined;
  try {
    // A project exists when its database does: an empty file, which the
    // server migrates when it opens it.
    await writeFile(
      join(store, "config.json"),
      JSON.stringify({ owner: testOwner, ...options.config }),
    );
    await mkdir(join(store, "projects"));
    for (const name of projects)
      await writeFile(join(store, "projects", `${name.replaceAll("/", "+")}.db`), "");
    const child = spawn(compiled, ["serve", "--dir", store], {
      cwd: store,
      env: { ...inheritedEnv(), THINGS_WEB_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    const log = (chunk: Buffer) => {
      logs = (logs + chunk.toString()).slice(-16_384);
    };
    child.stdout.on("data", log);
    child.stderr.on("data", log);
    let ended = false;
    let failure: Error | undefined;
    const closed = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        failure = error;
      });
      child.once("close", () => {
        ended = true;
        resolve();
      });
    });
    let stopping: Promise<void> | undefined;
    const stop = () =>
      (stopping ??= (async () => {
        if (!ended) child.kill("SIGTERM");
        const timer = setTimeout(() => {
          if (!ended) child.kill("SIGKILL");
        }, 6_000);
        try {
          await closed;
        } finally {
          clearTimeout(timer);
          await rm(store, { recursive: true, force: true });
          running.delete(stop);
        }
      })());
    cleanup = stop;
    running.add(stop);
    if (!accepting) throw new Error("the test file ended before its server started");

    const url = `http://127.0.0.1:${port}/mcp`;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (ended || failure)
        throw new Error(`MCP server exited before readiness: ${failure?.message ?? ""}\n${logs}`);
      // Don't accept a different process that won the race for the free port.
      let ownsPort = false;
      try {
        const lock = JSON.parse(await readFile(join(store, "server.lock"), "utf8")) as {
          pid: number;
          port: number;
        };
        ownsPort = lock.pid === child.pid && lock.port === port;
      } catch {
        /* The server hasn't written its lock yet. */
      }
      if (ownsPort) {
        await createClient(url, project).request("server/discover");
        if (ended) throw new Error(`MCP server exited during readiness:\n${logs}`);
        return { url, project, projects, store, stop: cleanup };
      }
      await delay(25);
    }
    throw new Error(`MCP server wasn't ready within 20 seconds:\n${logs}`);
  } catch (error) {
    if (cleanup) await cleanup();
    else await rm(store, { recursive: true, force: true });
    throw error;
  }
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
