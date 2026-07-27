-- Subtree staleness existed to decide when a goal's verification could be
-- SKIPPED. Nothing should make that decision. The drive re-walks every goal in
-- the target's closure once the diff stops moving, which is strictly stronger:
-- it doesn't depend on correctly predicting which changes mattered. Migration
-- 046 is the evidence — it had to narrow the thing trigger because a title edit
-- three levels down was sending a finished plan back through verification, and
-- getting that prediction wrong costs a migration every time.
--
-- Content staleness is not this and stays: an edited goal voids what was
-- verified, which is a fact rather than a shortcut. That is migration 025's
-- goals.content_digest / stamps.bound_digest comparison, and it has no triggers.
-- Only the subtree half goes.
--
-- Dropped here: the five write-side triggers from 041 (thing_update recreated by
-- 046), stamps.bound_subtree_version, and the committed_subtree_versions table
-- itself. Triggers go first, and that order is load-bearing: drop the table
-- first and the next ALTER TABLE aborts re-parsing a trigger that names a table
-- no longer there.
--
-- No drop/recreate of goals_current around the column drop: 045 moved it to a
-- connection-local TEMP view created after the migrating connection has already
-- reached target schema, so nothing persistent reads bound_subtree_version. The
-- matching edits to internal/db/views/ ship with this migration.
--
-- Destructive and one-way. An achievement that was lapsed only because its
-- subtree moved reads achieved again after this runs — that is the point: the
-- goal's own text still matches what was stamped, and a re-walk is what decides
-- whether the work holds up, not a version counter.
DROP TRIGGER committed_subtree_thing_update;
DROP TRIGGER committed_subtree_edge_insert;
DROP TRIGGER committed_subtree_edge_liveness_update;
DROP TRIGGER committed_subtree_goal_insert;
DROP TRIGGER committed_subtree_goal_update;

ALTER TABLE stamps DROP COLUMN bound_subtree_version;

DROP TABLE committed_subtree_versions;
