-- A subtree-version mismatch reopens achievement, not approval. Let descendants
-- keep executing while the plan waits to re-verify after they finish. A content
-- mismatch still gates the subtree because it means the approved target moved —
-- goals_current already reads such a goal as 'declared', so the state test below
-- catches it without a separate is_content_stale term. A human_checkable goal
-- needs no special case: once approved it reads 'approved' like any other, so
-- the target is settled and the descendants building toward it are free to run.
-- That gating is the incident this whole area exists to fix — an execution
-- halted before building a UI child because the child's eventual visual check
-- read as a pre-build gate.
CREATE TEMP VIEW unapproved_ancestors AS
WITH RECURSIVE inherited(thing_id, ancestor_id) AS (
  SELECT ce.source_id, p.id
  FROM things_live p
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
    AND p.type = 'plan'
    AND (NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id)
         OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id
                    AND g.state NOT IN ('approved', 'achieved')))
  UNION
  SELECT ce.source_id, i.ancestor_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, ancestor_id FROM inherited;
