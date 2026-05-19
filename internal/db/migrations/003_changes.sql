-- Machine audit trail. Append-only, immutable, high-volume. Separate from
-- `things` because shape and lifecycle differ. No foreign keys: changes
-- outlive their subjects intentionally so history survives subject deletion.

CREATE TABLE changes (
  id TEXT PRIMARY KEY NOT NULL,
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('thing', 'edge')),
  thing_id TEXT,
  edge_source_id TEXT,
  edge_target_id TEXT,
  edge_type TEXT,
  actor TEXT NOT NULL DEFAULT '',
  op TEXT NOT NULL CHECK (op IN ('create', 'update', 'link', 'unlink')),
  diff TEXT NOT NULL DEFAULT '{}',
  message TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  CHECK (
    (subject_kind = 'thing'
      AND thing_id IS NOT NULL
      AND edge_source_id IS NULL
      AND edge_target_id IS NULL
      AND edge_type IS NULL)
    OR
    (subject_kind = 'edge'
      AND thing_id IS NULL
      AND edge_source_id IS NOT NULL
      AND edge_target_id IS NOT NULL
      AND edge_type IS NOT NULL)
  )
) STRICT;

CREATE INDEX idx_changes_thing
  ON changes(thing_id, created_at, id)
  WHERE thing_id IS NOT NULL;

CREATE INDEX idx_changes_edge_target
  ON changes(edge_target_id, created_at, id)
  WHERE edge_target_id IS NOT NULL;

CREATE INDEX idx_changes_edge_exact
  ON changes(edge_source_id, edge_target_id, edge_type, created_at, id)
  WHERE edge_source_id IS NOT NULL;
