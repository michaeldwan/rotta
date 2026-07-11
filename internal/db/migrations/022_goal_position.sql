-- Goal positions are stored integers again. Migration 020 derived a contiguous
-- read rank with ROW_NUMBER(), but a client then read that rank and wrote it
-- back as if it were the raw column, which could collide with an existing raw
-- position. Recreate goals_current with the base column: application code now
-- closes gaps and inserts shifts, while a sync merge only writes its winning
-- rows and never invokes a renumber trigger.
--
-- Existing raw positions may contain gaps because migration 020 only hid them
-- in the read view. Normalize each live thing once during this migration, using
-- the same (position, id) order prior reads exposed. This is a migration write,
-- not a trigger: ordinary sync merges still write only their winning rows.
--
-- This retains migration 019's latest-stamp join and derived state/staleness.

WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (PARTITION BY thing_id ORDER BY position, id) AS position
  FROM goals
  WHERE deleted_at IS NULL
)
UPDATE goals
SET position = (SELECT position FROM ranked WHERE ranked.id = goals.id)
WHERE id IN (SELECT id FROM ranked);

DROP VIEW goals_current;

CREATE VIEW goals_current AS
SELECT
  g.id,
  g.thing_id,
  g.outcome,
  g.verification,
  g.position,
  g.content_version,
  g.created_at,
  g.created_by,
  g.created_session,
  g.created_host,
  g.updated_at,
  g.updated_by,
  s.verdict AS verdict,
  CASE
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    WHEN s.verdict = 'unmet'    THEN 'approved'
    WHEN s.verdict = 'declared' THEN 'declared'
    WHEN s.verdict = 'rejected' THEN 'declared'
    ELSE 'declared'
  END AS state,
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
