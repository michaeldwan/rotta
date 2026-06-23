# pi-things

A [pi](https://pi.dev) package that integrates the [things](https://github.com/michaeldwan/things) task tracker. It does two things:

- **Context injection** — runs `things prime` and injects its output into the LLM context once at session start, re-injecting after compaction (see `index.ts`).
- **Bundled discovery skills** — ships the five `things` discovery skills (`things-planning`, `things-triage`, `things-working`, `things-start-project`, `things-execute`) with the package itself.

pi is the first harness to bundle these skills into the package. The claude-code and opencode plugins only inject `things prime` — they don't ship the discovery skills at all. pi gets both from this one extension: `index.ts` does the context injection, and its `resources_discover` handler contributes the skills.

## Install

`things setup pi` materializes this extension into `~/.pi/agent/extensions/things/`. pi auto-discovers any subdir of `~/.pi/agent/extensions/` that has an `index.ts` and a `package.json`, so dropping the tree there registers it — no `pi install`, and steady-state setup makes no settings.json mutation. setup does `os.RemoveAll` then `os.CopyFS` on every run, so the dir is refreshed clean and no stale file from a prior install survives. (Temporary exception: setup runs a one-shot migration that removes the stale things-owned `packages[]` entry left in `~/.pi/agent/settings.json` by the old `pi install` mechanism — removal-only, to be deleted once affected machines have re-run setup; tracked by things `01kvs660hkeb4661gns9zt8ys1`.) The copy is sourced from the tree baked into the things binary at `go build` time (the `embed-assets` mise task stages `harness/pi/` into `cmd/things/embedded/`), so setup needs no repo checkout.

Confirm with skill autocomplete (`/skill:things-planning`, etc.). The skills carry pi's `scope:"temporary"` — re-discovered each launch, not persisted as enable/disable entries in settings.

## How the skills are bundled

The package manifest declares only the extension:

```json
"pi": {
  "extensions": ["./index.ts"]
}
```

Auto-discovery does not honor a `package.json` `skills` key, so skill registration lives in `index.ts`: a `resources_discover` handler reads each `skills/<name>/SKILL.md` next to the file and returns it as a `skillPath`.

The `skills` directory is a git-tracked symlink to the generated pi skill tree (`../../dist/skills/pi`); once `things setup` materializes the extension, it's a real copied dir. The single source of truth is the manifest `prime/manifest.json`; the `embed-assets` mise task runs `scripts/skillgen` to render per-harness SKILL.md pointers into `dist/skills/<harness>/`, and pi gets the `things-`-prefixed tree carrying `--harness pi`. There are no hand-maintained SKILL.md files under `harness/pi`. On a fresh checkout the symlink dangles until `mise run embed-assets` materializes `dist/skills/pi`.

## Why marketplace.json is untouched

The repo's `.claude-plugin/marketplace.json` lists only the claude-code plugin — not even opencode. pi needs no marketplace entry: `things setup pi` copies the extension straight into pi's auto-discovery dir. No remote npm or git distribution this cut.
