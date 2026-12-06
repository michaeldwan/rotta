// The interface between `rotta setup` and one harness. An adapter knows how
// to find its harness on this machine, register the relay (`rotta mcp
// --harness <name>`) with it, install its skills or commands, and take its
// registration out again. Setup does the rest: the URL, the sign-in, the
// recorded Node and CLI paths, choosing harnesses and reporting.
//
// Adding a harness is one module that exports a `HarnessAdapter`, listed in
// `index.ts`, plus an entry in identify.ts's `harnesses` table for the
// harness's session and model variables and its process detection, which the
// relay reads.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { isObject } from "@rotta/core";
import type { RelayPaths } from "../config.ts";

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
  /** The Node executable, absolute. */
  readonly command: string;
  /** The CLI's entry script, then `mcp --harness <name>`. */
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
  readonly error?: Error;
}

export interface RunOptions {
  readonly cwd?: string;
  /** Text for its stdin. Default: none (stdin is closed). */
  readonly input?: string;
}

/** Runs a program to completion with the setup's environment. Tests pass a fake. */
export type RunCommand = (
  program: string,
  args: ReadonlyArray<string>,
  options?: RunOptions,
) => CommandResult;

/** What setup gives an adapter for every call. */
export interface AdapterContext {
  /** The environment to read and to run programs with: HOME, PATH, CODEX_HOME and the like. */
  readonly env: NodeJS.ProcessEnv;
  readonly source: IntegrationSource;
  /** The recorded Node and CLI paths. */
  readonly paths: RelayPaths;
  /** The relay command for a harness, registered with `--harness <harness>`. */
  readonly relay: (harness: string) => RelayCommand;
  /** The executable `program` on the environment's PATH, absolute, or undefined. */
  readonly which: (program: string) => string | undefined;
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
  /** A configuration entry for the user to apply, for a `manual` step. */
  readonly entry?: unknown;
}

export interface HarnessAdapter {
  /** The name `rotta setup` takes and the relay is registered with (`--harness <name>`). */
  readonly name: string;
  /** The harness's name for people, such as "Claude Code". */
  readonly title: string;
  /**
   * Set up only when named: never chosen because it's detected, as the
   * generic adapter, which has no harness to detect.
   */
  readonly onlyWhenNamed?: boolean;
  /** Whether the harness is installed. Reads only; changes nothing. */
  readonly detect: (context: AdapterContext) => Detection;
  /** Registers the relay with the harness, replacing an older registration. */
  readonly register: (context: AdapterContext) => Promise<StepResult>;
  /** Installs or updates the harness's skills or commands, from `context.source`. */
  readonly installSkills: (context: AdapterContext) => Promise<StepResult>;
  /** Takes out what `register` and `installSkills` added, so the harness no longer starts the relay. */
  readonly remove: (context: AdapterContext) => Promise<StepResult>;
}

// ---------------------------------------------------------------------------
// Helpers for adapters

/** The relay command for `harness`: `<node> <cli> mcp --harness <harness>`. */
export const relayCommand = (
  paths: RelayPaths,
  harness: string,
  env: NodeJS.ProcessEnv,
): RelayCommand => {
  const xdg = env["XDG_CONFIG_HOME"];
  return {
    command: paths.node,
    args: [paths.cli, "mcp", "--harness", harness],
    env: xdg && isAbsolute(xdg) ? { XDG_CONFIG_HOME: xdg } : {},
  };
};

/** The executable `program` on `env`'s PATH, or undefined. */
export const findOnPath = (program: string, env: NodeJS.ProcessEnv): string | undefined => {
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, program);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
};

/** A `RunCommand` that runs programs with `env`, capturing their output. */
export const runWith =
  (env: NodeJS.ProcessEnv): RunCommand =>
  (program, args, options = {}) => {
    const result = spawnSync(program, args, {
      env,
      cwd: options.cwd,
      input: options.input,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      ...(result.error ? { error: result.error } : {}),
    };
  };

/** How a run that didn't exit 0 reads in a step's detail: the command and its output. */
export const describeFailure = (
  program: string,
  args: ReadonlyArray<string>,
  result: CommandResult,
): string => {
  const command = [program, ...args].join(" ");
  if (result.error) return `${command} couldn't run: ${result.error.message}`;
  const output = `${result.stderr}\n${result.stdout}`.trim();
  const ended = result.status === null ? "was killed" : `exited ${result.status}`;
  return `${command} ${ended}${output ? `: ${output}` : ""}`;
};

/** A `detect` that finds the harness's `program` on PATH. */
export const detectProgram =
  (program: string): HarnessAdapter["detect"] =>
  (context) => {
    const found = context.which(program);
    return found === undefined
      ? { installed: false, reason: `no ${program} on PATH` }
      : { installed: true, detail: found };
  };

/** Runs `program` from PATH with `args`, throwing with its output unless it exits 0. */
export const runOrThrow = (
  context: AdapterContext,
  program: string,
  args: ReadonlyArray<string>,
  options?: RunOptions,
): CommandResult => {
  const found = context.which(program);
  if (found === undefined) throw new Error(`no ${program} on PATH`);
  const result = context.run(found, args, options);
  if (result.status !== 0) throw new Error(describeFailure(program, args, result));
  return result;
};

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
): ReadonlyArray<T> => {
  const { stdout } = runOrThrow(context, program, args);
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
    throw new Error(
      `${program} ${args.join(" ")} printed a listing rotta can't read: ${stdout.trim()}`,
    );
  }
  return items as ReadonlyArray<T>;
};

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
  readonly command?: string | undefined;
  readonly args?: ReadonlyArray<string> | null | undefined;
  readonly env?: Readonly<Record<string, string>> | null | undefined;
  readonly url?: string | undefined;
}

const matchesRelay = (entry: RegisteredServer, relay: RelayCommand): boolean =>
  entry.stdio &&
  entry.url === undefined &&
  entry.command === relay.command &&
  JSON.stringify(entry.args ?? []) === JSON.stringify(relay.args) &&
  sameEnv(entry.env, relay.env);

const describeRegistered = (entry: RegisteredServer): string => {
  if (entry.url !== undefined) return `the server at ${entry.url}`;
  if (entry.command !== undefined) {
    return `\`${[entry.command, ...(entry.args ?? [])].join(" ")}\``;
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
  readonly apply: () => void;
  readonly reload: string;
}): StepResult => {
  const { title, existing, relay, apply, reload } = options;
  const command = [relay.command, ...relay.args].join(" ");
  if (existing !== undefined && existing.enabled && matchesRelay(existing, relay)) {
    return { status: "unchanged", detail: `${title}'s rotta server runs \`${command}\`` };
  }
  apply();
  const was =
    existing === undefined
      ? `registered ${title}'s rotta server:`
      : matchesRelay(existing, relay)
        ? `enabled ${title}'s rotta server:`
        : `replaced ${title}'s rotta server, ${describeRegistered(existing)}, with`;
  return { status: "changed", detail: `${was} \`${command}\`; ${reload}` };
};

/**
 * A digest of every file under `root`: its path, mode and content, or "" when
 * there's no file. Comparing it before and after a harness installs a plugin
 * tells whether the install changed the installed copy.
 */
export const directoryDigest = (root: string): string => {
  const hash = createHash("sha256");
  let files = 0;
  const walk = (dir: string, relative: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const at = `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        hash.update(`d ${at}\n`);
        walk(path, at);
      } else if (entry.isFile()) {
        files++;
        hash.update(`f ${at} ${statSync(path).mode.toString(8)}\n`);
        hash.update(readFileSync(path));
        hash.update("\n");
      }
    }
  };
  walk(root, "");
  return files === 0 ? "" : hash.digest("hex");
};

/** The `name` in the package.json at `dir`, or undefined. */
export const packageName = (dir: string | undefined): unknown => {
  if (dir === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
};

/** The marketplace the Claude Code and Codex plugins are published in, and the plugin's id in it. */
export const marketplace = "rotta";
export const plugin = "rotta@rotta";

/** The source `plugin marketplace add` takes for `source`. */
export const marketplaceSource = (source: IntegrationSource): string =>
  source.kind === "checkout" ? source.root : publishedRepository;
