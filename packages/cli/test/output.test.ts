// Whether a command prints JSON or readable text (output.ts), decided from
// a given process table and environment rather than the test runner's own.
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type { ProcessEntry } from "../src/identify.ts";
import { printsJson } from "../src/output.ts";
import { scratchHome } from "./home.ts";
import { runCli } from "./processes.ts";
import { withServices } from "./services.ts";

/** A terminal's shell runs the CLI, as pid 40. */
const terminal: ReadonlyArray<ProcessEntry> = [
  { pid: 10, ppid: 1, args: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" },
  { pid: 20, ppid: 10, args: "-zsh" },
  { pid: 40, ppid: 20, args: "/Users/a/.local/bin/rotta setup" },
];

/** Claude Code's Bash tool runs the CLI, as pid 40, through a shell. */
const underClaudeCode: ReadonlyArray<ProcessEntry> = [
  { pid: 10, ppid: 1, args: "-zsh" },
  { pid: 20, ppid: 10, args: "claude" },
  { pid: 30, ppid: 20, args: "/bin/zsh -c rotta setup" },
  { pid: 40, ppid: 30, args: "/Users/a/.local/bin/rotta setup" },
];

const decide = (
  given: Option.Option<boolean>,
  processes: ReadonlyArray<ProcessEntry> | undefined,
  env: NodeJS.ProcessEnv = {},
) => withServices(printsJson(given, { env, pid: 40, processes: Effect.succeed(processes) }));

describe("printsJson", () => {
  it.effect("is text in a terminal, and JSON when an agent runs the command", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* decide(Option.none(), terminal));
      assert.isTrue(yield* decide(Option.none(), underClaudeCode));
      const underPi = underClaudeCode.map((row) =>
        row.pid === 20 ? { ...row, args: "/x/pi/pi" } : row,
      );
      assert.isTrue(yield* decide(Option.none(), underPi));
    }),
  );

  it.effect("follows --json and --no-json wherever the command runs", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* decide(Option.some(true), terminal));
      assert.isFalse(yield* decide(Option.some(false), underClaudeCode));
    }),
  );

  // Codex's sandbox refuses `ps`, so its variables are all there is to go on.
  it.effect("is JSON when the process table can't be read but one agent's variables are set", () =>
    Effect.gen(function* () {
      assert.isTrue(yield* decide(Option.none(), undefined, { CODEX_THREAD_ID: "thread" }));
      assert.isFalse(yield* decide(Option.none(), undefined, {}));
    }),
  );
});

describe("--json and --no-json, as a process", () => {
  it("print the same result as JSON or text", async () => {
    const { env } = await scratchHome();
    const json = await runCli(["--json", "logout", "https://rotta.example.com"], { env });
    assert.strictEqual(json.code, 0, json.stderr);
    assert.deepStrictEqual(JSON.parse(json.stdout), {
      server: "https://rotta.example.com",
      removed: false,
    });
    const text = await runCli(["logout", "https://rotta.example.com", "--no-json"], { env });
    assert.strictEqual(text.code, 0, text.stderr);
    assert.strictEqual(text.stdout, "No sign-in stored for https://rotta.example.com\n");
  });
});
