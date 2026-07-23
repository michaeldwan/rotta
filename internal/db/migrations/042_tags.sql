CREATE TABLE tags (
  thing_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  deleted_by TEXT,
  PRIMARY KEY (thing_id, tag)
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_tags_live ON tags(thing_id, tag) WHERE deleted_at IS NULL;

-- Backfill the established classification conventions. Runtime writes apply the
-- full shared normalizer; this historical import handles the valid string and
-- array shapes previously accepted in the free-form properties bag.
INSERT OR IGNORE INTO tags (thing_id, tag, updated_at, updated_by)
SELECT thing_id, lower(replace(trim(json_extract(value, '$')), ' ', '-')), updated_at, updated_by
FROM properties
WHERE key = 'area' AND deleted_at IS NULL AND json_type(value) = 'text'
  AND trim(json_extract(value, '$')) <> '';

INSERT OR IGNORE INTO tags (thing_id, tag, updated_at, updated_by)
SELECT p.thing_id, lower(replace(trim(j.value), ' ', '-')), p.updated_at, p.updated_by
FROM properties p, json_each(p.value) j
WHERE p.key = 'tags' AND p.deleted_at IS NULL AND json_type(p.value) = 'array'
  AND j.type = 'text' AND trim(j.value) <> '';

INSERT OR IGNORE INTO tags (thing_id, tag, updated_at, updated_by)
SELECT thing_id, lower(replace(trim(json_extract(value, '$')), ' ', '-')), updated_at, updated_by
FROM properties
WHERE key = 'tags' AND deleted_at IS NULL AND json_type(value) = 'text'
  AND trim(json_extract(value, '$')) <> '';

DELETE FROM properties WHERE key IN ('area', 'tags') AND deleted_at IS NULL;
