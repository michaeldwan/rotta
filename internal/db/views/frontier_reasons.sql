CREATE TEMP VIEW frontier_reasons AS
  SELECT tf.id AS thing_id, 'open_blocker' AS type, e.source_id AS source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'blocks'
  JOIN things_live s ON s.id = e.source_id AND s.status NOT IN ('done', 'canceled')
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'ancestor_blocker', ab.blocker_id
  FROM things_frontier tf
  JOIN ancestor_blockers ab ON ab.thing_id = tf.id
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'ancestor_unapproved', ua.ancestor_id
  FROM things_frontier tf
  JOIN unapproved_ancestors ua ON ua.thing_id = tf.id
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id,
    CASE WHEN child.type = 'task'
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = child.id)
      THEN 'open_child' ELSE 'unplanned_child' END,
    child.id
  FROM things_frontier tf
  JOIN things_live child ON child.id IN (
    WITH RECURSIVE candidates(id) AS (
      SELECT e.source_id
      FROM edges_live e
      WHERE e.target_id = tf.id AND e.type = 'child_of'
      UNION
      SELECT e.source_id
      FROM candidates c
      CROSS JOIN things_live bridge ON bridge.id = c.id AND bridge.type = 'observation'
      CROSS JOIN edges_live e ON e.target_id = bridge.id AND e.type = 'child_of'
    )
    SELECT id FROM candidates
  )
    AND child.type IN ('task', 'plan')
    AND child.status NOT IN ('done', 'canceled')
    AND child.id != tf.id
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'goal_unapproved', g.id
  FROM things_frontier tf
  JOIN goals_current g ON g.thing_id = tf.id
    AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1)
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'no_goals', tf.id
  FROM things_frontier tf
  JOIN things_live t ON t.id = tf.id AND t.type = 'plan'
  WHERE tf.frontier = 'blocked'
    AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = tf.id)
-- The one branch that fires on 'reviewable' instead of 'blocked'. It is the
-- review agenda, not a blocker: nothing it names holds the plan out of
-- reviewable, and naming it here does not change that. It exists so a reviewer
-- reading a plan's frontier data sees what is still waiting instead of reading
-- 'reviewable' plus achieved goals as "nothing left" and then being refused the
-- close by a row nothing showed them.
--
-- So this branch answers "what would refuse the close", and it makes the same
-- walk that gate makes: AnalyzeChildClosure (read as AllOpenDescendants in
-- thing.go) crosses every live child_of edge with no type test, and so does the
-- recursive step here. Every open descendant is named, whatever it hangs from —
-- an observation under a task that already closed, an open sub-plan several hops
-- down. Any narrower walk loses rows the gate still refuses over, which is the
-- exact failure this branch exists to prevent.
--
-- This is a different question from the open_child walk above, which fires on
-- 'blocked' and deliberately stops at the first committed row because there the
-- reader wants the nearest actionable work, not the whole subtree. Here they
-- want everything in the way of closing. Both walks are correct for what they
-- are asked.
--
-- The self filter is not redundant: a legacy cycle can walk back up to the plan
-- itself, and the plan is live, so the status test alone would let it name
-- itself as its own agenda item.
UNION ALL
  SELECT tf.id, 'open_descendant', d.id
  FROM things_frontier tf
  JOIN things_live d ON d.id IN (
    WITH RECURSIVE candidates(id) AS (
      SELECT e.source_id
      FROM edges_live e
      WHERE e.target_id = tf.id AND e.type = 'child_of'
      UNION
      SELECT e.source_id
      FROM candidates c
      CROSS JOIN things_live bridge ON bridge.id = c.id
      CROSS JOIN edges_live e ON e.target_id = bridge.id AND e.type = 'child_of'
    )
    SELECT id FROM candidates
  )
    AND d.status NOT IN ('done', 'canceled')
    AND d.id != tf.id
  WHERE tf.frontier = 'reviewable';
