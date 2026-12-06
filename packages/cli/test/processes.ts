// The child processes and temporary files a test makes, and the clean-up that
// ends them when the test does: `setup.ts` calls `beginTest` before each test
// and `endTest` after it, including after a test that timed out.
import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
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

export interface SpawnOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
}

/**
 * Runs `program` with `args`, without the test runner's `ROTTA_*` variables,
 * tracked so it ends with the test.
 */
export const spawnProgram = (
  program: string,
  args: ReadonlyArray<string>,
  options: SpawnOptions = {},
): Spawned => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("ROTTA_")),
  );
  const child = track(
    spawn(program, args, {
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

/** Runs `node` with `args`, as `spawnProgram` does. */
export const spawnNode = (args: ReadonlyArray<string>, options?: SpawnOptions): Spawned =>
  spawnProgram(process.execPath, args, options);

/** Runs `program` with `args` until it exits. */
export const runProgram = async (
  program: string,
  args: ReadonlyArray<string>,
  options?: SpawnOptions,
) => {
  const run = spawnProgram(program, args, options);
  const code = await run.exited;
  return { code, stdout: run.stdout(), stderr: run.stderr() };
};

/** The CLI from source, started with `args`. */
export const spawnCli = (args: ReadonlyArray<string>, options?: SpawnOptions) =>
  spawnNode([main, ...args], options);

/** The CLI from source, run with `args` until it exits. */
export const runCli = (args: ReadonlyArray<string>, options?: SpawnOptions) =>
  runProgram(process.execPath, [main, ...args], options);
