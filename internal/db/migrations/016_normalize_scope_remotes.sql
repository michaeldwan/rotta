-- Normalize properties.scope remote-URL values to canonical host/path.
--
-- Project identity moved from "raw origin URL" to "normalized git remote" so
-- the ssh/https/scp forms of one repo resolve identically (see
-- internal/project.NormalizeRemote). Existing rows stored the raw origin URL
-- (e.g. "git@github.com:michaeldwan/agent-tasks.git"); rewrite each scope array
-- element to the canonical form so the new query-time project boundary still
-- matches pre-existing things.
--
-- Per element, in order:
--   1. strip "scheme://"           (https://, ssh://)
--   2. strip "user@"               (git@, leading userinfo)
--   3. first ":" -> "/"            (scp host:path separator; no :port in data)
--   4. drop a trailing ".git"
-- Host case is left as-is: existing data already uses a lowercase host, and
-- going forward `things new` stamps the normalized value directly.
--
-- Elements that are not URL-shaped (opaque project names, already-canonical
-- host/path) are untouched: steps 1-3 are no-ops on them and step 4 only fires
-- on a ".git" suffix. The UPDATE only rewrites rows where at least one element
-- is URL-shaped, so opaque-only scopes keep byte-identical values (and their
-- updated_at) and won't spuriously outvote peers on sync.

UPDATE properties
SET value = (
  SELECT json_group_array(
    -- 4. drop trailing ".git"
    CASE
      WHEN s3 LIKE '%.git' THEN substr(s3, 1, length(s3) - 4)
      ELSE s3
    END
  )
  FROM (
    SELECT
      -- 3. first ":" -> "/" (scp separator). https/ssh forms have no ":" left.
      replace(s2, ':', '/') AS s3
    FROM (
      SELECT
        -- 2. strip leading "user@"
        CASE
          WHEN instr(s1, '@') > 0 THEN substr(s1, instr(s1, '@') + 1)
          ELSE s1
        END AS s2
      FROM (
        SELECT
          -- 1. strip "scheme://"
          CASE
            WHEN instr(je.value, '://') > 0 THEN substr(je.value, instr(je.value, '://') + 3)
            ELSE je.value
          END AS s1
        FROM json_each(properties.value) je
      )
    )
  )
)
WHERE key = 'scope'
  AND deleted_at IS NULL
  AND json_type(value) = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(properties.value) je
    WHERE je.value LIKE '%://%' OR je.value LIKE '%@%' OR je.value LIKE '%.git'
  );
