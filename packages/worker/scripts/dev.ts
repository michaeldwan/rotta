#!/usr/bin/env node
// The local dev loop on the Worker under `cf dev`, behind the mise tasks:
//
//   node packages/worker/scripts/dev.ts worker [--port <p>] [--size small|large] [--seed <n>]   mise run worker-dev
//   node packages/worker/scripts/dev.ts web [--port <p>] [--size small|large] [--seed <n>]      mise run web-dev
//   node packages/worker/scripts/dev.ts seed [--size small|large] [--seed <n>]                  mise run data:seed
//   node packages/worker/scripts/dev.ts reset [--size small|large] [--seed <n>]                 mise run data:reset
//
// `worker` serves packages/worker under `cf dev --mode dev` on loopback,
// port 8787 by default, and `web` also runs vite on 127.0.0.1:5173 in front
// of it, with HMR on packages/dashboard/src. Both generate dev data into
// fresh state first, and Ctrl-C stops everything they started.
//
// State is cf dev's own, in packages/worker/.wrangler/state. Every loopback
// request is the user packages/worker/.dev.vars names in THINGS_DEV_EMAIL;
// a missing .dev.vars is written with dev@example.com. cloudflare.config.ts
// binds Workers AI only for THINGS_DEV_AI=1 in this process's environment.
// THINGS_DEV_WORKER_DIR names another cf project directory than
// packages/worker, such as one devProject.ts made, for tests.
//
// One run at a time serves a checkout's state. Each run holds
// .wrangler/things-dev-server.json, naming itself and the processes it
// started. A second run refuses while the first is alive. When the first was
// killed outright, the next run stops what it left running, rather than
// reusing a Worker that runs that earlier run's code.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  closeSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { generate, projects, renewClaims, sizes, type Generated, type Size } from "./devData.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const worker = resolve(
  process.env["THINGS_DEV_WORKER_DIR"] ?? fileURLToPath(new URL("..", import.meta.url)),
);
const dashboard = join(root, "packages", "dashboard");
const cf = join(root, "node_modules", ".bin", "cf");
const wranglerDir = join(worker, ".wrangler");
const state = join(wranglerDir, "state");
// Inside the state, so clearing the state clears it too.
const marker = join(state, "things-dev-data.json");
const recordFile = join(wranglerDir, "things-dev-server.json");
const devVars = join(worker, ".dev.vars");
const defaultPort = 8787;
const vitePort = 5173;
const defaultEmail = "dev@example.com";

const say = (line: string) => process.stderr.write(`things dev: ${line}\n`);
class Refusal extends Error {}

// ---- arguments ----

const [command = "", ...rest] = process.argv.slice(2);
const flags = new Map<string, string>();
const flagError = (() => {
  const allowed =
    command === "worker" || command === "web"
      ? ["--port", "--size", "--seed"]
      : ["--size", "--seed"];
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i]!, rest[i + 1]];
    if (!allowed.includes(flag)) return `${command} takes ${allowed.join(", ")}, not ${flag}`;
    if (value === undefined || value === "") return `${flag} takes a value`;
    flags.set(flag, value);
  }
  return undefined;
})();
const port = Number(flags.get("--port") ?? defaultPort);
const size = (flags.get("--size") ?? "small") as Size;
const seed = Number(flags.get("--seed") ?? 1);
/** Why the arguments are unusable, or undefined. */
const argumentError = () => {
  if (flagError !== undefined) return flagError;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "--port takes a port";
  if (!sizes.includes(size)) return `--size takes ${sizes.join(" or ")}`;
  if (!Number.isInteger(seed)) return "--seed takes an integer";
  return undefined;
};

// ---- processes ----

const alive = (pid: number | undefined): pid is number => {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether `pid` is alive and its command line contains each of `parts`. */
const runs = (pid: number | undefined, ...parts: string[]): pid is number => {
  if (!alive(pid)) return false;
  try {
    const line = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return parts.every((part) => line.includes(part));
  } catch {
    return false;
  }
};

/** Stops a process group: cf dev and its workerd, or pnpm and its vite. */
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

/** Whether nothing listens on `candidate` at either loopback address. */
const portFree = async (candidate: number) => {
  for (const host of ["127.0.0.1", "::1"]) {
    const free = await new Promise<boolean>((done) => {
      const server = createServer();
      server.once("error", (error: NodeJS.ErrnoException) =>
        // A machine without IPv6 has no ::1 to hold the port on.
        done(error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT"),
      );
      server.listen(candidate, host, () => server.close(() => done(true)));
    });
    if (!free) return false;
  }
  return true;
};

const freePort = () =>
  new Promise<number>((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address !== null ? done(address.port) : fail(),
      );
    });
  });

// ---- the run's record ----

interface RunRecord {
  launcher: number;
  worker?: number;
  vite?: number;
  port?: number;
}

const readRecord = (): RunRecord | undefined => {
  try {
    const record = JSON.parse(readFileSync(recordFile, "utf8")) as Partial<RunRecord>;
    return typeof record.launcher === "number" ? (record as RunRecord) : undefined;
  } catch {
    return undefined;
  }
};

const isLauncher = (pid: number | undefined) => runs(pid, "scripts/dev.ts");

let held: RunRecord | undefined;
const writeHeld = () => writeFileSync(recordFile, `${JSON.stringify(held)}\n`);

/**
 * Takes the record for this run, refusing while another run is alive, after
 * stopping whatever a run that died left running.
 */
const acquire = async () => {
  mkdirSync(wranglerDir, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      closeSync(openSync(recordFile, "wx"));
      held = { launcher: process.pid };
      writeHeld();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const other = readRecord();
    if (other !== undefined && other.launcher !== process.pid && isLauncher(other.launcher)) {
      throw new Refusal(
        `another run (pid ${other.launcher}) is serving ${state}${other.port === undefined ? "" : ` on port ${other.port}`}. Use it, or stop it and rerun.`,
      );
    }
    if (runs(other?.worker, "cf dev --mode dev")) {
      say(`stopping the Worker a killed run left on port ${other.port} (pid ${other.worker})`);
      await stopGroup(other.worker);
    }
    if (runs(other?.vite, "vite")) {
      say(`stopping the vite a killed run left (pid ${other.vite})`);
      await stopGroup(other.vite);
    }
    rmSync(recordFile, { force: true });
  }
  throw new Refusal(`couldn't take ${recordFile}; another run is starting`);
};

const release = () => {
  if (held !== undefined && readRecord()?.launcher === process.pid) {
    rmSync(recordFile, { force: true });
  }
  held = undefined;
};

// What a signal stops before this process exits: each process this run
// started. `on`, not `once`: a Ctrl-C under mise arrives twice, from the
// terminal and forwarded by mise, and the second mustn't end this process
// before the first has stopped the Worker, which runs in its own process
// group and so gets neither.
const cleanups = new Set<() => Promise<void>>();
let stopping = false;
const stopAll = () => Promise.all([...cleanups].map((cleanup) => cleanup()));
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(name, () => {
    stopping = true;
    void stopAll().then(() => {
      release();
      process.exit(0);
    });
  });
}

interface Child {
  readonly pid: number;
  /** Settles with a description of how the process ended. */
  readonly exited: Promise<string>;
  stop(): Promise<void>;
}

/** Spawns `file` in its own process group, so stopping it stops its children too. */
const startGroup = (
  file: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; output: "inherit" | number },
): Child => {
  const child: ChildProcess = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["ignore", options.output, options.output],
  });
  const exited = new Promise<string>((done) => {
    child.once("error", (error) => done(`failed to start: ${error.message}`));
    child.once("exit", (code, signal) => done(signal ? `stopped by ${signal}` : `exited ${code}`));
  });
  if (child.pid === undefined) throw new Error(`${file} didn't start`);
  const pid = child.pid;
  let stopped: Promise<void> | undefined;
  const stop = () =>
    (stopped ??= (async () => {
      await stopGroup(pid);
      await exited;
      cleanups.delete(stop);
    })());
  cleanups.add(stop);
  return { pid, exited, stop };
};

// ---- the Worker ----

/** Writes .dev.vars when it's missing; refuses one without THINGS_DEV_EMAIL. */
const ensureDevVars = () => {
  if (!existsSync(devVars)) {
    writeFileSync(devVars, `THINGS_DEV_EMAIL=${defaultEmail}\n`);
    say(`wrote ${devVars}: every loopback request is ${defaultEmail}`);
    return;
  }
  if (!/^\s*THINGS_DEV_EMAIL\s*=\s*["'`]?[^\s"'`]/m.test(readFileSync(devVars, "utf8"))) {
    throw new Refusal(
      `${devVars} sets no THINGS_DEV_EMAIL, so every request would get a 401. Add THINGS_DEV_EMAIL=${defaultEmail}, or delete the file to have it written.`,
    );
  }
};

interface Server extends Child {
  readonly base: string;
}

/** Refuses what would stop cf dev serving on `serverPort`, before anything is written. */
const preflight = async (serverPort: number) => {
  ensureDevVars();
  if (!(await portFree(serverPort))) {
    throw new Refusal(
      `port ${serverPort} is held by another process. Stop it, or pass --port with a free port.`,
    );
  }
};

/** Starts cf dev on `serverPort`, after preflight. `logFile` takes its output; without one it shares this terminal. */
const startServer = async (serverPort: number, logFile?: string): Promise<Server> => {
  const server = startGroup(cf, ["dev", "--mode", "dev", "--port", String(serverPort)], {
    cwd: worker,
    env: {
      ...process.env,
      // Keep this Worker out of the machine-wide dev registry other cf dev
      // sessions share.
      CLOUDFLARE_REGISTRY_PATH: join(wranglerDir, "registry"),
      WRANGLER_SEND_METRICS: "false",
    },
    output: logFile === undefined ? "inherit" : openSync(logFile, "w"),
  });
  held = { ...held!, worker: server.pid, port: serverPort };
  writeHeld();
  const base = `http://127.0.0.1:${serverPort}`;
  let ended: string | undefined;
  void server.exited.then((how) => (ended = how));
  for (let i = 0; i < 1200 && ended === undefined; i++) {
    try {
      if ((await fetch(`${base}/_/health`)).ok) return { ...server, base };
    } catch {
      /* Not listening yet. */
    }
    await delay(100);
  }
  await server.stop();
  const where = logFile === undefined ? "see its output above" : `see ${logFile}`;
  throw new Refusal(
    `cf dev didn't come up on port ${serverPort} (${ended ?? "timed out"}); ${where}`,
  );
};

// ---- dev data ----

interface Marker {
  status: "generating" | "generated";
  size: Size;
  seed: number;
  claims?: Generated["claims"];
}

const readMarker = (): Marker | undefined => {
  try {
    return JSON.parse(readFileSync(marker, "utf8")) as Marker;
  } catch {
    return undefined;
  }
};

const writeMarker = (value: Marker) => writeFileSync(marker, `${JSON.stringify(value)}\n`);

/**
 * What the state holds: nothing yet, data this script generated, a
 * generation that stopped partway, or state it didn't make, which it never
 * writes into or deletes. Read before cf dev starts, since starting creates
 * the state directory.
 */
const stateKind = (): "fresh" | "generated" | "partial" | "foreign" => {
  const found = readMarker();
  if (found?.status === "generated") return "generated";
  if (found?.status === "generating") return "partial";
  return existsSync(state) && readdirSync(state).length > 0 ? "foreign" : "fresh";
};

/**
 * Gets the state ready to serve before cf dev starts on it, and returns what
 * to do once it's up: generate into fresh state, or renew generated data's
 * claims. The "generating" marker goes down first, so a run that stops
 * partway leaves state the next run recognizes as its own.
 */
const prepare = (): ((base: string) => Promise<void>) => {
  const kind = stateKind();
  if (kind === "partial") {
    throw new Refusal("an earlier generation stopped partway; mise run data:reset starts over");
  }
  if (kind === "foreign") {
    say(`${state} holds state data:seed didn't write; serving it as it is`);
    return async () => {};
  }
  if (kind === "generated") {
    return async (base) => {
      const claims = readMarker()?.claims ?? [];
      if (claims.length > 0) await renewClaims(base, claims);
    };
  }
  mkdirSync(state, { recursive: true });
  writeMarker({ status: "generating", size, seed });
  return async (base) => {
    say(`generating ${size} dev data (seed ${seed}) into ${projects.join(", ")}`);
    const generated = await generate(base, { size, seed, log: say });
    writeMarker({ status: "generated", size, seed, claims: generated.claims });
  };
};

/** Generates dev data into a temporary Worker on a free port, unless there is some. */
const seedHeld = async () => {
  const kind = stateKind();
  if (kind === "generated")
    return say("dev data already generated; mise run data:reset replaces it");
  if (kind === "foreign") return say(`${state} holds state data:seed didn't write; leaving it`);
  const seedPort = await freePort();
  await preflight(seedPort);
  const after = prepare();
  const server = await startServer(seedPort, join(wranglerDir, "things-dev-seed.log"));
  try {
    await after(server.base);
  } finally {
    await server.stop();
  }
};

const seedCommand = async () => {
  await acquire();
  await seedHeld();
};

const resetCommand = async () => {
  await acquire();
  if (stateKind() === "foreign") {
    throw new Refusal(
      `${state} holds state data:seed didn't write. Move it aside (mv ${state} ${state}.old) and rerun.`,
    );
  }
  rmSync(state, { recursive: true, force: true });
  say(`cleared ${state}`);
  await seedHeld();
};

// ---- serving ----

const banner = (base: string) => {
  say(`Worker on ${base} (cf dev), state in ${state}`);
  say(`dashboard: ${base}/things/   MCP: ${base}/mcp`);
  say(`Claude Code: THINGS_MCP_URL=${base}/mcp claude --plugin-dir harness/claude-code`);
};

/** Starts the Worker on `port` and readies its data. */
const startReady = async (logFile?: string) => {
  await preflight(port);
  const after = prepare();
  const server = await startServer(port, logFile);
  const work = after(server.base).then(() => undefined);
  const ended = await Promise.race([work, server.exited]);
  if (ended !== undefined) {
    work.catch(() => {});
    throw new Refusal(`cf dev ${ended} while its dev data was readied`);
  }
  banner(server.base);
  return server;
};

/** Waits for the first of `children` to end, then stops the rest; fails unless a signal stopped them. */
const serveUntilEnd = async (children: Array<[string, Child]>) => {
  const [name, how] = await Promise.race(
    children.map(([name, child]) => child.exited.then((how) => [name, how] as const)),
  );
  if (stopping) return new Promise<never>(() => {});
  await stopAll();
  throw new Refusal(`${name} ${how}`);
};

const serveWorker = async () => {
  await acquire();
  const server = await startReady();
  await serveUntilEnd([["cf dev", server]]);
};

const serveWeb = async () => {
  // After acquire, which refuses while another run serves and stops a vite
  // a killed run left, so what still holds the port is someone else's.
  await acquire();
  if (!(await portFree(vitePort))) {
    throw new Refusal(`port ${vitePort} is held by another process. Stop it and rerun.`);
  }
  const log = join(wranglerDir, "things-dev-server.log");
  const server = await startReady(log);
  say(`Worker log: ${log}`);
  say(`vite on http://127.0.0.1:${vitePort}: edit packages/dashboard/src and the page updates`);
  // Its own process group, like the Worker's, so stopping it stops vite and
  // not only pnpm. Its stdin is closed: a background group reading the
  // terminal would be stopped.
  const vite = startGroup(
    "pnpm",
    ["exec", "vite", "--open", "--strictPort", "--host", "127.0.0.1", "--port", String(vitePort)],
    { cwd: dashboard, env: { ...process.env, THINGS_WEB_PORT: String(port) }, output: "inherit" },
  );
  held = { ...held!, vite: vite.pid };
  writeHeld();
  await serveUntilEnd([
    ["cf dev", server],
    ["vite", vite],
  ]);
};

const commands: Record<string, () => Promise<void>> = {
  worker: serveWorker,
  web: serveWeb,
  seed: seedCommand,
  reset: resetCommand,
};

const main = commands[command];
const problem = argumentError();
if (main === undefined || problem !== undefined) {
  if (problem !== undefined) say(problem);
  process.stderr.write(
    "usage: dev.ts worker|web [--port <port>] [--size small|large] [--seed <n>] | seed|reset [--size small|large] [--seed <n>]\n",
  );
  process.exit(2);
}
try {
  await main();
  release();
  process.exit(0);
} catch (error) {
  await stopAll();
  release();
  if (!(error instanceof Refusal)) throw error;
  say(error.message);
  process.exit(1);
}
