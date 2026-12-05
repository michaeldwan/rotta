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
//     "relay": { "node": "/abs/bin/node", "cli": "/abs/rotta/dist/main.js" }
//   }
//
// `rotta setup` writes `relay`, and the same paths in the `relay` file
// beside this one (`relayFile`), for launchers that can't read JSON.
//
// A `paths` rule applies to its directory and everything under it, compared
// by whole path segments; where several apply, the longest wins, for each key
// on its own. `rotta config set` and `rotta config unset` edit the file,
// keeping keys they don't know.
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Hooks as CoreHooks, isObject } from "@rotta/core";
import { projectNameError } from "@rotta/core/projectName";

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
 * The command that runs the relay, as `rotta setup` recorded it: absolute
 * paths, since a harness starts its MCP servers with a minimal PATH.
 */
export interface RelayPaths {
  /** The Node executable. */
  readonly node: string;
  /** The CLI's entry script, run by `node`. */
  readonly cli: string;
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
  /** Written by `rotta setup`. */
  readonly relay?: RelayPaths;
}

/** The config file as read: an empty config when missing, or when invalid, with why. */
export interface ReadConfig {
  readonly config: Config;
  readonly exists: boolean;
  readonly error?: string;
}

export const homeOf = (env: NodeJS.ProcessEnv): string => env["HOME"] || env["USERPROFILE"] || "/";

/** `$XDG_CONFIG_HOME/rotta/config.json`, else `~/.config/rotta/config.json`. */
export const configFile = (env: NodeJS.ProcessEnv = process.env): string => {
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg && isAbsolute(xdg) ? xdg : join(homeOf(env), ".config");
  return join(base, "rotta", "config.json");
};

/**
 * Reads the config file. A missing file is an empty config; one that isn't
 * JSON of the expected shape is an empty config with the reason in `error`.
 */
export const readConfig = (file: string): ReadConfig => {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: {}, exists: false };
    return { config: {}, exists: true, error: `can't be read: ${(error as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { config: {}, exists: true, error: `isn't JSON: ${(error as Error).message}` };
  }
  const shapeError = configShapeError(parsed);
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

/** Why `value` isn't a config, or undefined when it is. Keys it doesn't know are allowed. */
const configShapeError = (value: unknown): string | undefined => {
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
  const relay = value["relay"];
  if (relay !== undefined) {
    if (!isObject(relay)) return "`relay` isn't an object";
    for (const key of ["node", "cli"]) {
      const path = relay[key];
      if (typeof path !== "string" || !isAbsolute(path)) {
        return `\`relay.${key}\` isn't an absolute path`;
      }
    }
  }
  const paths = value["paths"];
  if (paths === undefined) return undefined;
  if (!isObject(paths)) return "`paths` isn't an object";
  for (const [prefix, rule] of Object.entries(paths)) {
    const at = `\`paths[${JSON.stringify(prefix)}]\``;
    if (!isAbsolute(prefix) && prefix !== "~" && !prefix.startsWith("~/")) {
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
export const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** A rule's directory, `~` expanded against `home`, made absolute and real. */
export const expandPrefix = (prefix: string, home: string): string => {
  const expanded =
    prefix === "~" ? home : prefix.startsWith("~/") ? join(home, prefix.slice(2)) : prefix;
  return real(resolve(expanded));
};

/** Whether `dir` is `prefix` or under it, compared by whole path segments. */
const underPrefix = (dir: string, prefix: string): boolean =>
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
): ReadonlyArray<MatchingRule> =>
  Object.entries(config.paths ?? {})
    .map(([path, rule]) => ({ path, rule, prefix: expandPrefix(path, home) }))
    .filter(({ prefix }) => underPrefix(dir, prefix))
    .sort((a, b) => a.prefix.length - b.prefix.length)
    .map(({ path, rule }) => ({ path, rule }));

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
const ruleKey = (config: Config, dir: string, env: NodeJS.ProcessEnv): string => {
  const home = homeOf(env);
  const target = real(resolve(dir));
  const existing = Object.keys(config.paths ?? {}).find(
    (path) => expandPrefix(path, home) === target,
  );
  if (existing !== undefined) return existing;
  const realHome = real(home);
  const inside = relative(realHome, target);
  if (inside === "") return "~";
  return inside.startsWith("..") || isAbsolute(inside)
    ? target
    : `~/${inside.split(sep).join("/")}`;
};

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
): {
  readonly file: string;
  readonly at: string;
  readonly value: string | undefined;
  readonly changed: boolean;
} => {
  const problem =
    scopeError(key, scope) ?? (given === undefined ? undefined : valueError(key, given));
  if (problem) throw new Error(problem);
  const value = key === "url" && given !== undefined ? withMcpPath(given) : given;
  const file = configFile(env);
  const { config, error } = readConfig(file);
  if (error) throw new Error(`${file} ${error}; fix or remove it first`);
  const next = structuredClone(config) as Json;
  const hook = key !== "url" && key !== "project";
  const location: ReadonlyArray<string> =
    scope.path !== undefined
      ? ["paths", ruleKey(config, scope.path, env), ...(hook ? ["hooks"] : [])]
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
  for (let index = location.length - 1; index >= 0; index--) prune(chain[index]!, location[index]!);
  const at = [...location, key]
    .map((segment, index) =>
      index > 0 && (location[index - 1] === "paths" || location[index - 1] === "harness")
        ? `[${JSON.stringify(segment)}]`
        : index > 0
          ? `.${segment}`
          : segment,
    )
    .join("");
  if (changed) writeConfigFile(file, next);
  return { file, at, value, changed };
};

/**
 * Replaces `file` whole, by a rename, so a reader never sees half of it,
 * making its directory (mode 0700) when missing. With `mode`, the file gets it.
 */
export const writeFileAtomic = (file: string, text: string, mode?: number): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(partial, text, mode === undefined ? undefined : { mode });
    // `mode` applies only to a file writeFileSync creates; a leftover keeps its own.
    if (mode !== undefined) chmodSync(partial, mode);
    renameSync(partial, file);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
};

/** A file's text, or undefined when it can't be read. */
export const readOrUndefined = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const writeConfigFile = (file: string, config: Json): void =>
  writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);

/**
 * `relay` next to the config file: the recorded Node and CLI paths again, as
 * `node=<path>` and `cli=<path>` lines, for a launcher that has no Node to
 * read JSON with until it knows Node's path, such as the Claude Code
 * plugin's (`harness/claude-code/scripts/relay`). It reads the lines and
 * doesn't run the file. `recordRelay` writes both, so they agree.
 */
export const relayFile = (env: NodeJS.ProcessEnv = process.env): string =>
  join(dirname(configFile(env)), "relay");

/** The text of `relayFile` for `relay`. */
export const relayFileText = (relay: RelayPaths): string =>
  "# Written by `rotta setup`, which also records these in config.json's relay. A harness\n" +
  "# launcher runs `<node> <cli> mcp`. Run `rotta setup` again to change them.\n" +
  `node=${relay.node}\ncli=${relay.cli}\n`;

/**
 * Records the command that runs the relay as the config file's `relay`,
 * keeping the rest of the file, and in `relayFile`, and returns the file and
 * whether either changed. Refuses a file that isn't a valid config, rather
 * than overwrite it, and a path a line can't hold.
 */
export const recordRelay = (
  relay: RelayPaths,
  env: NodeJS.ProcessEnv = process.env,
): { readonly file: string; readonly changed: boolean } => {
  for (const path of [relay.node, relay.cli]) {
    if (/[\r\n]/.test(path)) throw new Error(`${JSON.stringify(path)} has a line break`);
  }
  const file = configFile(env);
  const { config, error } = readConfig(file);
  if (error) throw new Error(`${file} ${error}; fix or remove it first`);
  const inConfig = config.relay?.node === relay.node && config.relay?.cli === relay.cli;
  if (!inConfig) {
    writeConfigFile(file, { ...(config as Json), relay: { node: relay.node, cli: relay.cli } });
  }
  const launcherFile = relayFile(env);
  const text = relayFileText(relay);
  const current = readOrUndefined(launcherFile);
  if (current !== text) writeFileAtomic(launcherFile, text);
  return { file, changed: !inConfig || current !== text };
};
