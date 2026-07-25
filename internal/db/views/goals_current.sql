-- Every live goal joined to its latest live stamp, with the review state and
-- staleness that stamp implies. The shared read path for a goal (CLI, TUI, web).
--
-- state is the gate the goal sits at right now, staleness included, so a reader
-- gets the live answer from that one column. is_stale/is_content_stale stay
-- alongside it: they say WHY a stamped goal fell back, and the frontier still
-- reads is_stale to keep a plan's own subtree-stale achievement blocking.
--
-- human_checkable is carried through unchanged. It says who may stamp the goal,
-- not how far along it is, so it is not a state: a human_checkable goal moves
-- declared -> approved -> achieved like any other. things_frontier reads the
-- column directly to decide whether the goal holds its plan out of reviewable.
CREATE TEMP VIEW goals_current AS
SELECT
  g.id,
  g.thing_id,
  g.outcome,
  g.verification,
  g.position,
  g.human_checkable,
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
    -- A committed-subtree change since the achieved stamp lapses only the
    -- achievement; the approval it was built on still stands.
    WHEN s.verdict = 'achieved'
         AND COALESCE(v.version, 0) != s.bound_subtree_version THEN 'approved'
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    WHEN s.verdict = 'unmet'    THEN 'approved'
    WHEN s.verdict = 'rejected' THEN 'declared'
    ELSE 'declared'
  END AS state,
  CASE WHEN s.id IS NOT NULL
         AND (g.content_digest != s.bound_digest
              OR (s.verdict = 'achieved'
                  AND COALESCE(v.version, 0) != s.bound_subtree_version))
    THEN 1 ELSE 0 END AS is_stale,
  CASE WHEN s.id IS NOT NULL AND g.content_digest != s.bound_digest
    THEN 1 ELSE 0 END AS is_content_stale,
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
LEFT JOIN committed_subtree_versions v ON v.thing_id = g.thing_id
WHERE g.deleted_at IS NULL;
