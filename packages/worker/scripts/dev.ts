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
// request is the user packages/worker/.dev.vars names in ROTTA_DEV_EMAIL;
// a missing .dev.vars is written with dev@example.com. cloudflare.config.ts
// binds Workers AI only for ROTTA_DEV_AI=1 in this process's environment.
// ROTTA_DEV_WORKER_DIR names another cf project directory than
// packages/worker, such as one devProject.ts made, for tests.
//
// One run at a time serves a checkout's state. Each run holds
// .wrangler/rotta-dev-server.json, naming itself and the processes it
// started. A second run refuses while the first is alive. When the first was
// killed outright, the next run stops what it left running, rather than
// reusing a Worker that runs that earlier run's code.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { generate, projects, renewClaims, sizes, type Generated, type Size } from "./devData.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const worker = resolve(
  process.env["ROTTA_DEV_WORKER_DIR"] ?? fileURLToPath(new URL("..", import.meta.url)),
);
const dashboard = join(root, "packages", "dashboard");
const cf = join(root, "node_modules", ".bin", "cf");
const wranglerDir = join(worker, ".wrangler");
const state = join(wranglerDir, "state");
// Inside the state, so clearing the state clears it too.
const marker = join(state, "rotta-dev-data.json");
const recordFile = join(wranglerDir, "rotta-dev-server.json");
const serverLog = join(wranglerDir, "rotta-dev-server.log");
const devVars = join(worker, ".dev.vars");
const defaultPort = 8787;
const vitePort = 5173;
const workerArgs = (port: number) => ["dev", "--mode", "dev", "--port", String(port)];
const defaultEmail = "dev@example.com";

const say = (line: string) => process.stderr.write(`rotta dev: ${line}\n`);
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

const canSignal = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether `pid` is alive and its command line contains each of `parts`. */
const runs = (pid: number | undefined, ...parts: string[]): pid is number => {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0 || !canSignal(pid)) return false;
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
  for (let i = 0; i < 100 && canSignal(-pid); i++) await delay(100);
  if (canSignal(-pid)) signal("SIGKILL");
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
const writeHeld = () => {
  const pending = `${recordFile}.${process.pid}`;
  writeFileSync(pending, `${JSON.stringify(held)}\n`);
  renameSync(pending, recordFile);
};

/**
 * Takes the record for this run, refusing while another run is alive, after
 * stopping whatever a run that died left running.
 */
const acquire = async () => {
  mkdirSync(wranglerDir, { recursive: true });
  // Publish before looking for peers. A second contender sees this entry
  // until the run record is ready, even while orphan cleanup is waiting.
  const prefix = "rotta-dev-starting-";
  const intent = join(wranglerDir, `${prefix}${process.pid}`);
  writeFileSync(intent, "");
  try {
    for (const entry of readdirSync(wranglerDir)) {
      if (!entry.startsWith(prefix)) continue;
      const pid = Number(entry.slice(prefix.length));
      if (pid === process.pid) continue;
      if (isLauncher(pid))
        throw new Refusal(`another run (pid ${pid}) is starting. Retry shortly.`);
      rmSync(join(wranglerDir, entry), { force: true });
    }
    const other = readRecord();
    if (other !== undefined && other.launcher !== process.pid && isLauncher(other.launcher)) {
      throw new Refusal(
        `another run (pid ${other.launcher}) is serving ${state}${other.port === undefined ? "" : ` on port ${other.port}`}. Use it, or stop it and rerun.`,
      );
    }
    if (
      other?.port !== undefined &&
      runs(other.worker, root, "cf", workerArgs(other.port).join(" "))
    ) {
      say(`stopping the Worker a killed run left on port ${other.port} (pid ${other.worker})`);
      await stopGroup(other.worker);
    }
    if (runs(other?.vite, "vite")) {
      say(`stopping the vite a killed run left (pid ${other.vite})`);
      await stopGroup(other.vite);
    }
    held = { launcher: process.pid };
    writeHeld();
  } finally {
    rmSync(intent, { force: true });
  }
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
  options: { cwd: string; env: NodeJS.ProcessEnv; output?: number },
): Child => {
  const output = options.output ?? "inherit";
  const child: ChildProcess = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ["ignore", output, output],
  });
  const exited = new Promise<string>((done) => {
    child.once("error", (error) => done(`failed to start: ${error.message}`));
    child.once("close", (code, signal) => done(signal ? `stopped by ${signal}` : `exited ${code}`));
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

/** Writes .dev.vars when it's missing; refuses one without ROTTA_DEV_EMAIL. */
const ensureDevVars = () => {
  if (!existsSync(devVars)) {
    writeFileSync(devVars, `ROTTA_DEV_EMAIL=${defaultEmail}\n`);
    say(`wrote ${devVars}: every loopback request is ${defaultEmail}`);
    return;
  }
  if (!/^\s*ROTTA_DEV_EMAIL\s*=\s*["'`]?[^\s"'`]/m.test(readFileSync(devVars, "utf8"))) {
    throw new Refusal(
      `${devVars} sets no ROTTA_DEV_EMAIL, so every request would get a 401. Add ROTTA_DEV_EMAIL=${defaultEmail}, or delete the file to have it written.`,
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

/** Starts cf dev on the preflighted port and records its output. */
const startServer = async (serverPort: number, logFile: string): Promise<Server> => {
  // Check this child's bind announcement before probing HTTP. Another
  // checkout can win the port between preflight and cf dev's bind.
  const readyLine = new RegExp(`Ready on http://(?:localhost|127\\.0\\.0\\.1):${serverPort}\\b`);
  let listening = false;
  const log = openSync(logFile, "w");
  let server: Child;
  try {
    server = startGroup(cf, workerArgs(serverPort), {
      cwd: worker,
      env: {
        ...process.env,
        // Keep this Worker out of the machine-wide dev registry other cf dev
        // sessions share.
        CLOUDFLARE_REGISTRY_PATH: join(wranglerDir, "registry"),
        WRANGLER_SEND_METRICS: "false",
      },
      output: log,
    });
  } finally {
    closeSync(log);
  }
  held = { ...held!, worker: server.pid, port: serverPort };
  writeHeld();
  const base = `http://127.0.0.1:${serverPort}`;
  let ended: string | undefined;
  void server.exited.then((how) => (ended = how));
  for (let i = 0; i < 1200 && ended === undefined; i++) {
    listening ||= readyLine.test(readFileSync(logFile, "utf8"));
    try {
      if (
        listening &&
        (await fetch(`${base}/_/health`, { signal: AbortSignal.timeout(1_000) })).ok
      ) {
        return { ...server, base };
      }
    } catch {
      /* Not listening yet. */
    }
    await delay(100);
  }
  await server.stop();
  throw new Refusal(
    `cf dev didn't come up on port ${serverPort} (${ended ?? "timed out"}); see ${logFile}`,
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

/** Generates into fresh state through a temporary Worker on a preflighted port. */
const seedFresh = async (seedPort: number) => {
  mkdirSync(state, { recursive: true });
  writeMarker({ status: "generating", size, seed });
  const server = await startServer(seedPort, join(wranglerDir, "rotta-dev-seed.log"));
  try {
    say(`generating ${size} dev data (seed ${seed}) into ${projects.join(", ")}`);
    const generated = await Promise.race([
      generate(server.base, { size, seed, log: say }),
      server.exited.then((how) => {
        throw new Refusal(`cf dev ${how} during data generation`);
      }),
    ]);
    writeMarker({ status: "generated", size, seed, claims: generated.claims });
  } finally {
    await server.stop();
  }
};

const refusePartial = () => {
  throw new Refusal("an earlier generation stopped partway; mise run data:reset starts over");
};

const seedCommand = async () => {
  await acquire();
  const kind = stateKind();
  if (kind === "generated") {
    say("dev data already generated; mise run data:reset replaces it");
    return;
  }
  if (kind === "foreign") {
    say(`${state} holds state data:seed didn't write; leaving it`);
    return;
  }
  if (kind === "partial") refusePartial();
  const seedPort = await freePort();
  await preflight(seedPort);
  await seedFresh(seedPort);
};

const resetCommand = async () => {
  await acquire();
  if (stateKind() === "foreign") {
    throw new Refusal(
      `${state} holds state data:seed didn't write. Move it aside (mv ${state} ${state}.old) and rerun.`,
    );
  }
  const seedPort = await freePort();
  await preflight(seedPort);
  rmSync(state, { recursive: true, force: true });
  say(`cleared ${state}`);
  await seedFresh(seedPort);
};

// ---- serving ----

const banner = (base: string) => {
  say(`Worker on ${base} (cf dev), state in ${state}`);
  say(`dashboard: ${base}/rotta/   MCP: ${base}/mcp`);
  // Connecting an agent changes its harness's config, so the hint keeps the
  // human's own integrations out of it: a scratch home, or a URL for one session.
  say(
    `agents: run \`rotta setup --url ${base} --from <checkout>\` in a scratch home (CONTRIBUTING.md, "Try a change with an agent"), or ROTTA_MCP_URL=${base}/mcp claude (or pi) for one session of your installed integration`,
  );
};

/** Starts the Worker on `port` and readies its data. */
const startReady = async () => {
  await preflight(port);
  const kind = stateKind();
  if (kind === "partial") refusePartial();
  if (kind === "foreign") say(`${state} holds state data:seed didn't write; serving it as it is`);
  if (kind === "fresh") {
    // Keep the usual MCP endpoint down until the fixture IDs are assigned.
    let seedPort: number;
    do {
      seedPort = await freePort();
    } while (seedPort === port);
    await preflight(seedPort);
    await seedFresh(seedPort);
    await preflight(port);
  }
  const server = await startServer(port, serverLog);
  if (kind === "generated") {
    const claims = readMarker()?.claims ?? [];
    await Promise.race([
      renewClaims(server.base, claims),
      server.exited.then((how) => {
        throw new Refusal(`cf dev ${how} while renewing dev claims`);
      }),
    ]);
  }
  banner(server.base);
  say(`Worker log: ${serverLog}`);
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
  const server = await startReady();
  say(`vite on http://127.0.0.1:${vitePort}: edit packages/dashboard/src and the page updates`);
  // Its own process group, like the Worker's, so stopping it stops vite and
  // not only pnpm. Its stdin is closed: a background group reading the
  // terminal would be stopped.
  const vite = startGroup(
    "pnpm",
    ["exec", "vite", "--open", "--strictPort", "--host", "127.0.0.1", "--port", String(vitePort)],
    { cwd: dashboard, env: { ...process.env, ROTTA_WEB_PORT: String(port) } },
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
