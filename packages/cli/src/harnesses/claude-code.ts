// The `claude-code` adapter. Claude Code's rotta plugin (`harness/claude-code`)
// carries both the relay, as its MCP server, and the /rotta:* skills, so
// setting Claude Code up means installing that plugin: from the `rotta`
// marketplace on GitHub, or from a checkout added as a local marketplace,
// which Claude Code loads in place. Nothing per machine goes into Claude
// Code's MCP settings: the plugin's launcher (`scripts/relay`) starts the Node
// and CLI that setup recorded in the config directory (config.ts's
// `relayFile`).
import { real } from "../config.ts";
import {
  type AdapterContext,
  describeFailure,
  type HarnessAdapter,
  type IntegrationSource,
  type StepResult,
} from "./adapter.ts";

const name = "claude-code";
const marketplace = "rotta";
const plugin = "rotta@rotta";
/** The GitHub repository whose root `.claude-plugin/marketplace.json` publishes the plugin. */
export const publishedRepository = "michaeldwan/rotta";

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Runs `claude` with `args`, throwing with its output unless it exits 0. */
const claude = (context: AdapterContext, args: ReadonlyArray<string>): string => {
  const program = context.which("claude");
  if (program === undefined) throw new Error("no claude on PATH");
  const result = context.run(program, args);
  if (result.status !== 0) throw new Error(describeFailure("claude", args, result));
  return result.stdout;
};

/** A `claude ... list --json` listing, checked to be an array of objects with a string `key`. */
const listing = <T>(
  context: AdapterContext,
  args: ReadonlyArray<string>,
  key: string,
): ReadonlyArray<T> => {
  const stdout = claude(context, args);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = undefined;
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item) => isRecord(item) && typeof item[key] === "string")
  ) {
    throw new Error(
      `claude ${args.join(" ")} printed a listing rotta can't read: ${stdout.trim()}`,
    );
  }
  return parsed as ReadonlyArray<T>;
};

const marketplaces = (context: AdapterContext) =>
  listing<Marketplace>(context, ["plugin", "marketplace", "list", "--json"], "name");

/** The rotta plugin installed for the user, or undefined. */
const installedPlugin = (context: AdapterContext): Plugin | undefined =>
  listing<Plugin>(context, ["plugin", "list", "--json"], "id").find(
    (entry) => entry.id === plugin && entry.scope === "user",
  );

/** The source `claude plugin marketplace add` takes for `source`. */
const marketplaceSource = (source: IntegrationSource): string =>
  source.kind === "checkout" ? source.root : publishedRepository;

/** Whether the marketplace listed is the one `source` names. */
const isFrom = (entry: Marketplace, source: IntegrationSource): boolean => {
  if (source.kind === "checkout") {
    return (
      entry.source === "directory" && entry.path !== undefined && real(entry.path) === source.root
    );
  }
  if (entry.source === "github") return entry.repo === publishedRepository;
  return (
    entry.source === "git" &&
    entry.url !== undefined &&
    /github\.com[:/]michaeldwan\/rotta(\.git)?\/?$/.test(entry.url)
  );
};

const describeMarketplace = (entry: Marketplace): string =>
  entry.repo ?? entry.url ?? entry.path ?? entry.source ?? "an unknown source";

/** The last line of a `--json` command's output, parsed, or undefined. */
const lastJsonLine = (stdout: string): Record<string, unknown> | undefined => {
  const line = stdout.trim().split("\n").at(-1);
  try {
    const parsed: unknown = JSON.parse(line ?? "");
    return isRecord(parsed) ? parsed : undefined;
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
const install = async (context: AdapterContext): Promise<StepResult> => {
  const source = marketplaceSource(context.source);
  const done: Array<string> = [];
  const existing = marketplaces(context).find((entry) => entry.name === marketplace);
  if (existing !== undefined && !isFrom(existing, context.source)) {
    claude(context, ["plugin", "marketplace", "remove", marketplace]);
    done.push(`removed the rotta marketplace from ${describeMarketplace(existing)}`);
  }
  if (existing === undefined || !isFrom(existing, context.source)) {
    claude(context, ["plugin", "marketplace", "add", source]);
    done.push(`added the rotta marketplace from ${source}`);
  } else if (context.source.kind === "published") {
    // A checkout's marketplace loads in place; GitHub's is a clone to refresh.
    claude(context, ["plugin", "marketplace", "update", marketplace]);
  }
  const installed = installedPlugin(context);
  if (installed === undefined || installed.enabled === false) {
    // Installing an installed plugin that's disabled enables it.
    claude(context, ["plugin", "install", plugin, "--scope", "user"]);
    done.push(installed === undefined ? `installed ${plugin}` : `enabled ${plugin}`);
  } else {
    const result = lastJsonLine(
      claude(context, ["plugin", "update", plugin, "--scope", "user", "--json"]),
    );
    if (result?.["updateOutcome"] !== "up_to_date") {
      const versions =
        typeof result?.["oldVersion"] === "string" && typeof result["newVersion"] === "string"
          ? ` from ${result["oldVersion"]} to ${result["newVersion"]}`
          : "";
      done.push(`updated ${plugin}${versions}`);
    }
  }
  if (done.length > 0) return { status: "changed", detail: `${done.join("; ")}; ${restart}` };
  const version = installed?.version === undefined ? "" : ` ${installed.version}`;
  return {
    status: "unchanged",
    detail: `${plugin}${version} is installed and current from ${source}`,
  };
};

export const claudeCode: HarnessAdapter = {
  name,
  title: "Claude Code",
  detect: (context) => {
    const program = context.which("claude");
    return program === undefined
      ? { installed: false, reason: "no claude on PATH" }
      : { installed: true, detail: program };
  },
  register: install,
  installSkills: async () => ({
    status: "skipped",
    detail: `the ${plugin} plugin carries /rotta:plan, /rotta:execute and /rotta:triage, installed with the relay`,
  }),
  remove: async (context) => {
    const done: Array<string> = [];
    if (installedPlugin(context) !== undefined) {
      claude(context, ["plugin", "uninstall", plugin, "--scope", "user"]);
      done.push(`uninstalled ${plugin}`);
    }
    if (marketplaces(context).some((entry) => entry.name === marketplace)) {
      claude(context, ["plugin", "marketplace", "remove", marketplace]);
      done.push("removed the rotta marketplace");
    }
    return done.length > 0
      ? { status: "changed", detail: `${done.join("; ")}; restart running Claude Code sessions` }
      : { status: "unchanged", detail: `no ${plugin} plugin or rotta marketplace` };
  },
};
