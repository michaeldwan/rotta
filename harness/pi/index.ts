/**
 * pi rotta extension
 *
 * Registers the `rotta` MCP server for every session: a stdio server running
 * the rotta CLI's relay, `rotta mcp --harness pi`, which pi starts in the
 * session's directory. The relay finds the session's server, project and
 * sign-in itself, from the rotta config file `rotta setup` wrote, so a session
 * in any directory gets the tools, and a call it can't place says what's
 * missing and how to fix it. The command is the one `rotta setup` recorded
 * as the config file's `relay`, an absolute path since the CLI may not be on
 * pi's PATH, with its arguments, then `mcp --harness pi`. Without one it can
 * run, the extension registers no server and says once what's wrong, to run
 * `rotta setup`, and how to install the CLI.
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

import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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

/** The command that starts the relay, as `rotta setup` recorded it, before `mcp --harness pi`. */
export interface RelayRecord {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
}

/** The ways to install the CLI, as the rotta package's launcher names them (packages/cli/bin/rotta). */
const install =
  "`curl -fsSL https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh | sh`, " +
  "`npm install -g rotta`, `mise use -g github:michaeldwan/rotta`, " +
  "or a download from https://github.com/michaeldwan/rotta/releases/latest";

const runSetup =
  "Run `rotta setup` in a terminal, then start a new session or run /reload. " +
  `Install or upgrade the rotta CLI first if needed: ${install}.`;

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The record in the plain `relay` file setup writes beside the config file,
 * as a `command=<path>` line and one `arg=<value>` line per argument, or
 * undefined when there's no file or it names no command.
 */
function relayFileRecord(file: string): RelayRecord | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  const command = lines.find((line) => line.startsWith("command="))?.slice("command=".length);
  if (!command) return undefined;
  const args = lines
    .filter((line) => line.startsWith("arg="))
    .map((line) => line.slice("arg=".length));
  return { command, args };
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * The relay's command as `rotta setup` recorded it in the config file's
 * `relay`, or what's wrong and how to fix it: no config file, no record, the
 * `{node, cli}` record an older rotta's setup wrote, or a recorded command,
 * or an argument naming a file (a checkout's script run under Node), that's
 * gone. When the config file isn't valid JSON, the same command comes from
 * the `relay` file setup writes beside it, so the relay still starts and
 * reports the invalid file itself.
 */
export function recordedRelay(
  env: NodeJS.ProcessEnv = process.env,
): RelayRecord | { readonly problem: string } {
  const config = configFile(env);
  let text: string;
  try {
    text = readFileSync(config, "utf8");
  } catch {
    return { problem: `rotta isn't set up on this machine: ${config} doesn't exist. ${runSetup}` };
  }
  // The file the record comes from.
  let file = config;
  let relay: unknown;
  try {
    relay = (JSON.parse(text) as { relay?: unknown } | null)?.relay;
  } catch {
    file = join(dirname(config), "relay");
    relay = relayFileRecord(file);
    if (relay === undefined) {
      return {
        problem: `${config} isn't valid JSON. Fix it, then run \`rotta setup\` in a terminal and start a new session or run /reload.`,
      };
    }
  }
  const { command, args, node, cli } = (relay ?? {}) as Record<string, unknown>;
  if (command === undefined && (node !== undefined || cli !== undefined)) {
    return {
      problem: `${file} holds the relay record of an older rotta CLI, which this extension doesn't run. ${runSetup}`,
    };
  }
  if (
    typeof command !== "string" ||
    !isAbsolute(command) ||
    (args !== undefined && !isStringList(args))
  ) {
    return {
      problem: `${file} doesn't record the command that starts the rotta relay. ${runSetup}`,
    };
  }
  const gone = [command, ...(args ?? [])].find((path) => isAbsolute(path) && !existsSync(path));
  if (gone !== undefined) {
    return {
      problem: `${gone}, which ${file} records to start the rotta relay, isn't there any more (moved or upgraded?). ${runSetup}`,
    };
  }
  if (!isExecutableFile(command)) {
    return {
      problem: `${command}, which ${file} records to start the rotta relay, isn't a program this user can run. ${runSetup}`,
    };
  }
  return { command, ...(args === undefined ? {} : { args }) };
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
  relay: RelayRecord,
  session: string | undefined,
  model: ModelRef,
): McpServerConfig {
  return {
    type: "stdio",
    command: relay.command,
    args: [...(relay.args ?? []), "mcp", "--harness", "pi"],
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
    const relay = recordedRelay();
    if ("problem" in relay) {
      if (!warned) {
        warned = true;
        const message = `rotta: this session has no rotta tools. ${relay.problem}`;
        // Print and JSON modes have no UI to notify, and their stdout is the answer.
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else process.stderr.write(`${message}\n`);
      }
      return;
    }
    const config = relayServer(relay, ctx.sessionManager.getSessionId(), model);
    const key = JSON.stringify(config);
    if (key === registered) return;
    registered = key;
    pi.registerMcpServer("rotta", config);
  };

  pi.on("session_start", (_event, ctx) => register(ctx, ctx.model));
  pi.on("model_select", (event, ctx) => register(ctx, event.model));
  pi.on("resources_discover", () => ({ skillPaths: skillPaths(), promptPaths: promptPaths() }));
}
