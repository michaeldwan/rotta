-- Squashed init: the current schema as one migration. This is the baseline
-- (PRAGMA user_version = 1). Future schema changes are forward delta migrations
-- (002+); repair/no-op migrations may reserve versions without changing schema.
-- The 19 historical migrations that built this schema were collapsed
-- here — git history holds their rationale. The vestigial `meta` table
-- (schema_version row, read nowhere) was dropped in the squash;
-- PRAGMA user_version records the last applied migration version.
--
-- The init must remain faithful to the schema the old 001..019 produced:
-- internal/db/schema_test.go asserts this build's normalized sqlite_master and
-- PRAGMA table_info match a golden captured from those migrations.

CREATE TABLE things (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'task',
  subtype TEXT,
  outcome TEXT,
  conditions TEXT
) STRICT;

CREATE TABLE properties (
  thing_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  deleted_by TEXT,
  PRIMARY KEY (thing_id, key)
) STRICT, WITHOUT ROWID;

CREATE TABLE edges (
  source_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  deleted_by TEXT,
  PRIMARY KEY (source_id, target_id, type)
) STRICT, WITHOUT ROWID;

-- Machine audit trail. Append-only; no foreign keys so history survives subject
-- deletion. The CHECK constraints keep the thing/edge subject columns mutually
-- exclusive and fully populated for whichever kind a row is.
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
  session TEXT NOT NULL DEFAULT '',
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

-- Facets declare which property keys are spine. Soft deletion preserves
-- retired declarations while excluding them from live reads.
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

-- A comment has exactly one home (thing_id); NULL means floating in scope.
CREATE TABLE comments (
  id TEXT PRIMARY KEY NOT NULL,
  thing_id TEXT REFERENCES things(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  session TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER
) STRICT;

-- Partial indexes keep live-row queries fast as tombstones accumulate.
CREATE INDEX idx_properties_live ON properties(thing_id, key) WHERE deleted_at IS NULL;
CREATE INDEX idx_edges_live ON edges(source_id, target_id, type) WHERE deleted_at IS NULL;
CREATE INDEX idx_facets_live ON facets(key) WHERE deleted_at IS NULL;
CREATE INDEX idx_comments_thing_id ON comments(thing_id, created_at) WHERE deleted_at IS NULL;

CREATE INDEX idx_changes_thing
  ON changes(thing_id, created_at, id)
  WHERE thing_id IS NOT NULL;
CREATE INDEX idx_changes_edge_target
  ON changes(edge_target_id, created_at, id)
  WHERE edge_target_id IS NOT NULL;
CREATE INDEX idx_changes_edge_exact
  ON changes(edge_source_id, edge_target_id, edge_type, created_at, id)
  WHERE edge_source_id IS NOT NULL;

-- Seed the spine facets. Their zero timestamps distinguish built-in metadata
-- from declarations created at runtime.
INSERT INTO facets (key, multi_value, auto_populate, created_at, updated_at, updated_by) VALUES
  ('area',     0, NULL,         0, 0, 'seed'),
  ('priority', 0, NULL,         0, 0, 'seed'),
  ('scope',    1, 'provenance', 0, 0, 'seed');
