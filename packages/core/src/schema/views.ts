import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

// The views that derive live rows, goal state and the frontier. They are not
// migrated: `syncViews` (run by `migrate` after the migrations) compares each
// definition here with the one stored in the database and, when any differ,
// drops every view and creates these, in this order. Changing a derivation is
// an edit to this file.
//
// They are ordinary persistent views because Durable Object SQLite has no temp
// views. DO SQLite also allows at most 5 terms in one compound SELECT (one chain
// of UNION / UNION ALL, counted per chain, so a view that unions other views
// counts only its own terms). frontier_reasons has seven branches, so it is
// split across three views; keep every chain at 5 terms or fewer. The workerd
// test in tests/workerd creates these views and queries them on DO SQLite.
//
// `migrate` drops them before running any pending migration, so a migration
// never reads or recreates a view: SQLite re-checks every view when a table is
// renamed, and a migration rebuilding a table a view reads would fail.

export interface ViewDefinition {
  readonly name: string;
  readonly sql: string;
}

const view = (name: string, body: string): ViewDefinition => ({
  name,
  sql: `CREATE VIEW ${name} AS\n${body.trim()}`,
});

export const views: ReadonlyArray<ViewDefinition> = [
  view("things_live", `SELECT * FROM things WHERE deleted_at IS NULL`),
  view("edges_live", `SELECT * FROM edges WHERE deleted_at IS NULL`),

  // Every live goal with its derived review state. state is the gate the goal
  // sits at now, with an edit's voided approval and a failed verification
  // folded in; an edited goal and a never-stamped goal both read 'declared'.
  view(
    "goals_current",
    `
SELECT
  g.thing_id,
  g.id,
  g.outcome,
  g.verification,
  g.position,
  g.created_at,
  g.created_by,
  g.updated_at,
  g.updated_by,
  s.verdict AS verdict,
  CASE
    -- An unmet stamp reports the latest failed check, but approval still comes
    -- from the latest non-unmet stamp, so recording a failed check can't bind
    -- an edit or a rejection into approval.
    WHEN s.verdict = 'unmet' AND prior.verdict IN ('approved', 'achieved')
      AND g.content_digest = prior.bound_digest THEN 'approved'
    WHEN s.verdict = 'unmet' THEN 'declared'
    -- Edited goal text voids a forward stamp: the approved target moved.
    WHEN g.content_digest != s.bound_digest THEN 'declared'
    WHEN s.verdict = 'achieved' THEN 'achieved'
    WHEN s.verdict = 'approved' THEN 'approved'
    ELSE 'declared'
  END AS state,
  s.description AS description,
  s.created_at AS stamped_at,
  s.created_by AS stamp_actor
FROM goals g
LEFT JOIN stamps s ON s.id = (
  SELECT latest.id
  FROM stamps latest
  WHERE latest.thing_id = g.thing_id AND latest.goal_id = g.id
    AND latest.deleted_at IS NULL
  ORDER BY latest.id DESC
  LIMIT 1
)
LEFT JOIN stamps prior ON prior.id = (
  SELECT latest_non_unmet.id
  FROM stamps latest_non_unmet
  WHERE latest_non_unmet.thing_id = g.thing_id AND latest_non_unmet.goal_id = g.id
    AND latest_non_unmet.deleted_at IS NULL
    AND latest_non_unmet.verdict != 'unmet'
  ORDER BY latest_non_unmet.id DESC
  LIMIT 1
)
WHERE g.deleted_at IS NULL`,
  ),

  // A live parent with a live direct blocks predecessor hands that blocker down
  // its whole child_of subtree, through terminal intermediates.
  view(
    "ancestor_blockers",
    `
WITH RECURSIVE inherited(thing_id, blocker_id) AS (
  SELECT ce.source_id, be.source_id
  FROM things_live p
  CROSS JOIN edges_live be ON be.target_id = p.id AND be.type = 'blocks'
  CROSS JOIN things_live b ON b.id = be.source_id AND b.status NOT IN ('done', 'canceled')
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
  UNION
  SELECT ce.source_id, i.blocker_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, blocker_id FROM inherited`,
  ),

  // Every thing under a live plan whose target isn't settled (a goal nobody has
  // approved, or no goals at all). Such a plan gates its whole child_of
  // subtree. The test is approved-or-achieved, not achieved: building the
  // descendant is what earns the plan's goal.
  view(
    "unapproved_ancestors",
    `
WITH RECURSIVE inherited(thing_id, ancestor_id) AS (
  SELECT ce.source_id, p.id
  FROM things_live p
  CROSS JOIN edges_live ce ON ce.target_id = p.id AND ce.type = 'child_of'
  WHERE p.status NOT IN ('done', 'canceled')
    AND p.type = 'plan'
    AND (NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id)
         OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = p.id
                    AND g.state NOT IN ('approved', 'achieved')))
  UNION
  SELECT ce.source_id, i.ancestor_id
  FROM inherited i
  CROSS JOIN edges_live ce ON ce.target_id = i.thing_id AND ce.type = 'child_of'
)
SELECT thing_id, ancestor_id FROM inherited`,
  ),

  // One row per live thing. A live task or plan is blocked, reviewable (a plan
  // whose goals are all achieved) or ready; anything else passes its status
  // through.
  //
  // A direct task/plan child blocks. A note is transparent only for this walk:
  // continue through note-only child_of paths and stop at the first task or
  // plan on each path. The recursive walk sits inside the child predicate with
  // its seed correlated to the thing being derived, so a lookup of one thing
  // starts from its own children. UNION deduplicates shared paths and ends a
  // cycle; the self filter keeps a cycle from making a thing its own child.
  view(
    "things_frontier",
    `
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
          CROSS JOIN things_live bridge ON bridge.id = c.id AND bridge.type = 'note'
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
                AND g.state NOT IN ('approved', 'achieved'))
      OR (t.type = 'plan' AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id))
    THEN 1 ELSE 0 END AS blocked_flag,
    CASE WHEN
      EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = t.id
                AND g.state != 'achieved')
    THEN 1 ELSE 0 END AS unachieved_flag
  FROM things_live t
)`,
  ),

  // Why a blocked thing is blocked, for the reasons that name another thing:
  // its own open blocker, a blocker or an unsettled plan inherited from an
  // ancestor, and its open task or plan children. A child is the direct child
  // or the first task or plan behind a note-only path. It is 'open_child' when
  // it is a task or carries a goal, 'unplanned_child' for a goalless plan.
  view(
    "frontier_reasons_related",
    `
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
    CASE WHEN child.type = 'task'
      OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = child.id)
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
      CROSS JOIN things_live bridge ON bridge.id = c.id AND bridge.type = 'note'
      CROSS JOIN edges_live e ON e.target_id = bridge.id AND e.type = 'child_of'
    )
    SELECT id FROM candidates
  )
    AND child.type IN ('task', 'plan')
    AND child.status NOT IN ('done', 'canceled')
    AND child.id != tf.id
  WHERE tf.frontier = 'blocked'`,
  ),

  // Why a blocked thing is blocked, for the reasons about its own goals: a goal
  // not yet approved (source_id is the goal's number within the thing), or a
  // plan with no goals (source_id is the plan itself, the row to go edit).
  view(
    "frontier_reasons_goals",
    `
  SELECT tf.id AS thing_id, 'goal_unapproved' AS type, g.id AS source_id
  FROM things_frontier tf
  JOIN goals_current g ON g.thing_id = tf.id
    AND g.state NOT IN ('approved', 'achieved')
  WHERE tf.frontier = 'blocked'
UNION ALL
  SELECT tf.id, 'no_goals', tf.id
  FROM things_frontier tf
  JOIN things_live t ON t.id = tf.id AND t.type = 'plan'
  WHERE tf.frontier = 'blocked'
    AND NOT EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = tf.id)`,
  ),

  // Every reason, one row per (thing_id, type, source_id).
  //
  // The 'open_descendant' branch fires on 'reviewable', not 'blocked'. It is
  // the review agenda: every open thing under the plan, at any depth and
  // whatever it hangs from, which is what the done gate refuses the close
  // over. So its walk crosses every live child_of edge with no type test,
  // unlike the open_child walk, which stops at the nearest committed row. It
  // gates nothing. The self filter keeps a cycle from naming the plan itself.
  view(
    "frontier_reasons",
    `
  SELECT thing_id, type, source_id FROM frontier_reasons_related
UNION ALL
  SELECT thing_id, type, source_id FROM frontier_reasons_goals
UNION ALL
  SELECT tf.id, 'open_descendant', d.id
  FROM things_frontier tf
  JOIN things_live d ON d.id IN (
    WITH RECURSIVE candidates(id) AS (
      SELECT e.source_id
      FROM edges_live e
      WHERE e.target_id = tf.id AND e.type = 'child_of'
      UNION
      SELECT e.source_id
      FROM candidates c
      CROSS JOIN things_live bridge ON bridge.id = c.id
      CROSS JOIN edges_live e ON e.target_id = bridge.id AND e.type = 'child_of'
    )
    SELECT id FROM candidates
  )
    AND d.status NOT IN ('done', 'canceled')
    AND d.id != tf.id
  WHERE tf.frontier = 'reviewable'`,
  ),

  // Every stored summary of a live thing, and whether it is current: whether
  // the digest it was generated from is the thing's content digest now.
  view(
    "summary_state",
    `
SELECT
  s.thing_id,
  s.text,
  s.generated_at,
  s.source_digest = t.content_digest AS current
FROM summaries s
JOIN things_live t ON t.id = s.thing_id`,
  ),

  // The summaries to generate: one for every live thing with a nonempty body,
  // where there is none yet or the stored one isn't current.
  view(
    "summary_queue",
    `
SELECT t.id AS thing_id
FROM things_live t
WHERE t.body != ''
  AND NOT EXISTS (SELECT 1 FROM summary_state s WHERE s.thing_id = t.id AND s.current)`,
  ),
];

const storedViews = Effect.gen(function* () {
  const sql = yield* SqlClient;
  return yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_schema WHERE type = 'view' ORDER BY name
  `;
});

/** Drops every view in the database. The next `syncViews` recreates them. */
export const dropViews = Effect.gen(function* () {
  const sql = yield* SqlClient;
  for (const { name } of yield* storedViews) {
    yield* sql.unsafe(`DROP VIEW IF EXISTS "${name}"`);
  }
});

/**
 * Makes the database's views exactly `definitions`. Does nothing when every
 * stored definition already matches, so an unchanged database is not written
 * to. Returns whether it recreated them.
 */
export const makeSyncViews = (definitions: ReadonlyArray<ViewDefinition>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const stored = new Map((yield* storedViews).map((row) => [row.name, row.sql]));
    const current =
      stored.size === definitions.length && definitions.every((v) => stored.get(v.name) === v.sql);
    if (current) {
      return false;
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* dropViews;
        for (const definition of definitions) {
          yield* sql.unsafe(definition.sql);
        }
      }),
    );
    return true;
  });

/** Makes a project database's views exactly `views`; `makeSyncViews` says how. */
export const syncViews = makeSyncViews(views);
