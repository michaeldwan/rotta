// The `antigravity` adapter. Antigravity always starts a plugin's MCP server
// in the plugin's own install directory (`~/.gemini/config/plugins/rotta`)
// rather than the workspace directory, so a plugin-hosted relay wouldn't know
// the session's project when sending its `initialize` instructions. So the
// relay is a user-level server in `~/.gemini/config/mcp_config.json`, written
// with `agy mcp add` and the absolute Node and CLI paths setup recorded. The
// rotta plugin (`harness/antigravity`) carries the `rotta-plan`,
// `rotta-execute` and `rotta-triage` skills and is installed into
// `~/.gemini/config/plugins/rotta` with `agy plugin install` (from GitHub, or
// from a checkout's `harness/antigravity`). Antigravity copies the plugin on
// install, so setup installs it again on every run and reports it changed only
// when the copy changed or it had to be re-enabled.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isObject } from "@rotta/core";
import {
  type AdapterContext,
  detectProgram,
  directoryDigest,
  type HarnessAdapter,
  type IntegrationSource,
  jsonListing,
  publishedRepository,
  type RelayCommand,
  runOrThrow,
  sameEnv,
  type StepResult,
} from "./adapter.ts";

const name = "antigravity";
const server = "rotta";
const pluginName = "rotta";

/** Where the published Antigravity plugin lives on GitHub. */
export const publishedPluginUrl = `https://github.com/${publishedRepository}/tree/main/harness/antigravity`;

const agy = (context: AdapterContext, args: ReadonlyArray<string>): string =>
  runOrThrow(context, "agy", args).stdout;

/** Antigravity's global config directory: `~/.gemini/config`. */
const geminiConfigDir = (env: NodeJS.ProcessEnv): string | undefined => {
  const home = env["HOME"];
  return home && isAbsolute(home) ? join(home, ".gemini", "config") : undefined;
};

// ---------------------------------------------------------------------------
// The MCP server

/** A server entry in `~/.gemini/config/mcp_config.json`. */
interface McpServer {
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly disabled?: boolean;
  readonly url?: string;
  readonly serverUrl?: string;
}

/** The `rotta` server in `~/.gemini/config/mcp_config.json`, or undefined. */
const rottaServer = (context: AdapterContext): McpServer | undefined => {
  const dir = geminiConfigDir(context.env);
  if (dir === undefined) return undefined;
  const file = join(dir, "mcp_config.json");
  if (!existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} isn't valid JSON: ${(error as Error).message}`);
  }
  if (!isObject(parsed) || !isObject(parsed["mcpServers"])) return undefined;
  const entry = parsed["mcpServers"][server];
  return isObject(entry) ? (entry as McpServer) : undefined;
};

/** Whether the configured server, enabled, runs the relay as `relay` says. */
const runsRelay = (entry: McpServer, relay: RelayCommand): boolean =>
  entry.disabled !== true &&
  entry.url === undefined &&
  entry.serverUrl === undefined &&
  entry.command === relay.command &&
  JSON.stringify(entry.args ?? []) === JSON.stringify(relay.args) &&
  sameEnv(entry.env, relay.env);

const describeServer = (entry: McpServer): string => {
  const url = entry.url ?? entry.serverUrl;
  if (url !== undefined) return `the server at ${url}`;
  if (entry.command !== undefined) {
    return `\`${[entry.command, ...(entry.args ?? [])].join(" ")}\``;
  }
  return "another server";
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

const register = async (context: AdapterContext): Promise<StepResult> => {
  const relay = context.relay(name);
  const existing = rottaServer(context);
  const command = [relay.command, ...relay.args].join(" ");
  if (existing !== undefined && runsRelay(existing, relay)) {
    return { status: "unchanged", detail: `Antigravity's rotta server runs \`${command}\`` };
  }
  agy(context, mcpAddArguments(relay));
  const was =
    existing === undefined
      ? "registered Antigravity's rotta server:"
      : runsRelay({ ...existing, disabled: false }, relay)
        ? "enabled Antigravity's rotta server:"
        : `replaced Antigravity's rotta server, ${describeServer(existing)}, with`;
  return { status: "changed", detail: `${was} \`${command}\`; start a new Antigravity session` };
};

// ---------------------------------------------------------------------------
// The plugin

/** A plugin as `agy plugin list --json` lists it. */
interface Plugin {
  readonly name: string;
  readonly enabled?: boolean;
  readonly version?: string;
}

/** The rotta plugin Antigravity has installed, or undefined. */
const installedPlugin = (context: AdapterContext): Plugin | undefined =>
  jsonListing<Plugin>(context, "agy", ["plugin", "list", "--json"], "name").find(
    (entry) => entry.name === pluginName,
  );

/** What `agy plugin install` takes for `source`. */
export const pluginSource = (source: IntegrationSource): string =>
  source.kind === "checkout" ? join(source.root, "harness", "antigravity") : publishedPluginUrl;

/**
 * A digest of the installed copy of the plugin in Antigravity's global plugin
 * directory (`~/.gemini/config/plugins/rotta/`): every file's path, mode and
 * content, or "" when there's no file. Comparing it before and after
 * `agy plugin install` tells whether the install changed anything.
 */
export const installedDigest = (env: NodeJS.ProcessEnv): string => {
  const configDir = geminiConfigDir(env);
  if (configDir === undefined) return "";
  return directoryDigest(join(configDir, "plugins", pluginName));
};

const restart = "start a new Antigravity session to load it";

const installSkills = async (context: AdapterContext): Promise<StepResult> => {
  const source = pluginSource(context.source);
  if (context.source.kind === "checkout" && !existsSync(join(source, "plugin.json"))) {
    return { status: "failed", detail: `${source} isn't the rotta plugin for Antigravity` };
  }
  const before = installedPlugin(context);
  const digest = installedDigest(context.env);
  agy(context, ["plugin", "install", source]);
  const done: Array<string> = [];
  if (before === undefined) done.push(`installed ${pluginName}`);
  else if (installedDigest(context.env) !== digest) done.push(`updated ${pluginName}`);
  // Antigravity keeps a disabled plugin's state in config.json across reinstalls.
  if (before?.enabled === false) {
    agy(context, ["plugin", "enable", pluginName]);
    done.push(`enabled ${pluginName}`);
  }
  if (done.length > 0) return { status: "changed", detail: `${done.join("; ")}; ${restart}` };
  const version = before?.version === undefined ? "" : ` ${before.version}`;
  return {
    status: "unchanged",
    detail: `${pluginName}${version}, with the rotta-plan, rotta-execute and rotta-triage skills, is installed and current from ${source}`,
  };
};

const remove = async (context: AdapterContext): Promise<StepResult> => {
  const done: Array<string> = [];
  if (rottaServer(context) !== undefined) {
    agy(context, ["mcp", "remove", server]);
    done.push("removed Antigravity's rotta server");
  }
  if (installedPlugin(context) !== undefined || installedDigest(context.env) !== "") {
    agy(context, ["plugin", "uninstall", pluginName]);
    done.push(`uninstalled ${pluginName}`);
  }
  return done.length > 0
    ? { status: "changed", detail: `${done.join("; ")}; start a new Antigravity session` }
    : { status: "unchanged", detail: `no rotta server or ${pluginName} plugin` };
};

export const antigravity: HarnessAdapter = {
  name,
  title: "Antigravity",
  detect: detectProgram("agy"),
  register,
  installSkills,
  remove,
};
