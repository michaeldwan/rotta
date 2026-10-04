import { SummaryGenerationError, SummaryGenerator, summaryPrompt } from "@things/core";
import { Duration, Effect, Layer } from "effect";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

/** How long a summary command may run before it is killed and counted as failed. */
export const summaryCommandTimeout = Duration.minutes(2);

/** The most a summary command may print on stdout before it is killed and counted as failed. */
export const summaryOutputLimit = 64 * 1024;

/** How much of a command's stderr is kept, from its end, for an error message. */
const stderrKept = 4 * 1024;

/** The end of a command's stderr, for an error message. */
const tail = (text: string) => {
  const trimmed = text.trim();
  return trimmed.length > 500 ? `…${trimmed.slice(-500)}` : trimmed;
};

/**
 * Runs `command` (the program, then its arguments) with `input` on stdin, and
 * returns what it printed on stdout. Fails when it can't start, exits non-zero
 * or by a signal, prints more than `summaryOutputLimit` characters, or runs
 * past `timeout`. It runs in its own process group, and the whole group is
 * killed when the program exits and again when the run ends, so a wrapper (`sh -c`, a script)
 * doesn't leave the program it started, or anything else, running. It
 * inherits the server's environment, and its working directory unless given
 * `cwd`.
 */
export const runCommand = (
  command: readonly [string, ...Array<string>],
  input: string,
  {
    cwd,
    timeout = summaryCommandTimeout,
  }: { readonly cwd?: string; readonly timeout?: Duration.Input } = {},
): Effect.Effect<string, SummaryGenerationError> =>
  Effect.callback<string, SummaryGenerationError>((resume) => {
    const [program, ...args] = command;
    const fail = (message: string, cause?: unknown) =>
      Effect.fail(new SummaryGenerationError({ message, cause }));
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (cause) {
      // spawn throws, rather than emitting `error`, for an argument it can't
      // pass at all: an empty program, or a NUL in an argument.
      resume(fail(`run ${program}: ${(cause as Error).message}`, cause));
      return;
    }
    const killGroup = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // The group is gone, or the program never started.
        child.kill("SIGKILL");
      }
    };
    let done = false;
    const finish = (result: Effect.Effect<string, SummaryGenerationError>) => {
      if (done) return;
      done = true;
      killGroup();
      resume(result);
    };
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > summaryOutputLimit) {
        finish(fail(`${program} printed more than ${summaryOutputLimit} characters`));
      }
    });
    child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-stderrKept);
    });
    // A command that exits without reading its input closes the pipe under us.
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
    child.once("error", (cause) => finish(fail(`run ${program}: ${cause.message}`, cause)));
    // `close` waits for every process holding stdout or stderr, so a program
    // the command left running would hold the result until the timeout.
    child.once("exit", killGroup);
    child.once("close", (code, signal) =>
      finish(
        code === 0
          ? Effect.succeed(stdout)
          : fail(
              `${program} ${code === null ? `was killed by ${signal}` : `exited ${code}`}` +
                (tail(stderr) === "" ? "" : `: ${tail(stderr)}`),
            ),
      ),
    );
    return Effect.sync(() => {
      done = true;
      killGroup();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new SummaryGenerationError({
            message: `${command[0]} ran past ${Duration.format(Duration.fromInputUnsafe(timeout))}`,
          }),
        ),
    }),
  );

/**
 * The generator that runs `command` on each summary's prompt (`config.json`'s
 * `summaries.command`), named by the command as JSON. The command runs in
 * `cwd`, created if missing, rather than the server's working directory.
 * Under launchd that is `/`, and Claude Code run there treats the whole disk
 * as its project; its reads under the home directory raised macOS privacy
 * prompts, for Photos, Downloads and so on, which macOS attributes to things.
 */
export const layerSummaryCommand = (command: readonly [string, ...Array<string>], cwd: string) =>
  Layer.succeed(SummaryGenerator, {
    name: JSON.stringify(command),
    generate: (source) =>
      Effect.tryPromise({
        try: () => mkdir(cwd, { recursive: true }),
        catch: (cause) =>
          new SummaryGenerationError({ message: `create ${cwd}: ${String(cause)}`, cause }),
      }).pipe(Effect.andThen(runCommand(command, summaryPrompt(source), { cwd }))),
  });
