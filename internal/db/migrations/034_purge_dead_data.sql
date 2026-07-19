-- Hard-delete data the store carries but nobody will read again. Every migration
-- that rewrites a table or a view pays a cost proportional to how many rows it
-- has to carry through, and these rows buy nothing on the way.
--
-- One pile, deleted in one transaction: TOMBSTONES in things, edges, comments,
-- goals, properties, and facets. Deleting any of them stamps `deleted_at`
-- rather than removing the row. Purging those rows is safe: the one thing a
-- tombstone is still good for is edge.go's, property.go's, and facet.go's
-- relink upsert, which sets `deleted_at = NULL` so a re-created row reuses its
-- tombstone. With the row gone the upsert simply inserts a fresh one. This
-- deletes rows, it does not touch soft-delete itself — the mechanism stays
-- exactly as it is.
--
-- `stamps` carries `deleted_at` and has no direct sweep here: a stamp reaches
-- `things` only through its goal, so the goals sweep below still cascades into
-- it, and a tombstoned stamp on a live goal has never been observed in practice.
--
-- On a fresh database every statement here matches nothing and the migration is
-- a no-op.
--
-- Foreign keys are ON while migrations run (connPragmas in db.go), so deleting a
-- `things` row cascades to its edges, comments, goals, properties, and claim,
-- and deleting a goal cascades to its stamps. That is why the things delete
-- comes first: it takes most of the dependent rows with it, and the statements
-- after it sweep what is left hanging off things that are still live.

DELETE FROM things WHERE deleted_at IS NOT NULL;

-- What survives the cascade above: tombstones homed on things that are still
-- live — e.g. edges tombstoned when their type was deleted from the tool, and
-- properties that migrations 013 and 017 soft-deleted when they retired those
-- keys.
DELETE FROM edges WHERE deleted_at IS NOT NULL;
DELETE FROM comments WHERE deleted_at IS NOT NULL;
DELETE FROM goals WHERE deleted_at IS NOT NULL;
DELETE FROM properties WHERE deleted_at IS NOT NULL;

-- facets has no foreign key to things, so a tombstoned facet survives the
-- things sweep above regardless of whether the thing it names is live or gone.
-- Swept directly: the live store has 3 tombstoned facets (priority, scope,
-- type), retired by earlier migrations.
DELETE FROM facets WHERE deleted_at IS NOT NULL;
