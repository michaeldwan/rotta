# Plan 01: DB foundation

**Status:** pending
**Goal:** A working SQLite database layer that the rest of the CLI builds on. Open, migrate, query, close. No CLI commands yet — this is the `internal/db` package.

## Dependencies

`zombiezen.com/go/sqlite` (+ `modernc.org/sqlite` as the underlying driver)

## Work units

### 1. Migration runner + initial schema

Build together, test together. The migration runner reads embedded SQL files, tracks applied migrations in a `_migrations` table, runs unapplied ones in order. The initial schema is the first migration.

The runner is the right place to start because it's the most logic-dense piece — sequencing, idempotency, error handling on partial application. TDD this: write a test that opens `:memory:`, runs migrations, verifies schema; a test that re-running is idempotent; a test that a bad migration rolls back cleanly.

Schema (`001_initial_schema.sql`):

```sql
CREATE TABLE things (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE properties (
  thing_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (thing_id, key)
) STRICT, WITHOUT ROWID;

CREATE TABLE edges (
  source_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source_id, target_id, type)
) STRICT, WITHOUT ROWID;
```

Timestamps as TEXT (RFC 3339). Properties value is JSON text. ULIDs for thing IDs (but ULID generation isn't this plan's concern — tests can use hardcoded IDs).

### 2. DB open/close with pragmas

A `DB` type wrapping a `sqlitex.Pool`. On open: create parent directory if needed, set WAL mode, foreign keys on, busy timeout 5s, `synchronous = NORMAL`. Run migrations before returning. The DB path is passed in — the default `~/.config/things/things.db` is the caller's responsibility.

Test: open a temp-file DB, confirm pragmas are set (query them back), confirm migrations ran.

Use `sqlitex.Pool` with a standalone migration runner, not `sqlitemigration.Pool`. The latter couples migration to pool lifecycle via async callbacks — appropriate for the multi-shard blob store but overcomplicated here.

### 3. Query helpers

Thin wrappers reducing the `pool.Get` / `defer pool.Put` / `sqlitex.Execute` boilerplate:
- `Exec` — execute a statement, no result rows
- `QueryRow` — execute, expect one row, call a scan function
- `Query` — execute, call a function per row
- `WithTx` — execute a function inside a transaction

Test these against the real schema: insert a thing, read it back, update it, delete it. These tests double as validation that the schema works end-to-end.

## What does NOT get built

- CLI commands (plan 02)
- ULID generation (plan 02)
- Property/edge helper functions beyond what the schema provides (plan 02+)
- Config loading, path resolution (later)

## Open questions for implementer

- Pool size — start with 10, tune later.
- Whether `sqlitex.Pool` or `sqlitemigration.Pool` ends up being the right choice. Recommendation is the former. If the implementer finds a reason to prefer the latter, document why.

## Verification

`mise run test` passes.
