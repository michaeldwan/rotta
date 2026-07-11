-- goals_current's state CASE carried `WHEN s.verdict = 'declared' THEN
-- 'declared'`. 'declared' is not a stamp verdict (stamp.go's isValidVerdict
-- accepts only approved/rejected/achieved/unmet), so a stamp row can never
-- carry it and the branch never fires — the ELSE already lands 'declared' for
-- every goal with no matching forward/backdrop verdict, including a NULL
-- verdict (no stamp at all). Dropping it changes no derived value, only
-- removes a branch that misleads a reader into thinking 'declared' is a real
-- verdict.
--
-- Same drop-and-recreate pattern 025 used for the same view: DROP VIEW, then
-- CREATE VIEW with the identical projection minus the dead WHEN.

DROP VIEW goals_current;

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
  g.created_host,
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
  -- Stale only when a stamp exists and the goal's current digest differs from the
  -- one the latest stamp bound. A goal with no stamp has nothing to go stale.
  CASE WHEN s.id IS NOT NULL AND g.content_digest != s.bound_digest THEN 1 ELSE 0 END AS is_stale,
  s.note AS note,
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
             OR (s2.created_at = s1.created_at AND s2.write_order > s1.write_order)
             OR (s2.created_at = s1.created_at AND s2.write_order = s1.write_order AND s2.id > s1.id))
    )
) s ON s.goal_id = g.id
WHERE g.deleted_at IS NULL;
