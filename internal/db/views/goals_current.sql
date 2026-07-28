-- Every live goal joined to its latest live stamp, with the review state that
-- stamp implies. The shared read path for a goal (CLI, TUI, web).
--
-- state is the whole answer: the gate the goal sits at right now, with an edited
-- goal's voided stamp folded in. No staleness flag sits beside it — a goal
-- edited past what its stamp bound reads declared, and there is nothing further
-- to say. The known cost: a reader can't tell "stamped, then edited" from "never
-- stamped", since both read declared.
CREATE TEMP VIEW goals_current AS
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
    -- Edited goal text voids the stamp outright: the approved target moved, so
    -- the goal is back to declared whatever the verdict was.
    WHEN g.content_digest != s.bound_digest THEN 'declared'
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    WHEN s.verdict = 'unmet'    THEN 'approved'
    WHEN s.verdict = 'rejected' THEN 'declared'
    ELSE 'declared'
  END AS state,
  s.description AS description,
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
