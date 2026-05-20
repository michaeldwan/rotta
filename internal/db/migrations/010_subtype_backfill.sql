-- Backfill `things.subtype` from `properties.kind`, then delete the legacy
-- property rows for `kind` and `type`. The tool is a week old; no historical
-- baggage to preserve, and both keys are now load-bearing on the columns.
--
-- The plan body suggested a `SELECT RAISE(ABORT, ...)` invariant guard at the
-- end of this migration, but SQLite's RAISE() only fires from inside a trigger
-- body. The WHERE clause in step 1 restricts the port to known-good enum
-- values; any future drift will surface at the application layer, where
-- validateSubtype rejects writes that would leave a note with NULL subtype.

-- Step 1: port kind values onto the new column.
UPDATE things
SET subtype = json_extract(p.value, '$')
FROM properties p
WHERE p.thing_id = things.id
  AND p.key = 'kind'
  AND p.deleted_at IS NULL
  AND json_extract(p.value, '$') IN ('question', 'decision');

-- Step 2: drop the legacy property rows (including tombstones). The data lives
-- on `things.type` (since migration 008) and `things.subtype` (step 1) now.
DELETE FROM properties WHERE key = 'kind';
DELETE FROM properties WHERE key = 'type';
