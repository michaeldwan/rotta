/**
 * pi rotta extension
 *
 * Registers the `rotta` MCP server for every session: a stdio server running
 * the rotta CLI's relay, `rotta mcp --harness pi`, which pi starts in the
 * session's directory. The relay finds the session's server, project and
 * sign-in itself, from the rotta config file `rotta setup` wrote, so a session
 * in any directory gets the tools, and a call it can't place says what's
 * missing and how to fix it. The command is the absolute Node and CLI paths
 * `rotta setup` recorded as the config file's `relay`, since the CLI may not
 * be on pi's PATH. When the recorded Node is gone, as after an upgrade, it
 * runs the CLI on the Node running pi, or when pi isn't running on Node, the
 * `node` on PATH. Without a CLI, the extension registers
 * no server and says once to run `rotta setup`.
 *
 * pi gives a stdio server its own environment, which holds no session or
 * model, so the extension adds them: `PI_SESSION_ID`, pi's session id, and
 * `PI_PROVIDER` and `PI_MODEL`, the current model, the variables pi gives its
 * shell commands. The relay records each write with them. pi reads a server's
 * environment when it starts the server, so the server is registered on
 * `session_start`, once the session and model are known, and again on
 * `model_select`, which restarts it with the new model. A new, resumed or
 * forked session reloads the extension, which registers it again.
 *
 * It also adds the rotta procedures in every directory: the `rotta-plan`,
 * `rotta-execute` and `rotta-triage` skills, and the `/rotta-plan`,
 * `/rotta-execute` and `/rotta-triage` commands (prompt templates). Each
 * tells the model to load its procedure from the server's `prime` tool. They
 * go through `resources_discover` rather than the package manifest's `skills`
 * and `prompts` keys, so only the copy that claimed the session adds them.
 *
 * pi loads a local package once per path, so a worktree's copy loaded with
 * `pi -e ./harness/pi` runs beside the one `rotta setup` installed. pi throws
 * when a second extension registers the same MCP server name, so the first
 * copy to load (the `-e` one) claims the session and any other copy adds
 * nothing.
 */

import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
  McpServerConfig,
} from "@earendil-works/pi-coding-agent";

const here = dirname(fileURLToPath(import.meta.url));

/** Each `skills/<name>/SKILL.md` next to this file. */
function skillPaths(): string[] {
  const dir = join(here, "skills");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name, "SKILL.md"));
}

/** Each `prompts/<command>.md` next to this file. */
function promptPaths(): string[] {
  const dir = join(here, "prompts");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(dir, name));
}

/** The rotta config file: `$XDG_CONFIG_HOME/rotta/config.json`, else `~/.config/rotta/config.json`. */
export function configFile(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg && isAbsolute(xdg) ? xdg : join(env["HOME"] || homedir(), ".config");
  return join(base, "rotta", "config.json");
}

/** Whether this process is Node, rather than Bun or a binary built with it. */
const runsOnNode = (): boolean =>
  process.versions.bun === undefined && /^node(\.exe)?$/.test(basename(process.execPath));

/** The first executable `node` on `PATH`, or undefined. */
const nodeOnPath = (env: NodeJS.ProcessEnv): string | undefined => {
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, "node");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
};

/** The Node and CLI paths that start the relay. */
export interface RelayPaths {
  readonly node: string;
  readonly cli: string;
}

const runSetup = "Run `rotta setup` (install the CLI first with `npm install -g rotta`)";

/**
 * The Node and CLI paths in the plain `relay` file setup writes beside the
 * config file, as `node=<path>` and `cli=<path>` lines, or undefined.
 */
function relayFilePaths(
  file: string,
): { node?: string | undefined; cli?: string | undefined } | undefined {
  let text: string;
  try {
    text = readFileSync(join(dirname(file), "relay"), "utf8");
  } catch {
    return undefined;
  }
  const value = (key: string) =>
    text
      .split("\n")
      .find((line) => line.startsWith(`${key}=`))
      ?.slice(key.length + 1);
  return { node: value("node"), cli: value("cli") };
}

/**
 * The relay's command as `rotta setup` recorded it in the config file's
 * `relay`, or why there's none to run: no config file, no record, or a
 * recorded path that's gone, as after Node is upgraded. When the config file
 * isn't valid JSON, the same paths come from the `relay` file setup writes
 * beside it, so the relay still starts and reports the invalid file itself.
 */
export function relayPaths(
  env: NodeJS.ProcessEnv = process.env,
  onNode: boolean = runsOnNode(),
): RelayPaths | { readonly problem: string } {
  const file = configFile(env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { problem: `rotta isn't set up on this machine: ${file} doesn't exist. ${runSetup}` };
  }
  let relay: unknown;
  try {
    relay = (JSON.parse(text) as { relay?: unknown } | null)?.relay;
  } catch {
    relay = relayFilePaths(file);
    if (relay === undefined) {
      return { problem: `${file} isn't valid JSON. Fix it, then run \`rotta setup\`` };
    }
  }
  const { node, cli } = (relay ?? {}) as { node?: unknown; cli?: unknown };
  if (typeof node !== "string" || typeof cli !== "string") {
    return { problem: `${file} doesn't say where the rotta CLI is. ${runSetup}` };
  }
  const there = (path: string) => isAbsolute(path) && existsSync(path);
  // After Node is upgraded the recorded one may be gone, while the CLI is
  // still there: run it on the Node running pi, when pi runs on Node, else
  // the `node` on PATH.
  const fallback = there(node) ? undefined : onNode ? process.execPath : nodeOnPath(env);
  const gone = [fallback ?? node, cli].find((path) => !there(path));
  if (gone !== undefined) {
    return {
      problem: `${gone}, which ${file} names to start rotta, isn't there. Run \`rotta setup\` again`,
    };
  }
  return { node: fallback ?? node, cli };
}

/**
 * The value as pi passes it on literally. pi expands `$NAME` and `${NAME}`
 * in an MCP server's environment values, and runs one starting with `!` as a
 * command: `$$` and `$!` stand for a literal `$` and `!`.
 */
export function literal(value: string): string {
  const escaped = value.replaceAll("$", () => "$$");
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

export type ModelRef = { readonly provider: string; readonly id: string } | undefined;

/**
 * The `rotta` server's registration for a session: the relay, with the
 * session id and model in its environment. An unknown value is registered
 * empty, which the relay reads as unset, so a pi started from another pi's
 * shell doesn't pass on the outer session's.
 */
export function relayServer(
  paths: RelayPaths,
  session: string | undefined,
  model: ModelRef,
): McpServerConfig {
  return {
    type: "stdio",
    command: paths.node,
    args: [paths.cli, "mcp", "--harness", "pi"],
    env: {
      PI_SESSION_ID: literal(session ?? ""),
      PI_PROVIDER: literal(model?.provider ?? ""),
      PI_MODEL: literal(model?.id ?? ""),
    },
    // pi lists the server in its system prompt with this sentence, and tool
    // search ranks the server's tools by it.
    description:
      "This project's notes, tasks and plans: read, file, close and claim work, and load the procedures for planning, building and review with the prime tool.",
  };
}

/**
 * The path of the copy that claimed this process, shared by every copy pi
 * loads. Holding the path rather than a flag lets the same copy claim it again
 * on `/reload`.
 */
const owner = Symbol.for("rotta.pi.extension");

export default function (pi: ExtensionAPI) {
  const shared = globalThis as { [owner]?: string };
  shared[owner] ??= here;
  if (shared[owner] !== here) return;

  // Registering again restarts the server, so only a change registers.
  let registered: string | undefined;
  let warned = false;
  const register = (ctx: ExtensionContext, model: ModelRef) => {
    const paths = relayPaths();
    if ("problem" in paths) {
      if (!warned) {
        warned = true;
        const message = `rotta: ${paths.problem}, and start a new session or run /reload. Until then this session has no rotta tools.`;
        // Print and JSON modes have no UI to notify, and their stdout is the answer.
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else process.stderr.write(`${message}\n`);
      }
      return;
    }
    const config = relayServer(paths, ctx.sessionManager.getSessionId(), model);
    const key = JSON.stringify(config);
    if (key === registered) return;
    registered = key;
    pi.registerMcpServer("rotta", config);
  };

  pi.on("session_start", (_event, ctx) => register(ctx, ctx.model));
  pi.on("model_select", (event, ctx) => register(ctx, event.model));
  pi.on("resources_discover", () => ({ skillPaths: skillPaths(), promptPaths: promptPaths() }));
}
