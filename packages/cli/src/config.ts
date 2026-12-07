// The user's rotta config file, `$XDG_CONFIG_HOME/rotta/config.json`, else
// `~/.config/rotta/config.json`. It says which server a session uses, which
// project a directory tree belongs to, and which hooks the `implementing` and
// `executing` procedures name:
//
//   {
//     "url": "https://rotta.example.com/mcp",
//     "hooks": { "after_run": "..." },
//     "harness": { "codex": { "hooks": { "after_task": "..." } } },
//     "paths": {
//       "~/src/acme": { "url": "...", "project": "acme/web", "hooks": { ... } }
//     },
//     "relay": { "command": "/abs/.local/share/rotta/bin/rotta" }
//   }
//
// `rotta setup` writes `relay`, and the same command in the `relay` file
// beside this one (`relayFile`), for launchers that can't read JSON.
//
// A `paths` rule applies to its directory and everything under it, compared
// by whole path segments; where several apply, the longest wins, for each key
// on its own. `rotta config set` and `rotta config unset` edit the file,
// keeping keys they don't know.
import { type Hooks as CoreHooks, isObject } from "@rotta/core";
import { projectNameError } from "@rotta/core/projectName";
import { Data, Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { describeCause } from "./describeCause.ts";

/**
 * The hooks the server's procedures name, each a prompt for the agent. Each
 * must be a key of the server's `Hooks` schema, which drops any other key
 * from `X-Rotta-Hooks`.
 */
export const hookNames = ["after_task", "after_run"] as const satisfies ReadonlyArray<
  keyof CoreHooks
>;
export type HookName = (typeof hookNames)[number];

/** Hook prompts by name. An absent key is unset; `""` is an explicit empty value. */
export type Hooks = { readonly [K in HookName]?: string };

/** A `paths` rule: what a directory under its prefix uses. */
export interface PathRule {
  readonly url?: string;
  readonly project?: string;
  readonly hooks?: Hooks;
}

/**
 * The command that starts the relay, as `rotta setup` recorded it. A
 * launcher runs `command`, then `args`, then `mcp --harness <name>`.
 */
export interface RelayRecord {
  /**
   * The program, absolute, since a harness starts its MCP servers with a
   * minimal PATH: the CLI's binary, or the runtime that runs its script.
   */
  readonly command: string;
  /** What comes before `mcp`, such as the CLI's script for the runtime. Absent when there's nothing. */
  readonly args?: ReadonlyArray<string>;
}

/** What one harness uses, wherever it runs. */
export interface HarnessSettings {
  readonly hooks?: Hooks;
}

export interface Config {
  readonly url?: string;
  readonly hooks?: Hooks;
  /** Settings per harness, by the name `rotta identify` reports, such as `claude-code`. */
  readonly harness?: Readonly<Record<string, HarnessSettings>>;
  /** Rules by directory: an absolute path, or one starting with `~/`. */
  readonly paths?: Readonly<Record<string, PathRule>>;
  /**
   * Written by `rotta setup`, and read by the harness launchers, not by the
   * CLI: a `RelayRecord` when this setup wrote it, else anything, such as the
   * `{node, cli}` form earlier versions wrote.
   */
  readonly relay?: unknown;
}

/** The config file as read: an empty config when missing, or when invalid, with why. */
export interface ReadConfig {
  readonly config: Config;
  readonly exists: boolean;
  readonly error?: string;
}

/** A config file `rotta config` or `rotta setup` refused to change, or couldn't write. */
export class ConfigError extends Data.TaggedError("ConfigError")<{ readonly message: string }> {}

export const homeOf = (env: NodeJS.ProcessEnv): string => env["HOME"] || env["USERPROFILE"] || "/";

/** `$XDG_CONFIG_HOME/rotta/config.json`, else `~/.config/rotta/config.json`. */
export const configFile = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, never, Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const xdg = env["XDG_CONFIG_HOME"];
    const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(homeOf(env), ".config");
    return path.join(base, "rotta", "config.json");
  });

/** Whether a file operation failed because the file doesn't exist. */
export const isNotFound = (error: PlatformError): boolean => error.reason._tag === "NotFound";

/**
 * Reads the config file. A missing file is an empty config; one that isn't
 * JSON of the expected shape is an empty config with the reason in `error`.
 * `relay` isn't checked: `rotta setup` replaces it, and a record an older or
 * newer CLI wrote doesn't stop this one from reading the rest.
 */
export const readConfig = (
  file: string,
): Effect.Effect<ReadConfig, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* fs.readFileString(file).pipe(
      Effect.map((text) => parseConfig(text, path)),
      Effect.catch((error) =>
        Effect.succeed<ReadConfig>(
          isNotFound(error)
            ? { config: {}, exists: false }
            : { config: {}, exists: true, error: `can't be read: ${describeCause(error)}` },
        ),
      ),
    );
  });

/** The config file's text as a config, or an empty one with why it isn't one. */
const parseConfig = (text: string, path: Path.Path): ReadConfig => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { config: {}, exists: true, error: `isn't JSON: ${(error as Error).message}` };
  }
  const shapeError = configShapeError(parsed, path);
  if (shapeError) return { config: {}, exists: true, error: shapeError };
  return { config: parsed as Config, exists: true };
};

const hooksError = (value: unknown, at: string): string | undefined => {
  if (value === undefined) return undefined;
  if (!isObject(value)) return `${at} isn't an object`;
  for (const [name, prompt] of Object.entries(value)) {
    if (!(hookNames as ReadonlyArray<string>).includes(name)) {
      return `${at}.${name} isn't a hook (${hookNames.join(", ")})`;
    }
    if (typeof prompt !== "string") return `${at}.${name} isn't a string`;
  }
  return undefined;
};

/** Why `relay` isn't a record this `rotta setup` writes, or undefined when it is. */
export const relayError = (relay: unknown): Effect.Effect<string | undefined, never, Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    if (!isObject(relay)) return "`relay` isn't an object";
    const { command, args } = relay;
    if (typeof command !== "string" || !path.isAbsolute(command)) {
      return "`relay.command` isn't an absolute path";
    }
    if (
      args !== undefined &&
      !(Array.isArray(args) && args.every((arg) => typeof arg === "string"))
    ) {
      return "`relay.args` isn't a list of strings";
    }
    return undefined;
  });

/** Why `value` isn't a config, or undefined when it is. Keys it doesn't know, and `relay`, are allowed. */
const configShapeError = (value: unknown, path: Path.Path): string | undefined => {
  if (!isObject(value)) return "isn't a JSON object";
  if (value["url"] !== undefined && typeof value["url"] !== "string") return "`url` isn't a string";
  const hooks = hooksError(value["hooks"], "`hooks`");
  if (hooks) return hooks;
  const harness = value["harness"];
  if (harness !== undefined) {
    if (!isObject(harness)) return "`harness` isn't an object";
    for (const [name, settings] of Object.entries(harness)) {
      const at = `\`harness[${JSON.stringify(name)}]\``;
      if (!isObject(settings)) return `${at} isn't an object`;
      const error = hooksError(settings["hooks"], `${at}.hooks`);
      if (error) return error;
    }
  }
  const paths = value["paths"];
  if (paths === undefined) return undefined;
  if (!isObject(paths)) return "`paths` isn't an object";
  for (const [prefix, rule] of Object.entries(paths)) {
    const at = `\`paths[${JSON.stringify(prefix)}]\``;
    if (!path.isAbsolute(prefix) && prefix !== "~" && !prefix.startsWith("~/")) {
      return `${at}: a rule's directory is an absolute path or starts with ~/`;
    }
    if (!isObject(rule)) return `${at} isn't an object`;
    for (const key of ["url", "project"]) {
      if (rule[key] !== undefined && typeof rule[key] !== "string") {
        return `${at}.${key} isn't a string`;
      }
    }
    const error = hooksError(rule["hooks"], `${at}.hooks`);
    if (error) return error;
  }
  return undefined;
};

/** Why `url` can't be a server URL: it must be an http or https URL. */
export const urlError = (url: string): string | undefined => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${JSON.stringify(url)} isn't a URL`;
  }
  return parsed.protocol === "https:" || parsed.protocol === "http:"
    ? undefined
    : `${JSON.stringify(url)} isn't an http or https URL`;
};

/**
 * A directory as one shell word, for a fix to show: quoted when it holds a
 * character the shell would act on, with a leading `~/` left outside the
 * quotes for the shell to expand.
 */
export const shellPath = (dir: string): string => {
  const home = dir === "~" || dir.startsWith("~/") ? dir.slice(0, 2) : "";
  const rest = dir.slice(home.length);
  return rest === "" || /^[\w@%+=:,./-]+$/.test(rest)
    ? dir
    : `${home}'${rest.replaceAll("'", `'\\''`)}'`;
};

/**
 * The server's MCP URL for a valid `url`: as given, with `/mcp` as its path
 * when it names only the server, such as `https://rotta.example.com`.
 */
export const withMcpPath = (url: string): string => {
  const parsed = new URL(url);
  if (parsed.pathname === "/" || parsed.pathname === "") parsed.pathname = "/mcp";
  return parsed.href;
};

// ---------------------------------------------------------------------------
// Paths rules

/** A path with symlinks resolved, or as given when it doesn't exist. */
export const real = (path: string): Effect.Effect<string, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => path));
  });

/** A rule's directory, `~` expanded against `home`, made absolute and real. */
export const expandPrefix = (
  prefix: string,
  home: string,
): Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const expanded =
      prefix === "~" ? home : prefix.startsWith("~/") ? path.join(home, prefix.slice(2)) : prefix;
    return yield* real(path.resolve(expanded));
  });

/** Whether `dir` is `prefix` or under it, compared by whole path segments. */
const underPrefix = (dir: string, prefix: string, sep: string): boolean =>
  dir === prefix || dir.startsWith(prefix.endsWith(sep) ? prefix : prefix + sep);

/** A `paths` rule that applies to a directory. */
export interface MatchingRule {
  /** The rule's directory as the config file writes it. */
  readonly path: string;
  readonly rule: PathRule;
}

/** The `paths` rules that apply to `dir`, the most specific (longest prefix) last. */
export const matchingRules = (
  config: Config,
  dir: string,
  home: string,
): Effect.Effect<ReadonlyArray<MatchingRule>, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const { sep } = yield* Path.Path;
    const rules = yield* Effect.forEach(Object.entries(config.paths ?? {}), ([path, rule]) =>
      Effect.map(expandPrefix(path, home), (prefix) => ({ path, rule, prefix })),
    );
    return rules
      .filter(({ prefix }) => underPrefix(dir, prefix, sep))
      .sort((a, b) => a.prefix.length - b.prefix.length)
      .map(({ path, rule }) => ({ path, rule }));
  });

/** The most specific rule for `dir` that sets `key`, and its value. */
export const ruleFor = (
  rules: ReadonlyArray<MatchingRule>,
  key: "url" | "project",
): { readonly path: string; readonly value: string } | undefined => {
  for (let index = rules.length - 1; index >= 0; index--) {
    const { path, rule } = rules[index]!;
    const value = rule[key];
    if (value !== undefined) return { path, value };
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// Hooks

/** A hook's value, and the level of the config file that set it. */
export interface HookValue {
  readonly value: string;
  readonly source: "config" | "harness" | "paths";
  /** The harness whose settings set it, for the `harness` source. */
  readonly harness?: string;
  /** The `paths` rule that set it, as the config file writes it, for the `paths` source. */
  readonly path?: string;
}

export type ResolvedHooks = { readonly [K in HookName]?: HookValue };

/**
 * The hooks for `harness` in a directory whose matching rules are `rules`.
 * Each level replaces only the hooks it names: first the top-level `hooks`,
 * then the harness's, then each matching `paths` rule's from the broadest to
 * the most specific. A directory's rule is taken as more specific than a
 * harness's settings.
 */
export const resolveHooks = (
  config: Config,
  rules: ReadonlyArray<MatchingRule>,
  harness: string | undefined,
): ResolvedHooks => {
  const resolved: { [K in HookName]?: HookValue } = {};
  const apply = (hooks: Hooks | undefined, at: Omit<HookValue, "value">) => {
    for (const name of hookNames) {
      const value = hooks?.[name];
      if (value !== undefined) resolved[name] = { value, ...at };
    }
  };
  apply(config.hooks, { source: "config" });
  if (harness !== undefined)
    apply(config.harness?.[harness]?.hooks, { source: "harness", harness });
  for (const { path, rule } of rules) apply(rule.hooks, { source: "paths", path });
  return resolved;
};

/** The hooks' prompts alone, as a server request carries them. */
export const hookValues = (hooks: ResolvedHooks): Hooks => {
  const values: { [K in HookName]?: string } = {};
  for (const name of hookNames) {
    const hook = hooks[name];
    if (hook !== undefined) values[name] = hook.value;
  }
  return values;
};

// ---------------------------------------------------------------------------
// Editing

/** Where a `rotta config set` or `unset` applies. */
export interface ConfigScope {
  /** A directory: the value goes in its `paths` rule. */
  readonly path?: string | undefined;
  /** A harness: the value goes in its settings. Hooks only. */
  readonly harness?: string | undefined;
}

/** A value `rotta config set` or `unset` changes. */
export type ConfigKey = "url" | "project" | HookName;

type Json = Record<string, unknown>;

/** The `paths` key for `dir`: an existing rule's, else `~/...` under HOME, else absolute. */
const ruleKey = (config: Config, dir: string, env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const home = homeOf(env);
    const target = yield* real(path.resolve(dir));
    for (const existing of Object.keys(config.paths ?? {})) {
      if ((yield* expandPrefix(existing, home)) === target) return existing;
    }
    const inside = path.relative(yield* real(home), target);
    if (inside === "") return "~";
    return inside.startsWith("..") || path.isAbsolute(inside)
      ? target
      : `~/${inside.split(path.sep).join("/")}`;
  });

/** Why `value` can't be set for `key`, or undefined when it can. */
const valueError = (key: ConfigKey, value: string): string | undefined =>
  key === "url" ? urlError(value) : key === "project" ? projectNameError(value) : undefined;

/** Why `key` can't be set in `scope`, or undefined when it can. */
const scopeError = (key: ConfigKey, scope: ConfigScope): string | undefined => {
  if (scope.path !== undefined && scope.harness !== undefined) {
    return "a value is set for a directory or for a harness, not both";
  }
  if (key === "project" && scope.path === undefined) {
    return "a project is set for a directory: pass its path";
  }
  if ((key === "url" || key === "project") && scope.harness !== undefined) {
    return `${key} isn't set per harness`;
  }
  return undefined;
};

/** Drops empty objects left by an unset, so the file doesn't fill with `{}`. */
const prune = (object: Json, key: string): void => {
  const value = object[key];
  if (isObject(value) && Object.keys(value).length === 0) delete object[key];
};

/** The object at `key` in `object`, created when missing. */
const child = (object: Json, key: string): Json => {
  const value = object[key];
  if (isObject(value)) return value;
  const created: Json = {};
  object[key] = created;
  return created;
};

/** A config file that can't be changed because it isn't a valid config. */
const invalidFile = (file: string, error: string) =>
  new ConfigError({ message: `${file} ${error}; fix or remove it first` });

/** A write to `file` that failed. */
const writeFailed = (file: string) => (error: PlatformError) =>
  new ConfigError({ message: `write ${file}: ${describeCause(error)}` });

/**
 * Sets (`value` given) or removes (`value` undefined) one value in the config
 * file, keeping the rest of it, and returns the file, where in it the value
 * is, and whether the file changed. Refuses a value `identify` wouldn't use, and a file that isn't
 * a valid config, rather than overwrite it.
 */
export const editConfig = (
  key: ConfigKey,
  given: string | undefined,
  scope: ConfigScope = {},
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<
  {
    readonly file: string;
    readonly at: string;
    readonly value: string | undefined;
    readonly changed: boolean;
  },
  ConfigError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const problem =
      scopeError(key, scope) ?? (given === undefined ? undefined : valueError(key, given));
    if (problem) return yield* new ConfigError({ message: problem });
    const value = key === "url" && given !== undefined ? withMcpPath(given) : given;
    const file = yield* configFile(env);
    const { config, error } = yield* readConfig(file);
    if (error) return yield* invalidFile(file, error);
    const next = structuredClone(config) as Json;
    const hook = key !== "url" && key !== "project";
    const location: ReadonlyArray<string> =
      scope.path !== undefined
        ? ["paths", yield* ruleKey(config, scope.path, env), ...(hook ? ["hooks"] : [])]
        : scope.harness !== undefined
          ? ["harness", scope.harness, "hooks"]
          : hook
            ? ["hooks"]
            : [];
    const chain: Array<Json> = [next];
    for (const segment of location) chain.push(child(chain.at(-1)!, segment));
    const target = chain.at(-1)!;
    const changed = target[key] !== value;
    if (value === undefined) delete target[key];
    else target[key] = value;
    for (let index = location.length - 1; index >= 0; index--)
      prune(chain[index]!, location[index]!);
    const at = [...location, key]
      .map((segment, index) =>
        index > 0 && (location[index - 1] === "paths" || location[index - 1] === "harness")
          ? `[${JSON.stringify(segment)}]`
          : index > 0
            ? `.${segment}`
            : segment,
      )
      .join("");
    if (changed) yield* writeConfigFile(file, next).pipe(Effect.mapError(writeFailed(file)));
    return { file, at, value, changed };
  });

/**
 * Replaces `file` whole, by a rename, so a reader never sees half of it,
 * making its directory (mode 0700) when missing. With `mode`, the file gets it.
 */
export const writeFileAtomic = (
  file: string,
  text: string,
  mode?: number,
): Effect.Effect<void, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
    const partial = `${file}.${process.pid}.tmp`;
    yield* Effect.gen(function* () {
      yield* fs.writeFileString(partial, text, mode === undefined ? undefined : { mode });
      // `mode` applies only to a file the write creates; a leftover keeps its own.
      if (mode !== undefined) yield* fs.chmod(partial, mode);
      yield* fs.rename(partial, file);
    }).pipe(Effect.onError(() => Effect.ignore(fs.remove(partial, { force: true }))));
  });

/** A file's text, or undefined when it can't be read. */
export const readOrUndefined = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
  });

const writeConfigFile = (file: string, config: Json) =>
  writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);

/**
 * `relay` next to the config file: the recorded command again, as a
 * `command=<path>` line and one `arg=<value>` line per argument, in order,
 * for a launcher that can't read JSON, such as the Claude Code plugin's
 * (`harness/claude-code/scripts/relay`). It reads the lines and doesn't run
 * the file. `recordRelay` writes both, so they agree.
 */
export const relayFile = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, never, Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return path.join(path.dirname(yield* configFile(env)), "relay");
  });

/** The text of `relayFile` for `relay`. */
export const relayFileText = (relay: RelayRecord): string =>
  "# Written by `rotta setup`, which also records this in config.json's relay. A harness\n" +
  "# launcher runs the command, then each arg in order, then `mcp --harness <name>`.\n" +
  "# Run `rotta setup` again to change it.\n" +
  `command=${relay.command}\n` +
  (relay.args ?? []).map((arg) => `arg=${arg}\n`).join("");

/** `relay` as the config file holds it: `args` only when there are some. */
const relayJson = (relay: RelayRecord): Json => ({
  command: relay.command,
  ...(relay.args !== undefined && relay.args.length > 0 ? { args: [...relay.args] } : {}),
});

/**
 * Records the command that runs the relay as the config file's `relay`,
 * keeping the rest of the file, and in `relayFile`, and returns the file and
 * whether either changed. It replaces a `relay` that isn't a record. Refuses
 * a file that isn't otherwise a valid config, rather than overwrite it, a
 * command that isn't absolute, and a value a line can't hold.
 */
export const recordRelay = (
  relay: RelayRecord,
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<
  { readonly file: string; readonly changed: boolean },
  ConfigError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    if (!path.isAbsolute(relay.command)) {
      return yield* new ConfigError({
        message: `${JSON.stringify(relay.command)} isn't an absolute path`,
      });
    }
    for (const value of [relay.command, ...(relay.args ?? [])]) {
      if (/[\r\n]/.test(value)) {
        return yield* new ConfigError({ message: `${JSON.stringify(value)} has a line break` });
      }
    }
    const file = yield* configFile(env);
    const { config, error } = yield* readConfig(file);
    if (error) return yield* invalidFile(file, error);
    const record = relayJson(relay);
    const inConfig = JSON.stringify(config.relay) === JSON.stringify(record);
    if (!inConfig) {
      yield* writeConfigFile(file, { ...(config as Json), relay: record }).pipe(
        Effect.mapError(writeFailed(file)),
      );
    }
    const launcherFile = yield* relayFile(env);
    const text = relayFileText(relay);
    const current = yield* readOrUndefined(launcherFile);
    if (current !== text) {
      yield* writeFileAtomic(launcherFile, text).pipe(Effect.mapError(writeFailed(launcherFile)));
    }
    return { file, changed: !inConfig || current !== text };
  });
