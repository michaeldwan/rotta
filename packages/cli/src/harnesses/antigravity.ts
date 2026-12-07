// The `antigravity` adapter. Antigravity always starts a plugin's MCP server
// in the plugin's own install directory (`~/.gemini/config/plugins/rotta`)
// rather than the workspace directory, so a plugin-hosted relay wouldn't know
// the session's project when sending its `initialize` instructions. So the
// relay is a user-level server in `~/.gemini/config/mcp_config.json`, written
// with `agy mcp add` and the command and arguments setup recorded. The rotta
// plugin (`harness/antigravity`) carries the `rotta-plan`, `rotta-execute` and
// `rotta-triage` skills and is installed into `~/.gemini/config/plugins/rotta`
// with `agy plugin install` (from GitHub, or from a checkout's
// `harness/antigravity`). Antigravity copies the plugin on install, so setup
// installs it again on every run and reports it changed only when the copy
// changed or it had to be re-enabled.
import { isObject } from "@rotta/core";
import { Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { exists } from "../exists.ts";
import {
  type AdapterContext,
  describeRelayRegistration,
  detectProgram,
  directoryDigest,
  HarnessError,
  type HarnessAdapter,
  installedPluginVersion,
  type IntegrationSource,
  jsonListing,
  publishedRepository,
  type RegisteredServer,
  registerRelayServer,
  type RelayCommand,
  runOrFail,
  type Step,
  type StepResult,
} from "./adapter.ts";

const name = "antigravity";
const server = "rotta";
const pluginName = "rotta";

/** Where the published Antigravity plugin lives on GitHub. */
export const publishedPluginUrl = `https://github.com/${publishedRepository}/tree/main/harness/antigravity`;

/** Runs `agy` with `args`, for what it prints. */
const agy = (context: AdapterContext, args: ReadonlyArray<string>) =>
  Effect.map(runOrFail(context, "agy", args), (result) => result.stdout);

/** Antigravity's global config directory: `~/.gemini/config`. */
const geminiConfigDir = (env: NodeJS.ProcessEnv, path: Path.Path): string | undefined => {
  const home = env["HOME"];
  return home && path.isAbsolute(home) ? path.join(home, ".gemini", "config") : undefined;
};

// ---------------------------------------------------------------------------
// The MCP server

/** The `rotta` server in `~/.gemini/config/mcp_config.json`, or undefined when absent. */
const rottaServer = (
  context: AdapterContext,
): Effect.Effect<
  RegisteredServer | undefined,
  HarnessError | PlatformError,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = geminiConfigDir(context.env, path);
    if (dir === undefined) return undefined;
    const file = path.join(dir, "mcp_config.json");
    if (!(yield* exists(file))) return undefined;
    const text = yield* fs.readFileString(file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return yield* new HarnessError({
        message: `${file} isn't valid JSON: ${(error as Error).message}`,
      });
    }
    if (!isObject(parsed) || !isObject(parsed["mcpServers"])) return undefined;
    const servers = parsed["mcpServers"];
    if (!Object.hasOwn(servers, server)) return undefined;
    const entry = servers[server];
    return isObject(entry)
      ? normalizeServer(entry)
      : { enabled: false, stdio: false, malformed: true };
  });

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isStringRecord = (value: unknown): value is Readonly<Record<string, string>> =>
  isObject(value) && Object.values(value).every((item) => typeof item === "string");

const normalizeServer = (entry: Record<string, unknown>): RegisteredServer => {
  const { command, args, env, disabled, url, serverUrl } = entry;
  const malformed =
    (command !== undefined && typeof command !== "string") ||
    (args !== undefined && !isStringArray(args)) ||
    (env !== undefined && !isStringRecord(env)) ||
    (disabled !== undefined && typeof disabled !== "boolean") ||
    (url !== undefined && typeof url !== "string") ||
    (serverUrl !== undefined && typeof serverUrl !== "string");
  if (malformed) {
    return { enabled: disabled !== true, stdio: false, malformed: true };
  }
  const resolvedUrl =
    typeof url === "string" ? url : typeof serverUrl === "string" ? serverUrl : undefined;
  return {
    enabled: disabled !== true,
    stdio: resolvedUrl === undefined,
    command: typeof command === "string" ? command : undefined,
    args: isStringArray(args) ? args : undefined,
    env: isStringRecord(env) ? env : undefined,
    url: resolvedUrl,
  };
};

/**
 * `agy mcp add`'s arguments for the relay: flags must come before `<name>`,
 * then `--` and the command.
 */
export const mcpAddArguments = (relay: RelayCommand): ReadonlyArray<string> => [
  "mcp",
  "add",
  ...Object.entries(relay.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
  server,
  "--",
  relay.command,
  ...relay.args,
];

const register: Step = (context) =>
  Effect.gen(function* () {
    const relay = context.relay(name);
    const existing = yield* rottaServer(context);
    return yield* registerRelayServer({
      title: "Antigravity",
      existing,
      relay,
      apply: agy(context, mcpAddArguments(relay)),
      reload: "start a new Antigravity session",
    });
  });

/** Whether Antigravity's rotta server runs the relay `context` gives, as `register` registers it. */
const registration: NonNullable<HarnessAdapter["registration"]> = (context) =>
  Effect.map(rottaServer(context), (existing) =>
    describeRelayRegistration("Antigravity", existing, context.relay(name)),
  );

// ---------------------------------------------------------------------------
// The plugin

/** A plugin as `agy plugin list --json` lists it. */
interface Plugin {
  readonly name: string;
  readonly enabled?: boolean;
  readonly version?: string;
}

/** The rotta plugin Antigravity has installed, or undefined. */
const installedPlugin = (context: AdapterContext) =>
  Effect.map(
    jsonListing<Plugin>(context, "agy", ["plugin", "list", "--json"], "name"),
    (plugins): Plugin | undefined => plugins.find((entry) => entry.name === pluginName),
  );

/** What `agy plugin install` takes for `source`. */
export const pluginSource = (source: IntegrationSource, path: Path.Path): string =>
  source.kind === "checkout"
    ? path.join(source.root, "harness", "antigravity")
    : publishedPluginUrl;

/**
 * A digest of the installed copy of the plugin in Antigravity's global plugin
 * directory (`~/.gemini/config/plugins/rotta/`): every file's path, mode and
 * content, or "" when there's no file. Comparing it before and after
 * `agy plugin install` tells whether the install changed anything.
 */
export const installedDigest = (
  env: NodeJS.ProcessEnv,
): Effect.Effect<string, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const configDir = geminiConfigDir(env, path);
    return configDir === undefined
      ? ""
      : yield* directoryDigest(path.join(configDir, "plugins", pluginName));
  });

const restart = "start a new Antigravity session to load it";

const installSkills: Step = (context) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const source = pluginSource(context.source, path);
    if (context.source.kind === "checkout" && !(yield* exists(path.join(source, "plugin.json")))) {
      return {
        status: "failed",
        detail: `${source} isn't the rotta plugin for Antigravity`,
      } satisfies StepResult;
    }
    const before = yield* installedPlugin(context);
    const digest = yield* installedDigest(context.env);
    yield* agy(context, ["plugin", "install", source]);
    const done: Array<string> = [];
    if (before === undefined) done.push(`installed ${pluginName}`);
    else if ((yield* installedDigest(context.env)) !== digest) done.push(`updated ${pluginName}`);
    // Antigravity keeps a disabled plugin's state in config.json across reinstalls.
    if (before?.enabled === false) {
      yield* agy(context, ["plugin", "enable", pluginName]);
      done.push(`enabled ${pluginName}`);
    }
    if (done.length > 0) {
      return {
        status: "changed",
        detail: `${done.join("; ")}; ${restart}`,
        summary: done.at(-1)!,
      } satisfies StepResult;
    }
    const version = before?.version === undefined ? "" : ` ${before.version}`;
    return {
      status: "unchanged",
      detail: `${pluginName}${version}, with the rotta-plan, rotta-execute and rotta-triage skills, is installed and current from ${source}`,
    } satisfies StepResult;
  });

const remove: Step = (context) =>
  Effect.gen(function* () {
    const done: Array<string> = [];
    if ((yield* rottaServer(context)) !== undefined) {
      yield* agy(context, ["mcp", "remove", server]);
      done.push("removed Antigravity's rotta server");
    }
    if (
      (yield* installedPlugin(context)) !== undefined ||
      (yield* installedDigest(context.env)) !== ""
    ) {
      yield* agy(context, ["plugin", "uninstall", pluginName]);
      done.push(`uninstalled ${pluginName}`);
    }
    return done.length > 0
      ? ({
          status: "changed",
          detail: `${done.join("; ")}; start a new Antigravity session`,
          summary: done.join(", "),
        } as const)
      : ({
          status: "unchanged",
          detail: `no rotta server or ${pluginName} plugin`,
        } as const);
  });

/** The installed plugin's version, as `agy plugin list --json` lists it. */
const installedVersion: NonNullable<HarnessAdapter["installedVersion"]> = (context) =>
  Effect.flatMap(installedPlugin(context), (installed) =>
    installedPluginVersion(installed, {
      integration: pluginName,
      source: "agy plugin list --json",
      updateFix: (expected) =>
        `run \`rotta setup\` again once GitHub has the ${pluginName} plugin ${expected}`,
    }),
  );

export const antigravity: HarnessAdapter = {
  name,
  title: "Antigravity",
  next: { restart: "start a new Antigravity session", plan: "/rotta-plan" },
  detect: detectProgram("agy"),
  register,
  installSkills,
  remove,
  installedVersion,
  registration,
};
