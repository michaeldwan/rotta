-- Stamps make goal review an append-only fact and staleness a derived read,
-- following the authored-fact / derived-read split frontier already uses. A
-- stamp is a homed, append-only row (like a comment): one verdict on one goal,
-- carrying who/which-run/host vouched and the goal's content_version at the
-- moment it was written. Nothing is ever authored as "stale" — a trigger bumps a
-- goal's content_version on real outcome/verification edits, each stamp binds the
-- version it blessed, and goals_current derives is_stale = content_version >
-- bound_version. Edit a goal and its latest approval reads stale with no one
-- touching it.
--
-- Additive/forward only: this adds the stamps table, two triggers, and the
-- goals_current view. It does NOT touch goals' columns or the things
-- outcome/conditions columns, so every intermediate schema still builds. Like
-- goals (018), stamps are not yet in the sync codec's syncedTables — wiring them
-- to the wire is a later concern.

CREATE TABLE stamps (
  id TEXT PRIMARY KEY NOT NULL,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  -- verdict drives the derived state: declared/approved/achieved move a goal
  -- forward, rejected/unmet drop it back a gate (see goals_current). Free-text
  -- validation of the vocabulary lives in the CLI stamp verb, a later leaf.
  verdict TEXT NOT NULL,
  -- note carries a reviewer's free text, the "why" behind a reject/unmet.
  note TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  session TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  -- bound_version is the goal's content_version at insert, filled by the
  -- stamp_bind_version trigger (never by the caller). Seeded 0 so the NOT NULL
  -- holds during the INSERT before the trigger's UPDATE lands it.
  bound_version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
) STRICT;

-- Live stamps for a goal are read newest-first (the latest one derives its
-- state); the partial index keeps that fast as history and tombstones grow.
CREATE INDEX idx_stamps_goal_id ON stamps(goal_id, created_at) WHERE deleted_at IS NULL;

-- goal_content_bump: a real edit to a goal's outcome or verification bumps its
-- content_version, which invalidates any prior stamp (is_stale flips). UPDATE OF
-- fires on those two columns only, so a position/metadata-only update does NOT
-- bump. The bump writes content_version, which is not in the OF list, so it does
-- not re-fire itself.
CREATE TRIGGER goal_content_bump
AFTER UPDATE OF outcome, verification ON goals
BEGIN
  UPDATE goals SET content_version = content_version + 1 WHERE id = NEW.id;
END;

-- stamp_bind_version: bind each stamp to the version of the goal text it blessed.
-- SQLite can't reassign NEW.* in a BEFORE trigger, so this fills bound_version
-- with an AFTER INSERT UPDATE on the just-inserted row — same effect: the value
-- is the goal's content_version at insert, sourced by the DB, not the caller.
CREATE TRIGGER stamp_bind_version
AFTER INSERT ON stamps
BEGIN
  UPDATE stamps
  SET bound_version = (SELECT content_version FROM goals WHERE id = NEW.goal_id)
  WHERE id = NEW.id;
END;

-- goals_current is the shared read path (CLI/TUI/web) for goals with their
-- derived review state. It is every live goal LEFT JOINed to its latest live
-- stamp, so a goal with no stamp still appears (state 'declared', is_stale 0).
-- The latest stamp is picked by created_at, ties broken by id, via an anti-join
-- so the result is deterministic regardless of row order.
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
