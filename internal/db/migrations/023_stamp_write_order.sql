-- Stamps resolve review state by write order, not a random id. created_at has only
-- millisecond precision, so consecutive writes -- including separate apply ops in
-- one transaction -- can tie. write_order is a synced, monotonic local sequence:
-- a new write takes max+1, so the latest local write wins a timestamp tie.
-- Existing history has no recoverable insertion sequence across devices, so seed
-- it deterministically from its old
-- (created_at, id) order. Once migrated, the value rides the generic sync codec
-- and merges unchanged with its stamp row.

ALTER TABLE stamps ADD COLUMN write_order INTEGER NOT NULL DEFAULT 0;

WITH ordered AS (
  SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS write_order
  FROM stamps
)
UPDATE stamps
SET write_order = (SELECT write_order FROM ordered WHERE ordered.id = stamps.id)
WHERE write_order = 0;

DROP INDEX idx_stamps_goal_id;
CREATE INDEX idx_stamps_goal_id ON stamps(goal_id, created_at DESC, write_order DESC) WHERE deleted_at IS NULL;
-- CreateStamp allocates MAX(write_order)+1, including tombstones so a sequence
-- is never reused. This index keeps that allocation independent of history size.
CREATE INDEX idx_stamps_write_order ON stamps(write_order DESC);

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
             OR (s2.created_at = s1.created_at AND s2.write_order > s1.write_order)
             OR (s2.created_at = s1.created_at AND s2.write_order = s1.write_order AND s2.id > s1.id))
    )
) s ON s.goal_id = g.id
WHERE g.deleted_at IS NULL;
