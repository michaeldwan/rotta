// The `codex` adapter. Codex can't start the relay from a plugin: a plugin's
// `.mcp.json` expands no plugin-root variable, so it can't name a launcher
// inside the plugin. So the relay is a server in Codex's user config, written
// with `codex mcp add` and the absolute Node and CLI paths setup recorded.
// Codex starts it in each thread's directory with only a few variables
// (HOME, PATH, SHELL, USER and the like), so XDG_CONFIG_HOME is registered
// with it, and it sends each call's session and model in `_meta`, which the
// relay forwards. The rotta plugin (`harness/codex`) carries only the
// rotta:plan, rotta:execute and rotta:triage skills; it's installed from the
// `rotta` marketplace on GitHub, or from a checkout added as a local
// marketplace. Codex installs a plugin by copying it into its cache, so the
// plugin is added again on every run to pick up changes.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { real } from "../config.ts";
import {
  type AdapterContext,
  describeFailure,
  type HarnessAdapter,
  type IntegrationSource,
  publishedRepository,
  type RelayCommand,
  type StepResult,
} from "./adapter.ts";

const name = "codex";
const server = "rotta";
const marketplace = "rotta";
const plugin = "rotta@rotta";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Runs `codex` with `args`, throwing with its output unless it exits 0. */
const codex = (context: AdapterContext, args: ReadonlyArray<string>): string => {
  const program = context.which("codex");
  if (program === undefined) throw new Error("no codex on PATH");
  const result = context.run(program, args);
  if (result.status !== 0) throw new Error(describeFailure("codex", args, result));
  return result.stdout;
};

/** `codex ... --json` output, parsed, or an error naming the command. */
const json = (context: AdapterContext, args: ReadonlyArray<string>): unknown => {
  const stdout = codex(context, args);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`codex ${args.join(" ")} printed output rotta can't read: ${stdout.trim()}`);
  }
};

const unreadable = (args: ReadonlyArray<string>, value: unknown) =>
  new Error(`codex ${args.join(" ")} printed a listing rotta can't read: ${JSON.stringify(value)}`);

// ---------------------------------------------------------------------------
// The MCP server

/** A server as `codex mcp list --json` lists it. */
interface McpServer {
  readonly name: string;
  readonly enabled?: boolean;
  readonly transport?: {
    readonly type?: string;
    readonly command?: string;
    readonly args?: ReadonlyArray<string> | null;
    readonly env?: Readonly<Record<string, string>> | null;
    readonly url?: string;
  };
}

/** The `rotta` server in Codex's config, or undefined. */
const rottaServer = (context: AdapterContext): McpServer | undefined => {
  const args = ["mcp", "list", "--json"];
  const listed = json(context, args);
  if (
    !Array.isArray(listed) ||
    !listed.every((item) => isRecord(item) && typeof item["name"] === "string")
  ) {
    throw unreadable(args, listed);
  }
  return (listed as ReadonlyArray<McpServer>).find((entry) => entry.name === server);
};

const sameEnv = (
  a: Readonly<Record<string, string>> | null | undefined,
  b: Readonly<Record<string, string>>,
): boolean => {
  const left = Object.entries(a ?? {}).sort(([x], [y]) => x.localeCompare(y));
  const right = Object.entries(b).sort(([x], [y]) => x.localeCompare(y));
  return JSON.stringify(left) === JSON.stringify(right);
};

/** Whether the listed server, enabled, runs the relay as `relay` says. */
const runsRelay = (entry: McpServer, relay: RelayCommand): boolean =>
  entry.enabled !== false &&
  entry.transport?.type === "stdio" &&
  entry.transport.command === relay.command &&
  JSON.stringify(entry.transport.args ?? []) === JSON.stringify(relay.args) &&
  sameEnv(entry.transport.env, relay.env);

const describeServer = (entry: McpServer): string => {
  const transport = entry.transport;
  if (transport?.url !== undefined) return `the server at ${transport.url}`;
  if (transport?.command !== undefined) {
    return `\`${[transport.command, ...(transport.args ?? [])].join(" ")}\``;
  }
  return "another server";
};

/** `codex mcp add`'s arguments for the relay: each variable, then the command. */
export const mcpAddArguments = (relay: RelayCommand): ReadonlyArray<string> => [
  "mcp",
  "add",
  server,
  ...Object.entries(relay.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
  "--",
  relay.command,
  ...relay.args,
];

const register = async (context: AdapterContext): Promise<StepResult> => {
  const relay = context.relay(name);
  const existing = rottaServer(context);
  const command = [relay.command, ...relay.args].join(" ");
  if (existing !== undefined && runsRelay(existing, relay)) {
    return { status: "unchanged", detail: `Codex's rotta server runs \`${command}\`` };
  }
  // `codex mcp add` replaces the whole [mcp_servers.rotta] table, so an
  // older entry's url, headers helper or env goes with it.
  codex(context, mcpAddArguments(relay));
  const was =
    existing === undefined
      ? "registered Codex's rotta server:"
      : runsRelay({ ...existing, enabled: true }, relay)
        ? "enabled Codex's rotta server:"
        : `replaced Codex's rotta server, ${describeServer(existing)}, with`;
  return { status: "changed", detail: `${was} \`${command}\`; new Codex threads start it` };
};

// ---------------------------------------------------------------------------
// The plugin

/** A marketplace as `codex plugin marketplace list --json` lists it. */
interface Marketplace {
  readonly name: string;
  readonly root?: string;
  readonly marketplaceSource?: { readonly sourceType?: string; readonly source?: string };
}

const marketplaces = (context: AdapterContext): ReadonlyArray<Marketplace> => {
  const args = ["plugin", "marketplace", "list", "--json"];
  const listed = json(context, args);
  const items = isRecord(listed) ? listed["marketplaces"] : undefined;
  if (
    !Array.isArray(items) ||
    !items.every((item) => isRecord(item) && typeof item["name"] === "string")
  ) {
    throw unreadable(args, listed);
  }
  return items as ReadonlyArray<Marketplace>;
};

/** A plugin as `codex plugin list --json` lists it under `installed`. */
interface Plugin {
  readonly pluginId: string;
  readonly enabled?: boolean;
  readonly version?: string;
}

/** The rotta plugin Codex has installed, or undefined. */
const installedPlugin = (context: AdapterContext): Plugin | undefined => {
  const args = ["plugin", "list", "--json"];
  const listed = json(context, args);
  const items = isRecord(listed) ? listed["installed"] : undefined;
  if (
    !Array.isArray(items) ||
    !items.every((item) => isRecord(item) && typeof item["pluginId"] === "string")
  ) {
    throw unreadable(args, listed);
  }
  return (items as ReadonlyArray<Plugin>).find((entry) => entry.pluginId === plugin);
};

/** The source `codex plugin marketplace add` takes for `source`. */
const marketplaceSource = (source: IntegrationSource): string =>
  source.kind === "checkout" ? source.root : publishedRepository;

/** Whether the listed marketplace is the one `source` names. */
const isFrom = (entry: Marketplace, source: IntegrationSource): boolean => {
  const listed = entry.marketplaceSource;
  if (source.kind === "checkout") {
    return (
      listed?.sourceType === "local" &&
      listed.source !== undefined &&
      real(listed.source) === source.root
    );
  }
  return (
    listed?.sourceType === "git" &&
    listed.source !== undefined &&
    /github\.com[:/]michaeldwan\/rotta(\.git)?\/?$/.test(listed.source)
  );
};

const describeMarketplace = (entry: Marketplace): string =>
  entry.marketplaceSource?.source ?? entry.root ?? "an unknown source";

/** Codex's home: CODEX_HOME when it's absolute, else ~/.codex. */
const codexHome = (env: NodeJS.ProcessEnv): string | undefined => {
  const configured = env["CODEX_HOME"];
  if (configured && isAbsolute(configured)) return configured;
  const home = env["HOME"];
  return home && isAbsolute(home) ? join(home, ".codex") : undefined;
};

/**
 * A digest of the installed copies of the plugin in Codex's cache
 * (`plugins/cache/rotta/rotta/<version>/`): every file's path, mode and
 * content, or "" when there's no file. Comparing it before and after
 * `codex plugin add` tells whether the add changed anything.
 */
export const installedDigest = (env: NodeJS.ProcessEnv): string => {
  const home = codexHome(env);
  if (home === undefined) return "";
  const root = join(home, "plugins", "cache", marketplace, "rotta");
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

const restart = "start a new Codex thread to load it";

/**
 * Points the `rotta` marketplace at `context.source`, then installs the
 * plugin from it again, which refreshes Codex's copy. A marketplace named
 * rotta from elsewhere is replaced, after uninstalling its plugin.
 */
const installSkills = async (context: AdapterContext): Promise<StepResult> => {
  const source = marketplaceSource(context.source);
  const done: Array<string> = [];
  const existing = marketplaces(context).find((entry) => entry.name === marketplace);
  const current = existing !== undefined && isFrom(existing, context.source);
  if (existing !== undefined && !current) {
    // Removing the marketplace alone leaves the plugin enabled in the config.
    codex(context, ["plugin", "remove", plugin]);
    codex(context, ["plugin", "marketplace", "remove", marketplace]);
    done.push(`removed the rotta marketplace from ${describeMarketplace(existing)}`);
  }
  if (!current) {
    codex(context, ["plugin", "marketplace", "add", source]);
    done.push(`added the rotta marketplace from ${source}`);
  } else if (context.source.kind === "published") {
    // A checkout's marketplace is read in place; GitHub's is a clone to refresh.
    codex(context, ["plugin", "marketplace", "upgrade", marketplace]);
  }
  const before = installedPlugin(context);
  const digest = installedDigest(context.env);
  codex(context, ["plugin", "add", plugin]);
  if (before === undefined || done.length > 0) done.push(`installed ${plugin}`);
  else if (before.enabled === false) done.push(`enabled ${plugin}`);
  else if (installedDigest(context.env) !== digest) done.push(`updated ${plugin}`);
  if (done.length > 0) return { status: "changed", detail: `${done.join("; ")}; ${restart}` };
  const version = before?.version === undefined ? "" : ` ${before.version}`;
  return {
    status: "unchanged",
    detail: `${plugin}${version}, with the rotta:plan, rotta:execute and rotta:triage skills, is installed and current from ${source}`,
  };
};

const remove = async (context: AdapterContext): Promise<StepResult> => {
  const done: Array<string> = [];
  if (rottaServer(context) !== undefined) {
    codex(context, ["mcp", "remove", server]);
    done.push("removed Codex's rotta server");
  }
  // A plugin whose marketplace is gone isn't listed, but its copy is still cached.
  if (installedPlugin(context) !== undefined || installedDigest(context.env) !== "") {
    codex(context, ["plugin", "remove", plugin]);
    done.push(`uninstalled ${plugin}`);
  }
  if (marketplaces(context).some((entry) => entry.name === marketplace)) {
    codex(context, ["plugin", "marketplace", "remove", marketplace]);
    done.push("removed the rotta marketplace");
  }
  return done.length > 0
    ? { status: "changed", detail: `${done.join("; ")}; start a new Codex thread` }
    : { status: "unchanged", detail: `no rotta server, ${plugin} plugin or rotta marketplace` };
};

export const codexAdapter: HarnessAdapter = {
  name,
  title: "Codex",
  detect: (context) => {
    const program = context.which("codex");
    return program === undefined
      ? { installed: false, reason: "no codex on PATH" }
      : { installed: true, detail: program };
  },
  register,
  installSkills,
  remove,
};
