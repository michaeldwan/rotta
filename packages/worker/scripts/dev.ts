#!/usr/bin/env node
// The local dev loop on the Worker under `cf dev`, behind the mise tasks:
//
//   node packages/worker/scripts/dev.ts worker [--port <port>]   mise run worker-dev
//   node packages/worker/scripts/dev.ts web [--port <port>]      mise run web-dev
//   node packages/worker/scripts/dev.ts seed [--size small|large] [--seed <n>]   mise run data:seed
//   node packages/worker/scripts/dev.ts reset [--size small|large] [--seed <n>]  mise run data:reset
//
// `worker` serves packages/worker under `cf dev --mode dev` on loopback,
// port 8787 by default, and `web` also runs vite on 5173 in front of it, with
// HMR on packages/dashboard/src. Both generate dev data into a fresh state
// first, and Ctrl-C stops everything they started.
//
// State is cf dev's own, in packages/worker/.wrangler/state. Every loopback
// request is the user packages/worker/.dev.vars names in THINGS_DEV_EMAIL;
// a missing .dev.vars is written with dev@example.com. cloudflare.config.ts
// binds Workers AI only for THINGS_DEV_AI=1 in this process's environment.
//
// A Worker this script started and couldn't stop (it was killed with
// SIGKILL, say) is stopped and replaced at the next start rather than
// reused: it runs that earlier run's code.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { generate, projects, sizes, type Size } from "./devData.ts";

const worker = fileURLToPath(new URL("..", import.meta.url));
const root = join(worker, "..", "..");
const dashboard = join(root, "packages", "dashboard");
const cf = join(root, "node_modules", ".bin", "cf");
const wranglerDir = join(worker, ".wrangler");
const state = join(wranglerDir, "state");
// Inside the state, so clearing the state clears it too.
const marker = join(state, "things-dev-data.json");
const serverFile = join(wranglerDir, "things-dev-server.json");
const devVars = join(worker, ".dev.vars");
const defaultPort = 8787;
const vitePort = 5173;
const defaultEmail = "dev@example.com";

const say = (line: string) => process.stderr.write(`things dev: ${line}\n`);
class Refusal extends Error {}

// ---- arguments ----

const [command, ...rest] = process.argv.slice(2);
const flags = new Map<string, string>();
for (let i = 0; i < rest.length; i += 2) flags.set(rest[i]!, rest[i + 1] ?? "");
const port = Number(flags.get("--port") ?? defaultPort);
const size = (flags.get("--size") ?? "small") as Size;
const seed = Number(flags.get("--seed") ?? 1);
/** Why the arguments are unusable, or undefined. */
const argumentError = () => {
  const unknown = [...flags.keys()].find((flag) => !["--port", "--size", "--seed"].includes(flag));
  if (unknown !== undefined) return `unexpected argument ${JSON.stringify(unknown)}`;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "--port takes a port";
  if (!sizes.includes(size)) return `--size takes ${sizes.join(" or ")}`;
  if (!Number.isInteger(seed)) return "--seed takes an integer";
  return undefined;
};

// ---- the Worker's process ----

interface ServerRecord {
  pid: number;
  port: number;
}

const readServer = (): ServerRecord | undefined => {
  try {
    const record = JSON.parse(readFileSync(serverFile, "utf8")) as Partial<ServerRecord>;
    return typeof record.pid === "number" && record.pid > 0 && typeof record.port === "number"
      ? { pid: record.pid, port: record.port }
      : undefined;
  } catch {
    return undefined;
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether `pid` is a `cf dev` this script started from this checkout. */
const isOurs = (pid: number) => {
  try {
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return command.includes("cf dev --mode dev") && command.includes(root);
  } catch {
    return false;
  }
};

/** The `cf dev` this checkout's record names, when it's still running. */
const runningServer = (): ServerRecord | undefined => {
  const record = readServer();
  return record !== undefined && alive(record.pid) && isOurs(record.pid) ? record : undefined;
};

/** Stops a cf dev and the workerd processes in its process group. */
const stopGroup = async (pid: number) => {
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch {
      /* Already gone. */
    }
  };
  signal("SIGTERM");
  for (let i = 0; i < 100 && alive(pid); i++) await delay(100);
  if (alive(pid)) signal("SIGKILL");
};

const portFree = (candidate: number) =>
  new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(candidate, "127.0.0.1", () => server.close(() => resolve(true)));
  });

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address !== null ? resolve(address.port) : reject(),
      );
    });
  });

/** Writes .dev.vars when it's missing; refuses one without THINGS_DEV_EMAIL. */
const ensureDevVars = () => {
  if (!existsSync(devVars)) {
    writeFileSync(devVars, `THINGS_DEV_EMAIL=${defaultEmail}\n`);
    say(`wrote ${devVars}: every loopback request is ${defaultEmail}`);
    return;
  }
  if (!/^\s*THINGS_DEV_EMAIL\s*=\s*\S/m.test(readFileSync(devVars, "utf8"))) {
    throw new Refusal(
      `${devVars} sets no THINGS_DEV_EMAIL, so every request would get a 401. Add THINGS_DEV_EMAIL=${defaultEmail}, or delete the file to have it written.`,
    );
  }
};

// What a signal stops before this process exits: each Worker and vite
// started here. `on`, not `once`: a Ctrl-C under mise arrives twice, from the
// terminal and forwarded by mise, and the second mustn't end this process
// before the first has stopped the Worker, which runs in its own process
// group and so gets neither.
const cleanups = new Set<() => Promise<void>>();
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(name, () => {
    void Promise.all([...cleanups].map((cleanup) => cleanup())).then(() => process.exit(0));
  });
}

interface Server {
  readonly base: string;
  readonly child: ChildProcess;
  stop(): Promise<void>;
}

/**
 * Starts cf dev on `port` in its own process group, so stopping it stops
 * workerd too. `logFile` takes its output; without one it shares this
 * terminal.
 */
const startServer = async (serverPort: number, logFile?: string): Promise<Server> => {
  ensureDevVars();
  const stale = readServer();
  if (stale !== undefined && alive(stale.pid) && isOurs(stale.pid)) {
    say(`stopping the Worker an earlier run left on port ${stale.port} (pid ${stale.pid})`);
    await stopGroup(stale.pid);
    if (alive(stale.pid)) throw new Refusal(`pid ${stale.pid} didn't stop; stop it and rerun`);
  }
  if (!(await portFree(serverPort))) {
    throw new Refusal(
      `port ${serverPort} is held by another process. Stop it, or pass --port with a free port.`,
    );
  }
  await mkdir(wranglerDir, { recursive: true });
  const output = logFile === undefined ? "inherit" : openSync(logFile, "w");
  const child = spawn(cf, ["dev", "--mode", "dev", "--port", String(serverPort)], {
    cwd: worker,
    env: {
      ...process.env,
      // Keep this Worker out of the machine-wide dev registry other cf dev
      // sessions share.
      CLOUDFLARE_REGISTRY_PATH: join(wranglerDir, "registry"),
      WRANGLER_SEND_METRICS: "false",
    },
    detached: true,
    stdio: ["ignore", output, output],
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("cf dev didn't start");
  writeFileSync(serverFile, `${JSON.stringify({ pid, port: serverPort })}\n`);
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      await stopGroup(pid);
      if (readServer()?.pid === pid) rmSync(serverFile, { force: true });
      cleanups.delete(stop);
    })());
  cleanups.add(stop);
  const base = `http://127.0.0.1:${serverPort}`;
  for (let i = 0; i < 1200; i++) {
    if (child.exitCode !== null || child.signalCode !== null) break;
    try {
      if ((await fetch(`${base}/_/health`)).ok) return { base, child, stop };
    } catch {
      /* Not listening yet. */
    }
    await delay(100);
  }
  await stop();
  throw new Refusal(
    `cf dev didn't come up on port ${serverPort}${logFile === undefined ? "; see its output above" : `; see ${logFile}`}`,
  );
};

// ---- dev data ----

interface Marker {
  status: "generating" | "generated";
  size: Size;
  seed: number;
}

const readMarker = (): Marker | undefined => {
  try {
    return JSON.parse(readFileSync(marker, "utf8")) as Marker;
  } catch {
    return undefined;
  }
};

/** Whether the state holds a project this script didn't generate. */
const unmarkedProjects = () => {
  if (readMarker() !== undefined) return false;
  try {
    return readdirSync(join(state, "v3", "do", "things-Project")).some(
      (file) => !file.startsWith("metadata.sqlite"),
    );
  } catch {
    return false;
  }
};

/** Generates dev data into the Worker at `base` unless the state already has data. */
const seedInto = async (base: string) => {
  const existing = readMarker();
  if (existing?.status === "generated") return;
  if (existing?.status === "generating") {
    throw new Refusal(
      "an earlier generation stopped partway; run mise run data:reset for a clean copy",
    );
  }
  if (unmarkedProjects()) {
    say(`${state} has projects data:seed didn't write; leaving them as they are`);
    return;
  }
  say(`generating ${size} dev data (seed ${seed}) into ${projects.join(", ")}`);
  const record = (status: Marker["status"]) =>
    writeFileSync(marker, `${JSON.stringify({ status, size, seed } satisfies Marker)}\n`);
  record("generating");
  await generate(base, { size, seed, log: say });
  record("generated");
};

/** Seeds through the running Worker, or a temporary one on a free port. */
const seed_ = async () => {
  const running = runningServer();
  if (running !== undefined) return seedInto(`http://127.0.0.1:${running.port}`);
  if (readMarker()?.status === "generated") {
    say("dev data already generated; mise run data:reset replaces it");
    return;
  }
  const server = await startServer(await freePort(), join(wranglerDir, "things-dev-seed.log"));
  try {
    await seedInto(server.base);
  } finally {
    await server.stop();
  }
};

const reset = async () => {
  const running = runningServer();
  if (running !== undefined) {
    throw new Refusal(
      `a Worker is serving this state on port ${running.port} (pid ${running.pid}); stop web-dev or worker-dev first`,
    );
  }
  if (unmarkedProjects()) {
    throw new Refusal(
      `${state} has projects data:seed didn't write. Move it aside (mv ${state} ${state}.old) and rerun.`,
    );
  }
  rmSync(state, { recursive: true, force: true });
  say(`cleared ${state}`);
  await seed_();
};

// ---- serving ----

const banner = (base: string) => {
  say(`Worker on ${base} (cf dev), state in ${state}`);
  say(`dashboard: ${base}/things/   MCP: ${base}/mcp`);
  say(`Claude Code: THINGS_MCP_URL=${base}/mcp claude --plugin-dir harness/claude-code`);
};

/** Starts the Worker on `port` and generates dev data into fresh state. */
const startSeeded = async (logFile?: string) => {
  const server = await startServer(port, logFile);
  try {
    await seedInto(server.base);
  } catch (error) {
    await server.stop();
    throw error;
  }
  banner(server.base);
  return server;
};

/** Waits for cf dev to exit or a signal to stop it. */
const exited = (server: Server) =>
  new Promise<void>((resolve) => server.child.once("exit", () => resolve()));

const serveWorker = async () => {
  const server = await startSeeded();
  await exited(server);
  say("cf dev exited");
  await server.stop();
};

const serveWeb = async () => {
  // Checked before anything starts, so a second run doesn't stop the first
  // one's Worker before failing on vite's port.
  if (!(await portFree(vitePort))) {
    throw new Refusal(
      `port ${vitePort} is held, by another web-dev or a vite an interrupted run left behind. Stop it and rerun.`,
    );
  }
  const log = join(wranglerDir, "things-dev-server.log");
  const server = await startSeeded(log);
  say(`Worker log: ${log}`);
  say(`vite on http://localhost:${vitePort}: edit packages/dashboard/src and the page updates`);
  const vite = spawn(
    "pnpm",
    ["exec", "vite", "--open", "--strictPort", "--port", String(vitePort)],
    {
      cwd: dashboard,
      env: { ...process.env, THINGS_WEB_PORT: String(port) },
      stdio: "inherit",
    },
  );
  const viteExited = new Promise<void>((resolve) => vite.once("exit", () => resolve()));
  cleanups.add(async () => {
    if (vite.exitCode === null && vite.signalCode === null) vite.kill("SIGTERM");
    await viteExited;
  });
  const which = await Promise.race([
    viteExited.then(() => "vite exited"),
    exited(server).then(() => "cf dev exited"),
  ]);
  say(which);
  await Promise.all([...cleanups].map((cleanup) => cleanup()));
};

const commands: Record<string, () => Promise<void>> = {
  worker: serveWorker,
  web: serveWeb,
  seed: seed_,
  reset,
};

const main = commands[command ?? ""];
const problem = argumentError();
if (main === undefined || problem !== undefined) {
  if (problem !== undefined) say(problem);
  process.stderr.write(
    "usage: dev.ts worker|web [--port <port>] | seed|reset [--size small|large] [--seed <n>]\n",
  );
  process.exit(2);
}
try {
  await main();
  process.exit(0);
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  say(error.message);
  process.exit(1);
}
