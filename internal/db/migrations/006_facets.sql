-- Facets declare which property keys are spine. Values stay freeform on
-- properties; this table just toggles "navigation, not metadata."
--
-- Soft-delete via deleted_at/deleted_by mirrors properties/edges so sync can
-- LWW on `key` and propagate undeclares as tombstones rather than losing them
-- to peer machines that still hold the row.
--
-- Seeds use a fixed epoch so first-contact sync LWW doesn't flap.

CREATE TABLE facets (
  key TEXT PRIMARY KEY NOT NULL,
  multi_value INTEGER NOT NULL DEFAULT 0,
  auto_populate TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  deleted_by TEXT
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_facets_live ON facets(key) WHERE deleted_at IS NULL;

INSERT INTO facets (key, multi_value, auto_populate, created_at, updated_at, updated_by) VALUES
  ('area',     0, NULL,         0, 0, 'seed'),
  ('priority', 0, NULL,         0, 0, 'seed'),
  ('type',     0, NULL,         0, 0, 'seed'),
  ('scope',    1, 'provenance', 0, 0, 'seed');
