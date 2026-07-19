-- Claimed leaves the frontier vocabulary. A claim is now a signal that rides
-- alongside whatever frontier value a thing already reads (ready+claimed,
-- reviewable+claimed) instead of overriding it (seed fcqcp2). Go exposes the
-- signal separately (Thing.Claimed, internal/db/frontier.go); ready.go excludes
-- a live claim from `things ready` directly rather than relying on a dedicated
-- frontier value.
--
-- Recreate things_frontier (last shaped in 031) dropping claimed_flag and its
-- CASE branch. Precedence inside the actionable branch is now blocked >
-- reviewable > ready (deferred, an authored disposition, arrives in a later
-- migration). Everything else is verbatim from 031 — has_goal_flag,
-- blocked_flag, unachieved_flag, evidence_closed are unchanged, and
-- frontier_reasons (024) needs no change: it still emits rows only for
-- frontier='blocked'.
DROP VIEW things_frontier;
CREATE VIEW things_frontier AS
SELECT
  id,
  CASE
    -- Actionable (live, with a live goal): blocked first, then reviewable,
    -- then ready. A live claim no longer changes this — see Thing.Claimed for
    -- the in-flight signal instead.
    WHEN status NOT IN ('done', 'canceled') AND has_goal_flag = 1 THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        -- Not blocked already establishes every live goal is at least approved
        -- and no committed child is open; reviewable is the stricter rollup:
        -- every own goal achieved and fresh.
        WHEN unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    -- Goalless evidence whose addressers have all landed reads addressed —
    -- including after the auto-close stores it done (the addressed backstop).
    WHEN evidence_closed = 1 THEN 'addressed'
    -- Everything else mirrors its raw status (observed, done, canceled).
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
    -- has_goal: at least one live goal — the thing is committed work, so the
    -- actionable derivation applies.
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)
    THEN 1 ELSE 0 END AS has_goal_flag,
    -- blocked: an open blocks predecessor, an open committed child (approved or
    -- achieved goal), an open addresser, or an unapproved-or-stale goal.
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
    THEN 1 ELSE 0 END AS blocked_flag,
    -- unachieved: any live goal not yet achieved, or stale. Reviewable requires
    -- this to be 0 (and, via the actionable branch, at least one goal present).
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
