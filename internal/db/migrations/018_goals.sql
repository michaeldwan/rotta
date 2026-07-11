-- Goals become first-class rows. This migration ADDS the goals table and ports
-- each thing's outcome/conditions into a single goal, 1:1 and verbatim. It does
-- NOT drop things.outcome / things.conditions and does NOT touch the Go
-- read/write paths — that atomic removal is the later cutover leaf, so every
-- intermediate schema still builds and reads through the old columns.
--
-- Port rule (no parsing — the outcome and conditions lists do not correspond):
-- old outcome -> goal.outcome, old conditions -> goal.verification, each carried
-- verbatim and wrapped with a [MIGRATED …] note so a reviewer re-frames it into a
-- value-framed goal before approving. A thing with neither a non-empty outcome
-- nor a non-empty conditions gets zero goals. Only live (non-tombstoned) things
-- are ported.
--
-- The goal id is derived deterministically from the thing id via things_remap_id
-- (the same global-hash primitive migration 011 uses), so two installs that run
-- this migration independently mint identical goal ids — no duplicate goals when
-- these rows eventually reach sync. The port is additive: it only INSERTs into
-- the new table, so no existing row's updated_at/updated_by is bumped and the LWW
-- merge stays stable (TestDeltaMigrationsPreserveTimestamps). The migrated goal
-- carries the source thing's create/update stamps, not a fresh clock, for the
-- same reason.

CREATE TABLE goals (
  id TEXT PRIMARY KEY NOT NULL,
  thing_id TEXT NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL DEFAULT '',
  verification TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 1,
  -- content_version is bumped by a later trigger on real outcome/verification
  -- edits; a stamp binds the version it blessed, and is_stale = content_version >
  -- bound_version. Seeded at 1 here; the trigger and the goals_current view are a
  -- later leaf.
  content_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_session TEXT NOT NULL DEFAULT '',
  created_host TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER
) STRICT;

-- Live-row index keyed on (thing_id, position): a thing's goals are always read
-- as an ordered list, and the partial index keeps that fast as tombstones grow.
CREATE INDEX idx_goals_thing_id ON goals(thing_id, position) WHERE deleted_at IS NULL;

INSERT INTO goals (
  id, thing_id, outcome, verification, position, content_version,
  created_at, created_by, created_session, created_host, updated_at, updated_by, deleted_at
)
SELECT
  things_remap_id(t.id),
  t.id,
  CASE WHEN t.outcome IS NOT NULL AND t.outcome != ''
    THEN '[MIGRATED — replace with value-framed goals before approving]' || char(10) || char(10) || t.outcome
    ELSE '' END,
  CASE WHEN t.conditions IS NOT NULL AND t.conditions != ''
    THEN '[MIGRATED — replace with value-framed goals before approving]' || char(10) || char(10) || t.conditions
    ELSE '' END,
  1,
  1,
  t.created_at, t.created_by, t.created_session, t.created_host,
  t.updated_at, t.updated_by,
  NULL
FROM things t
WHERE t.deleted_at IS NULL
  AND ((t.outcome IS NOT NULL AND t.outcome != '') OR (t.conditions IS NOT NULL AND t.conditions != ''));
