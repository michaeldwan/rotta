-- Host identified the machine that authored a write for the removed sync
-- engine. Local provenance keeps actor and session; write_order remains the
-- latest-stamp tiebreak when timestamps tie.

DROP VIEW goals_current;

-- Recreate the view before dropping the columns. Other views depend on
-- goals_current, and SQLite validates the whole schema during ALTER TABLE.
CREATE VIEW goals_current AS
SELECT
  g.id,
  g.thing_id,
  g.outcome,
  g.verification,
  g.position,
  g.created_at,
  g.created_by,
  g.created_session,
  g.updated_at,
  g.updated_by,
  s.verdict AS verdict,
  CASE
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    WHEN s.verdict = 'unmet'    THEN 'approved'
    WHEN s.verdict = 'rejected' THEN 'declared'
    ELSE 'declared'
  END AS state,
  CASE WHEN s.id IS NOT NULL AND g.content_digest != s.bound_digest THEN 1 ELSE 0 END AS is_stale,
  s.note AS note,
  s.created_at AS stamped_at,
  s.actor AS stamp_actor,
  s.session AS stamp_session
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
             OR (s2.created_at = s1.created_at AND s2.write_order > s1.write_order)
             OR (s2.created_at = s1.created_at AND s2.write_order = s1.write_order AND s2.id > s1.id))
    )
) s ON s.goal_id = g.id
WHERE g.deleted_at IS NULL;

ALTER TABLE things DROP COLUMN created_host;
ALTER TABLE things DROP COLUMN updated_host;
ALTER TABLE goals DROP COLUMN created_host;
ALTER TABLE stamps DROP COLUMN host;
