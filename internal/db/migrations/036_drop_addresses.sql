-- `addresses`/`addressed` existed to serve the observation+fix split: you filed an
-- observation, filed a separate plan that addressed it, and the machinery closed
-- the observation for you when the plan landed. We are removing that workflow —
-- a filing is upgraded in place, so there are no accumulated observations to
-- sweep and nothing for the edge to point at. The machinery goes with it: the
-- `addresses` edge type, the `addressed` frontier value, the `evidence_closed`
-- signal the auto-close read (resolveAddressedEvidence, addressed_close.go), the
-- `open_addresser` reason, and the addresses arm of blocked_flag.
--
-- What this buys beyond deleting code: one thing landing no longer silently
-- writes another thing's status. resolveAddressedEvidence closed evidence via
-- closeThingRow, a raw UPDATE that bypasses UpdateLoadedThing's done gate — so
-- the one path that could store a thing done with no achieved goal was the
-- cascade. With it gone, closing work is only ever something a person or agent
-- does deliberately.
--
-- REBASED ON 035, NOT 032. Both view bodies below are 035's verbatim except for
-- the addresses removal, which is the only semantic delta: the child_of arm of
-- blocked_flag still carries no goal condition (035's fix for the frontier/gate
-- disagreement), and frontier_reasons still partitions open direct children into
-- open_child (has a goal, any state) vs unplanned_child (no goal). Recreating
-- these from 032 would silently revert both.
--
-- CASE 3 IS NOT SOLVED HERE. A planned thing constituted by other actionable
-- things — completion flowing upward — is a real open question, and it is not
-- what `addresses` modeled. It is deferred, tracked in the backlog.
--
-- Blast radius, measured on the store as it stands rather than pinned here (row
-- counts rot; migration_036_drop_addresses_test.go seeds the shapes and walks
-- the upgrade instead): no open thing reads frontier=addressed, because the
-- auto-close has already run on every one of them, so closing addressed things
-- at face value is a no-op. The things that read `addressed` while already
-- `canceled` were being mislabeled — the evidence branch sat above `ELSE status`
-- in the view, so the machinery was hiding deliberate cancels. They read
-- `canceled` once the branch is gone.

-- Convert every `addresses` edge to `relates_to`, tombstones included: the enum
-- drops `addresses`, so no row may keep the type. relates_to is lossy — it keeps
-- "A relates to X" and drops "A resolves X" — and that is accepted. These edges
-- were filed under the workflow we are removing, and the raw link is what case 3
-- would want to look at anyway.
--
-- The primary key is (source_id, target_id, type), so a pair carrying BOTH an
-- addresses and a relates_to edge cannot hold two relates_to rows: a bare
-- `UPDATE edges SET type='relates_to'` would fail the PK on exactly those pairs.
-- Merge them instead, and let live win over tombstoned, which is what
-- CreateEdge's relink upsert already does when you re-link a deleted edge.

-- A live addresses edge over a tombstoned relates_to means the link is live and
-- must stay live: resurrect the relates_to row — the same liveness CreateEdge's
-- relink upsert restores. Unlike that upsert, this leaves updated_at/updated_by
-- alone, so the migration bumps no timestamps and stays deterministic.
UPDATE edges SET deleted_at = NULL, deleted_by = NULL
WHERE type = 'relates_to' AND deleted_at IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM edges a
    WHERE a.type = 'addresses' AND a.deleted_at IS NULL
      AND a.source_id = edges.source_id AND a.target_id = edges.target_id
  );

-- With the relates_to row now carrying the link at the right liveness, the
-- addresses row for that pair has nowhere to convert to and nothing left to say.
-- Hard delete rather than tombstone: a tombstoned `addresses` row would keep a
-- type the enum no longer has.
DELETE FROM edges WHERE type = 'addresses'
  AND EXISTS (
    SELECT 1 FROM edges r
    WHERE r.type = 'relates_to'
      AND r.source_id = edges.source_id AND r.target_id = edges.target_id
  );

-- Every remaining addresses edge has no relates_to twin, so it converts in place
-- and keeps its own liveness, timestamps, and provenance.
UPDATE edges SET type = 'relates_to' WHERE type = 'addresses';

-- Recreate things_frontier (last shaped in 035). Gone: the `addressed` CASE
-- branch, the exposed evidence_closed column and the flag behind it, and the
-- addresses arm of blocked_flag. Everything else is verbatim from 035.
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
    -- blocked: an open blocks predecessor, ANY open direct child_of child, or an
    -- unapproved-or-stale goal.
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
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

-- Recreate frontier_reasons (last shaped in 035). Gone: the open_addresser arm.
-- Everything else is verbatim from 035 — the child arm still chooses its type per
-- child by whether the child has a goal, so open_child/unplanned_child stay a
-- partition by construction, only blocked things contribute rows, and row order
-- is undefined here (Go sorts by type then id — frontierReasonRank in
-- internal/db/frontier.go).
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
  SELECT tf.id, 'goal_unapproved', g.id
  FROM things_frontier tf
  JOIN goals_current g ON g.thing_id = tf.id
    AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1)
  WHERE tf.frontier = 'blocked';
