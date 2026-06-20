# pi-things

A [pi](https://pi.dev) package that integrates the [things](https://github.com/michaeldwan/agent-tasks) task tracker. It does two things:

- **Context injection** — runs `things prime` and injects its output into the LLM context once at session start, re-injecting after compaction (see `index.ts`).
- **Bundled discovery skills** — ships the five `things` discovery skills (`things-planning`, `things-triage`, `things-working`, `things-start-project`, `things-execute`) with the package itself.

pi is the first harness to bundle these skills into the package. The claude-code and opencode plugins only inject `things prime` — they don't ship the discovery skills at all. pi declares them in its package manifest, so a single `pi install` wires up both context injection and the skills.

## Install

Local-path install only for now:

```bash
pi install -l ./plugins/pi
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

`./skills` is a git-tracked symlink to the repo's top-level `skills/` directory (`../../skills`). The repo `skills/` dir is the single source of truth — the same SKILL.md files the claude-code and opencode integrations use. Local-path install reads resources from disk without copying, so pi resolves the skills through the symlink. There are no duplicated SKILL.md files under `plugins/pi`.

## Why marketplace.json is untouched

The repo's `.claude-plugin/marketplace.json` lists only the claude-code plugin — not even opencode. pi follows the same local-install precedent rather than adding a marketplace entry. Distribution here is `pi install -l ./plugins/pi` only; no remote npm or git distribution this cut.
