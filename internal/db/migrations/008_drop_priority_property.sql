-- Contract step of the priority promotion: with all reads now on the
-- things.priority column (the migrate step), the property bag no longer holds
-- priority for anyone. Drop the orphaned rows and retire the facet seed.
--
-- Both statements are data deletes against the migrated keys' own rows; they do
-- not touch any other row's updated_at/updated_by, so they stay sync-safe per
-- TestDeltaMigrationsPreserveTimestamps (which seeds and checks the `area`
-- facet and unrelated things/properties/edges/comments rows).

-- Hard-delete the orphaned priority property rows. A hard delete is sync-safe
-- here because of migrate-on-pull (git.Engine.Pull): a peer's older snapshot is
-- forward-migrated to the local version — running this DELETE on it — before its
-- rows reach the LWW merge, so an older peer's still-live priority rows are gone
-- from the snapshot and cannot re-add the rows we just deleted. (The merge is a
-- PK-keyed union upsert: it never deletes a local row for being absent in the
-- remote, so without migrate-on-pull a hard delete would resurrect on the next
-- pull. With it, the rows are dead data with no read path and no way back.)
DELETE FROM properties WHERE key = 'priority';

-- Retire the priority facet seeded in 001. It read properties.priority for its
-- distribution; with those rows gone it would report everything unset, diverging
-- from the column. Tombstone it (soft-delete) the way UndeclareFacet does, rather
-- than hard-delete: the seed lives in 001 so every peer has the live row, and a
-- visible tombstone is the established shape for facet removal. The fixed
-- deleted_at/updated_at (1) beats the seed's updated_at=0 so the tombstone wins
-- the facets LWW (keyed on `key`); it is a deterministic constant, not a
-- wall-clock read, so every machine produces the identical row.
UPDATE facets
SET deleted_at = 1, deleted_by = 'migration', updated_at = 1, updated_by = 'migration'
WHERE key = 'priority' AND deleted_at IS NULL;
