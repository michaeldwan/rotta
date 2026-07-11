-- things_frontier collapses the frontier predicate into one place. Before this,
-- the ready/blocked/reviewable/addressed derivation was encoded three times —
-- deriveFrontier (Go, single-thing, from loaded edges), attachFrontierBulk (Go,
-- bulk SQL passes), and ready.go's ready_things CTE (pure SQL) — kept in step
-- only by prose comments cross-referencing each other. This view makes the
-- predicate structural: Go reads the derived value instead of re-deriving it,
-- the same shape goals_current (019/020/022) already uses for goal state.
--
-- The value is a per-thing derivation over DIRECT incoming edges, goals_current,
-- and the thing's own status — the same rules the three former implementations
-- encoded. It owns the PER-THING frontier only. ready.go layers its own membership logic on top
-- (the transitive blocks walk in global mode, the completion closure in targeted
-- mode); that is a different set and is NOT folded in here. The known
-- direct-vs-transitive asymmetry (a thing blocked only through a done node reads
-- frontier 'ready' here yet ready.go excludes it globally) is preserved by that
-- split, not resolved.
--
-- Actionable is 'planned' (the one pickable status); terminal is done/canceled.
-- These are literals here, as goals_current's verdict/state literals are — the
-- view is now the single source for the set logic, so there is no Go constant to
-- keep in step.
--
-- Additive/forward only: this adds two views and touches no rows, so it is
-- deterministic and bumps no LWW timestamps. Views are not in the sync codec's
-- syncedTables, so they never reach the wire.

CREATE VIEW things_frontier AS
SELECT
  id,
  CASE
    -- Actionable (planned): blocked first, then reviewable, then ready.
    WHEN status = 'planned' THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        -- Not blocked already establishes every live goal is at least approved
        -- and no committed child is open; reviewable is the stricter rollup:
        -- every own goal achieved and fresh.
        WHEN unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    -- Non-actionable goalless evidence whose addressers have all landed reads
    -- addressed; a planned goalless thing is blocked above (blocked_flag), so it
    -- never reaches here even though evidence_closed may be 1.
    WHEN evidence_closed = 1 THEN 'addressed'
    -- Everything else mirrors its raw status (observed, submitted, done, canceled).
    ELSE status
  END AS frontier,
  -- evidence_closed is exposed as its own column: resolveAddressedEvidence
  -- (addressed_close.go) auto-materializes goalless fully-addressed evidence to
  -- done regardless of whether the frontier value happens to read 'addressed', so
  -- it reads this signal directly.
  evidence_closed
FROM (
  SELECT
    t.id AS id,
    t.status AS status,
    -- blocked: an open blocks predecessor, an open committed child (approved or
    -- achieved goal), an open addresser, an unapproved-or-stale goal, or no live
    -- goal at all.
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live c ON c.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'child_of'
                AND c.status NOT IN ('done', 'canceled')
                AND EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = c.id AND g.state != 'declared'))
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live a ON a.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'addresses'
                AND a.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1))
      OR NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)
    THEN 1 ELSE 0 END AS blocked_flag,
    -- unachieved: any live goal not yet achieved, or stale. Reviewable requires
    -- this to be 0 (and, via the blocked check above, at least one goal present).
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state != 'achieved' OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS unachieved_flag,
    -- evidence_closed: goalless, with at least one non-canceled addresser, all of
    -- them done — i.e. non-canceled addressers exist and none is still open.
    CASE WHEN
      NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)
      AND EXISTS (SELECT 1 FROM edges_live e JOIN things_live a ON a.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'addresses' AND a.status != 'canceled')
      AND NOT EXISTS (SELECT 1 FROM edges_live e JOIN things_live a ON a.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'addresses'
                AND a.status NOT IN ('done', 'canceled'))
    THEN 1 ELSE 0 END AS evidence_closed
  FROM things_live t
);

-- frontier_reasons explains a blocked value by naming each offending edge source
-- (or unapproved goal), one row per (thing, type, source). Go joins it into the
-- FrontierReasons list. Only blocked things contribute rows; a thing blocked
-- solely by having no live goal names no source, so it yields an empty list. Row
-- order is undefined here (the UNION
-- and the bulk join have no natural order); Go sorts by type then id.
CREATE VIEW frontier_reasons AS
  SELECT tf.id AS thing_id, 'open_blocker' AS type, e.source_id AS source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'blocks'
  JOIN things_live s ON s.id = e.source_id AND s.status NOT IN ('done', 'canceled')
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'open_child', e.source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'child_of'
  JOIN things_live c ON c.id = e.source_id AND c.status NOT IN ('done', 'canceled')
  WHERE tf.frontier = 'blocked'
    AND EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = c.id AND g.state != 'declared')
UNION ALL
  SELECT tf.id, 'open_addresser', e.source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'addresses'
  JOIN things_live a ON a.id = e.source_id AND a.status NOT IN ('done', 'canceled')
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'goal_unapproved', g.id
  FROM things_frontier tf
  JOIN goals_current g ON g.thing_id = tf.id
    AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1)
  WHERE tf.frontier = 'blocked';
