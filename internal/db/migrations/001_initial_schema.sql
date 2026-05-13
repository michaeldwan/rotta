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
