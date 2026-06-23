-- Drop the seq property. seq was a pure display sort key — it only ever appeared
-- in ORDER BY / sort comparators, never gated any logic, and execution order is
-- owned by `blocks` edges. Sibling display order is now `priority DESC,
-- created_at`, the same rule roots already used. With no read path left, the
-- rows are dead data.
--
-- Unlike the priority drop (008), seq was never seeded as a facet (001 seeds no
-- seq facet), so there is no facet to tombstone — this is the property DELETE
-- only.

-- Hard-delete the orphaned seq property rows. A hard delete is sync-safe here
-- because of migrate-on-pull (git.Engine.Pull): a peer's older snapshot is
-- forward-migrated to the local version — running this DELETE on it — before its
-- rows reach the LWW merge, so an older peer's still-live seq rows are gone from
-- the snapshot and cannot re-add the rows we just deleted. (The merge is a
-- PK-keyed union upsert: it never deletes a local row for being absent in the
-- remote, so without migrate-on-pull a hard delete would resurrect on the next
-- pull. With it, the rows are dead data with no read path and no way back.)
DELETE FROM properties WHERE key = 'seq';
