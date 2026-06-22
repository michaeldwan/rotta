-- Promote priority from the free-form properties bag to a first-class column on
-- things: a bounded signed integer, NOT NULL DEFAULT 0 (1 = more important,
-- 0 = normal, -1 = less; higher sorts first). This is the expand step — purely
-- additive. Reads still come from properties.priority until the migrate step
-- cuts them over; only the column is written here.
--
-- The DEFAULT 0 makes the column NOT NULL without touching existing rows'
-- updated_at/updated_by (an ALTER ADD COLUMN fills the default in place, it does
-- not rewrite the LWW timestamps) — so the migration stays sync-safe per
-- TestDeltaMigrationsPreserveTimestamps. things_live is `SELECT *`, so it picks
-- the column up with nothing to recreate.

ALTER TABLE things ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;

-- One-time backfill from the live priority distribution stored in properties:
-- high/critical → 1, low → -1; medium and absent stay 0 (the column default).
-- The UPDATE writes only the priority column, leaving updated_at/updated_by
-- untouched so a backfilled row does not look freshly edited to a peer's merge.
UPDATE things
SET priority = CASE p.value
	WHEN '"high"' THEN 1
	WHEN '"critical"' THEN 1
	WHEN '"low"' THEN -1
	ELSE 0
END
FROM properties p
WHERE p.thing_id = things.id
	AND p.key = 'priority'
	AND p.deleted_at IS NULL;
