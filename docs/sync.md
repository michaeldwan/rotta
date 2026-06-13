# Sync

Canonical design doc for `things` sync. Updated as we go.

## Goal

The vertical slice of `things` should stand on its own as a system-wide tool. That means the same DB usable across multiple machines, on any project, without depending on bootstrap scripts from this dev repo.

Today the DB is system-wide (`$XDG_CONFIG_HOME/things/things.db`) but the sync transport is hard-coded to this repo's `origin/sync` branch via shell scripts in `scripts/`. The scripts work but they're scaffolding from inside the workshop — to use `things` for real on other projects, sync has to ship inside the binary, pointed at the user's own remote, and reconcile changes row-by-row instead of file-swapping.

This document is the design. The execution plan lives in `things` as a `type=work subtype=plan` with child tasks.

## Scope

**In scope for v1:**

- `things sync` CLI subcommand, manual invocation
- Single git backend, single bucket — no scoping, filters, or multi-backend
- Per-install config (`config.toml`) pointing at a user-chosen git remote/branch
- Pluggable engine interface so v2 can swap transports without touching the rest
- Row-level NDJSON merge engine for v1
- `actor_id` per install + ms-precision `updated_at` + `updated_by`
- Soft-delete columns on `edges` and `properties` (deletion is a sync correctness requirement)
- `meta(schema_version)` table for cross-version negotiation

**Out for v1, but immediate fast-follow (filed as a separate thing, blocks-edge from this plan):**

- Auto-sync trigger ("inline pull if stale, push after mutations"). Design is done; sequencing is a discipline call, not a learning one.

**Deferred (filed as `type=work subtype=idea` for future planning):**

- Multi-project context-awareness (scoping, default views, query ergonomics for using `things` across N projects simultaneously). The natural next forcing function after v1 sync lands.
- Friends/sharing milestone (distribution polish, setup ceremony for strangers, sharing slices). Builds on v1 sync + multi-project.
- Multi-backend + filters + work/personal firewall (the full ARCHITECTURE.md sync vision).
- 3-way body merge (ARCHITECTURE.md spec; v1 uses row-level LWW on the whole `things` row, including body).
- Trash feature (restore deleted edges/properties; soft-delete makes this possible later).
- Worker/HTTP transport as an alternative engine implementation.
- HLC or vector clocks (only if LWW with `(updated_at, actor_id)` tiebreak proves insufficient).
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
│  • wire format (NDJSON in v1's git engine)              │
│  • transport (git in v1; HTTP/worker someday)           │
│  • engine-private state lives under its own key in      │
│    sync-state.json                                      │
└─────────────────────────────────────────────────────────┘
```

`Snapshot` is a temp SQLite DB with the same schema. Engines produce/consume one of these; the merge logic is identical regardless of how the snapshot got assembled. NDJSON-on-the-wire is an implementation detail of the v1 git engine — a future blob engine could ship `things.db` directly with no other changes to the merge.

The conflict resolution rules are part of the data-model contract, not the engine. If a future engine wanted different conflict semantics, that would be a data-model change requiring coordinated rollout — engines don't get to redefine correctness.

## Schema additions

A new migration `002_sync_foundations.sql` adds:

```sql
-- Stable per-install identity
CREATE TABLE meta (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

-- Populated by the migration:
--   schema_version = '2'
-- actor_id does NOT live here -- it's per-install identity, not DB content,
-- and lives only in sync-state.json (see Actor ID section).

-- Things: ms-precision timestamps, last-writer attribution
ALTER TABLE things ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';
-- Plus column-type migration: created_at/updated_at TEXT -> INTEGER (epoch ms)
-- via table rebuild. Existing seconds-precision values get *1000 to upgrade.

-- Properties: soft-delete + updated tracking
ALTER TABLE properties ADD COLUMN updated_at  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE properties ADD COLUMN updated_by  TEXT    NOT NULL DEFAULT '';
ALTER TABLE properties ADD COLUMN deleted_at  INTEGER;
ALTER TABLE properties ADD COLUMN deleted_by  TEXT;

-- Edges: same shape
ALTER TABLE edges      ADD COLUMN updated_at  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE edges      ADD COLUMN updated_by  TEXT    NOT NULL DEFAULT '';
ALTER TABLE edges      ADD COLUMN deleted_at  INTEGER;
ALTER TABLE edges      ADD COLUMN deleted_by  TEXT;

-- Partial indexes so live-row queries stay fast
CREATE INDEX idx_properties_live ON properties(thing_id, key)
  WHERE deleted_at IS NULL;
CREATE INDEX idx_edges_live ON edges(source_id, target_id, type)
  WHERE deleted_at IS NULL;
```

`things` does not get `deleted_at` in v1 — there's no hard delete path, and `status:canceled` does the work. If `things` ever needs hard-delete (GDPR, accidentally-filed secret), it gets the columns at that time.

### Timestamp format

Storage: `INTEGER` epoch ms. Fast integer compare, smaller indexes, no format-ambiguity, fits SQLite STRICT. Go converts at the DB boundary via `time.Unix(0, ms*1e6)` / `t.UnixMilli()`.

Wire (NDJSON): canonical ISO8601 ms string, exactly 24 chars, always UTC `Z`, always 3 ms digits including trailing zeros. Diff-readable in git, debuggable cross-machine, easy to grep. Conversion lives in the wire codec.

This split — fast integers in the DB, readable strings on the wire — costs one conversion per row at the sync boundary and buys us both ends of the tradeoff.

### Actor ID

Per-install ULID, generated on first `things sync setup`, persisted only in `sync-state.json`. Stable for the life of the install. Used as the LWW tiebreaker when two rows have identical `updated_at`. Lives outside the DB because identity is per-machine, not per-database — copying the DB to a new machine doesn't carry the old machine's identity with it.

The DB schema does not store actor_id. The sync layer reads it from `sync-state.json` on each invocation and threads it into `Merge(...)` as a parameter. Single source of truth, no risk of drift between the state file and a denormalized DB column.

## Conflict resolution

All conflict resolution happens in `Merge()` inside the consumer/db layer. Engines never resolve conflicts — they only produce snapshots.

**`things` rows** — LWW on `(updated_at, actor_id)`. The whole row replaces; body is included in this. 3-way body merge is deferred until simultaneous body edits actually bite.

**`properties`** — per-key LWW on `(updated_at, actor_id)`. Soft-delete via `deleted_at`. The effective LWW timestamp is `MAX(updated_at, COALESCE(deleted_at, 0))` — whichever event happened most recently determines the row's state. Re-setting a property after deletion is an upsert that clears `deleted_at`.

**`edges`** — additive insert, soft-delete LWW. If either side has an edge, the merged result has it. If either side has a tombstoned edge (`deleted_at IS NOT NULL`), the LWW comparison decides whether the most recent event was a link or unlink. Re-linking after unlink is an upsert that clears `deleted_at`.

The rule "later wins" handles the case where you unlink on machine A at T1, change your mind and re-link on machine B at T2 > T1 — the link wins because it's newer than the unlink.

## Wire format

The v1 git engine exports the local DB as five NDJSON files plus one JSON metadata file, commits them parented on the previously-observed remote HEAD, pushes the commit to the configured remote/branch, and inverts the process on pull. Every sync that changes the tree adds a real linear history entry — no orphaned roots, no force-push.

```
things.ndjson         # one row per thing, sorted by id
properties.ndjson     # one row per (thing_id, key), sorted lexically
edges.ndjson          # one row per (source_id, target_id, type)
changes.ndjson        # one row per audit event, sorted by (created_at, id)
facets.ndjson         # one row per declared facet key
meta.json             # schema_version, exported_at, exporter_actor
```

No separate tombstones file — `deleted_at` is a column in `properties.ndjson`, `edges.ndjson`, and `facets.ndjson`.

`changes.ndjson` is append-only: rows are immutable, and merge inserts any id the receiver doesn't already have. `facets.ndjson` follows the same LWW rule as properties/edges (max(updated_at, deleted_at), actor tiebreak). Pre-v3 snapshots are missing `changes.ndjson` and `facets.ndjson`; the engine tolerates them by treating the data as empty for that pull.

### Determinism rules

Two machines exporting the same logical state must produce byte-identical NDJSON. Otherwise git diffs look noisy when nothing changed, and the wire format becomes unreviewable.

The export rules:

1. Rows sorted by primary key, lexicographically.
2. JSON keys within a row in a fixed declared order (schema-defined, documented in the codec module). Not alphabetical — easier to read with the obvious fields first.
3. Timestamps formatted as canonical ISO8601 ms strings (24 chars, UTC `Z`, 3 ms digits, no scientific notation).
4. No whitespace inside JSON objects. Each row is one line, `\n`-terminated. Final newline at end of file.
5. NULL omitted from output (don't emit `"deleted_at": null` — omit the key). This keeps the common case clean and makes deletions visually distinct in diffs.
6. Numbers emitted as numbers, never strings. Booleans as booleans.

A golden-file test compares fixture DBs against expected NDJSON output to lock these in. The test must pass on every change to the codec.

### Merge operation

On pull, the engine:

1. Fetches the remote branch, extracts the NDJSON files.
2. Imports them into a temp SQLite DB with the same schema as a `Snapshot`.
3. Hands the `Snapshot` to `db.Merge(localDB, snapshot)`.

`Merge` runs in one transaction:

- `ATTACH DATABASE` the snapshot as `remote`.
- For each table, upsert rows where remote's effective timestamp is newer, ignore where local's is newer. The exact SQL is per-table because PKs and timestamp columns differ.
- Commit, detach.

On push, the engine:

1. Exports the merged local DB as NDJSON.
2. Builds a git tree from the files (via plumbing — same approach as the existing scripts).
3. Commits the tree parented on the last commit observed by Pull (parentless only for the genesis push to a branchless remote). The commit subject carries provenance: `sync: snapshot <ts> from <user>@<host> (actor <id>) — N things, M props, K edges`.
4. Pushes (regular, non-force). On non-fast-forward rejection (race with another machine), re-Pulls, re-Merges, and retries once. After the second rejection, returns an error.

## Trigger model

v1: manual. The user runs `things sync` when they want a sync.

v1.1 (filed separately, fast-follow): inline auto-trigger. Before processing any CLI command, check `last_synced_at` from sync-state.json; if older than configured interval (default 5min), run a pull-only sync for read commands and a pull-mutate-push for write commands. Network failure does not gate the command — fail soft with a stderr warning and proceed with local data. `--no-sync` escape hatch for offline/scripted use.

The trigger design is fully specified in the fast-follow thing. v1.1 should ship soon after v1, not "wait for pain."

## Config and setup

`$XDG_CONFIG_HOME/things/config.toml`:

```toml
[sync]
backend = "git"
remote  = "git@github.com:michaeldwan/my-things-sync.git"
branch  = "main"
```

`things sync setup <git-url> [--branch main]`:

1. Writes the config above.
2. Generates `actor_id` (ULID).
3. Writes `sync-state.json` with `{actor_id, backends: {default: {last_synced_at: null}}}`. This is the canonical home for actor_id; the DB does not store it.
4. Does an initial pull if the remote already has data; otherwise does an initial push to seed it.

`things sync` (no subcommand) does a sync against the configured backend.

`sync-state.json` lives at `$XDG_CONFIG_HOME/things/sync-state.json`:

```json
{
  "actor_id": "01krpz...",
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

**Schema-version mismatch.** Two version axes are in play and must not be conflated:

- *DB schema migrations* (`internal/db/migrations/001…`) — one-time, ordered transforms of the **local** SQLite DB. A binary runs them on open to build its own DB. Purely internal; they never cross the wire.
- *Sync wire format version* (`WireSchemaVersion`, currently **5**) — the version of the NDJSON-on-git **protocol**: the shape and values of data as it crosses between machines. Stamped in `meta.json`.

The two are independent. They moved together historically only because some migrations happened to change wire-visible values (the status enum at migration 013 → wire 4; the type collapse at 014 → wire 5). They are not the same number and must not be assumed equal: migration 016 normalized wire-visible `scope` values *without* a wire bump — the exact class of mistake the contract below exists to prevent.

The wire invariant is one-directional: a newer binary reads an older remote; an older binary never reads a newer one. On pull the engine forks on the version gap:

- `remote > local` → refuse (`ErrSchemaTooNew`). The local binary can't know what a future format means; the error names the gap and tells the user to upgrade.
- `remote == local` → import unchanged.
- `remote < local` → forward-map the decoded snapshot through the registered mapping chain before import.

**The forward-mapping contract (from v5 on).** v5 is the baseline. Any change that alters the wire format — a value rewrite, a field reorder, a structural change — must, *in the same change*: (1) bump `WireSchemaVersion`, and (2) ship a forward mapping `v(N) → v(N+1)`: a pure function over the decoded wire snapshot (`Snapshot → Snapshot`), registered keyed by from-version, applied in sequence `for v := remote; v < local; v++ { mappings[v](snap) }`. An *additive*, omit-on-wire ↔ NULL field round-trips safely and needs no bump; a *value rewrite* of existing wire data always does. The bump trigger is wire-visibility, **decoupled from DB-migration numbering** — that is what makes the migration-016 mistake structurally unrepeatable. With exactly one real consumer (this repo), the contract guarantees every instance upgrades cleanly forward from v5 forever.

This is a *contract*, not built infrastructure. There are no mappings today — v5 is the floor. The mapping machinery (decode-to-`Snapshot` seam, the registry, and the `remote < local` fork above) gets built at the first real bump (v5 → v6), together with that first mapping, proven by a real caller rather than stood up speculatively. Until then `remote < local` should not occur (every instance is at v5); the engine keeps `ErrSchemaTooOld` as a loud guard for it.

**Recovering a stuck remote.** If a remote is left carrying a payload the current binary won't pull — e.g. the pre-baseline state that motivated this contract — `things sync --reset-remote` discards the remote's history and republishes the local DB as a fresh root commit at the current wire version. It is the deliberate "this side is authoritative, overwrite the other" escape hatch (a future `--reset-local` is the mirror). It skips pull/merge, force-pushes a parentless commit, and resets `LastCommit` so the next plain sync is a no-op.

**Mid-merge crash.** The merge is wrapped in a transaction; SQLite rolls back on crash. `sync-state.json` is only updated after the merge commits and the push succeeds. No partial state.

**Lock contention.** `sync.lock` file lock at `$XDG_CONFIG_HOME/things/sync.lock`. `things sync` acquires it for the duration. The v1.1 auto-trigger respects the same lock — concurrent sessions skip rather than queue.

**First sync on a fresh machine.** Local DB is either empty or already populated. Setup's initial pull merges remote into local; no special-casing required because the merge already handles "row in remote, not in local → insert." First push from a fresh remote uploads the whole local DB.

## Open questions

These can be answered during implementation; flagging them so they don't get lost.

1. **Schema migration mechanics.** `ALTER TABLE` in SQLite can't change a column type, so the timestamp upgrade requires a table rebuild (`CREATE TABLE new_things AS ...; INSERT ...; DROP old; RENAME new`). The migration runner needs to handle this cleanly. Worth a contained test that runs migration `001 -> 002` on a populated DB.

2. **Exact JSON field order per table.** Picked at implementation time, documented in the codec. Probably: `id`, then natural ordering of other PK components, then `updated_at`, `updated_by`, `deleted_at`, `deleted_by`, then the rest. Lock it in a constant.

3. **Initial-push UX.** On `sync setup`, if the local DB has content and the remote is empty, do we push automatically or prompt? Probably push without prompting — explicit `sync setup` is consent. Confirm during implementation.

4. **Error message for "your binary is too old."** Schema-version mismatch needs an actionable error: which version is remote, which is local, what to do. Probably "upgrade `things` to a version supporting schema vN; your version supports vM."

5. **`actor_id` for legacy data.** Existing rows have no `updated_by`. Migration backfills with `'legacy'` as a sentinel. Sync merge treats `'legacy'` as oldest for tiebreaks. Confirm this doesn't cause silently-wrong merges in edge cases.

6. **Sync command output.** Probably JSON to stdout summarizing what happened (rows pulled, rows pushed, conflicts, time taken). Human-readable to stderr when isatty. Same convention as the rest of the CLI.

## Non-goals

Explicit so future readers know what was considered and rejected for v1:

- **Filters / multi-backend / firewall.** The full ARCHITECTURE.md sync vision. v1 has one backend, one bucket, no slicing. Adding it is a future plan tied to the friends/sharing milestone.
- **3-way body merge.** Row-level LWW on the whole `things` row in v1. Bodies that get simultaneously edited will lose one side's changes. Acceptable for single-user-multi-machine until it bites.
- **HLC / vector clocks.** `(updated_at, actor_id)` tiebreak is enough for the target use case. Adding HLC adds clock-discipline and write-path complexity for a problem we don't have.
- **Tombstones table.** Soft-delete columns on the live tables instead. Simpler, one-place state, no separate audit story. Audit lives in the message log feature (`01krpjn7g1`), not here.
- **Auto-sync in v1.** Filed as fast-follow. Explicit `things sync` first; verify the engine is sound under real use; then ship the trigger.
- **Trash feature.** Soft-delete makes restore-from-deleted possible in principle, but no API surface for it in v1. Filed as an idea.
- **Daemon.** Sync is short-lived, network-bound, and runs through the OS. A daemon adds install ceremony for no benefit at v1 scope.
