-- Promote scope from the free-form properties bag to a first-class column on
-- things, the way 007 promoted priority. Scope is special-cased everywhere
-- (deriveScope stamps it, scopeMatchSQL filters on it, project resolution feeds
-- it), so calling it a property is a fiction — it is a column.
--
-- The column is `scopes` (plural), distinct from the old singular `scope`
-- property key: it holds all of a thing's scopes as a JSON array. NOT NULL
-- DEFAULT '[]' makes the column total without rewriting existing rows'
-- updated_at/updated_by — an ALTER ADD COLUMN fills the default in place, it
-- does not touch the LWW timestamps — so the migration stays sync-safe per
-- TestDeltaMigrationsPreserveTimestamps. things_live is `SELECT *`, so it picks
-- the column up with nothing to recreate.

ALTER TABLE things ADD COLUMN scopes TEXT NOT NULL DEFAULT '[]';

-- One-time backfill: convert each existing properties.scope value to a typed
-- identifier with the shared classifier. The kind prefix is recovered from the
-- bare value's shape:
--   leading '/'  -> path:<value>   (a filesystem path)
--   else has '/' -> git:<value>    (a normalized git remote, host/path)
--   else         -> project:<value> (an explicit name; 'unknown' falls here too)
-- The leading-'/' branch comes FIRST and matters: deriveScope's cwd fallback
-- (validate.go) can stamp an absolute path, which contains '/' and would
-- otherwise misfile as git:. Live data currently has zero path-shaped values
-- (all entries are git remotes, bare names, or 'unknown'), but classify
-- correctly rather than assume.
--
-- This is the leading-'/' / contains-'/' rule the scope-promotion plan defines.
-- project.Classify applies the same rule to live writes. This SQL is a FROZEN
-- snapshot of that rule as it stood at cutover, NOT a copy kept in sync: a
-- migration is immutable and must replay identically on every machine and at any
-- later time, so it cannot call live Go (whose output could drift if Classify
-- changes) without breaking deterministic replay. It was matched to Classify once
-- at authoring; if classification ever changes, a future migration re-maps the
-- column — this one is never edited. json_each unrolls the array element-wise;
-- json_group_array reassembles the typed values into the new column, preserving
-- array order. The IS NOT NULL guard mirrors DistinctScopes' read-path filter so a
-- stray null element backfills to nothing rather than a 'project:null'-shaped id.
-- Only the scopes column is written, leaving updated_at/updated_by untouched so
-- a backfilled row does not look freshly edited to a peer's merge.
UPDATE things
SET scopes = (
	SELECT json_group_array(
		CASE
			WHEN je.value LIKE '/%'    THEN 'path:'    || je.value
			WHEN je.value LIKE '%/%'   THEN 'git:'     || je.value
			ELSE                            'project:' || je.value
		END
	)
	FROM properties p, json_each(p.value) je
	WHERE p.thing_id = things.id
		AND p.key = 'scope'
		AND p.deleted_at IS NULL
		AND je.value IS NOT NULL
)
WHERE EXISTS (
	SELECT 1 FROM properties p
	WHERE p.thing_id = things.id
		AND p.key = 'scope'
		AND p.deleted_at IS NULL
);

-- Drop the orphaned scope property rows. With reads moving to the column, the
-- bag no longer holds scope for anyone. Hard-delete is sync-safe here because of
-- migrate-on-pull (git.Engine.Pull): a peer's older snapshot is forward-migrated
-- — running this DELETE — before its rows reach the LWW merge, so an older peer's
-- still-live scope rows are gone from the snapshot and cannot re-add what we just
-- deleted. (The merge is a PK-keyed union upsert: it never deletes a local row
-- for being absent in the remote, so without migrate-on-pull a hard delete would
-- resurrect on the next pull. With it, the rows are dead data with no read path
-- and no way back.) This matches the 008 priority-property cleanup.
DELETE FROM properties WHERE key = 'scope';

-- Retire the scope facet seeded in 001. It read properties.scope for its
-- distribution; with those rows gone it would report everything unset, diverging
-- from the column. Tombstone it (soft-delete) the way UndeclareFacet does, rather
-- than hard-delete: the seed lives in 001 so every peer has the live row, and a
-- visible tombstone is the established shape for facet removal. The fixed
-- deleted_at/updated_at (1) beats the seed's updated_at=0 so the tombstone wins
-- the facets LWW (keyed on `key`); it is a deterministic constant, not a
-- wall-clock read, so every machine produces the identical row — the 008 pattern.
UPDATE facets
SET deleted_at = 1, deleted_by = 'migration', updated_at = 1, updated_by = 'migration'
WHERE key = 'scope' AND deleted_at IS NULL;
