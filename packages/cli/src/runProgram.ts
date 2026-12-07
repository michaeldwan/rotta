// Runs a program to its end for what it prints, through the
// ChildProcessSpawner src/platform.ts provides: Node's under Node, Bun's in
// the binary. The program runs without holding up the event loop, so the
// relay keeps answering other requests while git runs for one.
import { type Cause, type Duration, Effect, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

/** How a program exited, and what it printed on stdout. */
export interface ProgramOutput {
  readonly exitCode: number;
  readonly stdout: string;
}

export interface RunProgramOptions {
  readonly cwd?: string | undefined;
  /** The program's whole environment. Default: this process's. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /**
   * How long it may run. Past it, the program and the processes it started
   * get SIGTERM, then SIGKILL a second later, and the run fails with a
   * `TimeoutError`. Default: no limit.
   */
  readonly timeout?: Duration.Input | undefined;
}

/**
 * Runs `program` with `args`, its stdin and stderr ignored, and returns its
 * exit code and stdout. Fails when it can't be started, as when it isn't
 * installed, but not when it exits non-zero.
 */
export const runProgram = (
  program: string,
  args: ReadonlyArray<string>,
  options: RunProgramOptions = {},
): Effect.Effect<
  ProgramOutput,
  PlatformError | Cause.TimeoutError,
  ChildProcessSpawner.ChildProcessSpawner
> => {
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make(program, args, {
        cwd: options.cwd,
        env: options.env,
        stdin: "ignore",
        stderr: "ignore",
        forceKillAfter: "1 second",
      });
      const [stdout, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { exitCode, stdout };
    }),
  );
  return options.timeout === undefined ? run : Effect.timeout(run, options.timeout);
};
