ALTER TABLE things ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';

UPDATE things
SET tags = (
  SELECT json_group_array(tag ORDER BY tag)
  FROM tags
  WHERE tags.thing_id = things.id AND tags.deleted_at IS NULL
)
WHERE EXISTS (
  SELECT 1
  FROM tags
  WHERE tags.thing_id = things.id AND tags.deleted_at IS NULL
);

DROP TABLE tags;
