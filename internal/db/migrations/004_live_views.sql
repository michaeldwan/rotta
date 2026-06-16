-- Read-only views that pre-filter tombstoned rows. The queries that traverse the
-- thing/edge graph (ready, effective_status, tree, inherited context) join these
-- many times over; selecting from a live-only relation drops the repeated
-- `deleted_at IS NULL` at each join and makes "exclude deleted" the default a new
-- query inherits rather than a predicate it must remember.
--
-- Scope is things + edges — the relational backbone the graph queries walk.
-- Properties, comments, and facets keep their inline filter: they are read in
-- single-table leaf lookups, not layered into multi-join queries, so a view there
-- would add indirection without removing any layering.
--
-- Writes and the sync merge still target the base tables — a view is not
-- updatable, and the merge upserts must see tombstones to apply LWW. These views
-- are not in the codec's syncedTables, so they never reach the wire.
--
-- SQLite flattens these simple views into the parent query, so the partial
-- indexes (idx_things_live, idx_edges_live, …) stay usable. A view is a stored
-- query, not a materialized table, so SELECT * re-expands against the current
-- schema on every query — a column added to things or edges by a later migration
-- shows up in the view automatically, with nothing to recreate.

CREATE VIEW things_live AS SELECT * FROM things WHERE deleted_at IS NULL;
CREATE VIEW edges_live AS SELECT * FROM edges WHERE deleted_at IS NULL;
