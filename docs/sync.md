# Sync

Canonical design doc for `things` sync. Updated as we go.

## Goal

The vertical slice of `things` should stand on its own as a system-wide tool. That means the same DB usable across multiple machines, on any project, without depending on bootstrap scripts from this dev repo.

Today the DB is system-wide (`$XDG_CONFIG_HOME/things/things.db`) but the sync transport is hard-coded to this repo's `origin/sync` branch via shell scripts in `scripts/`. The scripts work but they're scaffolding from inside the workshop — to use `things` for real on other projects, sync has to ship inside the binary, pointed at the user's own remote, and reconcile changes row-by-row instead of file-swapping.

This document is the design. The execution plan lives in `things` as work with `subtype=plan` and child tasks.

## Scope

**In scope for v1:**

- `things sync` CLI subcommand, manual invocation
- Single git backend, single bucket — no scoping, filters, or multi-backend (scope filters + multiple remotes landed as a fast-follow; see "Filtered export" and the multi-remote config below)
- Per-install config (`config.json`) pointing at a user-chosen git remote/branch
- Pluggable engine interface so v2 can swap transports without touching the rest
- Row-level JSON Lines (JSONL) merge engine for v1
- `actor_id` per install (a persisted install identity surfaced by `sync status`, not written into commits) + ms-precision `updated_at`; LWW tiebreaks on `updated_host` for `things`, `updated_by` for the rest (see the merge-rule section below)
- Soft-delete columns on `edges` and `properties` (deletion is a sync correctness requirement)
- Cross-version handling keyed on the DB's `PRAGMA user_version`: an older remote is forward-migrated on pull, a newer one is refused (an early design used a `meta` table for the version; the squash dropped it — the version is now sourced directly from `user_version`)

**Out for v1, but immediate fast-follow (filed as a separate thing, blocks-edge from this plan):**

- Auto-sync trigger ("inline pull if stale, push after mutations"). Design is done; sequencing is a discipline call, not a learning one.

**Deferred (filed as work with `subtype=idea` for future planning):**

- Multi-project context-awareness (scoping, default views, query ergonomics for using `things` across N projects simultaneously). The natural next forcing function after v1 sync lands.
- Friends/sharing milestone (distribution polish, setup ceremony for strangers, sharing slices). Builds on v1 sync + multi-project.
- Multi-backend + work/personal firewall (the full ARCHITECTURE.md sync vision; scope filters and multiple git remotes shipped as a fast-follow).
- 3-way body merge (ARCHITECTURE.md spec; v1 uses row-level LWW on the whole `things` row, including body).
- Trash feature (restore deleted edges/properties; soft-delete makes this possible later).
- Worker/HTTP transport as an alternative engine implementation.
- HLC or vector clocks (only if LWW with the `(updated_at, updated_host)` tiebreak proves insufficient).
- Compaction of soft-deleted rows.
- Structured query options direction for `internal/db` helpers (trigger is real query complexity, not deletion).

## Architecture

Three layers, with the engine boundary doing the heavy lifting for future iteration.

```
┌─────────────────────────────────────────────────────────┐
│ Consumer (CLI commands, internal/db public helpers)     │
│  • mutations stamp updated_at + updated_by              │
│  • soft-delete via deleted_at / deleted_by columns      │
│  • public helpers filter deleted rows; deletion is      │
│    invisible at the API layer                           │
│  • Merge() lives here -- conflict rules are part of     │
│    the contract, not the engine                         │
└─────────────────────────────────────────────────────────┘
                            ↕
┌─────────────────────────────────────────────────────────┐
│ Trigger layer (v1: manual only; v1.1: stale check)      │
│  • sync.lock file lock                                  │
│  • sync-state.json tracks last_synced_at                │
└─────────────────────────────────────────────────────────┘
                            ↕
┌─────────────────────────────────────────────────────────┐
│ Engine (pluggable)                                      │
│   interface {                                           │
│     Pull(ctx) (Snapshot, error)                         │
│     Push(ctx, Snapshot) error                           │
│   }                                                     │
│  • wire format (JSON Lines in v1's git engine)          │
│  • transport (git in v1; HTTP/worker someday)           │
│  • engine-private state lives under its own key in      │
│    sync-state.json                                      │
└─────────────────────────────────────────────────────────┘
```

`Snapshot` is a temp SQLite DB with the same schema. Engines produce/consume one of these; the merge logic is identical regardless of how the snapshot got assembled. JSON Lines on the wire is an implementation detail of the v1 git engine — a future blob engine could ship `things.db` directly with no other changes to the merge.

The conflict resolution rules are part of the data-model contract, not the engine. If a future engine wanted different conflict semantics, that would be a data-model change requiring coordinated rollout — engines don't get to redefine correctness.

## Schema for sync

The sync-bearing schema is the latest shape produced by the embedded migration
set in `internal/db/migrations/`. The squashed init (`001_init.sql`) is only the
baseline; later forward migrations are part of the current sync contract too.
The columns and indexes that make a row syncable:

```sql
-- Things, properties, edges, facets, comments carry ms-precision INTEGER
-- timestamps and last-writer attribution, plus soft-delete columns so deletes
-- propagate as tombstones rather than vanishing on a peer that still holds the
-- row.
--   updated_at INTEGER, updated_by TEXT          -- LWW key
--   deleted_at INTEGER, deleted_by TEXT          -- tombstone (comments: deleted_at only)

-- Partial indexes so live-row queries stay fast as tombstones accumulate.
CREATE INDEX idx_things_live      ON things(status) WHERE deleted_at IS NULL;
CREATE INDEX idx_properties_live ON properties(thing_id, key) WHERE deleted_at IS NULL;
CREATE INDEX idx_edges_live      ON edges(source_id, target_id, type) WHERE deleted_at IS NULL;
CREATE INDEX idx_facets_live     ON facets(key) WHERE deleted_at IS NULL;
CREATE INDEX idx_comments_thing_id ON comments(thing_id, created_at) WHERE deleted_at IS NULL;
```

Per-install identity (`actor_id`) is not DB content — it lives only in
sync-state.json (see the Actor ID section). The squashed init sets the DB's
`PRAGMA user_version` to 1; the vestigial `meta` table (a stale `schema_version`
row, read nowhere) was dropped in the squash.

`things` carries `deleted_at` / `deleted_by` like the other synced tables, and `things delete <id>` is the hard-delete verb (it tombstones the thing and the rows it owns). Delete and `status:canceled` are separate, both live: delete means the row should not exist anywhere (an accidentally-filed secret, a mistaken entry); canceled is a work decision that stays visible and queryable. There is no undelete.

### One version: PRAGMA user_version

There is exactly one version number. Migration filenames are the version contract: each embedded file is named `NNN_name.sql`, migrations run in filename-version order, and the runner sets `PRAGMA user_version` to that `NNN` after the file lands. `db.DatabaseSchemaVersion` reads that PRAGMA from an opened DB; `db.TargetSchemaVersion` is the highest embedded migration filename version this binary carries; `db.SupportedSchemaVersion(n)` accepts version 0 (an empty DB) and exact embedded migration versions. `Export` stamps `DatabaseSchemaVersion` into `meta.json`. No separate wire-format constant, no `meta`-table row — the DB schema version *is* the wire version.

This replaced an earlier two-axis design (a hand-maintained `WireSchemaVersion` bumped only on wire-visible value changes, separate from the DB schema), which had already produced one silent-miss bug class. Collapsing to one number means every landed migration filename reserves a wire version, but gaps are allowed: the version is the filename number, not the count of files.

The 19 historical migrations were squashed into a single `001_init.sql` (baseline `user_version = 1`). Future schema changes are forward delta migrations; baseline squashes may create leading gaps because a newer binary cannot synthesize migrations older than its earliest embedded file. A DB or remote below that earliest embedded version is unsupported by this binary and must first be upgraded with an older binary that still carries those migrations. Repair/no-op migrations may also reserve a version without changing schema. Version 16 is one of those repairs: it ratifies DBs and sync snapshots accidentally stamped with `user_version`/`schema_version` 16 while leaving the 015 table shape and data unchanged.

### Migrate-on-pull

A pull reconciles the remote's `meta.json` version against this binary's explicit migration versions:

- `remote > db.TargetSchemaVersion()` → refuse with `ErrSchemaTooNew`: the remote was written by a newer binary; upgrade *this* one.
- `remote < db.EarliestSchemaVersion()` → refuse with a clear “upgrade with an older binary first” error: this binary no longer embeds a migration path from that old wire shape.
- `remote` is not `db.SupportedSchemaVersion(remote)` → refuse before import: the remote names a version this binary does not embed.
- `remote == db.TargetSchemaVersion()` → import directly.
- otherwise `remote < db.TargetSchemaVersion()` → forward-migrate the snapshot before merge: open it with `db.OpenAtVersion(path, remoteVer)` so its schema matches the remote's wire shape, import the JSON Lines (whose columns line up at that version), then reopen with `db.Open` so the migration runner applies embedded migrations with filename versions greater than `remoteVer` and advances `user_version` to `TargetSchemaVersion`. The merge then sees a snapshot already at the local schema.

This is two machines, one user, so a newer binary can pull an older supported remote and carry it forward — a schema change never strands the remote, and no machine ever has to republish it from scratch. The two unpullable cases are a remote newer than this binary and a remote older than the earliest migration this binary still embeds.

### Migration discipline

Forward migration is only correct if every machine's migrations produce identical rows and never disturb the LWW key. Two rules, now held by hand (the guard tests that enforced them were removed with the rest of the compatibility scaffolding — see `git log`):

1. **A delta migration never writes `updated_at`/`updated_by` on existing rows.** Bumping them makes every migrated row look freshly edited and clobber the peer in the LWW merge (keyed on `updated_at, updated_by`). Copy those columns through untouched. `002_edges_created_at_integer.sql` is the worked example: it backfills `created_at` from `updated_at` but carries `updated_at`/`updated_by` straight across, so no migrated row looks edited.
2. **No non-deterministic SQL in a migration.** No `'now'`/`now()`, `unixepoch`, `random`/`randomblob`, or `current_*` builtins — two machines running the same migration must produce byte-identical rows, or they diverge.

### Timestamp format

Storage: `INTEGER` epoch ms. Fast integer compare, smaller indexes, no format-ambiguity, fits SQLite STRICT. Go converts at the DB boundary via `time.Unix(0, ms*1e6)` / `t.UnixMilli()`.

Wire (JSON Lines): canonical ISO8601 ms string, exactly 24 chars, always UTC `Z`, always 3 ms digits including trailing zeros. Diff-readable in git, debuggable cross-machine, easy to grep. Conversion lives in the wire codec.

This split — fast integers in the DB, readable strings on the wire — costs one conversion per row at the sync boundary and buys us both ends of the tradeoff.

### Actor ID

Per-install identity, derived on first `things sync setup` and persisted only in `sync-state.json`. New installs derive it from the machine's identity — `username@hostname`, with the username from the OS account (`os/user.Current`, not `$USER`) and the hostname from `os.Hostname`, each falling back to `unknown` on error — so recreating a lost `sync-state.json` recovers the same id instead of minting a new one. The derivation reads no git config, so it doesn't vary with the cwd. Installs that predate the derivation switch keep whatever string they already have in `sync-state.json` — these out-of-band values (older random Crockford/ULID ids among them) are not remapped, so the actor population can be mixed. Format doesn't matter here: the value is only ever compared as an opaque string, so any stable per-install identifier works. Stable for the life of the install. Lives outside the DB because identity is per-machine, not per-database — copying the DB to a new machine doesn't carry the old machine's identity with it.

The DB schema does not store actor_id. The sync layer reads it from `sync-state.json` on each invocation and threads it into `Merge(...)` as a parameter. Single source of truth, no risk of drift between the state file and a denormalized DB column.

## Conflict resolution

All conflict resolution happens in `Merge()` inside the consumer/db layer. Engines never resolve conflicts — they only produce snapshots.

**`things` rows** — tombstone-aware LWW on `(updated_at, updated_host)`. The effective timestamp is `MAX(updated_at, COALESCE(deleted_at, 0))`, with an equal-timestamp tie broken by the lexically-larger `updated_host` (the replica identity on a one-DB-per-machine fleet; rewriting only the display actor `updated_by` no longer flips the winner). The whole row replaces, body included. A `things delete <id>` sets `deleted_at`, so a delete competes with a concurrent edit on the same clock and an absent row never resurrects a delete. 3-way body merge is deferred until simultaneous body edits actually bite.

**`properties`** — per-key LWW on `(updated_at, updated_by)` (these tables have no host column; `things` is the only one that tiebreaks on `updated_host`). Soft-delete via `deleted_at`. The effective LWW timestamp is `MAX(updated_at, COALESCE(deleted_at, 0))` — whichever event happened most recently determines the row's state. Re-setting a property after deletion is an upsert that clears `deleted_at`.

**`edges`** — additive insert, soft-delete LWW. If either side has an edge, the merged result has it. If either side has a tombstoned edge (`deleted_at IS NOT NULL`), the LWW comparison decides whether the most recent event was a link or unlink. Re-linking after unlink is an upsert that clears `deleted_at`.

The rule "later wins" handles the case where you unlink on machine A at T1, change your mind and re-link on machine B at T2 > T1 — the link wins because it's newer than the unlink.

## Wire format

The v1 git engine exports the local DB as five JSON Lines files plus one JSON metadata file, commits them parented on the previously-observed remote HEAD, pushes the commit to the configured remote/branch, and inverts the process on pull. Every sync that changes the tree adds a real linear history entry — no orphaned roots, no force-push.

```
things.jsonl         # one row per thing, sorted by id
properties.jsonl     # one row per (thing_id, key)
edges.jsonl          # one row per (source_id, target_id, type)
comments.jsonl       # one row per comment, sorted by id
facets.jsonl         # one row per declared facet key
meta.json            # { "schema_version": N }
```

Every JSON Lines file is sorted by its table's primary key. `meta.json` carries only the schema version (a per-push timestamp or exporter would break the tree-equality "nothing changed" check; that provenance lives in the git commit instead).

No separate tombstones file — `deleted_at` is a column in `properties.jsonl`, `edges.jsonl`, `facets.jsonl`, and `comments.jsonl`.

Every synced table merges by last-writer-wins. `facets.jsonl` follows the same LWW rule as properties/edges (max(updated_at, deleted_at), `updated_by` tiebreak). Pre-v3 snapshots are missing `facets.jsonl`; the engine tolerates them by treating the data as empty for that pull.

**Legacy import.** Remotes created before the `.jsonl` rename may still carry `.ndjson` files. The reader tries `.jsonl` first and falls back to `.ndjson` for every logical file, so existing snapshots continue to import without manual migration. On push, the engine writes `.jsonl` only; the old `.ndjson` files disappear from the tree because the new commit replaces the entire tree.

### Determinism rules

Two machines exporting the same logical state must produce byte-identical JSON Lines. Otherwise git diffs look noisy when nothing changed, and the wire format becomes unreviewable.

The codec is generic: column order and names come from the live schema
(`PRAGMA table_info`), not hand-maintained lists. Only the handful of columns
needing special wire handling are declared in the codec (timestamps, the
raw-JSON columns, the one bool, the omit-when-empty columns). Adding a column to
a synced table needs no codec change.

The export rules:

1. Rows sorted by primary key.
2. Columns within a row in schema (`table_info`) declaration order.
3. Timestamps formatted as canonical ISO8601 ms strings (24 chars, UTC `Z`, 3 ms digits, no scientific notation).
4. No whitespace inside JSON objects. Each row is one line, `\n`-terminated. Final newline at end of file.
5. NULL omitted from output (don't emit `"deleted_at": null` — omit the key). This keeps the common case clean and makes deletions visually distinct in diffs.
6. The raw-JSON columns (`properties.value`, `things.scopes`) pass through unquoted; `facets.multi_value` is a bool. (`comments.from_status`/`to_status` carry NULL when unset, so rule 5 already omits them — no special handling.)

Round-trip and determinism tests (`internal/sync/git/codec_test.go`) lock these in: export→import→export is byte-stable, and two identically-populated DBs export byte-identical output. They must pass on every change to the codec.

### Merge operation

On pull, the engine:

1. Fetches the remote branch, extracts the JSON Lines files.
2. Imports them into a temp SQLite DB with the same schema as a `Snapshot`.
3. Hands the `Snapshot` to `db.Merge(localDB, snapshot)`.

`Merge` runs in one transaction:

- `ATTACH DATABASE` the snapshot as `remote`.
- For each table, upsert rows where remote's effective timestamp is newer, ignore where local's is newer. The exact SQL is per-table because PKs and timestamp columns differ.
- Commit, detach.

On push, the engine:

1. Exports the merged local DB as JSON Lines.
2. Builds a git tree from the files (via plumbing — same approach as the existing scripts).
3. Commits the tree parented on the last commit observed by Pull (parentless only for the genesis push to a branchless remote). The commit subject carries provenance: `sync: snapshot <ts> from <user>@<host> — N things, M props, K edges`.
4. Pushes (regular, non-force). On non-fast-forward rejection (race with another machine), re-Pulls, re-Merges, and retries once. After the second rejection, returns an error.

### Sync output

`things sync` reports both directions as JSON on stdout:

- `pulled` — what the remote brought into local.
- `pushed` — what local published, or `null` when nothing changed and no commit was made.

Both summaries come from one generic SQL classifier (`db.classify`), run over the same ATTACH'd pair of DBs in opposite directions: the pull summary classifies the remote against local *before* the merge upserts (so it reflects what the remote actually changed); the push summary classifies local against the parent snapshot *after* the merge. Each row pair is labeled `added` / `updated` / `removed` / `unchanged` by the same LWW rule the merge upserts apply, so the counts are exactly what the merge did — there is no second code path that can drift from the merge.

Each summary carries per-table counts plus a `changelog`: the things that changed, by `id` and `title`, capped at 20 entries with a `more` count for the rest. The named changelog prints by default — syncing with no feedback about what moved is the friction it removes. Only `things` (the user-visible nouns) populate the changelog; the other tables contribute to the counts.

## Trigger model

v1: manual. The user runs `things sync` when they want a sync.

v1.1 (filed separately, fast-follow): inline auto-trigger. Before processing any CLI command, check `last_synced_at` from sync-state.json; if older than configured interval (default 5min), run a pull-only sync for read commands and a pull-mutate-push for write commands. Network failure does not gate the command — fail soft with a stderr warning and proceed with local data. `--no-sync` escape hatch for offline/scripted use.

The trigger design is fully specified in the fast-follow thing. v1.1 should ship soon after v1, not "wait for pain."

## Config and setup

`$XDG_CONFIG_HOME/things/config.json` names one or more remotes. Each remote
has a path-safe `name`, a git URL, a branch, and an optional `filters` list that
narrows what is exported to it (see "Filtered export" below). A remote with no
filters receives an unfiltered export.

You don't hand-write this file. Running `sync setup` once per remote produces it:

```console
$ things sync setup git@github.com:michaeldwan/my-things-sync.git
$ things sync setup git@github.com:team/project-things.git \
    --name work-project --filters git:github.com/team/project
```

which leaves `config.json` holding:

```json
{
  "remotes": [
    {
      "name": "default",
      "remote": "git@github.com:michaeldwan/my-things-sync.git",
      "branch": "main"
    },
    {
      "name": "work-project",
      "remote": "git@github.com:team/project-things.git",
      "branch": "main",
      "filters": [{ "scope": "git:github.com/team/project" }]
    }
  ]
}
```

`things sync setup <git-url> [--name <name>] [--branch main] [--filters <scope> ...] [--force]`
adds or updates one remote:

1. Adds the remote named by `--name` (default `default`) to `config.json`, creating the file if it's the first. Additive: existing remotes are left untouched. `--filters` sets that remote's scope filters — repeat the flag for an OR list; omit it for an unfiltered remote. Reusing an existing name is an error unless `--force` is passed, which fully replaces that one remote (URL, branch, and filters all overwritten — omitting `--filters` clears them) and resets its sync history so the next sync re-seeds it. `--force` touches only the named remote's state, not the others.

   The git URL's transport must be in an allowlist: a `scheme://` URL is accepted only for `ssh`, `https`, `http`, `git`, or `file`; scp-like `[user@]host:path` (treated as ssh) and bare local filesystem paths are also accepted. Git's remote-helper transports (`ext::`, `fd::`, any `<name>::`) are rejected — `ext::` would run an arbitrary command, so allowing it would turn a setup URL into code execution. The check runs in `Remote.Validate`, the shared gate `sync setup` and every `config.json` load pass through, so an unlisted transport is refused before any disk or network I/O.
2. Derives `actor_id` from the machine's identity — `username@hostname` (username from `os/user.Current`, not `$USER`; hostname from `os.Hostname`) — so a recreated state file recovers the same id instead of minting a new random one.
3. Writes `sync-state.json` — shape `{actor_id, backends: {...}}` — preserving any existing `actor_id` and other remotes' backend state. This is the canonical home for actor_id; the DB does not store it.
4. Runs an initial sync for this remote — the same pull → merge → push as any later sync. Against an empty remote the push seeds it; against a populated one the pull brings the backlog down. That sync is what records this remote's entry in the `backends` map (keyed by name, with its `last_synced_at`).

A missing `sync-state.json` next to an existing `config.json` isn't fatal: the next sync command rebuilds it from the derived `actor_id` and an empty backends map, so a hand-copied config or a wiped state file self-heals with no manual authoring. Hand-editing `config.json` still works for what the flags don't cover (reordering remotes, say), but it's never required to add or change a remote.

`things sync` (no subcommand) runs an independent pull → merge → push cycle for
each configured remote in turn, under one process lock and one open local DB. A
failure on one remote is reported but does not skip the rest; the command exits
non-zero if any remote failed. Each remote uses its own bare repo
(`sync-<name>.git` in the config dir) and its own `engine_state` under its name
in the `backends` map, so the remotes never share git history. `things sync run
--remote <name>` drives only the named remote. `things sync status` emits one
JSON Lines line per remote.

### Filtered export

A remote's `filters` is an OR list of typed match objects; only `scope` is
recognized, matching things whose `scopes` column contains a matching value. A
scope is a shell-style glob whose only wildcards are `*` and `?`, both
segment-bounded — `*` matches within one `/`-delimited segment and does not cross
`/`, `?` matches exactly one non-`/` character — so `git:github.com/work/*`
matches `git:github.com/work/api` but not `git:github.com/work/team/api`. Every
other character is matched literally (including `[` and `\`, which the underlying
`path.Match` would otherwise treat as metacharacters), so a filter with no `*`/`?`
is an exact string match and existing configs export identically. A filtered
push exports just the matching things, their properties and comments, and edges
with both ends in the matched set; facets are excluded. Filtering is
export-only — pull always merges the remote's snapshot into the full local DB.
The pushed-stats summary for a filtered remote is computed from the same scoped
export it sends, so the reported counts match what actually went out.

`sync-state.json` lives at `$XDG_CONFIG_HOME/things/sync-state.json`:

```json
{
  "actor_id": "michael@studio.local",
  "backends": {
    "default": {
      "last_synced_at": "2026-05-15T20:07:30.123Z",
      "engine_state": { "last_commit": "abc123..." }
    }
  }
}
```

The `engine_state` blob is opaque to the rest of `things` — engines own their bookkeeping. The v1 git engine tracks the last commit it observed so it can recognize "nothing changed" and skip work.

## Failure modes

**Network timeout (fetch or push).** Aggressive 30-second timeout per network operation. On failure: stderr warning, `last_synced_at` is *not* updated (so the next sync retries cleanly), command returns non-zero. The v1.1 inline auto-trigger fails soft and continues; explicit `things sync` returns the error.

**Push race.** Plain `git push`. On non-fast-forward rejection, fetch + re-merge + retry once. Second rejection returns an error with both side's commit IDs in the message.

**Schema-version mismatch.** There is one version: the DB's `PRAGMA user_version`, stamped into `meta.json` on export. That value is the explicit migration filename version, not the count of embedded files. On pull the engine compares the remote's `meta.json` version to this binary's `TargetSchemaVersion` and supported embedded versions:

- `remote > target` → `ErrSchemaTooNew`: the remote was written by a newer binary; upgrade *this* one. The error names the version pair.
- `remote < earliest` → refuse with an “upgrade with an older binary first” message; this binary no longer carries the migrations needed to read that remote shape.
- `remote` names a gap → refuse because it is not an embedded migration version.
- `remote == target` → import.
- supported `remote < target` → forward-migrate the snapshot to the target version, then merge (see "Migrate-on-pull" above).

A newer binary carries an older supported remote forward, so a cross-version state is self-healing as long as the machine that wrote the remote is not ahead of the one reading it and the remote is not older than this binary's baseline. There is no force-republish recovery path for unsupported versions; use a binary that supports the remote's schema version.

**Mid-merge crash.** The merge is wrapped in a transaction; SQLite rolls back on crash. `sync-state.json` is only updated after the merge commits and the push succeeds. No partial state.

**Lock contention.** `sync.lock` file lock at `$XDG_CONFIG_HOME/things/sync.lock`. `things sync` acquires it for the duration. The v1.1 auto-trigger respects the same lock — concurrent sessions skip rather than queue.

**First sync on a fresh machine.** Local DB is either empty or already populated. Setup's initial pull merges remote into local; no special-casing required because the merge already handles "row in remote, not in local → insert." First push from a fresh remote uploads the whole local DB.

## Open questions

These can be answered during implementation; flagging them so they don't get lost.

1. **Schema migration mechanics.** `ALTER TABLE` in SQLite can't change a column type, so the timestamp upgrade requires a table rebuild (`CREATE TABLE new_things AS ...; INSERT ...; DROP old; RENAME new`). The migration runner needs to handle this cleanly. Worth a contained test that runs migration `001 -> 002` on a populated DB.

2. **Exact JSON field order per table.** Picked at implementation time, documented in the codec. Probably: `id`, then natural ordering of other PK components, then `updated_at`, `updated_by`, `deleted_at`, `deleted_by`, then the rest. Lock it in a constant.

3. **Initial-push UX.** On `sync setup`, if the local DB has content and the remote is empty, do we push automatically or prompt? Probably push without prompting — explicit `sync setup` is consent. Confirm during implementation.

4. **Error message for "your binary is too old."** Schema-version mismatch needs an actionable error: which version is remote, which is local, what to do. Probably "upgrade `things` to a version supporting schema vN; your version supports vM."

5. **Tiebreak column for legacy data.** Existing rows have no `updated_by`/`updated_host`. Migration backfills with `'legacy'` as a sentinel. Sync merge treats `'legacy'` as oldest for tiebreaks. Confirm this doesn't cause silently-wrong merges in edge cases.

6. **Sync command output.** Probably JSON to stdout summarizing what happened (rows pulled, rows pushed, conflicts, time taken). Human-readable to stderr when isatty. Same convention as the rest of the CLI.

## Non-goals

Explicit so future readers know what was considered and rejected for v1:

- **Multi-backend / firewall.** v1 has one git backend. Scope filters and multiple remotes shipped as a fast-follow (see "Filtered export" above); a non-git backend and a full work/personal firewall remain the ARCHITECTURE.md sync vision, tied to the friends/sharing milestone.
- **3-way body merge.** Row-level LWW on the whole `things` row in v1. Bodies that get simultaneously edited will lose one side's changes. Acceptable for single-user-multi-machine until it bites.
- **HLC / vector clocks.** The `(updated_at, updated_host)` tiebreak is enough for the target use case. Adding HLC adds clock-discipline and write-path complexity for a problem we don't have.
- **Tombstones table.** Soft-delete columns on the live tables instead. Simpler, one-place state, no separate audit story — and there is no separate audit table at all; transition narration lives in tagged comments.
- **Auto-sync in v1.** Filed as fast-follow. Explicit `things sync` first; verify the engine is sound under real use; then ship the trigger.
- **Trash feature.** Soft-delete makes restore-from-deleted possible in principle, but no API surface for it in v1. Filed as an idea.
- **Daemon.** Sync is short-lived, network-bound, and runs through the OS. A daemon adds install ceremony for no benefit at v1 scope.
