// Works out, for a directory, which rotta server and project to use, who is
// calling (the host, and the harness with its session and model), and which
// hooks apply. It reads only the config file (config.ts), git, the
// environment and the process table, and never the network, so it works
// offline and inside Codex's sandbox. `rotta identify` prints the result as
// JSON; the relay calls `identify` in-process for each request. git and `ps`
// run as child processes through the platform's ChildProcessSpawner, so a
// relay waiting on them keeps answering other requests.
import { projectNameError } from "@rotta/core/projectName";
import { Effect, FileSystem, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { hostname } from "node:os";
import {
  configFile,
  type Config,
  homeOf,
  matchingRules,
  type MatchingRule,
  readConfig,
  real,
  type ResolvedHooks,
  resolveHooks,
  ruleFor,
  shellPath,
  urlError,
  withMcpPath,
} from "./config.ts";
import { runProgram } from "./runProgram.ts";

// ---------------------------------------------------------------------------
// The result

/** A value that was found, and where it came from. */
export interface Found<S extends string> {
  readonly value: string;
  readonly source: S;
  /** The config file the value came from, for the `config` and `paths` sources. */
  readonly file?: string;
  /** The `paths` rule the value came from, as the config file writes it. */
  readonly path?: string;
  /** The `origin` remote's URL, for the `origin` source. */
  readonly remote?: string;
}

/** A value that wasn't found: what's missing, and a fix an agent can apply. */
export interface Missing {
  readonly value?: undefined;
  readonly missing: string;
  readonly fix: string;
}

export type UrlSource = "ROTTA_MCP_URL" | "config" | "paths";
export type ProjectSource = "ROTTA_PROJECT" | "paths" | "git config" | "origin";
export type HostSource = "ROTTA_HOST" | "hostname";

/** The harnesses `identify` can detect. */
export type HarnessName = "claude-code" | "codex" | "pi" | "antigravity";

/**
 * The harness running this process. `source` says how it was settled:
 * `option` was given by the caller, as `rotta mcp --harness <name>` is;
 * `processes` found it among the parent processes, the nearest harness;
 * `environment` means the process table couldn't settle it and exactly one
 * harness's variables were present.
 */
export interface KnownHarness {
  /** A detected harness, or any name the caller gave. */
  readonly name: string;
  readonly source: "option" | "processes" | "environment";
  /** The harness process, when found among the parent processes. */
  readonly pid?: number;
  readonly session?: string;
  readonly model?: string;
}

export interface UnknownHarness {
  readonly name: "unknown";
  /** Why no harness was settled on. */
  readonly reason: string;
}

export interface Identity {
  /** The directory resolved for, absolute, symlinks resolved. */
  readonly directory: string;
  /** The config file read, whether or not it exists, and why it was ignored if it was. */
  readonly config: { readonly file: string; readonly exists: boolean; readonly error?: string };
  readonly url: Found<UrlSource> | Missing;
  readonly project: Found<ProjectSource> | Missing;
  readonly host: Found<HostSource>;
  readonly harness: KnownHarness | UnknownHarness;
  /** The hooks set for this harness and directory; `hookValues` gives their prompts alone. */
  readonly hooks: ResolvedHooks;
  /** Whether both a URL and a project were found. */
  readonly ready: boolean;
}

/** One process, as the process table reports it. */
export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  /** The command line: the executable and its arguments, joined by spaces. */
  readonly args: string;
}

export interface IdentifyOptions {
  /** The directory to resolve for. Default: the current directory. */
  readonly cwd?: string | undefined;
  /** Default: `process.env`. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /**
   * The harness, when the caller knows it, as a relay registered with
   * `--harness` does. It beats detection: a harness started inside another
   * inherits the outer one's variables. Its session and model still come from
   * its variables, when it's one `identify` knows.
   */
  readonly harness?: string | undefined;
  /** The process to walk up from. Default: this process. */
  readonly pid?: number | undefined;
  /**
   * The process table, or undefined when it can't be read. Default: `ps`
   * (`readProcessTable`). Codex's sandbox refuses `ps`.
   */
  readonly processes?: Effect.Effect<ReadonlyArray<ProcessEntry> | undefined> | undefined;
}

/** What `identify` reads with: the config file, git and `ps`. */
export type IdentifyServices =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

/** How long git or `ps` may run before `identify` goes on without it. */
const programTimeout = "5 seconds";

// ---------------------------------------------------------------------------
// URL, project and host

/** What's missing when the config file is invalid: its rules and values can't be trusted, so none is used. */
const invalidConfig = (file: string, error: string): Missing => ({
  missing: `the config file ${file} is invalid (${error}), so its server URL, \`paths\` rules and hooks are ignored`,
  fix: `correct ${file}, or remove it and run \`rotta config set url <the server's MCP URL>\` again`,
});

const resolveUrl = (
  env: NodeJS.ProcessEnv,
  config: Config,
  rules: ReadonlyArray<MatchingRule>,
  file: string,
  configError: string | undefined,
): Found<UrlSource> | Missing => {
  const fix = `run \`rotta config set url <the server's MCP URL>\`, which writes it to ${file}`;
  const check = (found: Found<UrlSource>): Found<UrlSource> | Missing => {
    const problem = urlError(found.value);
    if (!problem) return { ...found, value: withMcpPath(found.value) };
    if (found.source === "ROTTA_MCP_URL") {
      return {
        missing: `ROTTA_MCP_URL: ${problem}`,
        fix: "set ROTTA_MCP_URL to an http or https URL, or unset it",
      };
    }
    if (found.source === "config") return { missing: `\`url\` in ${file}: ${problem}`, fix };
    // The rule wins over the global `url`, so the fix is the rule's.
    const rule = shellPath(found.path ?? "");
    return {
      missing: `\`paths[${JSON.stringify(found.path)}].url\` in ${file}: ${problem}`,
      fix: `run \`rotta config set url <the server's MCP URL> --path ${rule}\`, or \`rotta config unset url --path ${rule}\` to use the global URL`,
    };
  };
  const fromEnv = env["ROTTA_MCP_URL"];
  if (fromEnv) return check({ value: fromEnv, source: "ROTTA_MCP_URL" });
  if (configError !== undefined) return invalidConfig(file, configError);
  const rule = ruleFor(rules, "url");
  if (rule) return check({ value: rule.value, source: "paths", file, path: rule.path });
  if (config.url !== undefined) return check({ value: config.url, source: "config", file });
  return { missing: "no server URL: ROTTA_MCP_URL is unset and the config file has none", fix };
};

/**
 * The output of `git <args>` in `cwd`, trimmed, or empty when git fails,
 * exits non-zero or takes longer than `programTimeout`.
 */
const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): Effect.Effect<string, never, ChildProcessSpawner.ChildProcessSpawner> =>
  runProgram("git", args, { cwd, env, timeout: programTimeout }).pipe(
    Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout.trim() : "")),
    Effect.orElseSucceed(() => ""),
  );

/**
 * The repository name in a remote URL: its last path segment without `.git`,
 * as in git@github.com:me/rotta.git or https://github.com/me/rotta/. The rule
 * the harness integrations' project lookups use.
 */
export const repositoryName = (remote: string): string =>
  remote
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .pop() ?? "";

const resolveProject = (
  env: NodeJS.ProcessEnv,
  rules: ReadonlyArray<MatchingRule>,
  file: string,
  dir: string,
  configError: string | undefined,
): Effect.Effect<Found<ProjectSource> | Missing, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const forDirectory = `run \`rotta config set project <name> --path ${shellPath(dir)}\`, which adds a \`paths\` rule to ${file}`;
    // The first source that names a project decides it: an unusable name there
    // is no project, not a reason to try the next source.
    const check = (
      found: Found<ProjectSource>,
      where: string,
      fix: string,
    ): Found<ProjectSource> | Missing => {
      const problem = projectNameError(found.value);
      return problem ? { missing: `${where}: ${problem}`, fix } : found;
    };
    const fromEnv = env["ROTTA_PROJECT"];
    if (fromEnv) {
      return check(
        { value: fromEnv, source: "ROTTA_PROJECT" },
        "ROTTA_PROJECT",
        "set ROTTA_PROJECT to a usable name, or unset it",
      );
    }
    if (configError !== undefined) return invalidConfig(file, configError);
    const rule = ruleFor(rules, "project");
    if (rule) {
      return check(
        { value: rule.value, source: "paths", file, path: rule.path },
        `\`paths[${JSON.stringify(rule.path)}].project\` in ${file}`,
        `run \`rotta config set project <name> --path ${shellPath(rule.path)}\` with a usable name`,
      );
    }
    const inRepository = (yield* git(dir, ["rev-parse", "--is-inside-work-tree"], env)) === "true";
    if (!inRepository) {
      return {
        missing:
          "no project: ROTTA_PROJECT is unset, no `paths` rule in the config file names a project for this directory, and it isn't in a git repository",
        fix: forDirectory,
      };
    }
    const forRepository = `run \`git config rotta.project <name>\` in this repository (its worktrees share it), or ${forDirectory}`;
    // `git config` reads the repository's config, which its worktrees share, and
    // the user's global config.
    const configured = yield* git(dir, ["config", "--get", "rotta.project"], env);
    if (configured) {
      return check(
        { value: configured, source: "git config" },
        "git config rotta.project",
        "run `git config rotta.project <name>` with a usable name",
      );
    }
    const remote = yield* git(dir, ["remote", "get-url", "origin"], env);
    if (remote) {
      const name = repositoryName(remote);
      return check(
        { value: name, source: "origin", remote },
        `the repository name in the \`origin\` remote's URL, ${JSON.stringify(name)}`,
        forRepository,
      );
    }
    return {
      missing:
        "no project: ROTTA_PROJECT is unset, no `paths` rule in the config file names a project for this directory, and the repository has no rotta.project git config and no `origin` remote",
      fix: forRepository,
    };
  });

const resolveHost = (env: NodeJS.ProcessEnv): Effect.Effect<Found<HostSource>> =>
  Effect.sync(() => {
    const fromEnv = env["ROTTA_HOST"];
    if (fromEnv) return { value: fromEnv, source: "ROTTA_HOST" };
    // Up to the first dot: the domain can change with the network.
    return { value: hostname().split(".")[0] ?? "", source: "hostname" };
  });

// ---------------------------------------------------------------------------
// The harness
//
// A harness inherits the environment of whatever started it, such as another
// harness or T3 Code, so the environment alone can't say which harness is
// nearest. The parent processes can: walk up from this process to the first
// one that is a harness, then read that harness's variables.
//
// What each harness sets for the commands it runs, seen with Claude Code
// 2.1.336, Codex 0.173.0 and pi 1.8.0 on macOS:
//
// - Claude Code: CLAUDE_CODE_SESSION_ID, and CLAUDE_PID, its own pid. A
//   Claude Code started inside another overwrites both with its own, so
//   CLAUDE_PID names the Claude Code process the session id belongs to. An
//   MCP server it starts gets its CLAUDE_CODE_SESSION_ID, but the CLAUDE_PID
//   Claude Code itself inherited, if any.
// - Codex: CODEX_THREAD_ID and CODEX_SESSION_ID, the same id, and no model.
//   Its sandbox refuses `ps`, so inside Codex the parent processes can't be
//   read, and a Codex started from another harness also carries that
//   harness's variables: the harness is then unknown. Codex sends its own
//   session and model with each MCP call. Whether a Codex started inside
//   another overwrites CODEX_THREAD_ID wasn't checked.
// - pi: PI_SESSION_ID, PI_PROVIDER and PI_MODEL. A pi started inside another
//   overwrites PI_SESSION_ID with its own.
// - Antigravity: ANTIGRAVITY_CONVERSATION_ID in shell commands it runs (not
//   passed to stdio MCP servers), and no model. Its sandbox can also refuse
//   `ps`, so the relay is registered with `--harness antigravity`.

interface HarnessVariables {
  readonly name: HarnessName;
  /** The variables that carry the session id, first found wins. */
  readonly session: ReadonlyArray<string>;
  /** Whether a command line is this harness: the basename of its program or script. */
  readonly isProgram: (basename: string, path: string) => boolean;
  readonly model?: (env: NodeJS.ProcessEnv) => string | undefined;
  /** A variable naming the harness's own pid, to confirm the session id is the nearest one's. */
  readonly pidVariable?: string;
}

const harnesses: ReadonlyArray<HarnessVariables> = [
  {
    name: "claude-code",
    session: ["CLAUDE_CODE_SESSION_ID"],
    isProgram: (base, path) => base === "claude" || path.includes("@anthropic-ai/claude-code/"),
    pidVariable: "CLAUDE_PID",
  },
  {
    name: "codex",
    session: ["CODEX_THREAD_ID", "CODEX_SESSION_ID"],
    isProgram: (base, path) => base === "codex" || path.includes("@openai/codex/"),
  },
  {
    name: "pi",
    session: ["PI_SESSION_ID"],
    isProgram: (base, path) => base === "pi" || path.includes("pi-coding-agent/"),
    model: (env) => {
      const model = env["PI_MODEL"];
      if (!model) return undefined;
      const provider = env["PI_PROVIDER"];
      return provider && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
    },
  },
  {
    name: "antigravity",
    session: ["ANTIGRAVITY_CONVERSATION_ID"],
    isProgram: (base, path) =>
      base === "agy" ||
      base === "antigravity" ||
      base === "antigravity-acp" ||
      path.includes("/antigravity-cli/") ||
      path.includes("/antigravity-acp/"),
  },
];

const interpreters = new Set(["node", "bun", "deno"]);

/**
 * The harness a command line runs, if any: its program's basename, or for
 * an interpreter such as `node`, its script's. A program path with spaces
 * isn't recognized, since `ps` joins the arguments with spaces.
 */
export const harnessOfCommand = (args: string): HarnessName | undefined => {
  const words = args.trim().split(/\s+/);
  const base = (word: string | undefined) => (word ?? "").split("/").pop() ?? "";
  const program = words[0] ?? "";
  const path = interpreters.has(base(program)) ? (words[1] ?? "") : program;
  const found = harnesses.find((harness) => harness.isProgram(base(path), path));
  return found?.name;
};

/** The process table from `ps`, or undefined when `ps` fails, as in Codex's sandbox. */
export const readProcessTable: Effect.Effect<
  ReadonlyArray<ProcessEntry> | undefined,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> = runProgram("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { timeout: programTimeout }).pipe(
  Effect.map(({ exitCode, stdout }) => {
    if (exitCode !== 0) return undefined;
    const entries: Array<ProcessEntry> = [];
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
      if (match) {
        entries.push({ pid: Number(match[1]), ppid: Number(match[2]), args: match[3] ?? "" });
      }
    }
    return entries;
  }),
  Effect.orElseSucceed(() => undefined),
);

/** The nearest harness among `pid`'s parent processes, `pid` itself excluded. */
const nearestHarness = (
  table: ReadonlyArray<ProcessEntry>,
  pid: number,
): { readonly name: HarnessName; readonly pid: number } | undefined => {
  const byPid = new Map(table.map((entry) => [entry.pid, entry]));
  const seen = new Set<number>([pid]);
  let current = byPid.get(pid)?.ppid;
  while (current !== undefined && current > 1 && !seen.has(current)) {
    seen.add(current);
    const entry = byPid.get(current);
    if (!entry) return undefined;
    const name = harnessOfCommand(entry.args);
    if (name) return { name, pid: current };
    current = entry.ppid;
  }
  return undefined;
};

const sessionOf = (harness: HarnessVariables, env: NodeJS.ProcessEnv): string | undefined =>
  harness.session.map((name) => env[name]).find((value) => !!value);

/** The session and model in `harness`'s variables, the keys left out when unset. */
const variablesOf = (harness: HarnessVariables | undefined, env: NodeJS.ProcessEnv) => {
  const session = harness && sessionOf(harness, env);
  const model = harness?.model?.(env);
  return { ...(session ? { session } : {}), ...(model ? { model } : {}) };
};

const resolveHarness = <R>(
  env: NodeJS.ProcessEnv,
  given: string | undefined,
  pid: number,
  processes: Effect.Effect<ReadonlyArray<ProcessEntry> | undefined, never, R>,
): Effect.Effect<KnownHarness | UnknownHarness, never, R> =>
  Effect.gen(function* () {
    if (given) {
      const harness = harnesses.find((candidate) => candidate.name === given);
      return { name: given, source: "option", ...variablesOf(harness, env) };
    }
    const table = yield* processes;
    const nearest = table && nearestHarness(table, pid);
    if (nearest) {
      const harness = harnesses.find((candidate) => candidate.name === nearest.name)!;
      // A harness's pid variable that names another process means its
      // variables came from a different instance, so they aren't this one's.
      // Except when the harness started this process itself, as it starts its
      // MCP servers: Claude Code gives an MCP server its own session id but
      // passes on the CLAUDE_PID it inherited.
      const pidVariable = harness.pidVariable && env[harness.pidVariable];
      const direct = table.find((entry) => entry.pid === pid)?.ppid === nearest.pid;
      const own = direct || !pidVariable || Number(pidVariable) === nearest.pid;
      return {
        name: harness.name,
        source: "processes",
        pid: nearest.pid,
        ...(own ? variablesOf(harness, env) : {}),
      };
    }
    const why = table
      ? "no harness (Claude Code, Codex, pi, Antigravity) among the parent processes"
      : "the process table can't be read (sandbox refuses `ps`)";
    const present = harnesses.filter((harness) => sessionOf(harness, env));
    if (present.length === 1) {
      const harness = present[0]!;
      return { name: harness.name, source: "environment", ...variablesOf(harness, env) };
    }
    return {
      name: "unknown",
      reason:
        present.length === 0
          ? `${why}, and no harness's session variable is set`
          : `${why}, and the variables of several harnesses are set (${present.map((harness) => harness.name).join(", ")}), inherited from one another`,
    };
  });

/** What `detectHarness` reads, each defaulting as `IdentifyOptions` says. */
export type DetectHarnessOptions = Pick<IdentifyOptions, "env" | "pid" | "processes">;

/**
 * The harness running this process, as `identify` detects it when no
 * harness is given: the nearest one among the parent processes, else the
 * one whose variables alone are set.
 */
export const detectHarness = (
  options: DetectHarnessOptions = {},
): Effect.Effect<KnownHarness | UnknownHarness, never, ChildProcessSpawner.ChildProcessSpawner> =>
  resolveHarness(
    options.env ?? process.env,
    undefined,
    options.pid ?? process.pid,
    options.processes ?? readProcessTable,
  );

// ---------------------------------------------------------------------------

/**
 * Works out which server and project a directory uses, who is calling, and
 * which hooks apply. Offline: it runs `git`, and `ps` unless the harness is
 * given, and reads the config file and the environment.
 */
export const identify = (
  options: IdentifyOptions = {},
): Effect.Effect<Identity, never, IdentifyServices> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = options.env ?? process.env;
    const directory = yield* real(path.resolve(options.cwd ?? "."));
    const file = yield* configFile(env);
    const { config, exists, error } = yield* readConfig(file);
    const rules = yield* matchingRules(config, directory, homeOf(env));
    const url = resolveUrl(env, config, rules, file, error);
    const project = (yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => false)))
      ? yield* resolveProject(env, rules, file, directory, error)
      : {
          missing: `no project: the directory ${directory} doesn't exist`,
          fix: "run in an existing directory",
        };
    const harness = yield* resolveHarness(
      env,
      options.harness,
      options.pid ?? process.pid,
      options.processes ?? readProcessTable,
    );
    return {
      directory,
      config: { file, exists, ...(error ? { error } : {}) },
      url,
      project,
      host: yield* resolveHost(env),
      harness,
      hooks: resolveHooks(config, rules, harness.name === "unknown" ? undefined : harness.name),
      ready: url.value !== undefined && project.value !== undefined,
    };
  });
