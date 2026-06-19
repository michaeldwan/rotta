# things — architecture

How `things` is built: storage, schema, derivation, the CLI contract, project
resolution, sync, and config. This is the *mechanics* doc.

- **What `things` is and why** → `README.md` (overview) and `MODEL.md` (the
  settled model — nouns, status, edges, the cycle). Vocabulary and semantics live
  there; this doc does not restate them.
- **Sync design in depth** → `docs/sync.md` is canonical. The section below is a
  summary.

---

## Storage

One SQLite database per machine holds everything. Path is `$THINGS_DB`, default
`$XDG_CONFIG_HOME/things/things.db`. There is no server and no per-machine
state outside that file plus the sync config.

The DB layer is `internal/db`, built on `zombiezen.com/go/sqlite` with a
`sqlitemigration.Pool` (size 10). Connections open with WAL journaling,
`foreign_keys = ON`, `busy_timeout = 5000`, and `synchronous = NORMAL` (safe
under WAL, faster than FULL). Schema is a sequence of embedded SQL files in
`internal/db/migrations/`, run in order by the migration pool on first connect.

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
id, title, body, status, created_at, updated_at, updated_by,
type, subtype, outcome, conditions, deleted_at, deleted_by
```

The one work table. `status` is the progression enum
(`observed → planned → active → submitted → done`, `canceled` as exit). `type`
is frozen to `work` (the column survives for a future drop; see MODEL.md).
`subtype` is a free-form reading aid with zero system behavior. `outcome` and
`conditions` carry the spec that gates advancement and verification. Body is
markdown.

### `properties`

```
thing_id, key, value, updated_at, updated_by, deleted_at, deleted_by
PRIMARY KEY (thing_id, key)
```

Uniform key/value metadata: provenance (`git_remote`, `git_dir`, `worktree`,
`cwd`, `created_by`), classification (`area`, `tags`, `priority`), and arbitrary
annotations. `value` is JSON (default `{}`), so a multi-valued key holds a JSON
array under a single `(thing_id, key)` row — multiplicity lives in the value, not
in the primary key. Which keys are multi-valued / auto-populated is declared in
`facets`.

### `edges`

```
source_id, target_id, type, reason, created_at, created_by,
updated_at, updated_by, deleted_at, deleted_by
PRIMARY KEY (source_id, target_id, type)
```

Directed relationships. `type` carries semantics (including whether context
inherits across the edge — see MODEL.md "Edges" for the set and meanings);
`reason` is an informational annotation, never read for semantics.

### `comments`

```
id, thing_id, title, body, scope, created_at, created_by,
session, updated_at, updated_by, deleted_at
```

A comment is a note (context or a stated decision) and a standalone row — *not* a
`things` row. It has exactly one home (`thing_id`, `REFERENCES things(id) ON
DELETE CASCADE`): a dangling home is unrepresentable, and deleting a thing takes
its comments with it. Because no edge carries a comment, the double-surface and
edge-leak bugs of the old polymorphic model are structurally impossible. Captured
via `things comment`; `deleted_at` is the retraction tombstone.

### `changes`

```
id, subject_kind (thing|edge), thing_id | (edge_source_id, edge_target_id,
edge_type), actor, op (create|update|link|unlink), diff, message, context,
session, created_at
```

The append-only audit log. Every mutation writes a row; `things log <id>`
reconstructs a thing's history from it (plus the comments homed on the thing). A
`CHECK` constraint enforces that thing-changes and edge-changes populate disjoint
column sets. The one non-append operation is delete: `things delete` removes a
thing's change rows outright (a deleted thing leaves no log), along with the
change rows of its incident edges — which also drops those edge events from a
surviving neighbor's log, since the edge is gone and a kept row would point a
live thing's log at a deleted one. The merge re-applies that purge for any
tombstoned thing so it propagates and never resurrects — see
`purgeTombstonedChanges` and docs/sync.md.

### `facets`

```
key, multi_value, auto_populate, created_at, updated_at, updated_by,
deleted_at, deleted_by
```

Declares known property keys and their behavior (whether multi-valued, how
auto-populated). Surfaced by `things facets`.

### `meta`

```
key, value
```

Small singleton store — notably the wire schema version for sync negotiation.

---

## Derivation

The schema is deliberately small; the interesting behavior is computed at read
time, not stored.

**`effective_status`** is derived on `show` / `list` / `ready` from a thing's
raw status, its edges, and its children — `ready`, `blocked`, `done_eligible`,
`addressed`, or a pass-through of the raw status. It is the single source of
"what state is this really in"; nothing re-derives pickability from `status`
directly. (Full rules: AGENTS.md "Working from a ticket"; MODEL.md "ready is a
query.")

**Context inheritance** is the core primitive. A "plan" is not a type — it is any
work with `child_of` children. An agent on a leaf sees every ancestor's body and
comments without restatement, resolved by a recursive `child_of` walk
(`internal/db/inherit.go`, `ancestorsCTE`) — `show` surfaces a thing's own
comments under `comments[]` and ancestors' under `inherited_context`. The walk
follows `thing_id` and `child_of` only, never a comment edge.

**Gates** are enforced on write: advancing past `observed` requires a non-empty
`outcome`; a terminal transition (`done`/`canceled`) requires a message. These
keep outcome-less work out of `ready` and force a reason onto every close.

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
  zero-quoting path for bodies with quotes or newlines.
- **Stdin and stdout are NDJSON** — one object per line, N input lines → N output
  lines, positionally aligned. A per-line failure is emitted as
  `{"error":…,"input":{…}}` on that line; the others still process and the
  process exits non-zero if any line errored.
- **Singular fast path:** a positional id (or source/target for link/unlink)
  applies to a single payload line; supplying both positional and in-payload ids
  is an error.
- **`apply`** runs op-tagged NDJSON as one transaction, with `$ref` handles so a
  later op can reference a thing created earlier in the same batch.
- **`list`** takes a literal JSON `--filter` (no file/stdin polymorphism — filters
  are small inline payloads). Output is NDJSON.
- **Prefix resolution** (`GetThingByPrefix`) matches the shortest unique id
  prefix and reports ambiguity.

Commands: `new`, `show`, `list`, `update`, `link`, `unlink`, `apply`, `comment`,
`tree`, `ready`, `log`, `facets`, `schema`, `prime`, `sync`, `setup`, `version`
(plus human-only `tui` and `web`).

---

## Project resolution

A "project" is not a row — it is the `scope` facet, used as the query-time
boundary for `list` / `ready` / `tree` and stamped onto new things. Canonical
identity is a normalized git remote (ssh/https/scp forms of the same repo
collapse to one value). Resolution order (`internal/project`):

1. `$THINGS_PROJECT` — explicit override (also how non-repo automation and tests
   pin a project).
2. `.things.toml` with `project = "..."`, found walking up from cwd.
3. The normalized `origin` git remote.
4. Otherwise a loud error — the tool never guesses a boundary.

---

## Sync

Local-first: the local DB is the source of truth; sync replicates rows to a
backend. `docs/sync.md` is the canonical design; the mechanics in brief:

- **Manual** `things sync`. v1 is a **single git backend** — no scoping, filters,
  or multi-backend (those are the deferred ARCHITECTURE vision, not current).
- **Row-level NDJSON merge.** Each table serializes to NDJSON; merge is
  last-writer-wins per row, tiebroken on `(updated_at, actor_id)`. v1 LWWs the
  whole `things` row including body (the 3-way body merge is deferred). The
  effective timestamp on every tombstone-bearing table — `things`, `properties`,
  `edges`, `comments`, `facets` — is `MAX(updated_at, COALESCE(deleted_at, 0))`,
  so a delete competes with an edit on the same clock.
- **Deletion is a sync fact**, carried by the `deleted_at`/`deleted_by` columns
  rather than by row removal — see Schema above for why. `things delete <id>`
  tombstones the thing and the rows it owns; an absent row would simply be
  re-inserted by a peer that still holds it live.
- **Cross-version safety.** A `schema_version` rides in `meta.json`; it is the
  DB's `PRAGMA user_version` (the number of applied migrations), read live via
  `db.SchemaVersion` — there is no separate wire-version constant. On pull an
  older remote is forward-migrated to the local version before merge (open the
  snapshot at the remote's version, import its rows, reopen to run the remaining
  migrations); a newer remote is refused (`ErrSchemaTooNew`) with an error
  telling the user to upgrade this binary. Every migration bumps the version;
  see `docs/sync.md` for the migrate-on-pull model.

---

## Config

Two small files, both optional, both hand-parsed (no third-party TOML dep; strict
parsing rejects unknown keys so the file can't silently rot):

- **`config.toml`** (per install, alongside the DB) — sync only: `backend`,
  `remote`, `branch`. Absent → sync is unconfigured; everything else works.
- **`.things.toml`** (per project, in a repo) — currently just
  `project = "..."`, the boundary override for non-repo directories.

Environment: `$THINGS_DB` (database path), `$THINGS_PROJECT` (boundary override),
and the session id read from the harness (`CLAUDE_CODE_SESSION_ID` /
`THINGS_SESSION`) for change provenance.
