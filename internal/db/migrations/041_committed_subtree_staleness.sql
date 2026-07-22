-- Observations are notes filed against a plan, not committed work the plan must
-- deliver. They still gate `done`, but they don't gate `reviewable`. The frontier
-- views therefore look through observation-only child_of paths and stop at the
-- first task or plan, without materializing an unrelated graph-wide walk.
--
-- An achieved goal was previously fresh as long as its text matched the stamp's
-- bound_digest. That missed changes to what was verified: adding committed work
-- under the plan, or reopening and reclosing existing work, left the goal fresh
-- once the child gate cleared.
--
-- Track those changes with a materialized, monotonically increasing version per
-- plan. Rows are sparse: no row means version 0, and a row appears only after a
-- task or plan in that plan's child_of subtree changes. The write-side triggers
-- walk ancestors and advance each plan they find. goals_current does one
-- primary-key lookup per goal; it never walks the subtree on the read path.
--
-- Only achieved stamps use this version for staleness. Approved stamps must
-- survive execution of the work they approve, or completing the first task
-- would stale the plan and gate the rest of its subtree. Existing stamps default
-- to migration-time version 0. A backfill moves an achieved stamp to a -1
-- sentinel when stored row/edge timestamps suggest committed work changed at or
-- after that stamp. Like migration 025's digest sentinel, it stays stale until a
-- new achievement binds the current version.

CREATE TABLE committed_subtree_versions (
  thing_id TEXT PRIMARY KEY NOT NULL REFERENCES things(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0)
) STRICT, WITHOUT ROWID;

ALTER TABLE stamps ADD COLUMN bound_subtree_version INTEGER NOT NULL DEFAULT 0;

-- Recover historical changes that the old schema can suggest. Each recursive row
-- carries the interval when every edge on that path coexisted. Edge timing is
-- independent of the types along the path, so attaching an observation that
-- already holds a plan counts. For edge-only evidence, the descendant at the
-- end must currently be committed task/plan work. Intersecting intervals also
-- prevents edges from different periods being combined into a path that never
-- existed. Boundaries that share a millisecond are treated as overlapping: the
-- stored timestamps can't distinguish which edge changed first, and one order
-- may have temporarily connected committed work after achievement.
--
-- A currently live edge's updated_at is its creation or latest resurrection, so
-- that is the start of its current live interval. A tombstoned edge keeps its
-- creation-to-deletion interval. Thing rows don't retain type history, so a
-- current observation updated after achievement may be committed work that was
-- later demoted. Treat that ambiguous history as stale when the update happened
-- no earlier than the path's live interval. An observation last updated before
-- it was attached is known to have been an observation at attachment and stays
-- fresh. The old schema can't order changes that share a millisecond, so an
-- equal timestamp is ambiguous and treated as stale. It also can't recover
-- earlier liveness cycles overwritten on the same edge row; all future writes
-- use the counter below and don't have either ambiguity.
UPDATE stamps AS s
SET bound_subtree_version = -1
WHERE s.verdict = 'achieved'
  AND EXISTS (
    SELECT 1
    FROM goals g
    WHERE g.id = s.goal_id
      AND EXISTS (
        WITH RECURSIVE
        edge_intervals(source_id, target_id, live_from, live_until) AS (
          SELECT
            e.source_id,
            e.target_id,
            CASE
              WHEN e.deleted_at IS NULL AND e.updated_at > e.created_at
                THEN e.updated_at
              ELSE e.created_at
            END,
            e.deleted_at
          FROM edges e
          WHERE e.type = 'child_of'
        ),
        descendant_paths(id, live_from, live_until) AS (
          SELECT e.source_id, e.live_from, e.live_until
          FROM edge_intervals e
          WHERE e.target_id = g.thing_id
          UNION
          SELECT
            e.source_id,
            MAX(p.live_from, e.live_from),
            CASE
              WHEN p.live_until IS NULL THEN e.live_until
              WHEN e.live_until IS NULL THEN p.live_until
              WHEN p.live_until < e.live_until THEN p.live_until
              ELSE e.live_until
            END
          FROM descendant_paths p
          JOIN edge_intervals e ON e.target_id = p.id
          WHERE (p.live_until IS NULL OR e.live_from <= p.live_until)
            AND (e.live_until IS NULL OR p.live_from <= e.live_until)
        )
        SELECT 1
        FROM descendant_paths p
        JOIN things t ON t.id = p.id
        WHERE (p.live_until IS NULL OR p.live_until >= s.created_at)
          AND ((t.type IN ('task', 'plan')
                AND (p.live_from >= s.created_at
                     OR (p.live_until IS NOT NULL AND p.live_until >= s.created_at)
                     OR t.updated_at >= s.created_at))
               OR (t.type = 'observation'
                   AND t.updated_at >= s.created_at
                   AND t.updated_at >= p.live_from))
      )
  );

-- A task/plan row change advances every ancestor plan. The changed row isn't
-- included: a plan's signature covers its committed descendants, not the plan
-- itself. Only authored fields can fire the trigger, and the value-change guard
-- ignores same-value reassertions used to attach narration. CTEs sit inside the
-- IN subquery because SQLite doesn't allow a CTE as the top-level statement in
-- a trigger body.
CREATE TRIGGER committed_subtree_thing_update
AFTER UPDATE OF title, body, status, type, deleted_at ON things
WHEN (OLD.title IS NOT NEW.title
      OR OLD.body IS NOT NEW.body
      OR OLD.status IS NOT NEW.status
      OR OLD.type IS NOT NEW.type
      OR OLD.deleted_at IS NOT NEW.deleted_at)
  AND (OLD.deleted_at IS NULL OR NEW.deleted_at IS NULL)
  AND (OLD.type IN ('task', 'plan') OR NEW.type IN ('task', 'plan'))
BEGIN
  INSERT INTO committed_subtree_versions (thing_id, version)
  SELECT p.id, 1
  FROM things_live p
  WHERE p.type = 'plan'
    AND p.id IN (
      WITH RECURSIVE ancestors(id) AS (
        SELECT e.target_id
        FROM edges_live e
        WHERE e.source_id = NEW.id AND e.type = 'child_of'
        UNION
        SELECT e.target_id
        FROM ancestors a
        JOIN edges_live e ON e.source_id = a.id AND e.type = 'child_of'
      )
      SELECT id FROM ancestors
    )
  ON CONFLICT(thing_id) DO UPDATE
    SET version = committed_subtree_versions.version + 1;
END;

-- A new child_of edge changes a plan's committed subtree when the attached
-- branch contains any live task or plan. Usually that is the source itself; the
-- recursive test also handles a committed branch attached through an
-- observation, without making an observation-only branch count as work.
CREATE TRIGGER committed_subtree_edge_insert
AFTER INSERT ON edges
WHEN NEW.type = 'child_of'
  AND NEW.deleted_at IS NULL
  AND EXISTS (
    WITH RECURSIVE subtree(id) AS (
      VALUES (NEW.source_id)
      UNION
      SELECT e.source_id
      FROM subtree s
      JOIN edges_live e ON e.target_id = s.id AND e.type = 'child_of'
    )
    SELECT 1
    FROM subtree s
    JOIN things_live t ON t.id = s.id
    WHERE t.type IN ('task', 'plan')
  )
BEGIN
  INSERT INTO committed_subtree_versions (thing_id, version)
  SELECT p.id, 1
  FROM things_live p
  WHERE p.type = 'plan'
    AND p.id IN (
      WITH RECURSIVE ancestors(id) AS (
        VALUES (NEW.target_id)
        UNION
        SELECT e.target_id
        FROM ancestors a
        JOIN edges_live e ON e.source_id = a.id AND e.type = 'child_of'
      )
      SELECT id FROM ancestors
    )
  ON CONFLICT(thing_id) DO UPDATE
    SET version = committed_subtree_versions.version + 1;
END;

-- Link resurrection and unlink both update deleted_at on the existing edge.
-- Seed the ancestor walk from target_id rather than from edges_live so unlinking
-- the edge still advances the plans whose old subtree just changed.
CREATE TRIGGER committed_subtree_edge_liveness_update
AFTER UPDATE OF deleted_at ON edges
WHEN NEW.type = 'child_of'
  AND ((OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
       OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL))
  AND EXISTS (
    WITH RECURSIVE subtree(id) AS (
      VALUES (NEW.source_id)
      UNION
      SELECT e.source_id
      FROM subtree s
      JOIN edges_live e ON e.target_id = s.id AND e.type = 'child_of'
    )
    SELECT 1
    FROM subtree s
    JOIN things_live t ON t.id = s.id
    WHERE t.type IN ('task', 'plan')
  )
BEGIN
  INSERT INTO committed_subtree_versions (thing_id, version)
  SELECT p.id, 1
  FROM things_live p
  WHERE p.type = 'plan'
    AND p.id IN (
      WITH RECURSIVE ancestors(id) AS (
        VALUES (NEW.target_id)
        UNION
        SELECT e.target_id
        FROM ancestors a
        JOIN edges_live e ON e.source_id = a.id AND e.type = 'child_of'
      )
      SELECT id FROM ancestors
    )
  ON CONFLICT(thing_id) DO UPDATE
    SET version = committed_subtree_versions.version + 1;
END;

-- A nested plan's goals are part of the committed work its ancestors verify.
-- Goal authorship doesn't change the owning thing's authored columns, so track
-- live goal additions, removals, and text edits directly. Stamps are review
-- metadata and deliberately don't advance the version.
CREATE TRIGGER committed_subtree_goal_insert
AFTER INSERT ON goals
WHEN NEW.deleted_at IS NULL
BEGIN
  INSERT INTO committed_subtree_versions (thing_id, version)
  SELECT p.id, 1
  FROM things_live p
  WHERE p.type = 'plan'
    AND p.id IN (
      WITH RECURSIVE ancestors(id) AS (
        SELECT e.target_id
        FROM edges_live e
        WHERE e.source_id = NEW.thing_id AND e.type = 'child_of'
        UNION
        SELECT e.target_id
        FROM ancestors a
        JOIN edges_live e ON e.source_id = a.id AND e.type = 'child_of'
      )
      SELECT id FROM ancestors
    )
  ON CONFLICT(thing_id) DO UPDATE
    SET version = committed_subtree_versions.version + 1;
END;

CREATE TRIGGER committed_subtree_goal_update
AFTER UPDATE OF outcome, verification, deleted_at ON goals
WHEN (OLD.outcome IS NOT NEW.outcome
      OR OLD.verification IS NOT NEW.verification
      OR OLD.deleted_at IS NOT NEW.deleted_at)
  AND (OLD.deleted_at IS NULL OR NEW.deleted_at IS NULL)
BEGIN
  INSERT INTO committed_subtree_versions (thing_id, version)
  SELECT p.id, 1
  FROM things_live p
  WHERE p.type = 'plan'
    AND p.id IN (
      WITH RECURSIVE ancestors(id) AS (
        SELECT e.target_id
        FROM edges_live e
        WHERE e.source_id = NEW.thing_id AND e.type = 'child_of'
        UNION
        SELECT e.target_id
        FROM ancestors a
        JOIN edges_live e ON e.source_id = a.id AND e.type = 'child_of'
      )
      SELECT id FROM ancestors
    )
  ON CONFLICT(thing_id) DO UPDATE
    SET version = committed_subtree_versions.version + 1;
END;

-- unapproved_ancestors must distinguish a moved target from a moved path. Both
-- make an achievement stale, but only a content-stale goal invalidates the
-- approval that lets descendants execute. Rebuild the dependent frontier views
-- around is_content_stale; goal reads expose that distinction so autonomous
-- execution can safely route subtree-only staleness back through verification.
DROP VIEW frontier_reasons;
DROP VIEW things_frontier;
DROP VIEW unapproved_ancestors;
DROP VIEW goals_current;

CREATE VIEW goals_current AS
SELECT
  g.id,
  g.thing_id,
  g.outcome,
  g.verification,
  g.position,
  g.created_at,
  g.created_by,
  g.created_session,
  g.updated_at,
  g.updated_by,
  s.verdict AS verdict,
  CASE
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    WHEN s.verdict = 'unmet'    THEN 'approved'
    WHEN s.verdict = 'rejected' THEN 'declared'
    ELSE 'declared'
  END AS state,
  CASE WHEN s.id IS NOT NULL
         AND (g.content_digest != s.bound_digest
              OR (s.verdict = 'achieved'
                  AND COALESCE(v.version, 0) != s.bound_subtree_version))
    THEN 1 ELSE 0 END AS is_stale,
  CASE WHEN s.id IS NOT NULL AND g.content_digest != s.bound_digest
    THEN 1 ELSE 0 END AS is_content_stale,
  s.note AS note,
  s.created_at AS stamped_at,
  s.actor AS stamp_actor,
  s.session AS stamp_session
FROM goals g
LEFT JOIN (
  SELECT s1.*
  FROM stamps s1
  WHERE s1.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM stamps s2
      WHERE s2.goal_id = s1.goal_id
        AND s2.deleted_at IS NULL
        AND (s2.created_at > s1.created_at
             OR (s2.created_at = s1.created_at AND s2.write_order > s1.write_order)
             OR (s2.created_at = s1.created_at AND s2.write_order = s1.write_order AND s2.id > s1.id))
    )
) s ON s.goal_id = g.id
LEFT JOIN committed_subtree_versions v ON v.thing_id = g.thing_id
WHERE g.deleted_at IS NULL;

-- A subtree-version mismatch reopens achievement, not approval. Let descendants
-- keep executing while the plan waits to re-verify after they finish. A content
-- mismatch still gates the subtree because it means the approved target moved.
CREATE VIEW unapproved_ancestors AS
WITH RECURSIVE inherited(thing_id, ancestor_id) AS (
  SELECT ce.source_id, p.id
  FROM things_live p
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
    AND p.type = 'plan'
    AND (NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id)
         OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id
                    AND (g.state NOT IN ('approved', 'achieved') OR g.is_content_stale = 1)))
  UNION
  SELECT ce.source_id, i.ancestor_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, ancestor_id FROM inherited;

-- A direct task/plan child blocks as before. An observation is transparent only
-- for this walk: continue through observation-only child_of paths and stop at
-- the first task or plan on each path. That keeps notes out of the reason set
-- without letting committed work hide below one. Put the recursive walk inside
-- each child predicate and correlate its seed to the thing being derived, so an
-- unrelated observation chain stays out of a targeted lookup. UNION deduplicates
-- shared paths and bounds legacy cycles; the self filter keeps a cycle from
-- making a thing its own child.
--
-- A plan's own subtree-stale achievement still blocks that plan and contributes
-- goal_unapproved; only ancestor propagation treats it as approved.
CREATE VIEW things_frontier AS
SELECT
  id,
  CASE
    WHEN status NOT IN ('done', 'canceled') AND type IN ('task', 'plan') THEN
      CASE
        WHEN blocked_flag = 1 THEN 'blocked'
        WHEN type = 'plan' AND unachieved_flag = 0 THEN 'reviewable'
        ELSE 'ready'
      END
    ELSE status
  END AS frontier
FROM (
  SELECT
    t.id AS id,
    t.status AS status,
    t.type AS type,
    CASE WHEN
      EXISTS (SELECT 1 FROM edges_live e JOIN things_live s ON s.id = e.source_id
              WHERE e.target_id = t.id AND e.type = 'blocks'
                AND s.status NOT IN ('done', 'canceled'))
      OR EXISTS (SELECT 1 FROM ancestor_blockers ab WHERE ab.thing_id = t.id)
      OR EXISTS (SELECT 1 FROM unapproved_ancestors ua WHERE ua.thing_id = t.id)
      OR EXISTS (
        WITH RECURSIVE candidates(id) AS (
          SELECT e.source_id
          FROM edges_live e
          WHERE e.target_id = t.id AND e.type = 'child_of'
          UNION
          SELECT e.source_id
          FROM candidates c
          CROSS JOIN things_live bridge ON bridge.id = c.id AND bridge.type = 'observation'
          CROSS JOIN edges_live e ON e.target_id = bridge.id AND e.type = 'child_of'
        )
        SELECT 1
        FROM candidates c
        JOIN things_live child ON child.id = c.id
          AND child.type IN ('task', 'plan')
          AND child.status NOT IN ('done', 'canceled')
        WHERE child.id != t.id
      )
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1))
      OR (t.type = 'plan' AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id))
    THEN 1 ELSE 0 END AS blocked_flag,
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND (g.state != 'achieved' OR g.is_stale = 1))
    THEN 1 ELSE 0 END AS unachieved_flag
  FROM things_live t
);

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
  SELECT tf.id, 'ancestor_unapproved', ua.ancestor_id
  FROM things_frontier tf
  JOIN unapproved_ancestors ua ON ua.thing_id = tf.id
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id,
    CASE WHEN EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = child.id)
      THEN 'open_child' ELSE 'unplanned_child' END,
    child.id
  FROM things_frontier tf
  JOIN things_live child ON child.id IN (
    WITH RECURSIVE candidates(id) AS (
      SELECT e.source_id
      FROM edges_live e
      WHERE e.target_id = tf.id AND e.type = 'child_of'
      UNION
      SELECT e.source_id
      FROM candidates c
      CROSS JOIN things_live bridge ON bridge.id = c.id AND bridge.type = 'observation'
      CROSS JOIN edges_live e ON e.target_id = bridge.id AND e.type = 'child_of'
    )
    SELECT id FROM candidates
  )
    AND child.type IN ('task', 'plan')
    AND child.status NOT IN ('done', 'canceled')
    AND child.id != tf.id
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'goal_unapproved', g.id
  FROM things_frontier tf
  JOIN goals_current g ON g.thing_id = tf.id
    AND (g.state NOT IN ('approved', 'achieved') OR g.is_stale = 1)
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'no_goals', tf.id
  FROM things_frontier tf
  JOIN things_live t ON t.id = tf.id AND t.type = 'plan'
  WHERE tf.frontier = 'blocked'
    AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = tf.id);
