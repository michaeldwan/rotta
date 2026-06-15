-- migrate:no-foreign-keys
--
-- Convert edges.created_at from TEXT to INTEGER epoch-ms, matching every other
-- timestamp column. It was the lone holdout stored as an ISO-8601 string, and
-- the sync codec reads created_at as epoch-ms everywhere: reading the string via
-- ColumnInt64 coerced it to a garbage integer (e.g. "2026-..." -> 2026) and
-- corrupted the value on every export/import. INTEGER makes the codec's by-name
-- timestamp treatment correct for edges too.
--
-- SQLite can't change a column type in place, so rebuild the table. This runs
-- with foreign keys disabled (the no-foreign-keys marker above): no table has a
-- foreign key INTO edges, so the DROP cascades nothing, but the INSERT…SELECT
-- would otherwise re-check each edge's OUTBOUND FK to things and a pre-existing
-- orphan edge would abort the migration. A type change must carry whatever rows
-- exist through untouched, not enforce integrity the live schema didn't.
--
-- Backfill created_at from updated_at: the original values are unrecoverable
-- from a live DB (already corrupted to small integers by the old codec), and
-- updated_at equals the creation time for any edge never modified after
-- creation. Deterministic across machines (no clock/random) and updated_at /
-- updated_by are copied through untouched, so no row looks freshly edited to the
-- merge LWW.

CREATE TABLE edges_new (
  source_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  deleted_by TEXT,
  PRIMARY KEY (source_id, target_id, type)
) STRICT, WITHOUT ROWID;

INSERT INTO edges_new (source_id, target_id, type, reason, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
SELECT source_id, target_id, type, reason, updated_at, created_by, updated_at, updated_by, deleted_at, deleted_by
FROM edges;

DROP TABLE edges;
ALTER TABLE edges_new RENAME TO edges;

CREATE INDEX idx_edges_live ON edges(source_id, target_id, type) WHERE deleted_at IS NULL;
