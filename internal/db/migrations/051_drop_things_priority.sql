-- Priority no longer participates in scheduling or display. Values are deliberately
-- discarded: no property backfill or compatibility column remains.
--
-- Nothing persistent references this column. The live things view is SELECT *,
-- and the derived query views are connection-local TEMP views created only after
-- the migrating connection reaches this schema version.
ALTER TABLE things DROP COLUMN priority;
