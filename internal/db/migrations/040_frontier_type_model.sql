-- Frontier derives the type model. Until now "is this row work?" was read off
-- the goals — has_goal_flag — because that was the only signal there was. 039
-- stored the authored `type`, so the question has a real answer: an observation
-- is not work, a task and a plan are. Three changes follow, and the derivation
-- stays in the views so every reader (list/show/tree/ready, TUI, web) agrees —
-- there is still no parallel Go predicate.
--
--   1. ACTIONABLE IS A TYPE TEST. `type IN ('task', 'plan')`, not "has a live
--      goal". A task carries no goals of its own (invariant 1 puts goals only on
--      plans) and is pickable from its position in the tree; before this it read
--      `open` forever. An observation never derives an actionable value — it
--      mirrors its status, same as any goalless row did before.
--
--   2. A GOALLESS PLAN IS BLOCKED, reason `no_goals`. It is the legal
--      mid-shaping state — a proto-plan being decomposed before its goals are
--      dialed in — so it is not an error, but nobody can pick it up either:
--      there is nothing to verify it against. The reason's source id is the plan
--      itself, because the plan is the row to go edit. Only plans take this arm;
--      a goalless TASK is the normal shape.
--
--   3. AN UNAPPROVED ANCESTOR PLAN GATES ITS SUBTREE, reason
--      `ancestor_unapproved`, naming the ancestor. "A task is ready when its
--      plan is open and approved" made precise: a plan whose goals nobody has
--      stamped (or whose approval went stale, or which has no goals at all) has
--      not settled what its subtree is for, so handing out its steps hands out
--      work against an unsettled target. Same shape as 037's ancestor_blockers,
--      a different gating condition — see unapproved_ancestors below.
--
-- Reviewable stays a PLAN rollup. Reviewable means "own goals all achieved and
-- fresh", which is vacuously true for a goalless row, so without the type test
-- every unblocked task would read reviewable instead of ready. A task closes on
-- the executor's judgment (the close gates, migration-free, in thing.go), so it
-- has no review state to sit in.
--
-- Additive/forward only: creates one view and replaces two, touches no rows,
-- deterministic, bumps no LWW timestamps.

-- unapproved_ancestors is the propagation, one (thing_id, ancestor_id) pair per
-- thing gated by an unapproved plan somewhere above it. It mirrors
-- ancestor_blockers (037) — same seed-then-descend shape, same CROSS JOIN
-- pinning, same UNION dedup. The seed has one fewer hop, because what makes an
-- ancestor gate here is a property of the ancestor row itself rather than a
-- second edge to walk. It differs in what that property is:
--
--   - The ancestor must be a LIVE PLAN. A terminal plan gates nothing (its
--     subtree's standing is settled), and only a plan carries goals to approve.
--   - Its goals must be unsettled: zero live goals, or any live goal not yet
--     approved-or-better, or any approval gone stale. This is the same test the
--     plan's own blocked_flag applies to itself, read from one level up.
--   - Descent passes THROUGH terminal intermediates and through healthy nested
--     plans: an approved nested plan under an unapproved outer plan is gated,
--     and so is everything under it.
--   - MULTI-PARENT: any unapproved ancestor gates the child, matching
--     ancestor_blockers.
--
-- COST. ancestor_blockers is usually empty — `blocks` edges are rare — so its
-- walk was close to free. This one fires whenever a plan is goalless or
-- unstamped, which is the ordinary mid-planning state, so it routinely
-- materializes one pair per (descendant, gating ancestor): linear in rows and
-- quadratic in child_of DEPTH. Real trees are a few levels deep and stay well
-- inside the same millisecond range as before; a pathologically deep chain
-- would not. The cost is inherent to what the gate has to know, not to how
-- this is written.
CREATE VIEW unapproved_ancestors AS
WITH RECURSIVE inherited(thing_id, ancestor_id) AS (
  -- Seed: a live plan whose goals are unsettled hands itself to each direct
  -- child_of child.
  SELECT ce.source_id, p.id
  FROM things_live p
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
    AND p.type = 'plan'
    AND (NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id)
         OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id
                    AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1)))
  UNION
  -- Step: the gating ancestor descends to each further child_of descendant.
  SELECT ce.source_id, i.ancestor_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, ancestor_id FROM inherited;

-- Recreate things_frontier (last shaped in 039). Changes: the actionable branch
-- tests type instead of has_goal_flag, reviewable is plan-only, and blocked_flag
-- gains the goalless-plan and unapproved-ancestor arms. has_goal_flag itself is
-- dropped — nothing reads it once the actionable branch stops asking, and the
-- one place goal PRESENCE still decides anything is the goalless-plan arm,
-- which asks inline. Everything else is verbatim from 039.
DROP VIEW frontier_reasons;
DROP VIEW things_frontier;
CREATE VIEW things_frontier AS
SELECT
  id,
  CASE
    -- Actionable (live work — a task or a plan): blocked first, then reviewable,
    -- then ready. A live claim no longer changes this — see Thing.Claimed for
    -- the in-flight signal instead.
    WHEN status NOT IN ('done', 'canceled') AND type IN ('task', 'plan') THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        -- Not blocked already establishes every live goal is at least approved
        -- and no child is open; reviewable is the stricter rollup:
        -- every own goal achieved and fresh. Plans only — a task has no goals,
        -- so the rollup would be vacuously true and swallow every ready task.
        WHEN type = 'plan' AND unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    -- Everything else mirrors its raw status (open, done, canceled). This is the
    -- only fall-through, so a status a person authored is never overwritten by a
    -- derived name.
    ELSE status
  END AS frontier
FROM (
  SELECT
    t.id AS id,
    t.status AS status,
    t.type AS type,
    -- blocked: an open blocks predecessor (direct, or inherited from a
    -- child_of ancestor via ancestor_blockers), an unapproved plan ancestor
    -- (unapproved_ancestors), ANY open direct child_of child, an
    -- unapproved-or-stale goal, or being a plan with no goals at all.
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM ancestor_blockers ab WHERE ab.thing_id = t.id)
      OR EXISTS (SELECT 1 FROM unapproved_ancestors ua WHERE ua.thing_id = t.id)
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live c ON c.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'child_of'
                AND c.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1))
      OR (t.type = 'plan' AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id))
    THEN 1 ELSE 0 END AS blocked_flag,
    -- unachieved: any live goal not yet achieved, or stale. Reviewable requires
    -- this to be 0; the plan test above supplies the "and it has goals" half,
    -- since a goalless plan is blocked before reviewable is considered.
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state != 'achieved' OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS unachieved_flag
  FROM things_live t
);

-- Recreate frontier_reasons (last shaped in 039). Gains two arms: no_goals,
-- naming the goalless plan itself (the row to go edit), and
-- ancestor_unapproved, naming the gating ancestor plan (the row to go get
-- approved) — the same "name the thing to go act on" rule ancestor_blocker
-- follows. Everything else is verbatim from 039 — only blocked things
-- contribute rows, and row order is undefined here (Go sorts by type then id —
-- frontierReasonRank in internal/db/frontier.go).
--
-- Each arm re-evaluates things_frontier, so a FULL scan of this view is ~2.4x
-- faster if the blocked ids are hoisted into a MATERIALIZED CTE the arms join
-- against. Deliberately not done: every Go reader queries this view with
-- `WHERE thing_id IN (...)` (attachFrontierBulk), and the hoist defeats that
-- IN-list pushdown — measured neutral-to-worse on the path we actually use.
CREATE VIEW frontier_reasons AS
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
    CASE WHEN EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = c.id)
      THEN 'open_child' ELSE 'unplanned_child' END,
    e.source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'child_of'
  JOIN things_live c ON c.id = e.source_id AND c.status NOT IN ('done', 'canceled')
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
