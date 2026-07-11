-- Goal position becomes a raw sort key; the contiguous 1..N rank consumers read
-- is derived at read time, never stored. Sync applies whole-row LWW upserts
-- (internal/db/merge.go) that write goals.position straight from the winning
-- row; a renumber trigger would fire mid-merge, bump updated_at, and ping-pong
-- positions between devices. So goals_current derives the rank with a window
-- function — every device computes the same 1..N from the raw sort key, id
-- breaking ties — instead of a stored-and-renumbered column. This is the same
-- "derive, don't store" pattern the view already uses for state and is_stale.
--
-- Only the goals_current view changes: the raw goals.position column, the
-- goal_content_bump / stamp_bind_version triggers, and the stamps table are
-- untouched. A view can't be altered in place, so drop and recreate it; the
-- projection is identical to migration 019's except the position column, which
-- is now ROW_NUMBER() over (position, id) rather than the raw g.position.

DROP VIEW goals_current;

CREATE VIEW goals_current AS
SELECT
  g.id,
  g.thing_id,
  g.outcome,
  g.verification,
  -- position is the derived read-rank: a contiguous 1..N per thing over the raw
  -- sort key (g.position), id breaking ties so every device ranks identically.
  -- The raw g.position stays an internal column, never emitted; consumers read
  -- this rank as `position` and need no change.
  ROW_NUMBER() OVER (PARTITION BY g.thing_id ORDER BY g.position, g.id) AS position,
  g.content_version,
  g.created_at,
  g.created_by,
  g.created_session,
  g.created_host,
  g.updated_at,
  g.updated_by,
  s.verdict AS verdict,
  -- Derived state: the gate the latest verdict lands the goal at. Forward
  -- verdicts map to their own gate; rejected drops to declared, unmet drops to
  -- approved; no stamp (NULL verdict) is declared.
  CASE
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    WHEN s.verdict = 'unmet'    THEN 'approved'
    WHEN s.verdict = 'declared' THEN 'declared'
    WHEN s.verdict = 'rejected' THEN 'declared'
    ELSE 'declared'
  END AS state,
  -- Stale only when a stamp exists and the goal text moved past the version it
  -- bound. A goal with no stamp has nothing to go stale.
  CASE WHEN s.id IS NOT NULL AND g.content_version > s.bound_version THEN 1 ELSE 0 END AS is_stale,
  s.note AS note,
  s.bound_version AS bound_version,
  s.created_at AS stamped_at,
  s.actor AS stamp_actor,
  s.session AS stamp_session,
  s.host AS stamp_host
FROM goals g
LEFT JOIN (
  SELECT s1.*
  FROM stamps s1
  WHERE s1.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM stamps s2
      WHERE s2.goal_id = s1.goal_id
        AND s2.deleted_at IS NULL
        AND (s2.created_at > s1.created_at
             OR (s2.created_at = s1.created_at AND s2.id > s1.id))
    )
) s ON s.goal_id = g.id
WHERE g.deleted_at IS NULL;
