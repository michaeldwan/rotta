// The child processes and temporary files a test makes, and the clean-up that
// ends them when the test does: `setup.ts` calls `beginTest` before each test
// and `endTest` after it, including after a test that timed out.
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** Each live child, with a promise that settles when it has closed. */
const children = new Map<ChildProcess, Promise<void>>();
const cleanups: Array<() => Promise<void>> = [];
let inTest = false;

export const beginTest = () => {
  inTest = true;
};

/** Kills every child still running, then runs the clean-ups, newest first. */
export const endTest = async () => {
  inTest = false;
  await Promise.all(
    [...children].map(([child, closed]) => {
      child.kill("SIGKILL");
      return closed;
    }),
  );
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
};

/** Runs `cleanup` when the current test ends. */
export const onCleanup = (cleanup: () => Promise<void>) => {
  cleanups.push(cleanup);
};

/**
 * Tracks `child` until it closes, so `endTest` kills it if it's still running.
 * A test that times out keeps running after its clean-up has run, and a child
 * it starts then belongs to no test: it is killed at once. So is one started
 * outside a test, such as in a `beforeAll`, since `endTest` would kill it when
 * the first test ended anyway.
 */
export const track = <C extends ChildProcess>(child: C): C => {
  children.set(
    child,
    new Promise<void>((resolve) =>
      child.once("close", () => {
        children.delete(child);
        resolve();
      }),
    ),
  );
  if (!inTest) child.kill("SIGKILL");
  return child;
};

/** A fresh directory, removed when the test ends. Its real path: a process's cwd has symlinks (macOS's /var) resolved. */
export const tempDir = async (prefix: string) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  onCleanup(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

export interface Spawned {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  /** The exit code, once the child has closed; null when a signal ended it. */
  readonly exited: Promise<number | null>;
  readonly stdout: () => string;
  readonly stderr: () => string;
}

/**
 * Runs `node` with `args`, without the test runner's `THINGS_*` variables,
 * tracked so it ends with the test.
 */
export const spawnNode = (
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
): Spawned => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("THINGS_")),
  );
  const child = track(
    spawn(process.execPath, args, {
      cwd: options.cwd,
      env: { ...env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
};

/** The CLI from source, started with `args`. */
export const spawnCli = (
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string; readonly env?: Record<string, string> },
) => spawnNode([main, ...args], options);

/** The CLI from source, run with `args` until it exits. */
export const runCli = async (
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string; readonly env?: Record<string, string> },
) => {
  const run = spawnCli(args, options);
  const code = await run.exited;
  return { code, stdout: run.stdout(), stderr: run.stderr() };
};

/** Waits until the `serve` that `server` runs has written `dir`'s lock, naming itself. */
export const waitForServer = async (server: Spawned, dir: string) => {
  const lock = join(dir, "server.lock");
  for (let i = 0; i < 400; i++) {
    if (server.child.exitCode !== null || server.child.signalCode !== null) break;
    if (existsSync(lock)) {
      const info = JSON.parse(await readFile(lock, "utf8")) as { pid: number; port: number };
      if (info.pid === server.child.pid) return;
    }
    await delay(25);
  }
  throw new Error(`the server didn't start:\n${server.stderr()}`);
};

/** A listener on 127.0.0.1, holding `port` (any free one by default). */
export const listen = async (port = 0) => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

/** A port nothing listens on just now. */
export const freePort = async () => {
  const held = await listen();
  await held.close();
  return held.port;
};

/**
 * A directory holding a `launchctl` that records each call's arguments, one
 * line each, instead of running the real one. Put `bin` first on a child's
 * PATH. It reports every service as not loaded, and succeeds otherwise.
 */
export const fakeLaunchctl = async () => {
  const bin = await tempDir("things-launchctl-");
  const log = join(bin, "calls");
  await writeFile(
    join(bin, "launchctl"),
    `#!/bin/sh\necho "$*" >> '${log}'\n[ "$1" = print ] && exit 113\nexit 0\n`,
    { mode: 0o755 },
  );
  return {
    bin,
    path: `${bin}:${process.env["PATH"] ?? ""}`,
    calls: async () =>
      existsSync(log) ? (await readFile(log, "utf8")).split("\n").filter((line) => line) : [],
  };
};
