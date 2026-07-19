-- Collapse the authored status enum to a disposition set: observed / done /
-- canceled. `planned` and `submitted` leave the vocabulary — planning-ness is
-- no longer a hand-set status, it derives from goal state. The old declaration
-- gate (a thing may not enter planned/submitted without a goal) becomes a
-- derivation: things_frontier's actionable branch now triggers on a live goal
-- (goals_current) instead of status='planned'.
--
-- Data first: existing planned and submitted rows survive as observed, with
-- goals and stamps untouched. Never done — mapping submitted to done would
-- fabricate a terminal confirmation nobody gave; the goal-keyed frontier
-- re-derives reviewable from achieved+fresh goals, so a genuinely finished
-- submitted row surfaces as reviewable again instead of silently closing.
--
-- status is a free TEXT column (no CHECK/enum constraint in SQL), so the data
-- step is an UPDATE only.
UPDATE things SET status = 'observed' WHERE status IN ('planned', 'submitted');

-- Recreate things_frontier (last shaped in 030) with the actionable branch
-- keyed on goal existence. Without this, former planned rows would fall to the
-- view's ELSE branch, read frontier='observed', and vanish from `things ready`.
--
-- Shape changes from 030:
--   * The actionable branch fires on "live thing with a live goal" — status not
--     terminal AND a goals_current row exists — instead of status='planned'.
--     (030's planned branch implied both: planned was non-terminal, and the
--     declaration gate guaranteed a goal.) Precedence inside it is unchanged:
--     blocked > claimed > reviewable > ready. A terminal thing keeps its goals
--     for the record but mirrors its status (or, for done goalless evidence,
--     still derives the addressed backstop below).
--   * blocked_flag drops its "no live goal at all" clause — the actionable
--     branch already requires one, and a goalless thing now reads its raw
--     status (or addressed) rather than blocked.
-- Everything else is verbatim from 030. frontier_reasons (024) references this
-- view by name and needs no change: it emits rows only for frontier='blocked',
-- and its goal_unapproved arm still names the offending goals.
DROP VIEW things_frontier;
CREATE VIEW things_frontier AS
SELECT
  id,
  CASE
    -- Actionable (live, with a live goal): blocked first, then claimed, then
    -- reviewable, then ready.
    WHEN status NOT IN ('done', 'canceled') AND has_goal_flag = 1 THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        WHEN claimed_flag = 1 THEN 'claimed'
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
    -- claimed: a live claim row exists for this thing. Only consulted in the
    -- actionable branch above; a claim on a goalless thing has no frontier effect.
    CASE WHEN
      EXISTS (SELECT 1 FROM claims_live cl WHERE cl.thing_id = t.id)
    THEN 1 ELSE 0 END AS claimed_flag,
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
