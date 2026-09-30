-- Move the location captured at creation into one property, filed_from. Leave
-- agent at the top level. A caller-written filed_from wins on overlapping keys.

-- A thing with no live filed_from gets the location object. A deleted filed_from
-- row is reused, the way SetProperty reuses one. The bare updated_by comes from
-- the row holding max(updated_at).
INSERT INTO properties (thing_id, key, value, updated_at, updated_by)
SELECT p.thing_id, 'filed_from', json_group_object(p.key, json(p.value)),
       max(p.updated_at), p.updated_by
FROM properties p
WHERE p.key IN ('cwd', 'worktree', 'git_dir', 'git_remote')
  AND p.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM properties f
    WHERE f.thing_id = p.thing_id AND f.key = 'filed_from' AND f.deleted_at IS NULL
  )
GROUP BY p.thing_id
ON CONFLICT (thing_id, key) DO UPDATE SET
  value = excluded.value,
  updated_at = excluded.updated_at,
  updated_by = excluded.updated_by,
  deleted_at = NULL,
  deleted_by = NULL;

-- A live filed_from object gains each location key it lacks. json_insert never
-- overwrites a key and leaves existing members as written.
UPDATE properties SET value = json_insert(properties.value, '$.cwd', json(src.value))
FROM properties src
WHERE properties.key = 'filed_from' AND properties.deleted_at IS NULL
  AND json_type(properties.value) = 'object'
  AND src.thing_id = properties.thing_id AND src.key = 'cwd' AND src.deleted_at IS NULL;

UPDATE properties SET value = json_insert(properties.value, '$.worktree', json(src.value))
FROM properties src
WHERE properties.key = 'filed_from' AND properties.deleted_at IS NULL
  AND json_type(properties.value) = 'object'
  AND src.thing_id = properties.thing_id AND src.key = 'worktree' AND src.deleted_at IS NULL;

UPDATE properties SET value = json_insert(properties.value, '$.git_dir', json(src.value))
FROM properties src
WHERE properties.key = 'filed_from' AND properties.deleted_at IS NULL
  AND json_type(properties.value) = 'object'
  AND src.thing_id = properties.thing_id AND src.key = 'git_dir' AND src.deleted_at IS NULL;

UPDATE properties SET value = json_insert(properties.value, '$.git_remote', json(src.value))
FROM properties src
WHERE properties.key = 'filed_from' AND properties.deleted_at IS NULL
  AND json_type(properties.value) = 'object'
  AND src.thing_id = properties.thing_id AND src.key = 'git_remote' AND src.deleted_at IS NULL;

-- Drop the top-level keys now held in filed_from. A caller's filed_from that isn't
-- an object has nowhere to hold them, so that thing keeps them where they are.
DELETE FROM properties
WHERE key IN ('cwd', 'worktree', 'git_dir', 'git_remote')
  AND deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM properties f
    WHERE f.thing_id = properties.thing_id AND f.key = 'filed_from'
      AND f.deleted_at IS NULL AND json_type(f.value) != 'object'
  );
