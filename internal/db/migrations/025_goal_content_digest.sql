-- Staleness derives from a content digest, not a version counter. The counter
-- scheme (goals.content_version bumped by goal_content_bump; stamps.bound_version
-- filled by stamp_bind_version; is_stale = content_version > bound_version) needs
-- two triggers precisely because content_version is DB-assigned state a client
-- can't author. stamp_bind_version fired on sync merge and codec import too, so
-- merging a remote stamp overwrote its bound_version with the LOCAL goal's current
-- content_version — silently un-staling an approval the peer had edited past.
-- Stamps are append-only, so that corruption never healed.
--
-- A content digest is a pure function of the goal text, so it removes the reason
-- both triggers exist:
--   goals.content_digest  — 128-bit truncated SHA-256 of outcome||verification,
--                           authored in Go (and here) via things_content_digest.
--   stamps.bound_digest   — the goal's digest at stamp time, a plain authored
--                           column the client already knows.
--   is_stale = content_digest != bound_digest, against the latest stamp.
-- Nothing recomputes bound state on insert, so no merge/import path can clobber
-- it: the bug is unrepresentable, not guarded.
--
-- Additive-then-cutover within one migration: add the digest columns, backfill
-- them from current text, drop the two triggers, recreate goals_current on the
-- digest comparison, then drop the counter columns. Two orderings matter: the
-- stamp backfill reads bound_version, so it runs before the columns are dropped;
-- and goals_current is recreated (off the digests, no longer naming the counter
-- columns) BEFORE the DROP COLUMN, because things_frontier (migration 024)
-- references goals_current and ALTER TABLE re-validates every dependent view — a
-- window with goals_current absent or still naming a dropped column would fail
-- that check.

DROP TRIGGER goal_content_bump;
DROP TRIGGER stamp_bind_version;

-- Backfill goals: every live-or-tombstoned goal's digest is a pure function of
-- its current text. DEFAULT x'' only ever persists on a row this UPDATE misses
-- (none); the Go author path fills it on every future insert/edit.
ALTER TABLE goals ADD COLUMN content_digest BLOB NOT NULL DEFAULT x'';
UPDATE goals SET content_digest = things_content_digest(outcome, verification);

-- Port existing stamps to bound_digest, preserving each stamp's current is_stale
-- verdict:
--   bound_version = content_version → the stamp blessed the goal's CURRENT text,
--     so bind that text's digest (== the goal's content_digest) → reads fresh.
--   bound_version < content_version → the goal was edited past the stamp; the
--     blessed text was never stored and can't be reconstructed, so bind a 1-byte
--     sentinel that can never equal a 16-byte digest → reads stale, forever.
-- Both branches read local data (the stamp's bound_version, the goal's CURRENT
-- text) as of whenever this migration runs on a given peer, so two peers that
-- migrate while holding unsynced, diverged edits to the same goal can port the
-- same stamp to different bound_digest bytes under an otherwise-identical
-- (id, created_at, actor) — an append-only row that a normal LWW tiebreak alone
-- would never resolve, since it never gets touched by a later local write the
-- way an editable row does. internal/db/merge.go's stamps classTable carries
-- bound_digest as a second tiebreak specifically for this: once two such peers
-- sync (either direction), they converge on the lexically-greater bound_digest
-- — and a real 16-byte digest always compares greater than the 1-byte x'00'
-- sentinel below, so a peer that could still see the blessed text wins over one
-- that had already given up on it.
ALTER TABLE stamps ADD COLUMN bound_digest BLOB NOT NULL DEFAULT x'';
UPDATE stamps SET bound_digest = (
  SELECT CASE
    WHEN stamps.bound_version = g.content_version
      THEN things_content_digest(g.outcome, g.verification)
    ELSE x'00'
  END
  FROM goals g WHERE g.id = stamps.goal_id
);

-- goals_current on the digest comparison. Identical to migration 023's projection
-- except: no content_version/bound_version columns, and is_stale is the digest
-- inequality. The latest-stamp anti-join (created_at, then write_order, then id)
-- is unchanged.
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
    WHEN s.verdict = 'declared' THEN 'declared'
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

-- The counter columns are now unreferenced (triggers gone, view rebuilt off the
-- digests). Drop them last so the backfill above and the rebuilt goals_current
-- both still resolve while they exist.
ALTER TABLE goals DROP COLUMN content_version;
ALTER TABLE stamps DROP COLUMN bound_version;
