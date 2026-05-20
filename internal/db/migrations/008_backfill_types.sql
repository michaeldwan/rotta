-- Backfill the `type` column on existing things using the locked heuristic
-- resolved during plan-review for T9:
--
--   1. If properties.type is present and valid (issue|plan|task|note), use it.
--   2. Else if the thing has at least one incoming child_of edge, infer 'plan'.
--   3. Else: leave as 'task' (the column default applied by migration 004).
--
-- properties.type rows are preserved as historical data — not deleted.

-- Step 1: apply properties.type when valid.
UPDATE things
SET type = json_extract(p.value, '$')
FROM properties p
WHERE p.thing_id = things.id
  AND p.key = 'type'
  AND p.deleted_at IS NULL
  AND json_extract(p.value, '$') IN ('issue', 'plan', 'task', 'note');

-- Step 2: infer 'plan' for rows that have incoming child_of edges. The
-- `type = 'task'` filter narrows to rows step 1 didn't already type as
-- issue/plan/note, and the NOT EXISTS guard is what prevents overriding an
-- explicit properties.type='task' (which step 1 set or left in place) with
-- 'plan' here.
UPDATE things
SET type = 'plan'
WHERE type = 'task'
  AND EXISTS (
    SELECT 1 FROM edges e
    WHERE e.target_id = things.id
      AND e.type = 'child_of'
      AND e.deleted_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM properties p
    WHERE p.thing_id = things.id
      AND p.key = 'type'
      AND p.deleted_at IS NULL
      AND json_extract(p.value, '$') IN ('issue', 'plan', 'task', 'note')
  );
