/**
 * pi things extension
 *
 * A session's project is `THINGS_PROJECT` when set; else, in the session's
 * directory, the `things.project` git config, else the repository name from
 * the `origin` remote's URL. With a project and `THINGS_MCP_URL` set, the
 * extension registers the `things` MCP server at that URL, with the project
 * in the `X-Things-Project` header, and adds the things procedures: the `things-plan`, `things-execute`
 * and `things-triage` skills, and the `/things-plan`, `/things-execute` and
 * `/things-triage` commands (prompt templates). Each tells the model to load
 * its procedure from the server's `prime` tool. Without a project it registers
 * nothing. With a project and no `THINGS_MCP_URL` it registers nothing and says
 * so once, since there's no server to find without it.
 *
 * The server records who made each write from `X-Things-Host`, the machine
 * (`THINGS_HOST`, else the hostname up to its first dot), `X-Things-Session`,
 * pi's session id, and `X-Things-Model`, the current model as `provider/id`.
 * pi resolves header values when it connects, so the server is registered on
 * `session_start`, once the session and model are known, and registered again
 * whenever either changes, which reconnects it.
 *
 * Skills and prompts go through `resources_discover` rather than the package
 * manifest's `skills` and `prompts` keys, so they can depend on the opt-in.
 *
 * pi loads a local package once per path, so a worktree's copy loaded with
 * `pi -e ./harness/pi` runs beside the one installed from the main checkout.
 * pi throws when a second extension registers the same MCP server name, so the
 * first copy to load (the `-e` one) claims the session and any other copy adds
 * nothing.
 */

import { readdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { projectFor } from "./project.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** The things server's MCP URL, `THINGS_MCP_URL`, or undefined when unset or blank. */
function serverUrl(): string | undefined {
  return process.env.THINGS_MCP_URL?.trim() || undefined;
}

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

/**
 * The value as a literal header value, or undefined when nothing is left. A
 * header value can't hold control characters, and fetch refuses characters
 * outside Latin-1, so only printable ASCII is kept, up to 200 characters. pi
 * expands `$NAME` in a header value and runs one starting with `!` as a
 * command: `$$` and `$!` stand for a literal `$` and `!`.
 */
function headerValue(value: string | undefined): string | undefined {
  const clean = value
    ?.replace(/[^\x20-\x7e]/g, "")
    .trim()
    .slice(0, 200);
  if (!clean) return undefined;
  const escaped = clean.replaceAll("$", () => "$$");
  return escaped.startsWith("!") ? `$${escaped}` : escaped;
}

/** This machine: `THINGS_HOST`, else the hostname without its domain, which can change with the network. */
function host(): string | undefined {
  return headerValue(process.env.THINGS_HOST || hostname().split(".")[0]);
}

type ModelRef = { provider: string; id: string } | undefined;

/**
 * The path of the copy that claimed this process, shared by every copy pi
 * loads. Holding the path rather than a flag lets the same copy claim it again
 * on `/reload`.
 */
const owner = Symbol.for("things.pi.extension");

export default function (pi: ExtensionAPI) {
  const shared = globalThis as { [owner]?: string };
  shared[owner] ??= here;
  if (shared[owner] !== here) return;

  // Registering again reconnects the server, so only a change registers.
  let registered: string | undefined;
  let warned = false;
  const register = (ctx: ExtensionContext, model: ModelRef) => {
    const project = headerValue(projectFor(ctx.cwd));
    if (!project) return;
    const url = serverUrl();
    if (!url) {
      if (!warned) {
        warned = true;
        ctx.ui.notify(
          "things: THINGS_MCP_URL isn't set, so this session has no things server or commands. Set it to your server's MCP URL and start a new session.",
          "warning",
        );
      }
      return;
    }
    const headers: Record<string, string> = { "X-Things-Project": project };
    const parts = {
      "X-Things-Host": host(),
      "X-Things-Session": headerValue(ctx.sessionManager.getSessionId()),
      "X-Things-Model": headerValue(model && `${model.provider}/${model.id}`),
    };
    for (const [name, value] of Object.entries(parts)) if (value) headers[name] = value;
    const key = JSON.stringify(headers);
    if (key === registered) return;
    registered = key;
    pi.registerMcpServer("things", {
      type: "http",
      url,
      // pi lists the server in its system prompt with this sentence, and tool
      // search ranks the server's tools by it.
      description:
        "This project's notes, tasks and plans: read, file, close and claim work, and load the procedures for planning, building and review with the prime tool.",
      headers,
    });
  };

  pi.on("session_start", (_event, ctx) => register(ctx, ctx.model));
  pi.on("model_select", (event, ctx) => register(ctx, event.model));
  pi.on("resources_discover", (event) =>
    projectFor(event.cwd) && serverUrl()
      ? { skillPaths: skillPaths(), promptPaths: promptPaths() }
      : {},
  );
}
