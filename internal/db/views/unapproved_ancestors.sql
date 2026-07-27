-- Every thing under a live plan whose own target isn't settled — a goal nobody
-- has approved, or no goals at all. Such a plan gates its whole child_of
-- subtree, so nothing below it is handed out until the target is settled.
--
-- The test is approved-OR-achieved, not achieved, and that matters: building the
-- descendant is exactly what earns the plan's goal, so gating on achievement
-- would block the build that satisfies it. An edited goal needs nothing extra
-- here — goals_current reads it 'declared' because the approved target itself
-- moved, and the same test catches it.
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
