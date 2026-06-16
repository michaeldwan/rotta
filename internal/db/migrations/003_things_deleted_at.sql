-- Give things a sync-safe tombstone, the last synced table without one. A hard
-- DELETE leaves an absent row, and an absent row always loses the things merge
-- to a peer that still holds it live — so a lagging machine resurrects deleted
-- things on pull. deleted_at/deleted_by make a deletion a row the LWW merge can
-- carry, matching properties/edges/facets (see internal/db/merge.go tblThings).
--
-- Additive columns only: existing rows get NULL deleted_at (still live) and
-- updated_at/updated_by are untouched, so no row looks freshly edited to the
-- merge LWW on an older peer. The partial index keeps the status-filtered list
-- query fast as tombstones accumulate, analogous to idx_properties_live.

ALTER TABLE things ADD COLUMN deleted_at INTEGER;
ALTER TABLE things ADD COLUMN deleted_by TEXT;

CREATE INDEX idx_things_live ON things(status) WHERE deleted_at IS NULL;
