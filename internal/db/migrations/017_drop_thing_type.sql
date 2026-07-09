-- migrate:no-foreign-keys
--
-- Drop the obsolete top-level thing type. `things.type` was collapsed to the
-- single value `work`; behavior now comes from status and edges, with `subtype`
-- as a cosmetic reading aid. This rebuild removes the dead column and folds the
-- old pre-collapse values into subtype before the column disappears.
--
-- Existing non-empty subtype wins. Empty subtype gets a one-time mapping from
-- the legacy type value: issue -> issue, plan -> plan, note -> question, and
-- task/work stay unlabelled work. Legacy comment-typed things are discarded:
-- comments now live in the standalone comments table, so any leftover thing row
-- with type=comment is debris from the pre-split model.
--
-- The rebuild copies updated_at/updated_by verbatim so migrated rows don't look
-- freshly edited to the sync LWW merge. Foreign keys are disabled because edges,
-- properties, and comments point at things while the table is rebuilt.

DROP VIEW IF EXISTS things_live;

DELETE FROM properties WHERE thing_id IN (SELECT id FROM things WHERE type = 'comment');
DELETE FROM comments WHERE thing_id IN (SELECT id FROM things WHERE type = 'comment');
DELETE FROM edges WHERE source_id IN (SELECT id FROM things WHERE type = 'comment')
  OR target_id IN (SELECT id FROM things WHERE type = 'comment');

CREATE TABLE things_new (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'observed',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  subtype TEXT,
  outcome TEXT,
  conditions TEXT,
  deleted_at INTEGER,
  deleted_by TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_host TEXT NOT NULL DEFAULT '',
  updated_host TEXT NOT NULL DEFAULT '',
  created_session TEXT NOT NULL DEFAULT '',
  updated_session TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '[]'
) STRICT;

INSERT INTO things_new (
  id, title, body, status, created_at, updated_at, updated_by,
  subtype, outcome, conditions, deleted_at, deleted_by, priority,
  created_by, created_host, updated_host, created_session, updated_session, scopes
)
SELECT
  id, title, body, status, created_at, updated_at, updated_by,
  CASE
    WHEN subtype IS NOT NULL AND subtype != '' THEN subtype
    WHEN type = 'issue' THEN 'issue'
    WHEN type = 'plan' THEN 'plan'
    WHEN type = 'note' THEN 'question'
    ELSE NULL
  END,
  outcome, conditions, deleted_at, deleted_by, priority,
  created_by, created_host, updated_host, created_session, updated_session, scopes
FROM things
WHERE type != 'comment';

DROP TABLE things;
ALTER TABLE things_new RENAME TO things;

CREATE INDEX idx_things_live ON things(status) WHERE deleted_at IS NULL;
CREATE VIEW things_live AS SELECT * FROM things WHERE deleted_at IS NULL;
