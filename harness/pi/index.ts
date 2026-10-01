/**
 * pi things extension
 *
 * Adds the things procedures to pi (https://pi.dev) in a project whose
 * `.pi/mcp.json` names a `things` MCP server: the `things-plan`,
 * `things-execute` and `things-triage` skills, and the `/things-plan`,
 * `/things-execute` and `/things-triage` commands (prompt templates). Each tells
 * the model to load its procedure from the server's `prime` tool. pi itself
 * connects the server from `.pi/mcp.json`; this extension adds nothing in a
 * project without one.
 *
 * Registration goes through `resources_discover` rather than the package
 * manifest's `skills` and `prompts` keys, so it can depend on the project.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * True when the project at cwd names a things MCP server in `.pi/mcp.json`. An
 * entry with `enabled: false` doesn't count: pi keeps it without connecting, so
 * the session has no things tools. A missing or unparseable file means no.
 */
function usesThingsMcp(cwd: string): boolean {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(cwd, ".pi", "mcp.json"), "utf8"));
  } catch {
    return false;
  }
  const servers = (config as { mcpServers?: unknown } | null)?.mcpServers;
  if (typeof servers !== "object" || servers === null) return false;
  const entry = (servers as Record<string, unknown>)["things"];
  if (typeof entry !== "object" || entry === null) return false;
  return (entry as { enabled?: unknown }).enabled !== false;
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

export default function (pi: ExtensionAPI) {
  pi.on("resources_discover", (event) =>
    usesThingsMcp(event.cwd) ? { skillPaths: skillPaths(), promptPaths: promptPaths() } : {},
  );
}
