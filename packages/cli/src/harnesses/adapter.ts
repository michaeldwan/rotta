// The interface between `rotta setup` and one harness. An adapter knows how
// to find its harness on this machine, register the relay (`rotta mcp
// --harness <name>`) with it, install its skills or commands, and take its
// registration out again. Setup does the rest: the URL, the sign-in, the
// recorded relay command, choosing harnesses and reporting.
//
// Adding a harness is one module that exports a `HarnessAdapter`, listed in
// `index.ts`, plus an entry in identify.ts's `harnesses` table for the
// harness's session and model variables and its process detection, which the
// relay reads.
import { isObject } from "@rotta/core";
import { Data, Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";
import type { ChildProcessSpawner } from "effect/process";
import { createHash } from "node:crypto";
import type { RelayRecord } from "../config.ts";
import { runProgram } from "../runProgram.ts";

/** The GitHub repository whose root marketplace files publish the Claude Code and Codex plugins. */
export const publishedRepository = "michaeldwan/rotta";

/** Whether a git remote URL is the published repository, over https or ssh. */
export const isPublishedRepositoryUrl = (url: string): boolean =>
  new RegExp(
    `github\\.com[:/]${publishedRepository.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(\\.git)?/?$`,
  ).test(url);

/**
 * Where an adapter installs its harness's integration from:
 *
 * - `published`: the released integrations, from the GitHub marketplace
 *   (Claude Code, Codex) or npm (pi), and the skills built into the CLI;
 * - `checkout`: a rotta checkout's `harness/` directory, as `mise run
 *   dogfood` does, or to try a branch's integrations in a scratch home.
 */
export type IntegrationSource =
  | { readonly kind: "published" }
  | {
      readonly kind: "checkout";
      /** The checkout's root, absolute, symlinks resolved. */
      readonly root: string;
    };

/** The command a harness runs to start the relay for a session, in the session's directory. */
export interface RelayCommand {
  /** The recorded command, absolute. */
  readonly command: string;
  /** The recorded arguments, then `mcp --harness <name>`. */
  readonly args: ReadonlyArray<string>;
  /**
   * Variables to register with the command, since a harness may not pass
   * the user's environment on: Codex passes only HOME, PATH, PWD, SHELL and
   * USER. Holds XDG_CONFIG_HOME when it's set, so the relay finds the config
   * file and sign-ins setup wrote.
   */
  readonly env: Readonly<Record<string, string>>;
}

/** How a program run by an adapter ended. */
export interface CommandResult {
  /** The exit code; null when a signal ended it or it couldn't start. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Why it couldn't start, such as ENOENT. */
  readonly error?: string;
}

export interface RunOptions {
  readonly cwd?: string;
}

/** What adapters do their file, path and process work with. */
export type AdapterServices =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

/** Runs a program to completion with the setup's environment. Tests pass a fake. */
export type RunCommand = (
  program: string,
  args: ReadonlyArray<string>,
  options?: RunOptions,
) => Effect.Effect<CommandResult, never, AdapterServices>;

/** What setup gives an adapter for every call. */
export interface AdapterContext {
  /** The environment to read and to run programs with: HOME, PATH, CODEX_HOME and the like. */
  readonly env: NodeJS.ProcessEnv;
  readonly source: IntegrationSource;
  /** The relay command for a harness, registered with `--harness <harness>`. */
  readonly relay: (harness: string) => RelayCommand;
  /** The executable `program` on the environment's PATH, absolute, or undefined. */
  readonly which: (program: string) => Effect.Effect<string | undefined, never, AdapterServices>;
  readonly run: RunCommand;
  /**
   * Where to install skills, when the user said (`--skills-dir`). The
   * generic adapter installs only there; others may ignore it.
   */
  readonly skillsDir?: string | undefined;
}

/** Whether a harness is installed on this machine. */
export type Detection =
  | {
      readonly installed: true;
      /** What found it, such as the program's path. */
      readonly detail: string;
    }
  | {
      readonly installed: false;
      readonly reason: string;
    };

/**
 * What a step did:
 *
 * - `changed`: it changed the harness's configuration or files;
 * - `unchanged`: everything was already so, as on a second run;
 * - `manual`: it can't be done here, and `detail` (and `entry`) say what the
 *   user does instead;
 * - `skipped`: there was nothing to do, and `detail` says why;
 * - `failed`: `detail` says what went wrong, and how to fix it where known.
 */
export type StepStatus = "changed" | "unchanged" | "manual" | "skipped" | "failed";

export interface StepResult {
  readonly status: StepStatus;
  readonly detail: string;
  /**
   * What the step did in a few words, such as "installed rotta@rotta", for
   * setup's readable report. Without it, the report names the step's
   * change in general terms, or leaves out a step that changed nothing.
   */
  readonly summary?: string;
  /** How to fix a `failed` step, when it's known apart from `detail`. */
  readonly fix?: string;
  /** A configuration entry for the user to apply, for a `manual` step. */
  readonly entry?: unknown;
}

/** A harness program that couldn't run or failed, or printed what an adapter can't read. */
export class HarnessError extends Data.TaggedError("HarnessError")<{ readonly message: string }> {}

/** Why an adapter's step failed: a harness program, or a file it read or wrote. */
export type StepError = HarnessError | PlatformError;

/** An adapter's step, run by setup with the platform's services. */
export type Step = (
  context: AdapterContext,
) => Effect.Effect<StepResult, StepError, AdapterServices>;

/** The version of a harness's rotta integration that's installed, as the harness reports it. */
export interface InstalledVersion {
  /** The integration, as people know it: `rotta@rotta`, `@michaeldwan/pi-rotta`. */
  readonly integration: string;
  /** The version its manifest gives. */
  readonly version: string;
  /** Installed but turned off in the harness, which then doesn't load it. */
  readonly disabled?: boolean;
  /** How to bring it up to a newer `expected` version, for a report's fix. */
  readonly updateFix: (expected: string) => string;
}

export interface HarnessAdapter {
  /** The name `rotta setup` takes and the relay is registered with (`--harness <name>`). */
  readonly name: string;
  /** The harness's name for people, such as "Claude Code". */
  readonly title: string;
  /**
   * What a person does after setup, for its readable report: how to start a
   * session that loads a changed integration, such as "restart Claude
   * Code", and the planning command, such as "/rotta:plan".
   */
  readonly next?: { readonly restart: string; readonly plan: string };
  /**
   * Set up only when named: never chosen because it's detected, as the
   * generic adapter, which has no harness to detect.
   */
  readonly onlyWhenNamed?: boolean;
  /** Whether the harness is installed. Reads only; changes nothing. */
  readonly detect: (context: AdapterContext) => Effect.Effect<Detection, never, AdapterServices>;
  /** Registers the relay with the harness, replacing an older registration. */
  readonly register: Step;
  /** Installs or updates the harness's skills or commands, from `context.source`. */
  readonly installSkills: Step;
  /** Takes out what `register` and `installSkills` added, so the harness no longer starts the relay. */
  readonly remove: Step;
  /**
   * The installed version of the integration `register` and `installSkills`
   * install, or undefined when none is installed. Reads only; changes
   * nothing. Absent for an adapter with no integration of its own to check.
   */
  readonly installedVersion?: (
    context: AdapterContext,
  ) => Effect.Effect<InstalledVersion | undefined, StepError, AdapterServices>;
  /**
   * Whether the command the harness has registered for rotta is the relay
   * `context.relay` gives, for a harness whose own configuration holds the
   * command, as Codex's does; `register` makes it so. Reads only; changes
   * nothing. Absent for a harness whose integration reads the relay record
   * itself.
   */
  readonly registration?: (
    context: AdapterContext,
  ) => Effect.Effect<Registration, StepError, AdapterServices>;
}

/** Whether a harness's registered command is the relay, and what it is. */
export interface Registration {
  readonly matches: boolean;
  readonly detail: string;
}

// ---------------------------------------------------------------------------
// Helpers for adapters

/** The relay command for `harness`: the recorded command and arguments, then `mcp --harness <harness>`. */
export const relayCommand = (
  relay: RelayRecord,
  harness: string,
  env: NodeJS.ProcessEnv,
  path: Path.Path,
): RelayCommand => {
  const xdg = env["XDG_CONFIG_HOME"];
  return {
    command: relay.command,
    args: [...(relay.args ?? []), "mcp", "--harness", harness],
    env: xdg && path.isAbsolute(xdg) ? { XDG_CONFIG_HOME: xdg } : {},
  };
};

/**
 * The executable `program` on `env`'s PATH, or undefined: the first entry
 * with an execute permission bit set, following symlinks.
 */
export const findOnPath = (
  program: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // PATH's delimiter: `;` on Windows, whose separator is `\`, else `:`.
    for (const dir of (env["PATH"] ?? "").split(path.sep === "\\" ? ";" : ":")) {
      if (!path.isAbsolute(dir)) continue;
      const candidate = path.join(dir, program);
      const info = yield* fs.stat(candidate).pipe(Effect.orElseSucceed(() => undefined));
      if (info !== undefined && (info.mode & 0o111) !== 0) return candidate;
    }
    return undefined;
  });

/**
 * A `RunCommand` that runs programs with `env`, capturing their output,
 * through the platform's process service.
 */
export const runWith =
  (env: NodeJS.ProcessEnv): RunCommand =>
  (program, args, options = {}) =>
    runProgram(program, args, { cwd: options.cwd, env, captureStderr: true }).pipe(
      Effect.map(({ exitCode, stdout, stderr }): CommandResult => ({
        status: exitCode,
        stdout,
        stderr,
      })),
      Effect.catch((error) =>
        Effect.succeed<CommandResult>(
          // Once it has started, the exit code fails only when a signal ended it.
          error._tag === "PlatformError" && error.reason.method === "exitCode"
            ? { status: null, stdout: "", stderr: "" }
            : { status: null, stdout: "", stderr: "", error: error.message },
        ),
      ),
    );

/** How a run that didn't exit 0 reads in a step's detail: the command and its output. */
export const describeFailure = (
  program: string,
  args: ReadonlyArray<string>,
  result: CommandResult,
): string => {
  const command = [program, ...args].join(" ");
  if (result.error !== undefined) return `${command} couldn't run: ${result.error}`;
  const output = `${result.stderr}\n${result.stdout}`.trim();
  const ended = result.status === null ? "was killed" : `exited ${result.status}`;
  return `${command} ${ended}${output ? `: ${output}` : ""}`;
};

/** A `detect` that finds the harness's `program` on PATH. */
export const detectProgram =
  (program: string): HarnessAdapter["detect"] =>
  (context) =>
    Effect.map(context.which(program), (found): Detection =>
      found === undefined
        ? { installed: false, reason: `no ${program} on PATH` }
        : { installed: true, detail: found },
    );

/** Runs `program` from PATH with `args`, failing with its output unless it exits 0. */
export const runOrFail = (
  context: AdapterContext,
  program: string,
  args: ReadonlyArray<string>,
  options?: RunOptions,
): Effect.Effect<CommandResult, HarnessError, AdapterServices> =>
  Effect.gen(function* () {
    const found = yield* context.which(program);
    if (found === undefined) return yield* new HarnessError({ message: `no ${program} on PATH` });
    const result = yield* context.run(found, args, options);
    if (result.status !== 0) {
      return yield* new HarnessError({ message: describeFailure(program, args, result) });
    }
    return result;
  });

/**
 * The listing a `<program> ... --json` command prints: its output, or the
 * array at `field` in it, checked to be objects with a string `key`.
 */
export const jsonListing = <T>(
  context: AdapterContext,
  program: string,
  args: ReadonlyArray<string>,
  key: string,
  field?: string,
): Effect.Effect<ReadonlyArray<T>, HarnessError, AdapterServices> =>
  Effect.gen(function* () {
    const { stdout } = yield* runOrFail(context, program, args);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = undefined;
    }
    const items = field === undefined ? parsed : isObject(parsed) ? parsed[field] : undefined;
    if (
      !Array.isArray(items) ||
      !items.every((item) => isObject(item) && typeof item[key] === "string")
    ) {
      return yield* new HarnessError({
        message: `${program} ${args.join(" ")} printed a listing rotta can't read: ${stdout.trim()}`,
      });
    }
    return items as ReadonlyArray<T>;
  });

/** Whether two sets of environment variables are the same, in any order. */
export const sameEnv = (
  a: Readonly<Record<string, string>> | null | undefined,
  b: Readonly<Record<string, string>>,
): boolean => {
  const left = Object.entries(a ?? {}).sort(([x], [y]) => x.localeCompare(y));
  const right = Object.entries(b).sort(([x], [y]) => x.localeCompare(y));
  return JSON.stringify(left) === JSON.stringify(right);
};

/** A harness's existing `rotta` MCP server entry, normalized for comparison. */
export interface RegisteredServer {
  readonly enabled: boolean;
  readonly stdio: boolean;
  readonly malformed?: boolean | undefined;
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | null | undefined;
  readonly env?: Readonly<Record<string, string>> | null | undefined;
  readonly url?: string | undefined;
}

const matchesRelay = (entry: RegisteredServer, relay: RelayCommand): boolean =>
  entry.malformed !== true &&
  entry.stdio &&
  entry.url === undefined &&
  entry.command === relay.command &&
  JSON.stringify(entry.args ?? []) === JSON.stringify(relay.args) &&
  sameEnv(entry.env, relay.env);

const describeRegistered = (entry: RegisteredServer): string => {
  if (entry.malformed === true) return "a malformed server entry";
  if (entry.url !== undefined) return `the server at ${entry.url}`;
  if (entry.command !== undefined) {
    const args = Array.isArray(entry.args) ? entry.args : [];
    return `\`${[entry.command, ...args].join(" ")}\``;
  }
  return "another server";
};

/**
 * Registers the relay when the harness's existing `rotta` server is missing,
 * disabled, or runs something else, classifying the change consistently across
 * harnesses that write a user-level MCP server entry.
 */
export const registerRelayServer = (options: {
  readonly title: string;
  readonly existing: RegisteredServer | undefined;
  readonly relay: RelayCommand;
  readonly apply: Effect.Effect<unknown, StepError, AdapterServices>;
  readonly reload: string;
}): Effect.Effect<StepResult, StepError, AdapterServices> =>
  Effect.gen(function* () {
    const { title, existing, relay, apply, reload } = options;
    const command = [relay.command, ...relay.args].join(" ");
    if (existing !== undefined && existing.enabled && matchesRelay(existing, relay)) {
      return {
        status: "unchanged",
        detail: `${title}'s rotta server runs \`${command}\``,
      } satisfies StepResult;
    }
    yield* apply;
    const was =
      existing === undefined
        ? `registered ${title}'s rotta server:`
        : matchesRelay(existing, relay)
          ? `enabled ${title}'s rotta server:`
          : `replaced ${title}'s rotta server, ${describeRegistered(existing)}, with`;
    return {
      status: "changed",
      detail: `${was} \`${command}\`; ${reload}`,
      summary: "registered the relay",
    } satisfies StepResult;
  });

/** Reports whether a harness's user-level `rotta` server runs `relay`, for status and doctor. */
export const describeRelayRegistration = (
  title: string,
  existing: RegisteredServer | undefined,
  relay: RelayCommand,
): Registration => {
  const command = `\`${[relay.command, ...relay.args].join(" ")}\``;
  if (existing === undefined) {
    return { matches: false, detail: `${title} has no rotta server, so it can't start ${command}` };
  }
  if (existing.enabled && matchesRelay(existing, relay)) {
    return { matches: true, detail: `${title}'s rotta server runs ${command}` };
  }
  if (matchesRelay(existing, relay)) {
    return { matches: false, detail: `${title}'s rotta server, ${command}, is disabled` };
  }
  return {
    matches: false,
    detail: `${title}'s rotta server runs ${describeRegistered(existing)}, not the recorded relay, ${command}`,
  };
};

/** Validates an installed plugin listing entry into an `InstalledVersion`, or undefined when absent. */
export const installedPluginVersion = (
  installed: { readonly version?: unknown; readonly enabled?: boolean } | undefined,
  options: {
    readonly integration: string;
    readonly source: string;
    readonly updateFix: (expected: string) => string;
  },
): Effect.Effect<InstalledVersion | undefined, HarnessError> => {
  if (installed === undefined) return Effect.succeed(undefined);
  if (typeof installed.version !== "string" || installed.version === "") {
    return Effect.fail(
      new HarnessError({
        message: `${options.source} lists ${options.integration} without a version`,
      }),
    );
  }
  return Effect.succeed({
    integration: options.integration,
    version: installed.version,
    ...(installed.enabled === false ? { disabled: true } : {}),
    updateFix: options.updateFix,
  });
};

/**
 * A digest of every file under `root`: its path, mode and content, or "" when
 * there's no file. Comparing it before and after a harness installs a plugin
 * tells whether the install changed the installed copy.
 */
export const directoryDigest = (
  root: string,
): Effect.Effect<string, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hash = createHash("sha256");
    let files = 0;
    const walk = (dir: string, relative: string): Effect.Effect<void, PlatformError> =>
      Effect.gen(function* () {
        const entries = yield* fs
          .readDirectoryEntries(dir)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (entries === undefined) return;
        for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
          const at = `${relative}/${entry.name}`;
          const file = path.join(dir, entry.name);
          if (entry.type === "Directory") {
            hash.update(`d ${at}\n`);
            yield* walk(file, at);
          } else if (entry.type === "File") {
            files++;
            const { mode } = yield* fs.stat(file);
            hash.update(`f ${at} ${mode.toString(8)}\n`);
            hash.update(yield* fs.readFile(file));
            hash.update("\n");
          }
        }
      });
    yield* walk(root, "");
    return files === 0 ? "" : hash.digest("hex");
  });

/** A field of the package.json at `dir`, or undefined. */
const packageField = (
  dir: string | undefined,
  field: "name" | "version",
): Effect.Effect<unknown, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    if (dir === undefined) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const text = yield* fs
      .readFileString(path.join(dir, "package.json"))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (text === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      return isObject(parsed) ? parsed[field] : undefined;
    } catch {
      return undefined;
    }
  });

/** The `name` in the package.json at `dir`, or undefined. */
export const packageName = (
  dir: string | undefined,
): Effect.Effect<unknown, never, FileSystem.FileSystem | Path.Path> => packageField(dir, "name");

/** The `version` in the package.json at `dir`, when it's a string, or undefined. */
export const packageVersion = (
  dir: string | undefined,
): Effect.Effect<string | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.map(packageField(dir, "version"), (version) =>
    typeof version === "string" ? version : undefined,
  );

/** The marketplace the Claude Code and Codex plugins are published in, and the plugin's id in it. */
export const marketplace = "rotta";
export const plugin = "rotta@rotta";

/** The source `plugin marketplace add` takes for `source`. */
export const marketplaceSource = (source: IntegrationSource): string =>
  source.kind === "checkout" ? source.root : publishedRepository;
