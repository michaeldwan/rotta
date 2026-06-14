-- Collapse the record taxonomy to a single stored type `comment`. The
-- two-nouns model (work + comment) is real on the surface; this makes it true
-- in storage. `decision` was migration-only residue (migration 014 mapped
-- note+decision rows to it, but no create path ever emitted it again) and
-- `commentary` was the wrong name for the settled noun — both become `comment`.
--
-- Locked mapping (resolved at plan-filing; do not re-derive):
--   decision   → comment
--   commentary → comment
-- A stated decision is no longer its own type: it is just a comment whose body
-- says "Decision: …".
--
-- UPDATE-in-place, tombstone-safe: no hard DELETE (a deleted row leaves no
-- tombstone and re-hydrates from an un-migrated peer on sync — see migrations
-- 011, 013, 014). updated_at is left untouched so peers that both run this
-- migration converge on byte-identical rows (no LWW flapping). The wire
-- SchemaVersion bump (5 → 6, internal/sync/git/codec.go) is the belt: a peer
-- that hasn't run 018 can't push its old-type rows into a migrated DB, because
-- cross-version pulls are refused.
--
-- Idempotent: the filter is on the OLD type values, so a second run is a no-op
-- (no rows remain at decision|commentary after the first).

UPDATE things
SET type = 'comment'
WHERE type IN ('decision', 'commentary');
