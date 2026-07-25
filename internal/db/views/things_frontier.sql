-- Actionable (live task/plan): blocked first, then reviewable, then ready.
--
-- A direct task/plan child blocks. An observation is transparent only for this
-- walk: continue through observation-only child_of paths and stop at the first
-- task or plan on each path. That keeps notes out of the reason set without
-- letting committed work hide below one. Put the recursive walk inside each
-- child predicate and correlate its seed to the thing being derived, so an
-- unrelated observation chain stays out of a targeted lookup. UNION
-- deduplicates shared paths and bounds legacy cycles; the self filter keeps a
-- cycle from making a thing its own child.
--
-- A plan's own subtree-stale achievement still blocks that plan and contributes
-- goal_unapproved; only ancestor propagation treats it as approved. Such a goal
-- reads state 'approved' (goals_current folds staleness into state), so the
-- is_stale term in blocked_flag is what holds the plan's own row blocked.
CREATE TEMP VIEW things_frontier AS
SELECT
  id,
  CASE
    WHEN status NOT IN ('done', 'canceled') AND type IN ('task', 'plan') THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        WHEN type = 'plan' AND unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    ELSE status
  END AS frontier
FROM (
  SELECT
    t.id AS id,
    t.status AS status,
    t.type AS type,
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM ancestor_blockers ab WHERE ab.thing_id = t.id)
      OR EXISTS (SELECT 1 FROM unapproved_ancestors ua WHERE ua.thing_id = t.id)
      OR EXISTS (
        WITH RECURSIVE candidates(id) AS (
          SELECT e.source_id
          FROM edges_live e
          WHERE e.target_id = t.id AND e.type = 'child_of'
          UNION
          SELECT e.source_id
          FROM candidates c
          CROSS JOIN things_live bridge ON bridge.id = c.id AND bridge.type = 'observation'
          CROSS JOIN edges_live e ON e.target_id = bridge.id AND e.type = 'child_of'
        )
        SELECT 1
        FROM candidates c
        JOIN things_live child ON child.id = c.id
          AND child.type IN ('task', 'plan')
          AND child.status NOT IN ('done', 'canceled')
        WHERE child.id != t.id
      )
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state NOT IN ('approved', 'achieved')
                     OR g.is_stale = 1))
      OR (t.type = 'plan' AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id))
    THEN 1 ELSE 0 END AS blocked_flag,
    -- No is_stale term here: state 'achieved' already means the stamp covers
    -- both the goal's current text and its committed subtree.
    --
    -- Only agent-checkable goals count. A human_checkable goal is the human's to
    -- stamp at review, so an agent can do nothing more about it and it must not
    -- hold the plan out of reviewable — reviewable is how the human finds it. It
    -- is still not achieved, so the done gate in thing.go keeps refusing to close
    -- the plan until the human's verdict is recorded, and the plan stays open, so
    -- the open-child term above keeps its parent blocked. That is the whole
    -- mechanism: where a human_checkable goal is authored is where a run halts.
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND g.state != 'achieved' AND g.human_checkable = 0)
    THEN 1 ELSE 0 END AS unachieved_flag
  FROM things_live t
);
