# things — architecture

How `things` is built: storage, schema, derivation, the CLI contract, project
resolution, sync, and config. This is the *mechanics* doc.

- **What `things` is and why** → `VISION.md` (why it exists) and `WORKFLOW.md`
  (the model and the cycle — nouns, status, edges). Vocabulary and semantics live
  there; this doc does not restate them.
- **Sync design in depth** → `sync.md` is canonical. The section below is a
  summary.

---

## Storage

One local storage directory per machine holds the active store. `$THINGS_DIR` is
canonical and defaults to `$XDG_CONFIG_HOME/things` (or
`~/.config/things` when `XDG_CONFIG_HOME` is unset). The SQLite DB is
`things.db` inside that directory. There is no server. Per-machine recovery state
lives in the same directory: sync config/state, the sync lock, and local backups
under `backups/`.

`THINGS_DB` and `--db` are short-term exact DB-path compatibility shims. When one
is used, that file remains the DB path and its parent directory becomes the local
storage directory for backups and sync state. `THINGS_DIR` can't be combined with
either compatibility DB-path override.

The DB layer is `internal/db`, built on `zombiezen.com/go/sqlite` with a
`sqlitex.Pool` (size 10). Connections open with WAL journaling,
`foreign_keys = ON`, `busy_timeout = 5000`, and `synchronous = NORMAL` (safe
under WAL, faster than FULL). Schema is a sequence of embedded SQL files in
`internal/db/migrations/`. Each file is named `NNN_name.sql`; the migration
runner parses that filename version, applies files in numeric order, and sets
`PRAGMA user_version` to the filename version after each migration lands.

Query helpers (`Exec`, `Query`, `QueryRow`, `WithTx`) and CRUD functions
(`CreateThing`, `GetThing`, …) are free functions that take a `*sqlite.Conn`.
The connection is acquired once at the CLI boundary (`cmd/things/main.go`) and
passed down — functions never touch the pool directly.

---

## Schema

Tables are `STRICT`; lookup tables are `WITHOUT ROWID`. Every sync-replicated
table carries `updated_at` / `updated_by` (last-writer-wins metadata) and
soft-delete columns (`deleted_at` / `deleted_by`); live-row reads filter on
`deleted_at IS NULL` via partial indexes. Soft delete, not hard delete, is what
makes deletion propagate across sync (a removed row that simply vanished would be
re-inserted by the next pull).

### `things`

```
id, title, body, status, created_at, updated_at,
created_by, updated_by, created_host, updated_host,
created_session, updated_session,
subtype, priority, deleted_at, deleted_by
```

The one work table. `status` is the progression enum
(`observed → planned → active → submitted → done`, `canceled` as exit). There is
no `type` column on things; every row is work, and behavior comes from status and
edges. `subtype` is a free-form reading aid with zero system behavior.
`priority`
is a signed-int column (`INTEGER NOT NULL DEFAULT 0`), validated to {-1, 0, 1}
on write (1 = more important, 0 = normal, -1 = less); higher sorts first.
The forest surfaces — the CLI `tree`, the TUI, and the web SPA — share one
sibling order, computed once in `view.Forest` and consumed verbatim by all
three: subtree-max actionability (a node ranks by its most actionable
descendant, so active sorts above planned/ready, which sorts above everything
else, and a plan surfaces by the hottest work inside it), then priority
descending, then created_at, then id. The `ready` command keeps the
priority-descending order. Body is markdown. The `created_*`/`updated_*`
identity twins are the per-write provenance — see the identity model below.

Bare `things ready` is the all-work actionable frontier. With one or more
positional target ids, `ready` instead returns the frontier of the targets'
combined *completion closure* — the fixpoint of each target plus its transitive
`child_of` descendants plus the transitive unfinished `blocks` predecessors that
gate them (and those predecessors' own `child_of` decomposition), stopping at
terminal nodes and walking only `child_of` and `blocks`. It answers "what can I
do now to get these done," so it pulls in a prerequisite blocker outside a
target's child subtree — distinct from descendant-only scoping. Multiple targets
union their closures; the closure decides membership, after which the same
eligibility predicate and ordering select the frontier (`internal/db/ready.go`).

The project boundary is orthogonal and still filters the frontier, so a closure
that reaches a prerequisite in another project drops it from the result. Whenever
the boundary drops a ready closure member — an empty frontier, or a partial one
that would otherwise read as the whole story — `ready` prints a stderr note
pointing at `--all-projects` rather than letting the result mislead. The count is
the size difference between the all-projects and bounded closure frontiers
(`cmd/things/ready.go`).

### `goals`

```
id, thing_id, outcome, verification, position, content_digest,
created_at, created_by, created_session, created_host, updated_at, updated_by,
deleted_at
```

A thing has one or more goals. Each goal is one row fusing an `outcome` (a
value-bearing fact) to its `verification` (how you confirm it) — 1:1, so
sufficiency is structural: no outcome without a check, no orphan check. `position`
is the stored order. Local edits remove a goal from its old slot, close that gap,
and insert it at the requested slot while shifting later goals, so live positions
stay contiguous from 1 through N. `content_digest` is the first 128 bits of
SHA-256 over `outcome`, a NUL (0x00) separator, and `verification`
(`db.ContentDigest`) — the NUL keeps the split unambiguous (without it, moving a
character across the boundary, e.g. "ab"+"c" vs "a"+"bc", would hash
identically) — authored in Go on the one path that writes goal text — no
trigger. It is the staleness key: a stamp
records the digest it blessed, and the goal is stale when its current digest no
longer matches (migration 025 replaced the earlier `content_version` counter and
its `goal_content_bump` trigger with this, which also removed a sync bug — see
`stamps` below). Migration 018 ported each thing's former prose into a single
goal, verbatim (no parsing — the two lists didn't correspond), each wrapped in a
`[MIGRATED — replace with value-framed goals before approving]` note. Migration
021 then removed the old columns.

Goals are authored inline in `new`/`update`/`apply` payloads — there is no
separate `things goal` command. `new` (and `apply`'s `new` op) treats the array
as fresh authoring: `"goals":[{"outcome":"...","verification":"..."}]`.
`update`/`apply`'s `update` op treats it as a merge, reconciled entry-by-entry
against the thing's live goals, matched by an optional `id` (`ReconcileGoals`
in `internal/db/goal.go`):
  - `{"id":"<goal-id>","outcome":"...", "verification":"...", "position":...}` —
    edits that goal in place. A real edit to `outcome`/`verification` recomputes
    `content_digest`, so that goal alone reopens for re-review; its siblings'
    identity and stamps are untouched. A position edit shifts siblings to keep
    their stored order contiguous.
  - no `id` — appends a fresh declared goal.
  - `{"id":"<goal-id>","remove":true}` — tombstones that goal only.
  - A goal the payload doesn't name is left alone: omission never deletes.
  - `{"id":"<goal-id>"}` with no other field is rejected — a bare id mutates
    nothing, so it's treated as a typo rather than a silent no-op. An unknown or
    duplicate id in one payload also errors.

This replaced an earlier design that tombstoned every live goal and re-authored
the array from scratch on any update — that path deleted unnamed siblings and
reset every stamp's staleness binding on an unrelated edit.

### `stamps`

```
id, goal_id, verdict, note, actor, session, host, bound_digest,
write_order, created_at, deleted_at
```

A stamp is a reviewer's immutable, append-only verdict on one goal, recorded by
nesting a `stamp` object inside that goal's entry in an `update`/`apply`
payload: `{"goals":[{"id":"<goal-id>","stamp":{"verdict":"...","note":"..."}}]}`.
There is no standalone stamp command — stamping folds into the same goals merge
`ReconcileGoals` performs, so a stamp can land in the same call as the edit it
blesses: any field edit on that goal entry applies first (recomputing
`content_digest`), then the stamp inserts and binds to the digest just written.
`verdict` is one of `approved`, `achieved` (forward-moving) or `rejected`, `unmet`
(drop-back — `rejected` returns an approved goal to `declared`, `unmet` returns an
achieved goal to `approved`). `declared` is not a stamp verdict — it is the
derived state of a goal that has never been stamped (`goals_current.state` with no
live stamp); the verdict enum (`CreateStamp` in `internal/db/stamp.go`) rejects
it. `bound_digest` is the goal's `content_digest` at insert, set by `CreateStamp`
(never by the caller). It is a plain authored column, not trigger-filled: because
nothing recomputes it after the row lands, a sync merge or codec import can carry
a remote stamp in without silently re-binding it to the local goal's current text
— the corruption the earlier `stamp_bind_version` trigger caused (it fired on
merge too, un-staling an approval a peer had edited past) is now unrepresentable.
Stamps are kept for the review trail, not concurrency control (this is a local
single-user tool).

`goals_current` is a view (migration 027 is the current definition) that is the
shared read path (CLI, TUI, web) for a goal plus its derived review state: every
live goal LEFT JOINed to its latest live stamp (ties broken by `created_at`, then
`write_order`, then `id`), so a goal with no stamp still appears at `state =
'declared'`. `state` maps the latest verdict to the gate it
lands the goal at (`achieved`→achieved, `approved`/`unmet`→approved,
`declared`/`rejected`/no stamp→declared). `is_stale` is `1` when a stamp exists
and the goal's `content_digest` no longer equals that stamp's `bound_digest` —
staleness is always derived at read time, never authored. Editing a goal's
outcome or verification reopens exactly that goal for re-review; the rest of the
thing's goals are unaffected.

### `things_frontier` / `frontier_reasons`

These are views (migration 024), not tables — there is no schema to declare,
only the SQL that computes them. `things_frontier` computes one row per live
thing: `frontier`, the same derived value the `Derivation` section below
describes, plus `evidence_closed`. `frontier_reasons` explains a `blocked`
value by naming each contributing edge source, one row per `(thing_id, type,
source_id)` — `open_blocker`, `open_child`, `open_addresser`, or
`goal_unapproved`.

The predicate matches `ready`'s rules (`internal/db/ready.go`'s doc comment
spells them out in prose): a thing is `blocked` if it has a non-terminal
`blocks` predecessor, a non-terminal `child_of` child carrying an approved (or
achieved) goal, a non-terminal `addresses` addresser, an unapproved-or-stale
goal, or no live goal at all. This only applies to a `planned` thing: not
blocked and every goal `achieved` and fresh reads `reviewable`; not blocked
otherwise reads `ready`. For anything not `planned`, `evidence_closed` instead
flags goalless work whose addressers have all landed, which `frontier`
surfaces as `addressed`; everything else passes its raw `status` through
unchanged (`observed`, `active`, `submitted`, `done`, `canceled`).

Before this view, that same predicate was encoded three times: `deriveFrontier`
(Go, one thing at a time from loaded edges), `attachFrontierBulk` (Go, bulk SQL
passes), and `ready.go`'s `ready_things` CTE (pure SQL) — kept in step only by
comments cross-referencing each other. The view makes it structural instead:
Go reads the derived value rather than re-deriving it, the same shape
`goals_current` already used for goal state. `internal/db/frontier.go` is now
a thin reader — `attachFrontierBulk` runs one bulk `SELECT ... FROM
things_frontier WHERE id IN (...)` and one bulk join against `frontier_reasons`,
sorts the reasons for a deterministic order, and assigns them onto each
`Thing`; it holds no set logic of its own.

The view owns the PER-THING frontier only — whether *this* thing, in
isolation, reads ready/blocked/reviewable/addressed. `ready.go` layers a
different kind of logic on top: which *set* of things the frontier command
returns. In global mode that's a transitive walk (blockedness propagates
through a done node: `c blocks b(done) blocks a` still leaves `a` blocked, a
case the view's direct-only check doesn't need to see because `ready.go`
handles the transitive closure separately). In targeted mode it's the
completion closure of named target roots. Both consume the view's per-thing
`frontier = 'ready'` value as the base membership test, then apply their own
walk on top — they don't recompute the predicate. The known asymmetry this
produces (a thing blocked only through a done node reads `things_frontier`
'ready' directly, yet the global `ready` walk still excludes it) is preserved
by the split, not resolved by it.

Why SQL views and not Go: the predicate is a pure function of data already in
SQLite (`things_live`, `edges_live`, `goals_current`), so computing it in SQL
means one bulk query instead of loading edges and goals into Go structs to
re-derive the same thing. It also collapses what were three call sites (single
read, bulk read, `ready`'s CTE) onto one definition, and keeps the predicate
readable as one `CASE` expression instead of scattered across Go conditionals.
The views are additive and touch no rows — they aren't in the sync codec's
synced-tables list, so they never reach the wire and carry no staleness or
trigger concerns of their own; `is_stale` and `content_digest`, the concepts
that make `goals_current` need real staleness handling, live on `goals`, which
`things_frontier` only reads.

### `properties`

```
thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by
PRIMARY KEY (thing_id, key)
```

Uniform key/value metadata: provenance (`git_remote`, `git_dir`, `worktree`,
`cwd`, `created_by`), classification (`area`, `tags`), and arbitrary
annotations. `value` is JSON (default `{}`), so a multi-valued key holds a JSON
array under a single `(thing_id, key)` row — multiplicity lives in the value, not
in the primary key. Which keys are multi-valued / auto-populated is declared in
`facets`.

### `edges`

```
source_id, target_id, type, created_at, created_by,
updated_at, updated_by, deleted_at, deleted_by
PRIMARY KEY (source_id, target_id, type)
```

Directed relationships. `type` carries semantics (including whether context
inherits across the edge — see WORKFLOW.md for the set and meanings). Edges
carry only the relationship — no free-text note.

### `comments`

```
id, thing_id, title, body, created_at, created_by,
session, updated_at, updated_by, deleted_at, from_status, to_status
```

A comment is a note (context or a stated decision) and a standalone row — *not* a
`things` row. It has exactly one home (`thing_id`, `REFERENCES things(id) ON
DELETE CASCADE`): a dangling home is unrepresentable, and deleting a thing takes
its comments with it. Because no edge carries a comment, the double-surface and
edge-leak bugs of the old polymorphic model are structurally impossible. Captured
via `things comment`; `deleted_at` is the retraction tombstone.

Comments also carry status-transition narration. When an `update` changes status,
the close `message` (and any narration) lands as a comment tagged with the
`from_status`/`to_status` of that transition (e.g. `active→done`); both are NULL
for a freestanding `things comment`. This is the only narration surface — there is
no separate audit table — so the transition history reads inline from `things
show` alongside ordinary comments.

### `facets`

```
key, multi_value, auto_populate, created_at, updated_at, updated_by,
deleted_at, deleted_by
```

Declares known property keys and their behavior (whether multi-valued, how
auto-populated). Surfaced by `things facets`.

### No schema `meta` table

Sync negotiation uses `meta.json` on the wire, but that file is stamped from the
DB's `PRAGMA user_version` via `db.DatabaseSchemaVersion`; the squashed init
dropped the old table row that once mirrored the version.

---

## Identity model

The store is multi-actor: one DB per machine, but several sessions (and humans)
write it, and sync merges their rows. So every write records *who* made it, not
just *when*. Each `things` row carries an identity triple as first-class synced
columns, twinned across create and update:

- **actor** (`created_by` / `updated_by`) — who acted: a person like `md`, or a
  harness like `claude-code/<ver>`.
- **host** (`created_host` / `updated_host`) — which machine. Always resolves
  (`os.Hostname` fallback in `internal/provenance`).
- **session** (`created_session` / `updated_session`) — which run, read from the
  harness (`THINGS_SESSION` / `CLAUDE_CODE_SESSION_ID`). Empty means a human
  acted directly, with no harness run around the write.

Columns store the triple structured; reads render the composite `actor@host ·
session` (the `created_identity` / `updated_identity` projections in `show` /
`list`, derived like `frontier`, never stored). The `comments` table
already carried `created_by` + `session`; this propagates the pattern to `things`
and adds `host`. The pattern motivates the agent-facing rule in `prime`: a status
you didn't set is another actor's write, not corruption — read the identity and
respect in-flight (`active`) work rather than overwriting it.

**Why host is the origin and the tiebreak.** Sync's last-writer-wins picks a
winner by `(updated_at, <tiebreak>)` when two rows share a timestamp. The
tiebreak is `updated_host`, not `updated_by` — so rewriting the actor on a row
(say a harness version bump) can never revert the row's content, an incident the
earlier actor-keyed tiebreak caused (2026-05-17). host is also a readable origin
("which machine was I on") and sound on the one-DB-per-machine fleet, where it
uniquely identifies the writing install — preferred over an opaque per-install
`actor_id`. Coordination and liveness (a claim store, heartbeats, reaping stale
claims) were designed alongside this and deliberately deferred: identity records
who acted, but the store does not arbitrate concurrent claims. Revisit only if
real double-picking appears.

---

## Derivation

The schema is deliberately small; the interesting behavior is computed at read
time, not stored.

**`frontier`** is derived on `show` / `list` / `ready` from a thing's raw status,
its edges, its children, and its goals' derived state (`goals_current.state` /
`is_stale`) — `ready`, `blocked`, `reviewable`, `addressed`, or a pass-through of
the raw status. It is the single source of "what state is this really in";
nothing re-derives pickability from `status` directly. `reviewable` is `ready`'s
counterpart at the other end of the cycle — a `planned` thing whose own goals are
all `achieved` and fresh, and whose `child_of` children are all terminal (renamed
from `done_eligible` when goal-review replaced the flat declaration gate).
(Full rules: WORKFLOW.md.)

**Context inheritance** is the core primitive. A "plan" is not a type — it is any
work with `child_of` children. An agent on a leaf sees every ancestor's body and
comments without restatement, resolved by a recursive `child_of` walk
(`internal/db/inherit.go`, `ancestorsCTE`) — `show` surfaces a thing's own
comments under `comments[]` and ancestors' under `inherited_context`. The walk
follows `thing_id` and `child_of` only, never a comment edge.

**Gates** are enforced on write: a row resting in `planned`, `active`, or
`submitted` requires at least one declared goal (see `goals` above) — the write
is rejected naming `goals` if none exist; landing at `done`/`canceled` requires a
message, including direct terminal creates. Legacy rows that already violate the
declaration gate can still receive unrelated edits, but touching `status` or
`goals` rechecks it. These keep undeclared work out of `ready` and force a reason
onto every close. A goal reaching `achieved` is itself gated by fresh-eyes review
(a stamp, not a self-report) — see `stamps` above and WORKFLOW.md. Closing a
parent also accounts for open `child_of` descendants before mutating: an update
to `done` fails while any descendant is open (done is a strict completion gate —
open decomposition contradicts "complete"). An update to `canceled` cascades by
default, canceling the eligible open descendants; `delete` cascades by default
too, tombstoning every eligible descendant (terminal ones included). Boundary
descendants shared with a parent outside the closing subtree are preserved
either way.

---

## CLI contract

`cmd/things/` is the entry point (Kong for arg parsing). Output discipline:

- **All commands emit JSON to stdout, errors as JSON to stderr.** The lone
  exception is `prime`, which emits plain text intended as agent system-prompt
  material. `tui` (read-only terminal UI) and `web` (browser dashboard) are
  human-only and absent from `prime`.
- **Mutations** (`new`, `comment`, `update`, `link`, `unlink`, `apply`) take a
  JSON payload via `--body`, whose source is one of: inline literal, `@file`, or
  `@-` (stdin). stdin is read only when named explicitly — a
  literal `--body` always wins and never inspects stdin, so an agent shell's
  empty stdin pipe can't trip a source collision. A heredoc piped to `@-` is the
  zero-quoting path for bodies with quotes or newlines. Separately, prose fields
  (`body`; comment `body`) accept `{ "@file": "path" }` as a field value to store
  that file's raw contents — a goal's `outcome`/`verification` are literal
  strings only, no `@file` sentinel support yet.
- **Stdin and stdout are JSON Lines (JSONL)** — one object per line, N input lines → N output
  lines, positionally aligned. A per-line failure is emitted as
  `{"error":…,"input":{…}}` on that line; the others still process and the
  process exits non-zero if any line errored.
- **Singular fast path:** a positional id (or source/target for link/unlink)
  applies to a single payload line; supplying both positional and in-payload ids
  is an error.
- **`apply`** runs op-tagged JSON Lines as one transaction, with `$ref` handles so a
  later op can reference a thing created earlier in the same batch.
- **`list`** takes a literal JSON `--filter` (no file/stdin polymorphism — filters
  are small inline payloads). Output is JSON Lines.
- **Prefix resolution** (`GetThingByPrefix`) matches the shortest unique id
  prefix and reports ambiguity.

Commands: `new`, `comment`, `show`, `list`, `update`, `delete`, `link`, `unlink`,
`apply`, `tree`, `ready`, `facets`, `schema`, `prime`, `sync`, `backup`,
`setup`, `version` (plus human-only `tui` and `web`). `backup` is documented in the
`things prime operating` topic. There is no standalone `stamp` command — a
verdict is a nested field in the `goals` payload on `update`/`apply` (see
`stamps` above).

---

## Setup & asset delivery

`things setup <agent>` wires the tool into an agent harness. The assets it
delivers — the discovery skills, the Claude Code plugin
(`.claude-plugin/` + `harness/claude-code/`), the OpenCode plugin
(`harness/opencode/src/plugin.ts`), and the pi extension (`harness/pi/`:
package.json + index.ts + the resolved skills tree), and the Codex plugin
(`codex/plugins/things/` under a generated local marketplace root) — are baked into
the binary with `//go:embed`, so setup works from a machine with no repo checkout.
A mise task (`embed-assets`) stages exactly those dep-free files into the gitignored
`cmd/things/embedded/` before `go build`. The SPA embeds differently — in
place, with no copy: the
SolidJS frontend source lives at the repo root in `web/`, which is itself a Go
package (`webassets`) that embeds its own built output via `//go:embed all:dist`.
`web-build` runs the Vite build into `web/dist`, and `internal/web` imports
`webassets` to serve it. This mirrors `prime/`, which embeds its own committed
files in place. `node_modules` is never staged (Go embeds only `dist`). `mise setup` bootstraps a fresh worktree
by running `web-build` and `embed-assets` so `bin/things-dev` serves the real SPA and
bakes the setup assets.

The skills themselves are not hand-written per-harness files. Each `SKILL.md` is a
thin pointer to a `things prime <topic>` topic, where the live procedure lives in
the binary. A single manifest (`prime/manifest.json`) plus a Go generator
(`scripts/skillgen`) emits one per-harness skill tree per build into
`dist/skills/<harness>/`; `embed-assets` runs the generator before staging. The
generator handles the only per-harness differences that are file concerns: the
skill directory name and the `--harness` flag baked into the pointer. Claude Code
gets bare-named dirs (`execute/`, `working/`, …), invoked `/things:execute` under
the plugin's `things:` namespace; pi, opencode, and codex get `things-`-prefixed
dirs (`things-execute/`, …). The `execute` skill maps to
the `executing` prime topic — which branches on `--harness` so each harness gets
its own orchestration guidance; other topics render harness-neutral.

`ensureAssets` materializes the embedded tree into `~/.local/share/things/plugins`
(its destination is a parameter, so tests drive it into a `t.TempDir()`), which the
claude-code, opencode, and codex setups copy from into that agent's location or
install from it. (pi reads the embedded tree directly — see its bullet below — so
it skips this staging dir.)

- **claude-code** — `claude plugin install` consumes the materialized plugin dir.
  Claude distribution is plugin-only; a plain-skills install (dropping `SKILL.md`
  dirs into `~/.claude/skills/`) is rejected, not offered as a co-equal path. The
  plugin's `harness/claude-code/hooks/hooks.json` carries the SessionStart hook that
  fires `things prime` every session, and a plain skill cannot carry a hook — so a
  skills-only install silently loses auto-prime. Plugin skills are already namespaced
  slash commands (`/things:execute`), so plain-skills would add no slash-command
  benefit, only a degraded un-namespaced (`things-`-prefixed) duplicate without the
  prime hook. The plugin is the strict superset.
- **opencode** — the plugin is *copied* (not symlinked) to
  `~/.config/opencode/plugins/things.ts`, and each skill is copied to
  `~/.config/opencode/skills/<name>`. The plugin's sole import is type-only
  (erased by Bun at load), so the copied `.ts` runs with no `node_modules` and
  needs no bundling. The skills dir is shared with the user's own skills, so a
  renamed-away skill can't be cleaned by wiping the dir; setup prunes the bare
  legacy skill names (read from the manifest via `prime.SkillNames`) explicitly,
  leaving user entries untouched.
- **pi** — the extension is *copied* (not symlinked) straight from the embedded
  tree into `~/.pi/agent/extensions/things/`. pi auto-discovers any subdir of
  `~/.pi/agent/extensions/` that has an `index.ts` and a `package.json`, so
  dropping the tree there registers it — no `pi install`, and steady-state setup
  makes no settings.json mutation. Pure file materialization, like opencode's
  copy-to-config. setup does `os.RemoveAll` then `os.CopyFS` on every run, so no
  stale file from a prior install survives. The tree ships dep-free (package.json,
  index.ts, and the resolved skills tree, no node_modules — pi resolves its own SDK peer dep at
  load). Auto-discovery does not honor `package.json` `pi.skills`, so skill
  registration lives in `index.ts`: a `resources_discover` handler returns each
  `skills/<name>/SKILL.md` next to the file as a `skillPath`. Those skills carry
  pi's `scope:"temporary"` (re-discovered each launch, enable/disable not
  persisted) — they ride with the extension, leaving no settings entry to go
  stale.
- **codex** — setup materializes a clean Codex marketplace subtree under the
  things asset root: `codex/.agents/plugins/marketplace.json` points at
  `./plugins/things`, whose `.codex-plugin/plugin.json` declares the plugin
  metadata and bundled skills. The plugin also ships `hooks.json` with a
  SessionStart command that runs `things prime`, matching the Claude auto-prime
  behavior until the slimmer Codex bootstrap lands. `setup codex` adds the local
  marketplace and reinstalls `things@things` so the copied plugin payload
  refreshes after a rebuild. The Codex marketplace is separate from the sibling
  `.claude-plugin` marketplace so Codex never installs the Claude payload by
  accident.

Copying everywhere rather than symlinking live repo source costs nothing in
practice: every harness re-reads skills and `prime` at session start, so picking
up an edit needs a restart anyway — during which a re-copy is free.

---

## Project resolution

A "project" is not a row — it is a scope, a typed `kind:value` id stored on the
`things.scopes` column and used as the query-time boundary for `list` / `ready` /
`tree` and stamped onto new things. One classifier (`project.Classify`) assigns
the kind from a bare value — leading `/` → `path:`, else contains `/` → `git:`,
else `project:` — so the kind is always recoverable. A git remote is normalized
first (ssh/https/scp forms of the same repo collapse to one value).

Resolution (`internal/project`) returns the *set* of scopes for the current
location:

- `$THINGS_PROJECT` is an exclusive pin — when set, it is the only scope (also how
  non-repo automation and tests pin a boundary).
- Otherwise the union of `project:<name>` from a `.things.toml` (`project = "..."`,
  walking up from cwd) and `git:<remote>` from the normalized `origin` remote — one,
  both, or neither. A thing in a named repo carries both.
- Neither resolves → a loud error; the tool never guesses a boundary.

---

## Sync

Local-first: the local DB is the source of truth; sync replicates rows to a
backend. `sync.md` is the canonical design; the mechanics in brief:

- **Manual** `things sync` over a git backend. A config names one or more remotes
  (`sync setup --name`), each with an optional OR list of scope `filters` that
  narrow what exports to it; see `sync.md` for the model. The 3-way body merge
  remains deferred (v1 LWWs the whole row, below).
- **Row-level JSON Lines (JSONL) merge.** Each table serializes to JSON Lines; merge is
  last-writer-wins per row, tiebroken on `(updated_at, updated_host)` (see the
  identity model for why host, not actor). v1 LWWs the
  whole `things` row including body (the 3-way body merge is deferred). The
  effective timestamp on every tombstone-bearing table — `things`, `properties`,
  `edges`, `comments`, `facets` — is `MAX(updated_at, COALESCE(deleted_at, 0))`,
  so a delete competes with an edit on the same clock.
- **Deletion is a sync fact**, carried by the `deleted_at`/`deleted_by` columns
  rather than by row removal — see Schema above for why. `things delete <id>`
  tombstones the thing and the rows it owns; an absent row would simply be
  re-inserted by a peer that still holds it live.
- **Cross-version safety.** A `schema_version` rides in `meta.json`; it is the
  DB's `PRAGMA user_version`, read live via `db.DatabaseSchemaVersion` — there
  is no separate wire-version constant. That value is the explicit migration
  filename version, not the number of embedded files. On pull an older supported
  remote is forward-migrated to this binary's `db.TargetSchemaVersion` before
  merge (open the snapshot at the remote's version, import its rows, reopen to
  run later embedded migrations); a newer remote is refused (`ErrSchemaTooNew`)
  with an error telling the user to upgrade this binary. A remote older than the
  earliest embedded migration is refused with an “upgrade with an older binary
  first” message; see `sync.md` for the migrate-on-pull model.

---

## Config

Two small files, both optional. Strict parsing rejects unknown keys so the file
can't silently rot:

- **`config.json`** (per install, alongside the DB) — sync only: a `remotes`
  array, each with `name`, `remote` (URL), `branch`, and an optional `filters`
  list. Absent → sync is unconfigured; everything else works.
- **`.things.toml`** (per project, in a repo) — currently just
  `project = "..."`, the boundary override for non-repo directories.

Environment: `$THINGS_DIR` (canonical local storage directory), `$THINGS_DB`
(short-term exact DB-path compatibility), `$THINGS_PROJECT` (boundary override),
and the session id read from the harness (`CLAUDE_CODE_SESSION_ID` /
`THINGS_SESSION`) for change provenance. The global `--db` flag is the CLI form
of the same temporary exact DB-path compatibility.
