-- 012 promoted created_by to a first-class column and backfilled it from the
-- created_by property, but left that property in place — so a legacy row carries
-- created_by twice (the column and a duplicate properties row) while new rows have
-- only the column (Detect stopped writing it to the bag). Retire the duplicate so
-- every row is single-sourced.
--
-- This is a separate migration, not an edit to 012: sqlitemigration applies by
-- PRAGMA user_version, so a DB already at version 12 (the live store, which
-- auto-migrated this session) would never re-run an edited 012. A new migration
-- runs on every DB still at 12.
--
-- Soft-delete rather than DELETE so the tombstone syncs. deleted_at = updated_at + 1
-- makes the tombstone's effective LWW timestamp (MAX(updated_at, deleted_at), see
-- merge.go) strictly exceed the live row's, so it wins deterministically over a
-- peer that has not run this migration yet. Both machines compute the identical
-- tombstone from the same source row, so a post-cutover merge is a no-op.
UPDATE properties
SET deleted_at = updated_at + 1,
	deleted_by = 'migration_013'
WHERE key = 'created_by'
	AND deleted_at IS NULL;
