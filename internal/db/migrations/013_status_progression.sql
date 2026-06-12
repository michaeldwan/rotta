-- Migrate the status enum to the one-primitive progression:
--
--   observed → planned → active → submitted → done | canceled
--
-- replacing the old  open | active | verified | done | canceled.
--
-- Locked mapping (resolved at plan-filing; do not re-derive):
--   open + whitespace-only body → observed   (the old `unscoped` state, now
--                                              a first-class stored status)
--   open + non-empty body       → planned
--   active                      → active     (unchanged)
--   verified                    → submitted
--   done | canceled             → unchanged
--
-- Outcome backfill: the application layer gates entry to any post-observed
-- status (planned/active/submitted) on a non-empty outcome. Every row that
-- lands in one of those statuses must therefore have an outcome, or it would
-- be a stored row the gate says can't exist — and, worse, an outcome-less row
-- reads as effective_status=ready and leaks into `things ready`, the exact
-- thing the gate prevents. The `outcome` column was added NULL with no backfill
-- (migration 012), so pre-existing `active` rows and `verified`→`submitted`
-- rows have no outcome. We backfill outcome from title (titles are validated
-- non-empty) for every row landing in a gated status that lacks one — not just
-- the open+body rows — and mark them so a later direction-setting pass can
-- sharpen the title-copied text.
--
-- UPDATE-in-place, tombstone-safe: no hard DELETE. A deleted row leaves no
-- tombstone and re-hydrates from an un-migrated peer on sync (see migration 011
-- and JOURNAL.md 2026-05-17). The cross-schema-version sync refusal (wire
-- SchemaVersion 4) is the belt to this migration's suspenders: a peer that
-- hasn't run 013 can't push its `open`/`verified` rows into a migrated DB.
--
-- The outcome_backfilled marker rows reuse each thing's own `updated_at` as the
-- property timestamp: deterministic across peers (same row → same value), safely
-- in the past, so any later real edit or tombstone of the key wins LWW.

-- Step 1: backfill outcome (from title) + marker for every row that will land
-- in a gated status without one. "Gated, lacking outcome" is, in pre-migration
-- terms: open+real-body (→planned), active (→active), or verified (→submitted),
-- with outcome IS NULL. open+whitespace-body (→observed) is ungated and skipped;
-- a pre-existing outcome is never clobbered. Keyed on the OLD statuses, so this
-- must run before the status remap below.
INSERT INTO properties (thing_id, key, value, updated_at, updated_by)
SELECT id, 'outcome_backfilled', 'true', updated_at, 'migration_013'
FROM things
WHERE outcome IS NULL
  AND ( status IN ('active', 'verified')
        OR (status = 'open' AND trim(body, ' ' || char(9) || char(10) || char(13)) <> '') );

UPDATE things
SET outcome = title
WHERE outcome IS NULL
  AND ( status IN ('active', 'verified')
        OR (status = 'open' AND trim(body, ' ' || char(9) || char(10) || char(13)) <> '') );

-- Step 2: status remap. Every row that ends up planned/active/submitted now has
-- an outcome (author-written or step-1 backfilled), satisfying the planned gate
-- the application layer enforces on every later transition.
UPDATE things
SET status = 'planned'
WHERE status = 'open'
  AND trim(body, ' ' || char(9) || char(10) || char(13)) <> '';

-- Remaining open rows are whitespace-bodied → observed.
UPDATE things
SET status = 'observed'
WHERE status = 'open';

UPDATE things
SET status = 'submitted'
WHERE status = 'verified';
-- active rows keep status='active'; their outcome was backfilled in step 1.
