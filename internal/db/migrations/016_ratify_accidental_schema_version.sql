-- Ratify schema version 16 as an intentional no-op.
--
-- Some live DBs and sync snapshots were accidentally stamped with
-- PRAGMA user_version/meta.schema_version 16 while their table shape and data
-- still matched migration 015. This migration reserves 16 without changing
-- schema or data so current binaries can open and sync those stores.
SELECT 1;
