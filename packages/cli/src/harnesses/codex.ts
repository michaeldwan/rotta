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
import { createHash } from "node:crypto";
import { real } from "../config.ts";
import {
  type AdapterContext,
  detectProgram,
  HarnessError,
  type HarnessAdapter,
  type InstalledVersion,
  type IntegrationSource,
  isPublishedRepositoryUrl,
  jsonListing,
  marketplace,
  marketplaceSource,
  plugin,
  type Registration,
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

const register: Step = (context) =>
  Effect.gen(function* () {
    const relay = context.relay(name);
    const existing = yield* rottaServer(context);
    const command = [relay.command, ...relay.args].join(" ");
    if (existing !== undefined && runsRelay(existing, relay)) {
      return {
        status: "unchanged",
        detail: `Codex's rotta server runs \`${command}\``,
      } satisfies StepResult;
    }
    // `codex mcp add` replaces the whole [mcp_servers.rotta] table, so an
    // older entry's url, headers helper or env goes with it.
    yield* codex(context, mcpAddArguments(relay));
    const was =
      existing === undefined
        ? "registered Codex's rotta server:"
        : runsRelay({ ...existing, enabled: true }, relay)
          ? "enabled Codex's rotta server:"
          : `replaced Codex's rotta server, ${describeServer(existing)}, with`;
    return {
      status: "changed",
      detail: `${was} \`${command}\`; new Codex threads start it`,
      summary: "registered the relay",
    } satisfies StepResult;
  });

/** Whether Codex's rotta server runs the relay `context` gives, as `register` registers it. */
const registration: NonNullable<HarnessAdapter["registration"]> = (context) =>
  Effect.map(rottaServer(context), (existing): Registration => {
    const relay = context.relay(name);
    const command = `\`${[relay.command, ...relay.args].join(" ")}\``;
    if (existing === undefined) {
      return { matches: false, detail: `Codex has no rotta server, so it can't start ${command}` };
    }
    if (runsRelay(existing, relay)) {
      return { matches: true, detail: `Codex's rotta server runs ${command}` };
    }
    if (runsRelay({ ...existing, enabled: true }, relay)) {
      return { matches: false, detail: `Codex's rotta server, ${command}, is disabled` };
    }
    return {
      matches: false,
      detail: `Codex's rotta server runs ${describeServer(existing)}, not the recorded relay, ${command}`,
    };
  });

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
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = codexHome(env, path);
    if (home === undefined) return "";
    const root = path.join(home, "plugins", "cache", marketplace, "rotta");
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
  Effect.gen(function* () {
    const installed = yield* installedPlugin(context);
    if (installed === undefined) return undefined;
    if (typeof installed.version !== "string" || installed.version === "") {
      return yield* new HarnessError({
        message: `codex plugin list --json lists ${plugin} without a version`,
      });
    }
    return {
      integration: plugin,
      version: installed.version,
      ...(installed.enabled === false ? { disabled: true } : {}),
      updateFix: (expected) =>
        `run \`rotta setup\` again once the rotta marketplace on GitHub has ${plugin} ${expected}`,
    } satisfies InstalledVersion;
  });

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
