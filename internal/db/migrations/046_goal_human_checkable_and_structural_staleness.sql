-- Two changes to what a goal's state reports, both narrowing it to the thing it
-- is actually about. One adds who may stamp a goal; the other stops a cosmetic
-- edit from lapsing an achievement.
--
-- 1. human_checkable
--
-- human_checkable marks a goal whose acceptance is a human's call — visual,
-- taste, approval, a user-facing decision. It is a SIGNAL, not a gate: nothing
-- here refuses an agent's stamp, because nothing in the environment separates a
-- human working inside an agent harness from the agent, and the problem it
-- solves isn't adversarial. The flag does not change the goal's state, which
-- stays declared/approved/achieved — it says who may stamp the goal, not how far
-- along it is. Its one derived effect is in things_frontier: such a goal is left
-- out of unachieved_flag, so it does not hold its plan out of reviewable, which
-- is how the human finds it. The done gate is untouched — unstamped is not
-- achieved, so the plan stays open until the human's verdict lands, and staying
-- open keeps its parent blocked. That is the whole mechanism: where a
-- human_checkable goal is authored is where a run halts for review.
--
-- Deliberately NOT part of content_digest, which covers outcome and
-- verification only: marking an existing goal human_checkable says who judges
-- it, not what it demands, so it must not stale the stamp that already blessed
-- the goal's text.
--
-- Additive with a default, so every existing goal reads 0 (agent-checkable) and
-- no row's updated_at/updated_by moves. The CHECK is what makes the views' `= 1`
-- test safe: STRICT gives "is an integer", not "is 0 or 1", and a stray 2 would
-- otherwise read as agent-checkable.
ALTER TABLE goals ADD COLUMN human_checkable INTEGER NOT NULL DEFAULT 0
  CHECK (human_checkable IN (0, 1));

-- 2. committed_subtree_thing_update fires on structural change only
--
-- As migration 041 wrote it, the trigger fired on title and body too, so
-- renaming or reworking a committed child's prose staled its ancestor's
-- achievement even though neither field is part of the delivered artifact. A
-- plan's outcome is defined by its goals and delivered as code; only a
-- structural change to a committed child — reopened, retyped, removed, or newly
-- attached — can move that outcome, and that is exactly what 041 built this
-- trigger to catch. Narrow it to status, type, and deleted_at.
--
-- Recreated rather than edited in place at 041: that migration has already run
-- against existing stores, so the change has to arrive as its own DROP/CREATE.
-- 041's edge and goal triggers are untouched, and the body below is otherwise
-- identical to the one it created.
--
-- Future-only: existing committed_subtree_versions rows and stamps stand. This
-- only changes which future edits bump the counter.
DROP TRIGGER committed_subtree_thing_update;

CREATE TRIGGER committed_subtree_thing_update
AFTER UPDATE OF status, type, deleted_at ON things
WHEN (OLD.status IS NOT NEW.status
      OR OLD.type IS NOT NEW.type
      OR OLD.deleted_at IS NOT NEW.deleted_at)
  AND (OLD.deleted_at IS NULL OR NEW.deleted_at IS NULL)
  AND (OLD.type IN ('task', 'plan') OR NEW.type IN ('task', 'plan'))
BEGIN
  INSERT INTO committed_subtree_versions (thing_id, version)
  SELECT p.id, 1
  FROM things_live p
  WHERE p.type = 'plan'
    AND p.id IN (
      WITH RECURSIVE ancestors(id) AS (
        SELECT e.target_id
        FROM edges_live e
        WHERE e.source_id = NEW.id AND e.type = 'child_of'
        UNION
        SELECT e.target_id
        FROM ancestors a
        JOIN edges_live e ON e.source_id = a.id AND e.type = 'child_of'
      )
      SELECT id FROM ancestors
    )
  ON CONFLICT(thing_id) DO UPDATE
    SET version = committed_subtree_versions.version + 1;
END;
