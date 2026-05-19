-- Normalize properties.scope to multi-value array shape.
--
-- Earlier rows stored scope as a JSON string (e.g. "git@github.com:...");
-- the facets table declares scope as multi_value=true, and CreateThing now
-- writes single-element arrays. Convert legacy string values to ["..."]
-- so the shape is uniform across the table. Already-array values (and any
-- other JSON shapes that might predate this) are left alone.

UPDATE properties
SET value = json_array(json_extract(value, '$'))
WHERE key = 'scope'
  AND deleted_at IS NULL
  AND json_type(value) = 'text';
