-- migrate:no-foreign-keys
--
-- Comments must have a home. thing_id becomes mandatory and comments stop
-- storing scope — a comment's scope is its owning thing's, derived on read. This
-- forces comments.thing_id NOT NULL, deletes the floating rows (thing_id NULL),
-- and drops the comments.scope column.
--
-- SQLite can neither add a NOT NULL constraint nor drop a column in place, so
-- rebuild the table — the migration 002 precedent. This runs with foreign keys
-- disabled (the no-foreign-keys marker above): the INSERT…SELECT would otherwise
-- re-check each carried comment's thing_id FK to things, and a comment homed on a
-- since-deleted thing (a pre-existing orphan) would abort the migration. A
-- structural rebuild carries the rows that exist through untouched, not enforce
-- integrity the live schema didn't.
--
-- The copy is the delete: only rows with a non-NULL thing_id are carried into the
-- new table, so the floating rows fall away. The two floating rows in the wild
-- are scratch test comments ('verify-leaf-A type', 'fresh-eyes verify') — there
-- is nothing to preserve. Hard-dropping them is sync-safe via migrate-on-pull
-- (git.Engine.Pull): a peer's older snapshot is forward-migrated — running this
-- rebuild — before its rows reach the LWW merge, so an older peer's still-live
-- floating rows are gone from the snapshot and cannot re-add what we just
-- dropped. (The merge is a PK-keyed union upsert: it never deletes a local row
-- for being absent in the remote.) This matches the 008/014 hard-delete pattern.
--
-- updated_at / updated_by are copied through verbatim, so no carried comment
-- looks freshly edited to the merge LWW — the migration stays sync-safe per
-- TestDeltaMigrationsPreserveTimestamps.

CREATE TABLE comments_new (
  id TEXT PRIMARY KEY NOT NULL,
  thing_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  session TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER,
  from_status TEXT,
  to_status TEXT
) STRICT;

INSERT INTO comments_new (id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, deleted_at, from_status, to_status)
SELECT id, thing_id, title, body, created_at, created_by, session, updated_at, updated_by, deleted_at, from_status, to_status
FROM comments
WHERE thing_id IS NOT NULL;

DROP TABLE comments;
ALTER TABLE comments_new RENAME TO comments;

-- The rebuild drops idx_comments_thing_id with the old table; recreate it so
-- live-row queries (GetOwnComments, GetAncestorComments) stay fast.
CREATE INDEX idx_comments_thing_id ON comments(thing_id, created_at) WHERE deleted_at IS NULL;
