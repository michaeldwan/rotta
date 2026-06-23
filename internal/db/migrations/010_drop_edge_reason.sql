-- In-place column drop, not a table rebuild, so no migrate:no-foreign-keys
-- marker is needed; the edges_live view (SELECT *) and idx_edges_live don't
-- reference reason, so neither needs recreating.
ALTER TABLE edges DROP COLUMN reason;
