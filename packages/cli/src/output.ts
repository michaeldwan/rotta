// How a command prints its result: readable text for a person, or JSON for
// an agent or a script. It's JSON with --json, or when Claude Code, Codex or
// pi runs the command, found among the parent processes as `rotta identify`
// finds them (`detectHarness`). --no-json prints text even then. Whether
// stdout is a terminal doesn't decide it, since an agent may run commands in
// a pseudo-terminal.
import { Effect, Option } from "effect";
import { Flag, GlobalFlag, TerminalCapabilities } from "effect/cli";
import type { ChildProcessSpawner } from "effect/process";
import { detectHarness, type DetectHarnessOptions } from "./identify.ts";

/** `--json`, and `--no-json`, for every command: whether to print JSON. */
export const jsonFlag = GlobalFlag.Setting("json")({
  flag: Flag.Boolean("json").pipe(
    Flag.withDescription("Print JSON, for scripts and agents"),
    Flag.optional,
  ),
});

/**
 * Whether a command prints JSON: as `--json` or `--no-json` says, else
 * whether an agent runs it.
 */
export const printsJson = (
  given: Option.Option<boolean>,
  options: DetectHarnessOptions = {},
): Effect.Effect<boolean, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Option.isSome(given)
    ? Effect.succeed(given.value)
    : Effect.map(detectHarness(options), (harness) => harness.name !== "unknown");

/** How readable text marks what worked, what failed and what's less important. */
export interface TextStyle {
  readonly good: (text: string) => string;
  readonly bad: (text: string) => string;
  readonly dim: (text: string) => string;
  readonly bold: (text: string) => string;
}

const color =
  (code: number) =>
  (text: string): string =>
    `\u001B[${code}m${text}\u001B[0m`;

/** Text with ANSI colors, or plain. */
export const textStyle = (colors: boolean): TextStyle =>
  colors
    ? { good: color(32), bad: color(31), dim: color(2), bold: color(1) }
    : { good: (text) => text, bad: (text) => text, dim: (text) => text, bold: (text) => text };

export interface PrintOptions {
  /** Print the JSON indented over several lines, rather than as one line. */
  readonly indent?: boolean;
}

/**
 * Prints a command's result on stdout: `value` as JSON, or the text `text`
 * makes of it, colored when the terminal takes colors.
 */
export const printResult = <A>(
  value: A,
  text: (value: A, style: TextStyle) => string,
  options: PrintOptions = {},
) =>
  Effect.gen(function* () {
    const json = yield* printsJson(yield* jsonFlag);
    const output = json
      ? JSON.stringify(value, null, options.indent === true ? 2 : undefined)
      : text(value, textStyle((yield* TerminalCapabilities.TerminalCapabilities).canColor));
    yield* Effect.sync(() => process.stdout.write(`${output}\n`));
  });
