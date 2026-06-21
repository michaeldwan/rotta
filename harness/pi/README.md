# pi-things

A [pi](https://pi.dev) package that integrates the [things](https://github.com/michaeldwan/things) task tracker. It does two things:

- **Context injection** — runs `things prime` and injects its output into the LLM context once at session start, re-injecting after compaction (see `index.ts`).
- **Bundled discovery skills** — ships the five `things` discovery skills (`things-planning`, `things-triage`, `things-working`, `things-start-project`, `things-execute`) with the package itself.

pi is the first harness to bundle these skills into the package. The claude-code and opencode plugins only inject `things prime` — they don't ship the discovery skills at all. pi declares them in its package manifest, so a single `pi install` wires up both context injection and the skills.

## Install

Local-path install only for now:

```bash
pi install -l ./harness/pi
```

`-l` writes to project settings (`.pi/settings.json`), so the package loads for anyone who trusts the project. Once the project is trusted, pi loads the extension and the five skills on startup. Confirm with `pi config` (skills appear as enable/disable entries) or skill autocomplete (`/skill:things-planning`, etc.).

## How the skills are bundled

The package manifest in `package.json` points at a local `skills` directory:

```json
"pi": {
  "extensions": ["./index.ts"],
  "skills": ["./skills"]
}
```

`./skills` is a git-tracked symlink to the generated pi skill tree (`../../dist/skills/pi`). The single source of truth is the manifest `prime/manifest.json`; the `embed-assets` mise task runs `scripts/skillgen` to render per-harness SKILL.md pointers into `dist/skills/<harness>/`, and pi gets the `things-`-prefixed tree carrying `--harness pi`. Local-path install reads resources from disk without copying, so pi resolves the skills through the symlink. There are no hand-maintained SKILL.md files under `harness/pi`. Because the tree is a build artifact (gitignored `dist/`), run `mise run embed-assets` before `things setup pi` on a fresh checkout.

## Why marketplace.json is untouched

The repo's `.claude-plugin/marketplace.json` lists only the claude-code plugin — not even opencode. pi follows the same local-install precedent rather than adding a marketplace entry. Distribution here is `pi install -l ./harness/pi` only; no remote npm or git distribution this cut.
