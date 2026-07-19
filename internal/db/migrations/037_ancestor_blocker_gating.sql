-- `things ready` handed out the children of a blocked plan. B blocks P, P has
-- children C1..Cn: P read blocked, but each child read ready (no direct blocker
-- of its own), so global ready listed C1..Cn and `ready P` listed them beside
-- B. The children cannot be finished while B is open — P cannot be finished —
-- so handing them out violates ready's contract ("what can I do now to get
-- these done"). The fix: an unfinished blocks predecessor on a live ancestor
-- gates the ancestor's entire child_of subtree. The derivation lives here in
-- the views so every reader (list/show/tree/ready, TUI, web) agrees — there is
-- no parallel Go predicate.
--
-- ancestor_blockers is the propagation, one (thing_id, blocker_id) pair per
-- thing gated by a blocker somewhere above it. Semantics, each deliberate:
--
--   - The gating ancestor must be LIVE (non-terminal). A done/canceled
--     ancestor's blockers gate nothing — the block was sequencing for work
--     that is already settled.
--   - The blocker must be LIVE. A done blocker holds nothing open, same as
--     the direct-blocker arm below.
--   - DIRECT blockers of ancestors only. The view keeps its per-thing,
--     direct-edges character for blocks: the transitive walk (blockedness
--     propagating through a done node) stays ready.go's global-mode layer and
--     does NOT propagate to children — the same direct-vs-transitive asymmetry
--     the view has always had for the thing itself.
--   - Descent passes THROUGH terminal intermediates: a done child's own open
--     children are still inside the blocked subtree, mirroring how the
--     targeted-ready closure descends through a done container to reach open
--     decomposition.
--   - MULTI-PARENT: any blocked ancestor gates the child. A child of both a
--     blocked plan and a clean plan is gated — the blocked plan's subtree is
--     gated in full, and the child is in it. (The multi-parent design ticket
--     may revisit this; the behavior is pinned by tests either way.)
--   - The recursive UNION dedups (thing_id, blocker_id) pairs, so a diamond
--     yields one row and a hypothetical child_of cycle terminates.
--
-- CROSS JOIN pins the join order (SQLite treats it as an ordering directive):
-- the seed walks things_live and probes edges through idx_edges_target (both
-- the blocks and child_of lookups are by target_id), and the step probes the
-- same index per frontier row. Left to itself the planner flips the seed into
-- a full scan of the edges index and builds an automatic index for the step;
-- TestFrontierQueriesUseTargetIndex holds the view queries to the pinned plan.
--
-- Additive/forward only: creates one view and replaces two, touches no rows,
-- deterministic, bumps no LWW timestamps.
CREATE VIEW ancestor_blockers AS
WITH RECURSIVE inherited(thing_id, blocker_id) AS (
  -- Seed: a live parent with a live direct blocks predecessor hands that
  -- blocker to each direct child_of child.
  SELECT ce.source_id, be.source_id
  FROM things_live p
  CROSS JOIN edges_live be ON be.target_id = p.id AND be.type = 'blocks'
  CROSS JOIN things_live b ON b.id = be.source_id AND b.status NOT IN ('done', 'canceled')
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
  UNION
  -- Step: the blocker descends to each further child_of descendant, through
  -- terminal intermediates.
  SELECT ce.source_id, i.blocker_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, blocker_id FROM inherited;

-- Recreate things_frontier (last shaped in 036). The only change is the new
-- ancestor_blockers arm of blocked_flag. Everything else is verbatim from 036.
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
        -- and no child is open; reviewable is the stricter rollup:
        -- every own goal achieved and fresh.
        WHEN unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    -- Everything else mirrors its raw status (observed, done, canceled). With the
    -- evidence branch gone this is the only fall-through, so a status a person
    -- authored is never overwritten by a derived name.
    ELSE status
  END AS frontier
FROM (
  SELECT
    t.id AS id,
    t.status AS status,
    -- has_goal: at least one live goal — the thing is committed work, so the
    -- actionable derivation applies.
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)
    THEN 1 ELSE 0 END AS has_goal_flag,
    -- blocked: an open blocks predecessor (direct, or inherited from a
    -- child_of ancestor via ancestor_blockers), ANY open direct child_of
    -- child, or an unapproved-or-stale goal.
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM ancestor_blockers ab WHERE ab.thing_id = t.id)
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live c ON c.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'child_of'
                AND c.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS blocked_flag,
    -- unachieved: any live goal not yet achieved, or stale. Reviewable requires
    -- this to be 0 (and, via the actionable branch, at least one goal present).
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state != 'achieved' OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS unachieved_flag
  FROM things_live t
);

-- Recreate frontier_reasons (last shaped in 036). Gains the ancestor_blocker
-- arm: one row per (thing, inherited blocker), naming the blocker itself —
-- the thing to go land — not the blocked ancestor. Everything else is verbatim
-- from 036 — only blocked things contribute rows, and row order is undefined
-- here (Go sorts by type then id — frontierReasonRank in
-- internal/db/frontier.go).
DROP VIEW frontier_reasons;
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
  WHERE tf.frontier = 'blocked';
