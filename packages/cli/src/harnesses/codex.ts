// The `codex` adapter. Codex can't start the relay from a plugin: a plugin's
// `.mcp.json` expands no plugin-root variable, so it can't name a launcher
// inside the plugin. So the relay is a server in Codex's user config, written
// with `codex mcp add` and the command and arguments setup recorded.
// Codex starts it in each thread's directory with only a few variables
// (HOME, PATH, SHELL, USER and the like), so XDG_CONFIG_HOME is registered
// with it, and it sends each call's session and model in `_meta`, which the
// relay forwards. The rotta plugin (`harness/codex`) carries only the
// rotta:plan, rotta:execute and rotta:triage skills; it's installed from the
// `rotta` marketplace on GitHub, or from a checkout added as a local
// marketplace. Codex installs a plugin by copying it into its cache, so the
// plugin is added again on every run to pick up changes.
import { Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { real } from "../config.ts";
import {
  type AdapterContext,
  describeRelayRegistration,
  detectProgram,
  directoryDigest,
  type HarnessAdapter,
  installedPluginVersion,
  type IntegrationSource,
  isPublishedRepositoryUrl,
  jsonListing,
  marketplace,
  marketplaceSource,
  plugin,
  type RegisteredServer,
  registerRelayServer,
  type RelayCommand,
  runOrFail,
  type Step,
  type StepResult,
} from "./adapter.ts";

const name = "codex";
const server = "rotta";

/** Runs `codex` with `args`, for what it prints. */
const codex = (context: AdapterContext, args: ReadonlyArray<string>) =>
  Effect.map(runOrFail(context, "codex", args), (result) => result.stdout);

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
const rottaServer = (context: AdapterContext) =>
  Effect.map(
    jsonListing<McpServer>(context, "codex", ["mcp", "list", "--json"], "name"),
    (servers): McpServer | undefined => servers.find((entry) => entry.name === server),
  );

const normalizeServer = (entry: McpServer): RegisteredServer => ({
  enabled: entry.enabled !== false,
  stdio: entry.transport?.type === "stdio",
  command: entry.transport?.command,
  args: entry.transport?.args,
  env: entry.transport?.env,
  url: entry.transport?.url,
});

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

const register: Step = (context) =>
  Effect.gen(function* () {
    const relay = context.relay(name);
    const existing = yield* rottaServer(context);
    return yield* registerRelayServer({
      title: "Codex",
      existing: existing === undefined ? undefined : normalizeServer(existing),
      relay,
      // `codex mcp add` replaces the whole [mcp_servers.rotta] table, so an
      // older entry's url, headers helper or env goes with it.
      apply: codex(context, mcpAddArguments(relay)),
      reload: "new Codex threads start it",
    });
  });

/** Whether Codex's rotta server runs the relay `context` gives, as `register` registers it. */
const registration: NonNullable<HarnessAdapter["registration"]> = (context) =>
  Effect.map(rottaServer(context), (existing) =>
    describeRelayRegistration(
      "Codex",
      existing === undefined ? undefined : normalizeServer(existing),
      context.relay(name),
    ),
  );

// ---------------------------------------------------------------------------
// The plugin

/** A marketplace as `codex plugin marketplace list --json` lists it. */
interface Marketplace {
  readonly name: string;
  readonly root?: string;
  readonly marketplaceSource?: { readonly sourceType?: string; readonly source?: string };
}

const marketplaces = (context: AdapterContext) =>
  jsonListing<Marketplace>(
    context,
    "codex",
    ["plugin", "marketplace", "list", "--json"],
    "name",
    "marketplaces",
  );

/** A plugin as `codex plugin list --json` lists it under `installed`. */
interface Plugin {
  readonly pluginId: string;
  readonly enabled?: boolean;
  readonly version?: string;
}

/** The rotta plugin Codex has installed, or undefined. */
const installedPlugin = (context: AdapterContext) =>
  Effect.map(
    jsonListing<Plugin>(context, "codex", ["plugin", "list", "--json"], "pluginId", "installed"),
    (plugins): Plugin | undefined => plugins.find((entry) => entry.pluginId === plugin),
  );

/** Whether the listed marketplace is the one `source` names. */
const isFrom = (
  entry: Marketplace,
  source: IntegrationSource,
): Effect.Effect<boolean, never, FileSystem.FileSystem> => {
  const listed = entry.marketplaceSource;
  if (source.kind === "checkout") {
    return listed?.sourceType === "local" && listed.source !== undefined
      ? Effect.map(real(listed.source), (path) => path === source.root)
      : Effect.succeed(false);
  }
  return Effect.succeed(
    listed?.sourceType === "git" &&
      listed.source !== undefined &&
      isPublishedRepositoryUrl(listed.source),
  );
};

const describeMarketplace = (entry: Marketplace): string =>
  entry.marketplaceSource?.source ?? entry.root ?? "an unknown source";

/** Codex's home: CODEX_HOME when it's absolute, else ~/.codex. */
const codexHome = (env: NodeJS.ProcessEnv, path: Path.Path): string | undefined => {
  const configured = env["CODEX_HOME"];
  if (configured && path.isAbsolute(configured)) return configured;
  const home = env["HOME"];
  return home && path.isAbsolute(home) ? path.join(home, ".codex") : undefined;
};

/**
 * A digest of the installed copies of the plugin in Codex's cache
 * (`plugins/cache/rotta/rotta/<version>/`): every file's path, mode and
 * content, or "" when there's no file. Comparing it before and after
 * `codex plugin add` tells whether the add changed anything.
 */
export const installedDigest = (
  env: NodeJS.ProcessEnv,
): Effect.Effect<string, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const home = codexHome(env, path);
    return home === undefined
      ? ""
      : yield* directoryDigest(path.join(home, "plugins", "cache", marketplace, "rotta"));
  });

const restart = "start a new Codex thread to load it";

/**
 * Points the `rotta` marketplace at `context.source`, then installs the
 * plugin from it again, which refreshes Codex's copy. A marketplace named
 * rotta from elsewhere is replaced, after uninstalling its plugin.
 */
const installSkills: Step = (context) =>
  Effect.gen(function* () {
    const source = marketplaceSource(context.source);
    const done: Array<string> = [];
    const existing = (yield* marketplaces(context)).find((entry) => entry.name === marketplace);
    const current = existing !== undefined && (yield* isFrom(existing, context.source));
    if (existing !== undefined && !current) {
      // Removing the marketplace alone leaves the plugin enabled in the config.
      yield* codex(context, ["plugin", "remove", plugin]);
      yield* codex(context, ["plugin", "marketplace", "remove", marketplace]);
      done.push(`removed the rotta marketplace from ${describeMarketplace(existing)}`);
    }
    if (!current) {
      yield* codex(context, ["plugin", "marketplace", "add", source]);
      done.push(`added the rotta marketplace from ${source}`);
    } else if (context.source.kind === "published") {
      // A checkout's marketplace is read in place; GitHub's is a clone to refresh.
      yield* codex(context, ["plugin", "marketplace", "upgrade", marketplace]);
    }
    const before = yield* installedPlugin(context);
    const digest = yield* installedDigest(context.env);
    yield* codex(context, ["plugin", "add", plugin]);
    if (before === undefined || done.length > 0) done.push(`installed ${plugin}`);
    else if (before.enabled === false) done.push(`enabled ${plugin}`);
    else if ((yield* installedDigest(context.env)) !== digest) done.push(`updated ${plugin}`);
    if (done.length > 0) {
      // The plugin's change comes last, and is what a person cares about.
      return {
        status: "changed",
        detail: `${done.join("; ")}; ${restart}`,
        summary: done.at(-1)!,
      } satisfies StepResult;
    }
    const version = before?.version === undefined ? "" : ` ${before.version}`;
    return {
      status: "unchanged",
      detail: `${plugin}${version}, with the rotta:plan, rotta:execute and rotta:triage skills, is installed and current from ${source}`,
    } satisfies StepResult;
  });

const remove: Step = (context) =>
  Effect.gen(function* () {
    const done: Array<string> = [];
    if ((yield* rottaServer(context)) !== undefined) {
      yield* codex(context, ["mcp", "remove", server]);
      done.push("removed Codex's rotta server");
    }
    // A plugin whose marketplace is gone isn't listed, but its copy is still cached.
    if (
      (yield* installedPlugin(context)) !== undefined ||
      (yield* installedDigest(context.env)) !== ""
    ) {
      yield* codex(context, ["plugin", "remove", plugin]);
      done.push(`uninstalled ${plugin}`);
    }
    if ((yield* marketplaces(context)).some((entry) => entry.name === marketplace)) {
      yield* codex(context, ["plugin", "marketplace", "remove", marketplace]);
      done.push("removed the rotta marketplace");
    }
    return done.length > 0
      ? ({
          status: "changed",
          detail: `${done.join("; ")}; start a new Codex thread`,
          summary: done.join(", "),
        } as const)
      : ({
          status: "unchanged",
          detail: `no rotta server, ${plugin} plugin or rotta marketplace`,
        } as const);
  });

/**
 * The installed plugin's version, as `codex plugin list --json` lists it.
 * Behind this CLI's version, it's the published marketplace's plugin that's
 * behind, as setup has just updated it.
 */
const installedVersion: NonNullable<HarnessAdapter["installedVersion"]> = (context) =>
  Effect.flatMap(installedPlugin(context), (installed) =>
    installedPluginVersion(installed, {
      integration: plugin,
      source: "codex plugin list --json",
      updateFix: (expected) =>
        `run \`rotta setup\` again once the rotta marketplace on GitHub has ${plugin} ${expected}`,
    }),
  );

export const codexAdapter: HarnessAdapter = {
  name,
  title: "Codex",
  next: { restart: "start a new Codex thread", plan: "$rotta:plan" },
  detect: detectProgram("codex"),
  register,
  installSkills,
  remove,
  installedVersion,
  registration,
};
