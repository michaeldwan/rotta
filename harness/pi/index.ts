/**
 * pi things extension
 *
 * Integrates the things task tracker with pi (https://pi.dev): runs
 * `things prime` and injects its output into the LLM context once at session
 * start, and re-injects after compaction. Uses AVAILABILITY_HINT when things
 * runs but fails; skips silently when the binary is absent.
 *
 * Per project, a session reaches things either through the CLI (above) or
 * through the things MCP server. A project is on MCP when its `.pi/mcp.json`
 * has a `things` entry under `mcpServers` (pi reads project config only from
 * `.pi/` in the working directory). There the extension injects nothing, since
 * the server's instructions carry the overview, and registers the MCP-backed
 * skills (skills-mcp/), which load their procedure from the server's `prime`
 * tool, in place of the CLI-backed ones (skills/). Both trees use the same
 * skill names, so `/skill:things-execute` works either way.
 *
 * ── API choices (pinned by the scaffold unit, verified against the bundled
 *    pi 0.79.6 docs and SDK type defs) ──────────────────────────────────────
 *
 * Injection: the `before_agent_start` hook, returning `{ message }`. This
 * stores a persistent message in the session and sends it to the LLM without
 * forcing a turn (see extensions.md). `session_start` only exposes
 * `ctx.ui.notify` (no message return), and `pi.sendMessage` triggers a turn —
 * both wrong for passive one-time context.
 *
 * De-dup: `before_agent_start` fires on every prompt, so a guard keeps the
 * injection to once per "segment". The guard is a custom session entry
 * (`pi.appendEntry`), which persists across reloads and does NOT enter the LLM
 * context (session-manager.d.ts: CustomEntry). The rule: inject when no
 * `things-primed` marker has been appended *since the latest compaction*. A
 * compaction entry landing after our marker re-arms injection — that is the
 * re-injection after `/compact`. A single code path (the `before_agent_start`
 * guard) owns injection; no separate `session_compact` handler is needed.
 *
 * exec semantics: `pi.exec` spawns with `shell: false`, so a missing binary
 * surfaces as ENOENT -> `{ code: 1, stdout: "", stderr: "" }` (exec.js +
 * child-process.js).
 * The discriminator is therefore output, not the code: a nonzero exit with
 * empty stdout and stderr means the binary could not run (absent) -> skip
 * silently; a nonzero exit that produced stderr means things ran and complained
 * (installed but not usable here) -> inject AVAILABILITY_HINT.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getLatestCompactionEntry,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const PRIMED_MARKER = "things-primed";

const AVAILABILITY_HINT =
  "things task tracker is installed but not initialized for this project. " +
  "To set up task tracking, run `things` in the project root.";

/**
 * True when the project at cwd names a things MCP server in `.pi/mcp.json`. An
 * entry with `enabled: false` doesn't count: pi keeps it without connecting, so
 * the session has no things tools. A missing or unparseable file means CLI.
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

/** True when nothing has primed the context since the latest compaction. */
function shouldInject(ctx: ExtensionContext): boolean {
  const entries = ctx.sessionManager.getEntries();
  const compaction = getLatestCompactionEntry(entries);
  const cutoff = compaction ? entries.indexOf(compaction) : -1;
  const primed = entries.some(
    (entry, i) =>
      i > cutoff && entry.type === "custom" && entry.customType === PRIMED_MARKER,
  );
  return !primed;
}

/** Run `things prime`; return the content to inject, or undefined to skip. */
async function primeContent(pi: ExtensionAPI): Promise<string | undefined> {
  let result;
  try {
    result = await pi.exec("things", ["prime"]);
  } catch {
    // pi.exec resolves (not rejects) on a missing binary, but guard anyway so a
    // things tooling failure can never break the agent turn.
    return undefined;
  }

  if (result.code === 0) {
    const text = result.stdout.trim();
    return text || undefined;
  }

  return result.stdout.trim() || result.stderr.trim()
    ? AVAILABILITY_HINT
    : undefined;
}

/**
 * The bundled discovery skills sit next to this file: the CLI-backed ones under
 * skills/ and the MCP-backed ones under skills-mcp/ (symlinks to dist/skills/pi
 * and dist/skills/pi-mcp in-repo; real dirs once materialized). Auto-discovery
 * does not honor package.json pi.skills, so we register each <subdir>/SKILL.md
 * of the project's tree as a resources_discover skillPath. readdirSync rather
 * than a hardcoded list, so a new skill skillgen emits rides along
 * automatically.
 */
function skillPaths(tree: "skills" | "skills-mcp"): string[] {
  const skillsDir = join(dirname(fileURLToPath(import.meta.url)), tree);
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(skillsDir, entry.name, "SKILL.md"));
}

export default function (pi: ExtensionAPI) {
  pi.on("resources_discover", (event) => ({
    skillPaths: skillPaths(usesThingsMcp(event.cwd) ? "skills-mcp" : "skills"),
  }));

  pi.on("before_agent_start", async (_event, ctx) => {
    if (usesThingsMcp(ctx.cwd)) return;
    if (!shouldInject(ctx)) return;

    const content = await primeContent(pi);
    if (!content) return;

    // Append the marker even when the result is the availability hint, so the
    // hint also injects only once per segment.
    pi.appendEntry(PRIMED_MARKER);

    return {
      message: {
        customType: "things-prime",
        content,
        display: true,
      },
    };
  });
}
