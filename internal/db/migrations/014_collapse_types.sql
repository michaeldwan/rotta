-- Collapse the type taxonomy from issue|plan|task|note to work|decision|
-- commentary. Behavior now comes from status and edges only; subtypes survive
-- as behavior-free reading aids on type=work (no allowlist).
--
-- Locked mapping (resolved at plan-filing; do not re-derive):
--   task              → work                          (no subtype)
--   issue             → work, subtype = 'issue'
--   plan              → work, subtype = 'plan'
--   note + question   → work, subtype = 'question', outcome = 'answer recorded'
--   note + decision   → decision                      (subtype cleared)
--   commentary is new — no pre-existing rows.
--
-- Each UPDATE filters on the OLD type value, so the statements don't interfere:
-- once a row is rewritten to 'work'/'decision' no later statement re-touches it.
--
-- For note+question rows the new outcome ('answer recorded') is authoritative
-- and overwrites any title-backfill migration 013 applied (a question is a work
-- item whose outcome is, by definition, that an answer gets recorded). A 013
-- outcome_backfilled marker may linger on the rare question that was migrated
-- open+body → planned; it's a soft hint, harmless, and reconciled by the next
-- direction-setting pass.
--
-- UPDATE-in-place, tombstone-safe: no hard DELETE (a deleted row leaves no
-- tombstone and re-hydrates from an un-migrated peer on sync — see migrations
-- 011 and 013). updated_at is left untouched so peers that both run this
-- migration converge on byte-identical rows (no LWW flapping). The wire
-- SchemaVersion bump (4 → 5) is the belt: a peer that hasn't run 014 can't push
-- its old-type rows into a migrated DB, because cross-version pulls are refused.

-- note + decision → decision. Records carry no subtype, outcome, or conditions
-- — the body is the record. The old create path forced decision notes to
-- status=done but never coupled the outcome column to the subtype, so a
-- decision note could legitimately carry an outcome/conditions; we clear both
-- here, otherwise the migrated decision would violate validateRecordFields and
-- be permanently un-editable (every future update re-validates the merged
-- result and rejects the stored outcome). status is already 'done' for every
-- decision note (the old path rejected any other status), so it's left as-is.
UPDATE things
SET type = 'decision', subtype = NULL, outcome = NULL, conditions = NULL
WHERE type = 'note' AND subtype = 'decision';

-- note + question → work(subtype=question); outcome authoritative.
UPDATE things
SET type = 'work', outcome = 'answer recorded'
WHERE type = 'note' AND subtype = 'question';

-- issue → work(subtype=issue).
UPDATE things
SET type = 'work', subtype = 'issue'
WHERE type = 'issue';

-- plan → work(subtype=plan).
UPDATE things
SET type = 'work', subtype = 'plan'
WHERE type = 'plan';

-- task → work (no subtype).
UPDATE things
SET type = 'work'
WHERE type = 'task';

-- Catch-all: anything still not on a valid collapsed type is swept to plain
-- work. This sweeps subtypeless notes (no question/decision branch matched —
-- possible for early rows typed from properties.type='note' with no kind) and,
-- defensively, any row carrying an unexpected type value that no branch above
-- handled. Runs last, after the decision/question branches moved their rows off
-- 'note', so it only touches genuine stragglers. Guarantees the strong
-- invariant: every row's type is in {work, decision, commentary}.
UPDATE things
SET type = 'work'
WHERE type NOT IN ('work', 'decision', 'commentary');
