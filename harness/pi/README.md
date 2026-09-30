# pi-things

A [pi](https://pi.dev) package that integrates the [things](https://github.com/michaeldwan/things) task tracker. It does two things:

- **Context injection** — runs `things prime` and injects its output into the LLM context once at session start, re-injecting after compaction (see `index.ts`).
- **Bundled discovery skills** — ships the three `things` discovery skills (`things-planning`, `things-triage`, `things-execute`) with the package itself.

`index.ts` does the context injection, and its `resources_discover` handler contributes the skills.

## Projects on the things MCP server

The extension picks CLI or MCP per project. A project is on MCP when its `.pi/mcp.json` has a `things` entry under `mcpServers` (not `"enabled": false`); pi reads project config only from `.pi/` in the working directory. In such a project the extension injects no `things prime` (the server's instructions carry the overview) and registers the MCP-backed skills from `skills-mcp/` instead of `skills/`. They have the same names, so `/skill:things-execute <ids>`, `/skill:things-planning` and `/skill:things-triage` still start the procedures; each tells the model to load its topic from the server's `prime` tool (`mcp__things__prime`). Every other project gets exactly the CLI-backed behavior above.

## Install

`things setup pi` materializes this extension into `~/.pi/agent/extensions/things/`. pi auto-discovers any subdir of `~/.pi/agent/extensions/` that has an `index.ts` and a `package.json`, so dropping the tree there registers it — no `pi install`, and setup makes no settings.json mutation. setup does `os.RemoveAll` then `os.CopyFS` on every run, so the dir is refreshed clean and no stale file from a prior install survives. The copy is sourced from the tree baked into the things binary at `go build` time (the `embed-assets` mise task stages `harness/pi/` into `cmd/things/embedded/`), so setup needs no repo checkout.

Confirm with skill autocomplete (`/skill:things-planning`, etc.). The skills carry pi's `scope:"temporary"` — re-discovered each launch, not persisted as enable/disable entries in settings.

## How the skills are bundled

The package manifest declares only the extension:

```json
"pi": {
  "extensions": ["./index.ts"]
}
```

Auto-discovery does not honor a `package.json` `skills` key, so skill registration lives in `index.ts`: a `resources_discover` handler reads each `skills/<name>/SKILL.md` next to the file and returns it as a `skillPath`.

The `skills` and `skills-mcp` directories are git-tracked symlinks to the generated pi skill trees (`../../dist/skills/pi` and `../../dist/skills/pi-mcp`); once `things setup` materializes the extension, they're real copied dirs. The single source of truth is the manifest `prime/manifest.json`; the `embed-assets` mise task runs `scripts/skillgen` to render per-harness SKILL.md pointers into `dist/skills/<harness>/`, and pi gets the `things-`-prefixed tree carrying `--harness pi`, plus `dist/skills/pi-mcp/` for the skills listing `pi` in `mcp_harnesses`. There are no hand-maintained SKILL.md files under `harness/pi`. On a fresh checkout the symlinks dangle until `mise run embed-assets` materializes `dist/skills/`.

## Why marketplace.json is untouched

The repo's `.claude-plugin/marketplace.json` lists the Claude Code plugin. pi needs no marketplace entry: `things setup pi` copies the extension straight into pi's auto-discovery dir. No remote npm or git distribution this cut.
