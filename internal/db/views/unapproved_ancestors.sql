-- A subtree-version mismatch reopens achievement, not approval. Let descendants
-- keep executing while the plan waits to re-verify after they finish. A content
-- mismatch still gates the subtree because it means the approved target moved.
CREATE TEMP VIEW unapproved_ancestors AS
WITH RECURSIVE inherited(thing_id, ancestor_id) AS (
  SELECT ce.source_id, p.id
  FROM things_live p
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
    AND p.type = 'plan'
    AND (NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id)
         OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id
                    AND (g.state NOT IN ('approved', 'achieved') OR g.is_content_stale = 1)))
  UNION
  SELECT ce.source_id, i.ancestor_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, ancestor_id FROM inherited;
