-- The five derived views now live in internal/db/views/, one .sql file each,
-- embedded and created as connection-local TEMP views on every pooled
-- connection, so changing a derivation no longer needs a migration. Drop the
-- persistent copies migrations 039 and 041 left behind: they hold no data, and
-- a temp view of the same name shadows nothing once they're gone.
--
-- Removing them also retires the drop-and-recreate step around column changes.
-- A persistent view over things or edges has to be dropped and recreated
-- whenever a migration rebuilds the table underneath it — 025, 028, and 030 all
-- paid that cost. Nothing persistent reads these five, and no trigger depends
-- on them.
--
-- The three *_live views stay persistent: the committed_subtree_versions
-- triggers reference things_live and edges_live, and a trigger in the main
-- schema cannot reference a connection-local temp view.

DROP VIEW frontier_reasons;
DROP VIEW things_frontier;
DROP VIEW unapproved_ancestors;
DROP VIEW ancestor_blockers;
DROP VIEW goals_current;
