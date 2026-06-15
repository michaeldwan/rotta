# Vision — md's working notes

A personal thinking space for steering `things`. **Not** a reference doc, and
deliberately not wired into the agent workflow: not in AGENTS.md, not in the
README doc table, not loaded into context. Messy, living, mine. Nothing here is a
commitment or a source of truth — it's the notepad for deciding what `things`
should become. It's allowed to be stale; staleness is fine in a scratchpad.

## North star

`things` today is a task store for one repo and its agents. The longer arc that
the current design is deliberately shaped to keep reachable:

- Bridge personal and work machines without ever leaking across the firewall.
- Drive headless agents over chat (Telegram / iMessage / Slack): "what's next on
  the website?", "file a task to upgrade home assistant."
- Gateway to existing systems (Apple Reminders, Obsidian, Things, work-internal
  trackers) — sync a *slice* into each, not the whole DB.
- Read-mostly phone client for triage and quick capture.

Whether any of these is worth building is open. They're listed because the
local-first, filter-per-backend, property-model shape only earns its complexity
if some of them actually happen — so they're the test for "is this complexity
paying rent?"

## Why not the alternatives

What `things` is steering away from — each existing option has at least one
disqualifying friction:

- **Markdown files in a repo** — no structure, can't be queried, rot under plan
  changes.
- **GitHub Issues / Jira / Linear** — third-party services; unusable air-gapped
  or regulated; don't follow you across the personal/work boundary.
- **Things / Reminders** — personal-task systems with no dependencies,
  hierarchies, or agent workflows; locked to one ecosystem.
- **Beads / Beans** — the closest competitor, and the sharpest contrast:
  project-scoped storage (no global view), branch-coupled (no clean worktree
  story), no way to keep data out of public repos, and every task is an island
  (no inherited plan context). The inherited-context primitive is the direct
  answer to that last one.

## Precedents

Where the data shape comes from:

- **[atuin](https://github.com/atuinsh/atuin)** — flat history table,
  context-aware queries, no project hierarchy. (Why `things` is flat tables +
  derived scope, not a project tree.)
- **[Obsidian Bases](https://help.obsidian.md/bases)** — flexible per-item
  properties with config-driven affordances on known keys. (Why metadata is a
  uniform property bag with facets, not fixed columns.)

## Candidate directions

Parking lot. Promote to `things` as `subtype=idea` when one gets real.

- Connector / gateway backends (Reminders, Obsidian, …)
- Headless chat agent + the API surface it needs
- Multiplayer / team-shared slices
- Search (SQLite FTS5)
- Multi-project context-awareness across N repos at once

## Open tensions

### Scratchpad vs. source of truth — which *time*?

A dev's notepad is worthless as posterity; only the outcome (shipped code, docs,
`git`) deserves to last. `things` should agree. But "over time" hides two
horizons:

- **Live window (now → ship):** continuity across forgetful agent sessions is the
  whole product — plan-rot, inherited context, `ready`-as-a-query. Here `things`
  *must* be the source of truth.
- **Posterity (after ship):** the notepad gets thrown out. Terminal records
  purgeable; no decisions-as-sediment.

Misfocus to watch — machinery serving posterity, not the live window: the audit
log retained/synced forever, the reflex never to hard-delete, treating closed
work as a permanent ledger.

**Open question: how aggressively should `things` forget?** What is the disposal
story once a plan ships? (Auto-purge terminal records after N days? On merge?
Never sync the audit log? Decide the forgetting before building more remembering.)

### The name

"things" is a placeholder — kept only to free up generic nouns (`item`, `entity`,
`record`, `entry`) for use inside the data model. The real name wants:

- **Novelty over accuracy** — generic-and-accurate (`item`, `record`) loses to
  specific-and-memorable (cf. `tweet` vs `post`, `bean` vs `issue`). The word
  does branding work.
- **Short to type as a CLI** (3–6 chars).
- **Searchable** — distinct enough that the project is findable.
- **Evocative of the agent-first, personal-task-system shape**, not "yet another
  issue tracker."
- **Singular consistency** — tool name and entity name shouldn't fight.

Not bike-shedding: the name shapes the mental model and the marketing surface.
Worth an evening.
