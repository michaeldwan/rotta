-- Tombstone the legacy `properties.type` / `properties.kind` rows so the
-- deletion propagates via sync (LWW on (thing_id, key) with deleted_at).
--
-- Migration 010 hard-deleted these rows locally, but sync re-hydrated them
-- from peers that hadn't yet run 010 — a hard DELETE leaves no tombstone, so
-- LWW saw "row present on peer, absent locally" and the row came back. This
-- migration writes real tombstones; whichever peer the row reaches, the
-- tombstone outvotes the live copy.
--
-- The `type` facet declaration is also tombstoned: `type` is a top-level
-- column now, not a property, so it has no business in `things facets`.
--
-- Timestamps are deterministic: every peer that runs this migration emits an
-- identical tombstone (same updated_at, same updated_by). Following the same
-- convention as the facet seeds in migration 006 — fixed epoch + a 'migration'
-- updated_by — so sync LWW doesn't flap between peers running the migration
-- at different wall-clock times. The fixed value (1779235200000 ms ≈
-- 2026-05-20T00:00:00Z) sits after any legacy write of these keys, since
-- create-path validation has rejected `properties.type` / `properties.kind`
-- since migrations 008 and 009.

UPDATE properties
SET deleted_at = 1779235200000,
    deleted_by = 'migration_011',
    updated_at = 1779235200000,
    updated_by = 'migration_011'
WHERE key IN ('type', 'kind')
  AND deleted_at IS NULL;

UPDATE facets
SET deleted_at = 1779235200000,
    deleted_by = 'migration_011',
    updated_at = 1779235200000,
    updated_by = 'migration_011'
WHERE key = 'type'
  AND deleted_at IS NULL;
