-- Sync foundations: meta table, ms-precision timestamps, soft-delete columns.
-- The table rebuild for `things` requires foreign_keys=OFF; the migration
-- runner is configured to disable FKs for this migration (see db.go).

CREATE TABLE meta (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

INSERT INTO meta (key, value) VALUES ('schema_version', '2');

-- Rebuild things: created_at/updated_at TEXT (RFC3339 seconds) -> INTEGER (epoch ms),
-- add updated_by. Backfill timestamps as seconds*1000 and updated_by='legacy'.
CREATE TABLE things_new (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
) STRICT;

INSERT INTO things_new (id, title, body, status, created_at, updated_at, updated_by)
SELECT
  id, title, body, status,
  CAST(strftime('%s', created_at) AS INTEGER) * 1000,
  CAST(strftime('%s', updated_at) AS INTEGER) * 1000,
  'legacy'
FROM things;

DROP TABLE things;
ALTER TABLE things_new RENAME TO things;

-- Properties: soft-delete + LWW tracking columns.
ALTER TABLE properties ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE properties ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';
ALTER TABLE properties ADD COLUMN deleted_at INTEGER;
ALTER TABLE properties ADD COLUMN deleted_by TEXT;

UPDATE properties SET
  updated_at = COALESCE((SELECT t.updated_at FROM things t WHERE t.id = properties.thing_id), 0),
  updated_by = 'legacy';

-- Edges: same shape. Pre-002 edges only had created_at (TEXT seconds); backfill
-- updated_at from it.
ALTER TABLE edges ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE edges ADD COLUMN updated_by TEXT NOT NULL DEFAULT '';
ALTER TABLE edges ADD COLUMN deleted_at INTEGER;
ALTER TABLE edges ADD COLUMN deleted_by TEXT;

UPDATE edges SET
  updated_at = CAST(strftime('%s', created_at) AS INTEGER) * 1000,
  updated_by = 'legacy';

-- Partial indexes keep live-row queries fast as tombstones accumulate.
CREATE INDEX idx_properties_live ON properties(thing_id, key) WHERE deleted_at IS NULL;
CREATE INDEX idx_edges_live ON edges(source_id, target_id, type) WHERE deleted_at IS NULL;
