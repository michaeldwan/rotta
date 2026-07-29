-- Every live goal joined to its stamp history. The shared read path for a goal
-- (CLI, TUI, web).
--
-- state is the whole answer: the gate the goal sits at right now, with an edited
-- goal's voided approval and failed verification folded in. No staleness flag
-- sits beside it. The known cost: state alone can't distinguish "stamped, then
-- edited" from "never stamped", since both read declared.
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
    -- An unmet stamp reports the latest failed check, but approval still comes
    -- from the latest non-unmet stamp. An edit or rejection therefore can't be
    -- rebound into approval by recording the failed check.
    WHEN s.verdict = 'unmet' AND prior.verdict IN ('approved', 'achieved')
      AND g.content_digest = prior.bound_digest THEN 'approved'
    WHEN s.verdict = 'unmet' THEN 'declared'
    -- Edited goal text voids a forward stamp outright: the approved target
    -- moved, so the goal is back to declared.
    WHEN g.content_digest != s.bound_digest THEN 'declared'
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    WHEN s.verdict = 'rejected' THEN 'declared'
    ELSE 'declared'
  END AS state,
  s.description AS description,
  s.created_at AS stamped_at,
  s.actor AS stamp_actor,
  s.session AS stamp_session
FROM goals g
LEFT JOIN stamps s ON s.id = (
  SELECT latest.id
  FROM stamps latest
  WHERE latest.goal_id = g.id AND latest.deleted_at IS NULL
  ORDER BY latest.created_at DESC, latest.write_order DESC, latest.id DESC
  LIMIT 1
)
LEFT JOIN stamps prior ON prior.id = (
  SELECT latest_non_unmet.id
  FROM stamps latest_non_unmet
  WHERE latest_non_unmet.goal_id = g.id
    AND latest_non_unmet.deleted_at IS NULL
    AND latest_non_unmet.verdict != 'unmet'
  ORDER BY latest_non_unmet.created_at DESC,
    latest_non_unmet.write_order DESC,
    latest_non_unmet.id DESC
  LIMIT 1
)
WHERE g.deleted_at IS NULL;
