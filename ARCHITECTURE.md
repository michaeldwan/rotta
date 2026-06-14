# things — architecture

A structured, queryable, syncable replacement for "markdown files in a repo,"
built for agents and humans working together across machines, projects, and
contexts.

Working name: **things** (placeholder; real name TBD).

---

## What this is

A local-first task and knowledge system whose primary user is an AI agent and
whose secondary user is the human driving that agent. One SQLite database per
machine holds everything; a flexible property model lets queries answer "what
should I see right now?" based on the current context (directory, repo,
worktree, scope).

**Precedents:** the data shape borrows from
[atuin](https://github.com/atuinsh/atuin) (flat history table, context-aware
queries, no project hierarchy) and from
[Obsidian Bases](https://help.obsidian.md/bases) (flexible per-item properties
with config-driven UI affordances on known keys).

**Stepping stone, not destination.** v1 is intentionally small. The bigger
ambition — a personal system that bridges work and personal machines, drives
headless agents over chat, and connects to existing task systems (Reminders,
Obsidian, Things) as gateways — is what the abstractions are designed to grow
into. Scope discipline in v1 exists to keep that path open, not to deny it.

It exists because every existing option has at least one disqualifying friction:

- **Markdown files in a repo** lose structure, can't be queried, rot under plan
  changes.
- **GitHub Issues / Jira / Linear** require third-party services, can't be used
  in air-gapped or regulated contexts, don't follow you across personal/work
  boundaries.
- **Things / Reminders** are personal-task systems; they don't model
  dependencies, hierarchies, or agent workflows, and they're locked to one
  ecosystem.
- **Beads / Beans** are close but: project-scoped storage (no global view),
  branch-coupled (no clean worktree story), no support for keeping data out of
  public repos, and they treat each task as an island (no inherited plan
  context).

## What this is not

- **Not a memory system.** No RAG, no embeddings, no learned context. Items are
  explicitly written by humans or agents.
- **Not a time-management tool.** No today/evening/scheduled. Priority and
  dependency order are how attention is directed.
- **Not multiplayer-first.** Designed for me + my agents. Multiplayer (team
  sharing) is plausible-future and the design should not buckle, but it is not a
  v1 requirement.
- **Not a Jira clone.** No sprints, no story points, no workflows, no roles.

---

## Workflows it serves

In order of frequency:

1. **Focused feature work in a worktree.** Start a worktree for an epic or
   feature. Plan with an agent. Children of the plan become units of work.
   Sessions come and go; the plan and its state persist. When the work merges,
   the plan can be archived or converted to a log. Tangential things discovered
   during the work flow up to the project, not lost.

2. **Long-lived personal projects.** A multi-month or multi-year project (a
   game, a homelab, a website). Has a roadmap, milestones, ongoing bugs and
   ideas. Things discovered mid-work get filed against the project, not
   derailing the current session.

3. **Cross-machine, cross-context coordination.** Personal machine, work
   machine, possibly a phone or chat agent. Each context sees the slice
   appropriate to it; nothing crosses the firewall between personal and work.

4. **Agent-driven execution.** Agents claim work, log progress, mark done. The
   human reviews, plans, redirects. The tool is the structured medium they
   share.

### The motivating pain: plan-rot

The central problem this tool exists to solve is the loop that happens when
plans and the work that fulfills them are disconnected:

1. You start a worktree and ask an agent to plan feature XYZ.
2. You discuss; a plan emerges. It lives in session memory, or in a
   `docs/plans/*.md` file, or scattered across several beans/beads issues.
3. Mid-execution, prerequisite ZED is discovered. ZED gets done.
4. The plan still implies ZED is ahead. Agents in later sessions follow the
   stale plan as a mandate.
5. Every new session re-litigates "what's next?" because no artifact captures
   "ZED is done, plan has advanced, here's the actual state."
6. You repeatedly hand-feed context: "we just finished ZED, we're working on
   THIS, give me a prompt for a fresh session."

This loop is the single biggest source of friction in agent-driven work today.
The plan-as-context-inheritance behavior (see "Plans are first-class" below)
exists specifically to fix it: the plan body is a living artifact whose
children are real work units, and an agent picking up any child sees the
current plan automatically.

---

## Data model

Three core tables. Flat. No projects, areas, or hierarchies stored as columns.

### `things`

```
id          ulid, primary key
title       text
body        text          -- markdown; merged 3-way on sync conflict
status      text          -- observed | planned | active | submitted | done | canceled
created_at  timestamp
updated_at  timestamp
```

Status is small and stable, and it carries the full progression
(observed → planned → active → submitted → done, with canceled as an exit).
Other lifecycle nuance (deferred, blocked, in review) is expressed via edges and
derivation (`effective_status`), not by enlarging the status vocabulary.

### `properties`

```
thing_id    ulid
key         text          -- "git_remote", "type", "area", "due_date", ...
value       text          -- always stored as text; type from config
primary key (thing_id, key, value)
```

Single, uniform shape for all metadata: provenance (where the thing came from),
classification (type, area, tags), and arbitrary key-value annotations.
Multi-valued keys are supported (composite primary key includes value).

Config declares known keys with semantics: `type = "path"` triggers `$VAR`
normalization, `single_value = true` constrains uniqueness, `known_values =
[...]` enables autocomplete and lint, `display = "icon"` drives UI affordance.
Unknown keys still work as untyped strings.

### `edges`

```
source_id   ulid
target_id   ulid
type        text          -- child_of | blocks | duplicate_of | supersedes | relates_to | addresses
reason      text nullable -- human-readable annotation; not used for semantics
created_at  timestamp
created_by  text
```

Relationships between things. `type` carries semantics (including whether
context inherits across the edge); `reason` is informational.

Most edge types surface under their type name on both sides (`outgoing.blocks`
on the source, `incoming.blocks` on the target). `addresses` is the exception:
the incoming view on the target is surfaced under the key `addressed_by`, so a
plan that addresses an issue shows as `outgoing.addresses` on the plan and
`incoming.addressed_by` on the issue. Inverse names exist only where the
direction reverses the natural reading ("X addresses Y" vs "Y is addressed by
X"); they're a presentation concern, not a second row in the table.

### `comments`

```
id          ulid
thing_id    ulid nullable -- the single home; NULL = floating in scope
                          -- FK -> things(id) ON DELETE CASCADE
title       text          -- optional label; a comment's content is its body
body        text
scope       text          -- JSON array, mirrors properties.scope
created_at  timestamp     -- INTEGER epoch-ms, like every other table
created_by  text          -- provenance, typed columns (not a properties bag)
session     text
updated_at  timestamp
updated_by  text
deleted_at  timestamp nullable -- retraction tombstone
```

A comment is a note — helpful context or a stated decision — and a **standalone
table**, not a `things` row. It has **exactly one home** (`thing_id`), enforced
by a `REFERENCES things(id) ON DELETE CASCADE` foreign key — a dangling home is
unrepresentable, and a hard-deleted thing takes its comments with it. So a
comment can never be a work-relation: no edge carries a comment, which is what
makes the double-surface and edge-leak bugs of the old polymorphic model
structurally impossible. `things comment <id>` homes a comment on a thing (one id, or none to
float); `show` surfaces a thing's own comments under `comments[]` and an
ancestor's under `inherited_context` (resolved by a `thing_id` lookup walking
`child_of`, not an edge walk). It syncs as its own last-write-wins table keyed on
`id`, with `deleted_at` as the retraction tombstone (`comments.ndjson`, wire
version 7).

### Derived view

```
things_view (id, title, body, status, properties_json, ...)
```

A view that left-joins `properties` and aggregates via `json_group_object` for
ad-hoc querying, debugging, and scripting. The CLI doesn't use it on the hot
path; it exists to make raw `sqlite3` poking ergonomic.

### Deferred from MVP

- **`journals`** — append-only timestamped entries per thing. Useful when
  parallel work or conflict-prone bodies make collision-free append valuable.
  Add when usage demands.
- **`edge_properties`** — metadata on edges themselves. Add if/when needed.
- **`change_log`** — durable record of every mutation. Its value is
  understanding *why* something changed ("I thought we decided not to do
  X… oh, it was removed and clobbered") rather than enabling undo. Add later.

---

## Behavior model

The schema is small. The interesting design lives in how the CLI treats it.

### Provenance is automatic

When a thing is created, the tool inspects the environment and writes whatever
properties it can: `git_remote`, `git_dir`, `worktree`, `cwd`, `created_by`,
`created_at`. The user/agent doesn't think about this; the data is just there
for queries to use later.

### Plans are first-class via behavior, not schema

A "plan" is not a type — it's any `work` with children. The container
relationship is the `child_of` edge, not a type: every ancestor's body becomes
inherited context for its `child_of` descendants. An agent working on a child
sees the ancestor bodies as background context without restatement. This is the
single most important workflow primitive in the tool — it dissolves the "every
task is an island" problem of beads/beans.

Inheritance is unconditional under `child_of`. Tangential relationships
(discovered-while, related-but-not-child) use `relates_to` instead. **Rule of
thumb:** a bug or task discovered during work on a plan should be linked with
`relates_to`, not `child_of`, unless it genuinely becomes part of the plan's
scope. This prevents tangential work from inheriting the plan's full context.

### Ordering reflects intent

`tool list` and `tool next` sort children of a thing as follows:

1. Topological order by `blocks` edges (dependencies always come first).
2. Then by an auto-assigned `seq` property — insertion order, manually
   reorderable, widely spaced so insertion-between is cheap.
3. Then by priority, then by `created_at`.

The tool always returns a definite "next." If two siblings are genuinely tied,
either order is correct, and `--parallel` mode surfaces both as
parallel-eligible.

### Parallelism falls out of the order model

`tool next --parallel` returns the set of currently unblocked things — useful
for fanning out work to multiple worktrees or agent sessions. Claiming a thing
locks it; concurrent agents claim disjoint subsets.

### Two CLI modes, one binary

The CLI detects whether it's being driven by a human or an agent and adjusts
output:

1. Explicit flag (`--agent` / `--human`) wins.
2. Symlink name (`things-agent`) forces agent mode.
3. Environment variable (`THINGS_AGENT=1`) forces agent mode.
4. TTY detection: TTY → human; pipe → agent.

**Human mode:** rendered markdown, colors, tables, prompts, confirmations.

**Agent mode:** structured output. Things and their relationships emitted as
XML-tagged markdown — LLM-parseable, quotable, patchable. Edits accepted via
the same tag format on stdin.

Example agent-mode `show`:

```xml
<thing id="def" type="work" status="active">
  <title>Implement OAuth callback</title>
  <body>Wire up /auth/callback to exchange code for token.</body>
  <inherited from="abc">
    <thing id="abc" type="work" subtype="plan">
      <title>Auth refactor: session → JWT</title>
      <body>[the plan body]</body>
    </thing>
  </inherited>
  <siblings>
    <thing id="ghi" status="done"><title>Add JWT lib</title></thing>
    <thing id="jkl" status="open"><title>Migrate session store</title></thing>
  </siblings>
</thing>
```

Example agent-mode update:

```xml
<update id="def">
  <property key="status">done</property>
</update>
```

### `prime` is static-plus-stable, loaded once per session

`tool prime` outputs how to use the tool plus the current session's stable
context (which scope is in focus, which conventions apply). It is *not* a snapshot
of live state — it never goes stale because it doesn't include anything that
changes during the session.

Live state comes from `tool show`, `tool list`, `tool next` during the session.

### Smart defaults from context

`tool list` with no arguments computes a default filter from current context:
git remote, git directory, worktree, cwd. The user can override with explicit
filters or named saved filters defined in config (`--project work-cog`,
`--area personal`).

Named filters define "projects" and "areas" as queries, not entities. Two
clones of the same repo, or fork + upstream, are linked by sharing matchers in
a named filter — not by a `project_id` column.

---

## Sync model

Local-first. The local SQLite database is the source of truth on each machine.
Sync replicates a *slice* of it to zero or more backends. No backend in config
on a machine → that backend's data doesn't exist on that machine.

### Conflict resolution

- **Properties:** per-key last-writer-wins, by HLC or timestamp+actor.
- **Edges:** insertion is additive; deletion is LWW.
- **Bodies:** attempt a 3-way merge. On conflict, write conflict markers and
  set a `conflicts:true` property. The user resolves manually; the CLI surfaces
  conflicted things via `tool list --conflicts`.

Concurrent edits to the same thing are rare in this workflow — the air-gap
this tool worries about is the work/personal *firewall* (see below), not
extensive offline time. The user is typically online when working. LWW is
sufficient; CRDT overhead would be unjustified.

### Cross-schema-version safety

The git wire format carries a `schema_version` in `meta.json` (the live engine's
value is a hand-maintained constant in `internal/sync/git/codec.go`; the default
is mirrored in the engine `Config`). It is **not** the migration counter — it
bumps only when a snapshot becomes semantically incompatible with an off-version
binary, independent of how many DB migrations have run.

Policy: a pull **refuses any cross-version snapshot** — newer *or* older — with a
clear error (`ErrSchemaTooNew` / `ErrSchemaTooOld`), naming both versions. A
newer remote may use wire keys this binary can't read; an older remote carries
data this binary's validation rejects. The status-enum migration (schema 4) is
the motivating case: a pre-4 snapshot's `open`/`verified` rows are dead values
under the new enum, and a merge would silently inject them. Refusing is the
"fail loud, no silent drops" half of the sync-resiliency goal; **migrating an
older snapshot forward** on import is the remaining half, not yet built — both
peers must run the same binary version to sync. Bump `schema_version` in lock-
step whenever a migration changes stored *values* (not just additive columns,
which round-trip safely across versions).

### Backends declared with filters

Each sync backend in config has:

- A backend type (`worker`, `git`, `r2`, ...)
- Transport configuration (URL, repo, credentials)
- A filter expression over thing properties

At sync time, each thing is matched against each backend's filter. Matches go
to that backend. A thing can match multiple backends and live in multiple
places. A thing that matches none stays local-only — perfect for the OSS-repo
case where you want personal tracking that never leaks.

Example:

```toml
[sync.personal]
backend = "worker"
url = "https://things.example.com"
filter = "area = 'personal'"

[sync.cog-team]
backend = "r2"
bucket = "cog-team-things"
filter = "git_remote = 'git@github.com:replicate/cog.git' AND tags @> ['team-share']"

[sync.cog-project-local]
backend = "git"
remote = "origin"
branch = "things-sync"
filter = "git_remote = 'git@github.com:replicate/cog.git'"
```

### Machines self-firewall by configuration

**Threat model.** Corporate work data must not flow to personal infrastructure
(SaaS, personal cloud, iCloud). Personal data must not flow to corporate
infrastructure. This is a non-negotiable boundary. "One DB with universe
filtering" was explicitly rejected because a misconfigured filter on a single
shared DB is exactly the kind of mistake that leaks secrets — and the cost of
that leak is unbounded.

**Mechanism.** No shared infrastructure between work and personal. The
personal/work boundary is enforced by *what's in config on each machine*. Work
laptop has only work backends configured; personal laptop has only personal
backends. There is no code path on the work machine that knows about personal
infrastructure (or vice versa) because the credentials and endpoints simply
aren't present. Accidental cross-context routing is impossible because the
"other side" doesn't exist in this process's view of the world.

### Filter changes are explicit

If a thing's properties change such that it now matches a different backend,
the next sync pushes it to the new backend but does not remove it from the
old one — the user is prompted to confirm removal. Conservative defaults
prevent data loss.

### Sync API (per-backend abstraction)

Every backend implements:

```
push(changes_since_cursor) → new_cursor, conflicts
pull(cursor)               → changes, new_cursor
```

That's the entire abstraction. The CLI doesn't know whether a backend is a
Worker, a git remote, an S3 bucket, or a future Cloudflare Artifacts repo.
Adding new backends is implementing two functions.

---

## Configuration

Config is declarative, dotfile-managed, and useful when empty. The DB is
replayable from config plus remote sync state.

### Layered loading

Config merges across layers, highest priority last:

1. **Built-in defaults** (compiled into the binary)
2. **System** — `/etc/<tool>/config.{toml,yaml,json}` (rarely used)
3. **User base** — `$XDG_CONFIG_HOME/<tool>/config.{toml,yaml,json}`
4. **User `conf.d/`** — `$XDG_CONFIG_HOME/<tool>/conf.d/*.{toml,yaml,json}`
   merged in alphabetical order. Enables splitting concerns across files
   (e.g., `personal.toml`, `work.toml`, `opensource.toml`).
5. **Project config** — `.<tool>.{toml,yaml,json}` walked up from cwd; the
   nearest one applies. Subset of user config (see below). Lives in the repo.
6. **Environment variables** — `TOOL_*`, dotted-key convention.
7. **Command-line flags.**

**Merge semantics:** maps deep-merge by key; lists replace; scalars replace.
Backend and filter tables (`[sync.*]`, `[filters.*]`) merge at the
backend/filter-name level, so different files can declare different backends
without collision.

### Sections

- **`[paths]`** — variable definitions for path normalization (`$WORK`,
  `$HOME`, `$PROJECTS`, ...). Properties typed `path` are stored normalized.
- **`[properties.<key>]`** — declare known property keys with semantics
  (`type`, `single_value`, `known_values`, `display`, `indexed`).
- **`[filters.<name>]`** — named query filters usable as `--project work-cog`.
- **`[sync.<name>]`** — backend configuration with filters.
- **`[behavior]`** — defaults: default filter for `list`, agent-mode detection
  rules, color/icon preferences.

The CLI ships with built-in defaults for everything; config is purely override.

### Project config: scope and constraints

Project-level config (`.<tool>.toml` etc. in a repo) is a **strict subset** of
user config and exists to capture per-project conventions that agents and
humans should pick up automatically. It can override:

- `[properties.<key>]` — vocabulary changes (e.g., a project that uses
  `p1`/`p2`/`p3` instead of `high`/`normal`/`low`, or `feature`/`bug`/`chore`
  as `type` values)
- `[filters.<name>]` — project-specific saved views
- `[behavior]` — local defaults, `prime` additions (commit conventions,
  testing rules, project-specific guidance)
- `[sync.<name>].filter` — route this project's data through a different
  filter than the global default would

Project config **cannot** introduce new sync backends, change path variables,
or declare credentials. This means project config files are safe to commit
to a repo: they never carry secrets or system-wide concerns.

Project-level config is the layer where `prime` becomes meaningfully
project-aware: a Cog repo can ship a `.things.toml` that says "in this
project, use these type tags, default to this filter, and include this text
in `prime` so agents know our conventions."

---

## Vocabulary

Start small. Add when earned.

### Top-level fields (compiled)

- `type` — compiled enum, now **`work` only**. A comment is no longer a `things` row (it lives in the standalone `comments` table — see above), so the column is frozen to the single value `work`. `things new` and `apply` op=new accept `type` optionally (defaulting to `work`); `type: "comment"` is rejected with a hint to `things comment` (the one capture surface for a note), as is an `update`-time change to `comment`. `properties.type` at create is rejected, and the old `issue|plan|task|note` values get a migration hint. `list` filters route through the top-level `type` field (`{"type":["work"]}`).
- `status` — compiled enum: `observed | planned | active | submitted | done | canceled`. Two gates: advancing to any post-`observed` status (`planned`/`active`/`submitted`) requires a non-empty `outcome`; terminal transitions (`done`/`canceled`) require a message.

### Property keys (built-in)

- `git_remote`, `git_dir`, `worktree`, `cwd` — provenance, auto-captured
- `created_by` — actor identifier, auto-captured
- `priority` — small ordered set: `high`, `normal`, `low`
- `area` — coarse grouping (declared as a facet; see `things facets`)
- `tags` — multi-valued classifier
(Subtype moved off properties — see "Subtype" below.)

### Subtype

`subtype` is a sparse top-level column on `things` — a free-form reading aid (`issue`, `plan`, `bug`, `idea`, `milestone`, `question`, …) carried only by `type=work`. It has **zero system behavior** (behavior comes from status and edges), so there is no allowlist: any non-blank string is accepted. The record type — `comment` — carries no subtype; its identity is the top-level type. A `question` is just `work` with `subtype=question` (outcome "answer recorded") whose openness, as an open child, blocks its parent's readiness.

### Edge types

- `child_of` — inherits plan context; defines hierarchy for `tree` and `prime`
- `blocks` — sequencing; ensures topological order
- `duplicate_of` — source is duplicate; canonical is target
- `supersedes` — source replaces target (true replacement; for motivation→implementation use `addresses`)
- `relates_to` — loose association; no inheritance, no sequencing
- `addresses` — motivation → plan (e.g. plan addresses issue); incoming view surfaces as `addressed_by`

### Status values

`observed` → `planned` → `active` → `submitted` → `done` (or `canceled` from
anywhere). `observed` is "noticed, no commitment" — evidence that never declares
an outcome lives here permanently and never becomes pickable. `planned` is where
an outcome is declared (the observed → planned transition *is* the planning
step). `submitted` is the acceptance step: the doer believes the work is
complete against the stated outcome and is asking for confirmation; `done` means
landed.

### Things explicitly NOT in vocabulary

- `epic`, `milestone`, `sprint`, `story`, `bug`, `feature` — express via the
  free-form `subtype` reading aid if useful (`type` is a compiled enum, now
  `work`-only); don't bake into the tool until usage demands.
- `assignee`, `reviewer`, `priority levels beyond 3` — not v1.
- `due_date`, `scheduled`, `today` — not v1; defer until needed.

### Vocabulary is local; data is global

Vocabulary lives in config (built-in defaults, user config, project config).
Data lives in the database. The database stores whatever values were written,
regardless of which vocabulary was in effect at write time. Changing a project
or user vocabulary affects autocomplete, validation, lint, and display order
within that scope — it doesn't mutate stored values.

When querying across scopes with different vocabularies (e.g., a project
using `p1/p2/p3` and another using `high/normal/low`), sort order falls back
to alphabetical with a one-time warning. The CLI doesn't attempt to reconcile
mismatched vocabularies automatically.

---

## v1 scope

**In:**

- Schema: `things`, `properties`, `edges`, `things_view`
- Core CLI commands: `new`, `show`, `list`, `next`, `tree`, `set`, `claim`,
  `release`, `done`, `edit`, `reorder`, `prime`
- Key list/next flags: `--parallel` (next), `--ready` (list — actionable now),
  `--conflicts` (list — unresolved body merges)
- Two output modes (human / agent) with detection logic
- Plan-as-context-inheritance via `child_of` edges
- Topological + seq ordering, with `reorder` for manual seq adjustment
- Path normalization with `$VAR` expansion
- Config-driven property semantics
- Smart context-derived default filters
- Two sync backends: one cloud (Worker+DO or similar) and one git-branch.
  Backend abstraction validated by shipping both.
- Conflict resolution: per-property LWW, 3-way merge for bodies

**Explicit non-goals for v1:**

- Journals
- Change log / audit trail
- Web UI / TUI (CLI only, with human mode being the "interactive" experience)
- Multiplayer / team sharing (the abstractions support it; the v1 UX doesn't
  optimize for it)
- Apple Reminders / Obsidian / external system bridges
- Headless personal agent (chat-driven task management)
- Phone client
- Search (deferred; SQLite FTS5 when needed)
- Attachments / files

**Deferred-but-designed-for:**

Everything in non-goals should be addable later without schema migration,
without breaking the sync protocol, and without rewriting core abstractions.
This is the test the design must pass.

---

## Future directions

These are not v1 goals, but the architecture is deliberately shaped to make
each reachable without rework. Listing them here so the design's constraints
are interpreted in light of where it's going.

- **Connector / gateway apps.** Bidirectional sync between things and Apple
  Reminders, Obsidian (via Bases or properties), Things, work-internal task
  systems. Each connector is a sync backend that filters its slice; the
  property model maps cleanly to other systems' field models. The "filter per
  backend" design exists in part to enable this — you sync only the relevant
  slice into Reminders, not your entire database.

- **Headless personal agent over chat.** A Telegram / iMessage / Slack agent
  that drives the system on your behalf: "what's next on the website?", "file
  a task to upgrade home assistant," "what bugs are blocking the next release?"
  This needs an API the agent can call, which is exactly what the Worker+DO
  backend provides for free.

- **Phone client.** Read-mostly mobile UI for triage and quick capture, talking
  to the same Worker+DO. Same API surface as the chat agent.

- **Web UI / TUI for humans.** A richer interactive surface than the CLI human
  mode. Same underlying data and API.

- **Multiplayer.** Team-shared slices via a shared backend. The data model and
  sync protocol support it (per-actor timestamps, per-property LWW); the v1 UX
  doesn't optimize for it.

- **Search.** SQLite FTS5 across titles and bodies, queryable via the same
  filter language.

---

## Open questions

1. **The name.** "things" is a placeholder, kept only to free up generic
   nouns (`item`, `entity`, `record`, `entry`) for use within the data model.
   The real name needs:
   - **Novelty over accuracy.** Generic-and-accurate (`item`, `record`) is
     worse than specific-and-memorable (cf. `tweet` vs `post`, `bean` vs
     `issue`). The word itself does branding work.
   - **Short to type as a CLI** (3–6 chars ideal).
   - **Searchable** — distinct enough that the project is findable.
   - **Evocative of the agent-first, personal-task-system shape** rather than
     of "yet another issue tracker."
   - **Singular consistency** — the tool name and the entity name should match
     or at least not fight each other.

   This is not bike-shedding; the name shapes the mental model and the
   marketing surface. Spend an evening on it before any code.

2. **The protocol details for sync.** Both backends need a versioned wire
   format. JSON over HTTPS for cloud, file-based for git. Spec'd as a separate
   document.

3. **Body merge mechanics.** 3-way merge requires a base version. The local
   DB needs to remember the last-synced body per backend to enable that.
   Storage shape TBD.

4. **HLC vs simpler timestamp+actor for LWW.** HLC is correct; pure
   wall-clock+actor is simpler and probably fine for the actual concurrency
   levels involved. Decide during implementation.

5. **Agent mode wire format details.** XML-tagged markdown is the direction;
   exact tag vocabulary and patch semantics need pinning down.

6. **Claim semantics across sync.** A claim is local until synced; what
   happens if two machines claim the same thing while offline? Probably:
   surface the conflict, let the user resolve. Detail TBD.

---

## Pre-implementation TODOs

Items to handle before writing code:

1. **Surface the `zombiezen/go-sqlite` setup pattern.** The user has a
   previously-written setup (pragmas, pool config, transaction helpers,
   migration runner) on another machine. Locate and reuse it rather than
   re-deriving. Cover at minimum: WAL mode, foreign keys on, busy timeout,
   `synchronous = NORMAL`, pool size, transaction wrappers, embedded SQL
   migration runner.

2. **Pick the real name.** See open question 1. Don't write code under
   "things" — rename pain is real even with sed.

3. **Draft the protocol spec.** A short `protocol/protocol.md` plus a handful
   of golden-fixture JSON files. Both the Go sync client and the TS Worker
   validate against these. Spec'd before either implementation begins.
