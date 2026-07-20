-- migrate:no-foreign-keys
--
-- Add the stored, authored `type` column: observation | task | plan. Type is the
-- one fact the tool cannot derive — whether planning has adopted a row as work,
-- and whether that row carries its own goals or closes on executor judgment. It
-- is authored on every write and never written by the tool itself.
--
-- The column name is reused, not resurrected. Migration 017 dropped a
-- `things.type` holding work/issue/plan/note/task/comment — a different
-- concept (it had collapsed to the single value 'work' and its remnants folded
-- into subtype). Nothing here restores those values or their meaning.
--
-- BACKFILL. A row lands `plan` when it has a live goal OR carries subtype='plan';
-- everything else lands `observation`. No stored row becomes `task`. Under the
-- shipped regime a goalless row was inert, so goalless rows are filed noticings,
-- not delegated steps — and typing them `task` would plant violations of the
-- invariant a later leaf enforces (a live task needs a plan-or-task parent) on
-- rows a later write could touch.
--
-- `subtype` is cleared where it read 'plan', in the same INSERT…SELECT: the
-- column now says it, so the label carries nothing. subtype stays freeform for
-- everything else (bug, idea, question, milestone, …) — and stays freeform full
-- stop. Nothing stops a later write from setting subtype='plan' again; that is
-- accepted, because subtype has no behavior either way. This clears the stored
-- duplicate, it does not add a rule against re-creating it.
--
-- WHY A REBUILD, not ALTER TABLE ADD COLUMN. `type TEXT NOT NULL` with no
-- default cannot be added by ALTER TABLE — SQLite requires a non-NULL default
-- for an added NOT NULL column, and a default is exactly what type must not
-- have (an unauthored type is a bug, not a shrug). The rebuild also retires the
-- stale `status TEXT NOT NULL DEFAULT 'observed'` that 017 wrote and 038 left
-- alone: the fresh DDL here writes DEFAULT 'open'. Nothing reads either default
-- (createThing always binds status explicitly), but the rebuild makes it free.
--
-- The rebuild copies created_at/updated_at/updated_by verbatim, so migrated rows
-- don't read as freshly edited. Foreign keys are disabled because edges,
-- properties, comments, goals, and claims all point at things while the table is
-- rebuilt.
--
-- EVERY VIEW OVER things GOES AND COMES BACK. `ALTER TABLE … RENAME TO things`
-- re-parses the whole schema and fails on any view whose source table is missing
-- ("error in view things_live: no such table: main.things"), so things_live must
-- be dropped first — and dropping it breaks ancestor_blockers, things_frontier,
-- and frontier_reasons in turn, which fail the rename the same way. All four are
-- dropped up front and recreated below. The three frontier views are 037's
-- bodies verbatim; only a stale comment naming the pre-038 status value is
-- corrected. This migration changes no frontier semantics — type gates nothing
-- yet.

DROP VIEW frontier_reasons;
DROP VIEW things_frontier;
DROP VIEW ancestor_blockers;
DROP VIEW things_live;

CREATE TABLE things_new (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  subtype TEXT,
  deleted_at INTEGER,
  deleted_by TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_session TEXT NOT NULL DEFAULT '',
  updated_session TEXT NOT NULL DEFAULT '',
  scopes TEXT NOT NULL DEFAULT '[]'
) STRICT;

-- The live-goal probe reads the goals table directly rather than goals_current:
-- "has a live goal" is `deleted_at IS NULL`, and going through the view would
-- drag the stamp join into a table rebuild for a fact it doesn't decide.
INSERT INTO things_new (
  id, title, body, status, type, created_at, updated_at, updated_by,
  subtype, deleted_at, deleted_by, priority,
  created_by, created_session, updated_session, scopes
)
SELECT
  id, title, body, status,
  CASE
    WHEN EXISTS (SELECT 1 FROM goals g WHERE g.thing_id = things.id AND g.deleted_at IS NULL)
      OR subtype = 'plan'
    THEN 'plan'
    ELSE 'observation'
  END,
  created_at, updated_at, updated_by,
  CASE WHEN subtype = 'plan' THEN NULL ELSE subtype END,
  deleted_at, deleted_by, priority,
  created_by, created_session, updated_session, scopes
FROM things;

DROP TABLE things;
ALTER TABLE things_new RENAME TO things;

CREATE INDEX idx_things_live ON things(status) WHERE deleted_at IS NULL;
CREATE VIEW things_live AS SELECT * FROM things WHERE deleted_at IS NULL;

-- ancestor_blockers, verbatim from 037.
CREATE VIEW ancestor_blockers AS
WITH RECURSIVE inherited(thing_id, blocker_id) AS (
  -- Seed: a live parent with a live direct blocks predecessor hands that
  -- blocker to each direct child_of child.
  SELECT ce.source_id, be.source_id
  FROM things_live p
  CROSS JOIN edges_live be ON be.target_id = p.id AND be.type = 'blocks'
  CROSS JOIN things_live b ON b.id = be.source_id AND b.status NOT IN ('done', 'canceled')
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
  UNION
  -- Step: the blocker descends to each further child_of descendant, through
  -- terminal intermediates.
  SELECT ce.source_id, i.blocker_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, blocker_id FROM inherited;

-- things_frontier, verbatim from 037 except the ELSE-branch comment, which still
-- named the pre-038 status value.
CREATE VIEW things_frontier AS
SELECT
  id,
  CASE
    -- Actionable (live, with a live goal): blocked first, then reviewable,
    -- then ready. A live claim no longer changes this — see Thing.Claimed for
    -- the in-flight signal instead.
    WHEN status NOT IN ('done', 'canceled') AND has_goal_flag = 1 THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        -- Not blocked already establishes every live goal is at least approved
        -- and no child is open; reviewable is the stricter rollup:
        -- every own goal achieved and fresh.
        WHEN unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    -- Everything else mirrors its raw status (open, done, canceled). This is the
    -- only fall-through, so a status a person authored is never overwritten by a
    -- derived name.
    ELSE status
  END AS frontier
FROM (
  SELECT
    t.id AS id,
    t.status AS status,
    -- has_goal: at least one live goal — the thing is committed work, so the
    -- actionable derivation applies.
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id)
    THEN 1 ELSE 0 END AS has_goal_flag,
    -- blocked: an open blocks predecessor (direct, or inherited from a
    -- child_of ancestor via ancestor_blockers), ANY open direct child_of
    -- child, or an unapproved-or-stale goal.
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM ancestor_blockers ab WHERE ab.thing_id = t.id)
      OR EXISTS (SELECT 1 FROM edges_live e JOIN things_live c ON c.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'child_of'
                AND c.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS blocked_flag,
    -- unachieved: any live goal not yet achieved, or stale. Reviewable requires
    -- this to be 0 (and, via the actionable branch, at least one goal present).
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state != 'achieved' OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS unachieved_flag
  FROM things_live t
);

-- frontier_reasons, verbatim from 037.
CREATE VIEW frontier_reasons AS
  SELECT tf.id AS thing_id, 'open_blocker' AS type, e.source_id AS source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'blocks'
  JOIN things_live s ON s.id = e.source_id AND s.status NOT IN ('done', 'canceled')
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'ancestor_blocker', ab.blocker_id
  FROM things_frontier tf
  JOIN ancestor_blockers ab ON ab.thing_id = tf.id
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id,
    CASE WHEN EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = c.id)
      THEN 'open_child' ELSE 'unplanned_child' END,
    e.source_id
  FROM things_frontier tf
  JOIN edges_live e ON e.target_id = tf.id AND e.type = 'child_of'
  JOIN things_live c ON c.id = e.source_id AND c.status NOT IN ('done', 'canceled')
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'goal_unapproved', g.id
  FROM things_frontier tf
  JOIN goals_current g ON g.thing_id = tf.id
    AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1)
  WHERE tf.frontier = 'blocked';
