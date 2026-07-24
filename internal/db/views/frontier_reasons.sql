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
    AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = tf.id);
