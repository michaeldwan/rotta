/**
 * pi things extension
 *
 * A session opts in to things by setting `THINGS_PROJECT` to the project's
 * name. The extension then registers the `things` MCP server, at
 * `THINGS_MCP_URL` (default `http://127.0.0.1:7720/mcp`) with the project in
 * the `X-Things-Project` header, and adds the things procedures: the
 * `things-plan`, `things-execute` and `things-triage` skills, and the
 * `/things-plan`, `/things-execute` and `/things-triage` commands (prompt
 * templates). Each tells the model to load its procedure from the server's
 * `prime` tool. Without `THINGS_PROJECT` it registers nothing.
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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const here = dirname(fileURLToPath(import.meta.url));

const DEFAULT_MCP_URL = "http://127.0.0.1:7720/mcp";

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
 * The path of the copy that claimed this process, shared by every copy pi
 * loads. Holding the path rather than a flag lets the same copy claim it again
 * on `/reload`.
 */
const owner = Symbol.for("things.pi.extension");

export default function (pi: ExtensionAPI) {
  if (!process.env.THINGS_PROJECT) return;
  const shared = globalThis as { [owner]?: string };
  shared[owner] ??= here;
  if (shared[owner] !== here) return;

  pi.registerMcpServer("things", {
    type: "http",
    url: process.env.THINGS_MCP_URL || DEFAULT_MCP_URL,
    // pi lists the server in its system prompt with this sentence, and tool
    // search ranks the server's tools by it.
    description:
      "This project's notes, tasks and plans: read, file, close and claim work, and load the procedures for planning, building and review with the prime tool.",
    // pi resolves header values as templates: `$NAME` and `${NAME}` expand, and
    // a leading `!` runs a command. Naming the variable passes its value through
    // as written.
    headers: { "X-Things-Project": "${THINGS_PROJECT}" },
  });

  pi.on("resources_discover", () => ({ skillPaths: skillPaths(), promptPaths: promptPaths() }));
}
