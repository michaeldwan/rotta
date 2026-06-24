-- Per-write identity twins of created_at/updated_at on things: who (actor), where
-- (host), which run (session), for both the create and the last update. updated_by
-- already exists (the LWW tiebreak); this adds its created_by twin plus the host
-- and session columns, matching the comments table's created_by+session precedent
-- (001_init.sql) and adding host. Provenance stamps them per write (thing.go); the
-- sync merge carries them (merge.go).
--
-- Additive TEXT NOT NULL DEFAULT '' columns: an ALTER ADD COLUMN fills the default
-- in place without rewriting existing rows' updated_at/updated_by, so no row looks
-- freshly edited to a peer's LWW merge (TestDeltaMigrationsPreserveTimestamps).
-- things_live is SELECT *, so it picks the columns up with nothing to recreate.

ALTER TABLE things ADD COLUMN created_by TEXT NOT NULL DEFAULT '';
ALTER TABLE things ADD COLUMN created_host TEXT NOT NULL DEFAULT '';
ALTER TABLE things ADD COLUMN updated_host TEXT NOT NULL DEFAULT '';
ALTER TABLE things ADD COLUMN created_session TEXT NOT NULL DEFAULT '';
ALTER TABLE things ADD COLUMN updated_session TEXT NOT NULL DEFAULT '';

-- One-time backfill of created_by from the existing created_by property where one
-- was stamped at create (Detect wrote it into the property bag). host/session stay
-- '' for legacy rows — their origin is genuinely unknown, so an empty string is the
-- honest value, not a guess. The UPDATE writes only created_by, leaving
-- updated_at/updated_by untouched so a backfilled row does not look freshly edited.
UPDATE things
SET created_by = json_extract(p.value, '$')
FROM properties p
WHERE p.thing_id = things.id
	AND p.key = 'created_by'
	AND p.deleted_at IS NULL;
