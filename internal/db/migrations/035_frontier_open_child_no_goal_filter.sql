-- The frontier and the done gate disagreed about which children hold a parent
-- open, and the gate is right. The gate (AnalyzeChildClosure, child_closure.go,
-- raised as OpenDescendantsError from UpdateLoadedThing's done gate) counts every
-- open child_of descendant with no goal condition. The frontier's blocked arm
-- counted a child_of child only when it had a goal past `declared`, so a parent
-- could read `ready` while `update status=done` would reject it. Once goalless
-- `observed` became the normal resting state of an unplanned child, that hole was
-- the default path, not a corner. This makes the blocked arm count every open
-- child_of child, full stop, no goal condition of any kind.
--
-- DIRECT CHILDREN ONLY. Matching the gate means matching its ABSENCE OF A GOAL
-- FILTER, not its traversal. things_frontier stays what 024's header commits it
-- to: a per-thing derivation over DIRECT incoming edges. AnalyzeChildClosure
-- walks the recursive descendant closure and additionally holds out preserved
-- boundary descendants (an open child with a second live parent outside the
-- closing subtree does not block done). The two are deliberately asymmetric —
-- exactly as they already are for `blocks`, where the view sees direct
-- predecessors and ready.go does the transitive walk. That asymmetry is
-- preserved here, not resolved.
--
-- blocked_flag STAYS INSIDE the has_goal_flag = 1 branch (031/032's actionable
-- arm). A goalless parent with open children still reads `observed`: goallessness
-- derives nothing, and a goalless parent can't be stored done anyway — the goal
-- gate in UpdateLoadedThing (internal/db/thing.go) already rejects that — so
-- there is nothing for a block to protect.
--
-- frontier_reasons splits the child reason in two, so a reader can tell why a
-- parent is held open without opening the children:
--   unplanned_child — the open child has NO goal. Nobody has decided what it is.
--     This is the one that demands a decision, and the parent's reason is the only
--     place the tool surfaces it: a goalless thing reads `observed` and never
--     appears in `things ready`.
--   open_child — the open child has a goal in ANY state, declared included. It has
--     been decided; it is real work still in flight. A declared-goal child is
--     awaiting approval and says so itself with its own `goal_unapproved`, so
--     folding it here keeps unplanned_child meaning exactly one thing.
--
-- Blast radius, measured on the store as it stands: no thing's frontier value
-- changes. Every parent holding an open child already read blocked for some
-- reason the old rule did catch — a child with an approved goal, or the parent's
-- own unapproved goal — or is goalless and stays observed. The ticket cited one
-- thing reading `ready` over open children, but that child's goal was approved
-- before this landed, so the old rule reaches it too.
--
-- What does change on disk is frontier_reasons, which gains a row for every open
-- child the old goal filter hid: a declared-goal child now surfaces as open_child,
-- a goalless one as unplanned_child. Both were simply unmentioned before, so a
-- parent could be blocked without its reasons naming the children responsible.
--
-- So this closes a hole that is real but data-dependent — it opens whenever a
-- child is filed and nobody has planned it yet, which is the normal resting state
-- of a new filing. No row counts here on purpose: they rot as soon as anyone
-- touches the graph, they shift with how you pick the baseline, and a stale census
-- in a migration header reads as fact forever. The behavior is pinned by tests
-- instead — migration_035_frontier_open_child_test.go seeds the pre-035 shape and
-- walks the upgrade, since the store no longer contains an instance of it.
--
-- Additive/forward only: this replaces two views and touches no rows, so it is
-- deterministic and bumps no LWW timestamps.

-- Recreate things_frontier (last shaped in 032). The only change is the child_of
-- arm of blocked_flag: its goal condition is gone. Everything else is verbatim
-- from 032.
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
    -- blocked: an open blocks predecessor, ANY open direct child_of child, an
    -- open addresser, or an unapproved-or-stale goal.
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live c ON c.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'child_of'
                AND c.status NOT IN ('done', 'canceled'))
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

-- Recreate frontier_reasons (last shaped in 024). The child arm is still one scan
-- over the same open direct children blocked_flag now counts — every one of them
-- yields exactly one row — but its type is chosen per child by whether the child
-- has a goal. So the two reasons are a partition by construction, not two arms
-- whose predicates have to be kept complementary by hand, and a parent with one
-- of each reports both. Everything else is verbatim from 024: only blocked things
-- contribute rows, and row order is undefined here (Go sorts by type then id —
-- frontierReasonRank in internal/db/frontier.go).
DROP VIEW frontier_reasons;
CREATE VIEW frontier_reasons AS
  SELECT tf.id AS thing_id, 'open_blocker' AS type, e.source_id AS source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'blocks'
  JOIN things_live s ON s.id = e.source_id AND s.status NOT IN ('done', 'canceled')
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
