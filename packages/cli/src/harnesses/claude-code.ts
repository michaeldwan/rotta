// The `claude-code` adapter. Claude Code's rotta plugin (`harness/claude-code`)
// carries both the relay, as its MCP server, and the /rotta:* skills, so
// setting Claude Code up means installing that plugin: from the `rotta`
// marketplace on GitHub, or from a checkout added as a local marketplace,
// which Claude Code loads in place. Nothing per machine goes into Claude
// Code's MCP settings: the plugin's launcher (`scripts/relay`) runs the
// command that setup recorded in the config directory (config.ts's
// `relayFile`).
import { isObject } from "@rotta/core";
import { Effect, type FileSystem } from "effect";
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
  publishedRepository,
  runOrFail,
  type Step,
  type StepResult,
} from "./adapter.ts";

const name = "claude-code";

/** A marketplace as `claude plugin marketplace list --json` lists it. */
interface Marketplace {
  readonly name: string;
  readonly source?: string;
  readonly repo?: string;
  readonly url?: string;
  readonly path?: string;
}

/** A plugin as `claude plugin list --json` lists it. */
interface Plugin {
  readonly id: string;
  readonly scope?: string;
  readonly enabled?: boolean;
  readonly version?: string;
}

/** Runs `claude` with `args`, for what it prints. */
const claude = (context: AdapterContext, args: ReadonlyArray<string>) =>
  Effect.map(runOrFail(context, "claude", args), (result) => result.stdout);

const marketplaces = (context: AdapterContext) =>
  jsonListing<Marketplace>(context, "claude", ["plugin", "marketplace", "list", "--json"], "name");

/** The rotta plugin installed for the user, or undefined. */
const installedPlugin = (context: AdapterContext) =>
  Effect.map(
    jsonListing<Plugin>(context, "claude", ["plugin", "list", "--json"], "id"),
    (plugins): Plugin | undefined =>
      plugins.find((entry) => entry.id === plugin && entry.scope === "user"),
  );

/** Whether the marketplace listed is the one `source` names. */
const isFrom = (
  entry: Marketplace,
  source: IntegrationSource,
): Effect.Effect<boolean, never, FileSystem.FileSystem> => {
  if (source.kind === "checkout") {
    return entry.source === "directory" && entry.path !== undefined
      ? Effect.map(real(entry.path), (path) => path === source.root)
      : Effect.succeed(false);
  }
  if (entry.source === "github") return Effect.succeed(entry.repo === publishedRepository);
  return Effect.succeed(
    entry.source === "git" && entry.url !== undefined && isPublishedRepositoryUrl(entry.url),
  );
};

const describeMarketplace = (entry: Marketplace): string =>
  entry.repo ?? entry.url ?? entry.path ?? entry.source ?? "an unknown source";

/** The last line of a `--json` command's output, parsed, or undefined. */
const lastJsonLine = (stdout: string): Record<string, unknown> | undefined => {
  const line = stdout.trim().split("\n").at(-1);
  try {
    const parsed: unknown = JSON.parse(line ?? "");
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const restart = "restart running Claude Code sessions, or run /reload-plugins, to load it";

/**
 * Points the `rotta` marketplace at `context.source`, then installs, enables
 * or updates the plugin from it. A marketplace named rotta from elsewhere is
 * replaced; removing it uninstalls its plugin, which is installed again.
 */
const install: Step = (context) =>
  Effect.gen(function* () {
    const source = marketplaceSource(context.source);
    const done: Array<string> = [];
    const existing = (yield* marketplaces(context)).find((entry) => entry.name === marketplace);
    const current = existing !== undefined && (yield* isFrom(existing, context.source));
    if (existing !== undefined && !current) {
      yield* claude(context, ["plugin", "marketplace", "remove", marketplace]);
      done.push(`removed the rotta marketplace from ${describeMarketplace(existing)}`);
    }
    if (!current) {
      yield* claude(context, ["plugin", "marketplace", "add", source]);
      done.push(`added the rotta marketplace from ${source}`);
    } else if (context.source.kind === "published") {
      // A checkout's marketplace loads in place; GitHub's is a clone to refresh.
      yield* claude(context, ["plugin", "marketplace", "update", marketplace]);
    }
    const installed = yield* installedPlugin(context);
    if (installed === undefined || installed.enabled === false) {
      // Installing an installed plugin that's disabled enables it.
      yield* claude(context, ["plugin", "install", plugin, "--scope", "user"]);
      done.push(installed === undefined ? `installed ${plugin}` : `enabled ${plugin}`);
    }
    // Enabling leaves an installed plugin on its version, so it's updated too.
    if (installed !== undefined) {
      const result = lastJsonLine(
        yield* claude(context, ["plugin", "update", plugin, "--scope", "user", "--json"]),
      );
      if (result?.["updateOutcome"] !== "up_to_date") {
        const versions =
          typeof result?.["oldVersion"] === "string" && typeof result["newVersion"] === "string"
            ? ` from ${result["oldVersion"]} to ${result["newVersion"]}`
            : "";
        done.push(`updated ${plugin}${versions}`);
      }
    }
    if (done.length > 0) {
      // The plugin's change comes last, and is what a person cares about.
      return {
        status: "changed",
        detail: `${done.join("; ")}; ${restart}`,
        summary: done.at(-1)!,
      } satisfies StepResult;
    }
    const version = installed?.version === undefined ? "" : ` ${installed.version}`;
    return {
      status: "unchanged",
      detail: `${plugin}${version} is installed and current from ${source}`,
    } satisfies StepResult;
  });

/**
 * The installed plugin's version, as `claude plugin list --json` lists it.
 * Behind this CLI's version, it's the published marketplace's plugin that's
 * behind, as setup has just updated it.
 */
const installedVersion: NonNullable<HarnessAdapter["installedVersion"]> = (context) =>
  Effect.gen(function* () {
    const installed = yield* installedPlugin(context);
    if (installed === undefined) return undefined;
    if (typeof installed.version !== "string" || installed.version === "") {
      return yield* new HarnessError({
        message: `claude plugin list --json lists ${plugin} without a version`,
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

export const claudeCode: HarnessAdapter = {
  name,
  title: "Claude Code",
  next: { restart: "restart Claude Code", plan: "/rotta:plan" },
  detect: detectProgram("claude"),
  register: install,
  installSkills: () =>
    Effect.succeed({
      status: "skipped",
      detail: `the ${plugin} plugin carries /rotta:plan, /rotta:execute and /rotta:triage, installed with the relay`,
    }),
  remove: (context) =>
    Effect.gen(function* () {
      const done: Array<string> = [];
      if ((yield* installedPlugin(context)) !== undefined) {
        yield* claude(context, ["plugin", "uninstall", plugin, "--scope", "user"]);
        done.push(`uninstalled ${plugin}`);
      }
      if ((yield* marketplaces(context)).some((entry) => entry.name === marketplace)) {
        yield* claude(context, ["plugin", "marketplace", "remove", marketplace]);
        done.push("removed the rotta marketplace");
      }
      return done.length > 0
        ? {
            status: "changed",
            detail: `${done.join("; ")}; restart running Claude Code sessions`,
            summary: done.join(", "),
          }
        : { status: "unchanged", detail: `no ${plugin} plugin or rotta marketplace` };
    }),
  installedVersion,
};
