import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import { actorField, actorJson } from "../model/actors.ts";
import { formatMs, now } from "../model/records.ts";
import { currentSummaries } from "../model/summaries.ts";
import { attachFrontier, attachParents, toRecord, type ThingRow } from "../model/things.ts";
import type { Frontier } from "../tools/inputs.ts";
import type { GoalState } from "../tools/outputs.ts";
import type {
  ActiveClaim,
  GoalCounts,
  LinkIds,
  ListThing,
  ProjectActivity,
  ProjectFocus,
  ThingList,
} from "./schema.ts";

// The dashboard's list of a project's things and its per-project counts: the
// reads behind api/things and /_/projects. The list sends what a list row,
// an outline row or a graph node draws, so a page reloads it whole after
// every write; a thing's body, properties, goal text and comments come from
// its detail read (reads.ts).

/** A SQL failure is a defect here, as in the operations: the host reports it as internal. */
const orDie = <A, E, R>(program: Effect.Effect<A, E | SqlError, R>) =>
  program.pipe(Effect.catchIf(isSqlError, (error) => Effect.die(error))) as Effect.Effect<
    A,
    Exclude<E, SqlError>,
    R
  >;

/** The thing columns the list reads: no body, which it doesn't send, and no creator. */
const listColumns = `id, title, '' AS body, type, status, subtype, tags, created_at,
  NULL AS created_by, updated_at, ${actorJson("updated_by")} AS updated_by`;

type LinkType = keyof LinkIds;

/**
 * Every live thing in the project, open and closed, oldest first, as the list
 * carries it (`ListThing`): its own frontier, reasons and claim as show
 * reads them, its parents, its goals counted by state, its other edges as
 * ids, and for an open thing its current summary. Reads the whole project in
 * a fixed number of queries.
 */
export const thingList: Effect.Effect<ThingList, never, SqlClient> = orDie(
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<ThingRow>`
      SELECT ${sql.literal(listColumns)} FROM things_live ORDER BY created_at, id
    `;
    const things = rows.map(toRecord);
    yield* attachParents(things);
    yield* attachFrontier(things);

    const goals = new Map<number, { -readonly [K in keyof GoalCounts]: number }>();
    const goalRows = yield* sql<{
      readonly thing_id: number;
      readonly state: GoalState;
      readonly count: number;
      readonly unmet: number;
    }>`
      SELECT g.thing_id, g.state, COUNT(*) AS count,
             SUM(CASE WHEN g.verdict = 'unmet' THEN 1 ELSE 0 END) AS unmet
      FROM goals_current g JOIN things_live t ON t.id = g.thing_id
      GROUP BY g.thing_id, g.state
    `;
    for (const row of goalRows) {
      let counts = goals.get(row.thing_id);
      if (counts === undefined) {
        counts = { declared: 0, approved: 0, achieved: 0, unmet: 0 };
        goals.set(row.thing_id, counts);
      }
      counts[row.state] += row.count;
      counts.unmet += row.unmet;
    }

    type Direction = "outgoing" | "incoming";
    const edges = new Map<number, Record<Direction, Partial<Record<LinkType, Array<number>>>>>();
    const add = (id: number, direction: Direction, type: LinkType, other: number) => {
      let entry = edges.get(id);
      if (entry === undefined) {
        entry = { outgoing: {}, incoming: {} };
        edges.set(id, entry);
      }
      (entry[direction][type] ??= []).push(other);
    };
    const edgeRows = yield* sql<{
      readonly type: LinkType;
      readonly source_id: number;
      readonly target_id: number;
    }>`
      SELECT e.type, e.source_id, e.target_id FROM edges_live e
      JOIN things_live s ON s.id = e.source_id
      JOIN things_live t ON t.id = e.target_id
      WHERE e.type != 'child_of'
      ORDER BY e.type, e.created_at, e.source_id, e.target_id
    `;
    for (const row of edgeRows) {
      add(row.source_id, "outgoing", row.type, row.target_id);
      add(row.target_id, "incoming", row.type, row.source_id);
    }

    const summaries = yield* currentSummaries(
      things.filter((thing) => thing.status === "open").map((thing) => thing.id),
    );

    const items = things.map((thing): ListThing => {
      const counts = goals.get(thing.id);
      const links = edges.get(thing.id);
      const summary = summaries.get(thing.id);
      return {
        id: thing.id,
        title: thing.title,
        type: thing.type,
        status: thing.status,
        ...(thing.subtype === undefined ? {} : { subtype: thing.subtype }),
        ...(thing.tags === undefined ? {} : { tags: thing.tags }),
        // things_frontier has a row for every live thing; the fallback is
        // what it passes through for anything that isn't open work.
        frontier: thing.frontier ?? thing.status,
        ...(thing.frontier_reasons === undefined
          ? {}
          : { frontier_reasons: thing.frontier_reasons }),
        ...(thing.claim === undefined ? {} : { claim: thing.claim }),
        ...(thing.stale === undefined ? {} : { stale: thing.stale }),
        ...(thing.parent_ids === undefined ? {} : { parent_ids: thing.parent_ids }),
        updated_at: thing.updated_at,
        ...(thing.updated_by === undefined ? {} : { updated_by: thing.updated_by }),
        ...(summary === undefined ? {} : { summary }),
        ...(counts === undefined ? {} : { goals: counts }),
        ...(links === undefined
          ? {}
          : {
              edges: {
                ...(Object.keys(links.outgoing).length === 0 ? {} : { outgoing: links.outgoing }),
                ...(Object.keys(links.incoming).length === 0 ? {} : { incoming: links.incoming }),
              },
            }),
      };
    });
    return { things: items };
  }),
);

/** How many live claims per project `projectActivity` returns (matches the home strip's global cap). */
export const activeClaimLimit = 8;

/**
 * A project's counts (`ProjectCounts`), its last activity (the newest
 * `updated_at` of its live things or `claimed_at` of its live claims),
 * up to 8 live claims, and its most active open root plan: what /_/projects
 * lists for each project.
 */
export const projectActivity: Effect.Effect<ProjectActivity, never, SqlClient> = orDie(
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const at = yield* now;
    // One live-claim predicate shared by counts, timestamp, claim previews and focus ranking.
    // `claims.thing_id` is a primary key, so each open live-claimed thing appears at most once.
    const liveClaimsCte = sql`
      held AS (
        SELECT c.thing_id, c.claimed_at, c.claimed_by
        FROM claims c
        JOIN things_live t ON t.id = c.thing_id
        WHERE t.status = 'open' AND c.expires_at > ${at}
      )
    `;
    const rows = yield* sql<{
      readonly needs_you: number;
      readonly reviewable: number;
      readonly claimed: number;
      readonly ready: number;
      readonly inbox: number;
      readonly updated_at: number | null;
    }>`
      WITH ${liveClaimsCte}
      SELECT
        (SELECT COUNT(*) FROM things_live t JOIN things_frontier f ON f.id = t.id
          WHERE t.status = 'open' AND t.type = 'plan'
            AND (f.frontier = 'reviewable' OR t.id IN (
              SELECT thing_id FROM frontier_reasons WHERE type IN ('goal_unapproved', 'no_goals')
            ))) AS needs_you,
        (SELECT COUNT(*) FROM things_live t JOIN things_frontier f ON f.id = t.id
          WHERE t.status = 'open' AND t.type = 'plan' AND f.frontier = 'reviewable') AS reviewable,
        (SELECT COUNT(*) FROM held) AS claimed,
        (SELECT COUNT(*) FROM things_live t JOIN things_frontier f ON f.id = t.id
          WHERE f.frontier = 'ready' AND t.id NOT IN (SELECT thing_id FROM held)) AS ready,
        (SELECT COUNT(*) FROM things_live t
          WHERE t.status = 'open' AND t.type = 'note' AND NOT EXISTS (
            SELECT 1 FROM edges_live e WHERE e.source_id = t.id AND e.type = 'child_of'
          )) AS inbox,
        (SELECT MAX(ts) FROM (
          SELECT updated_at AS ts FROM things_live
          UNION ALL
          SELECT claimed_at AS ts FROM held
        )) AS updated_at
    `;
    const row = rows[0]!;
    let activeClaims: Array<ActiveClaim> | undefined;
    if (row.claimed > 0) {
      const claimRows = yield* sql<{
        readonly id: number;
        readonly title: string;
        readonly claimed_at: number;
        readonly claimed_by: string | null;
        readonly parent_id: number | null;
        readonly parent_title: string | null;
      }>`
        WITH ${liveClaimsCte}
        SELECT t.id, t.title, h.claimed_at, ${sql.literal(actorJson("h.claimed_by"))} AS claimed_by,
               p.id AS parent_id, p.title AS parent_title
        FROM held h
        JOIN things_live t ON t.id = h.thing_id
        LEFT JOIN things_live p ON p.id = (
          SELECT e.target_id FROM edges_live e
          JOIN things_live p2 ON p2.id = e.target_id
          WHERE e.source_id = t.id AND e.type = 'child_of'
          ORDER BY p2.created_at, p2.id
          LIMIT 1
        )
        ORDER BY h.claimed_at DESC, t.id
        LIMIT ${activeClaimLimit}
      `;
      if (claimRows.length > 0) {
        activeClaims = claimRows.map((claim): ActiveClaim => ({
          id: claim.id,
          title: claim.title,
          ...(claim.parent_id === null ? {} : { parent_id: claim.parent_id }),
          ...(claim.parent_title === null ? {} : { parent_title: claim.parent_title }),
          claimed_at: formatMs(claim.claimed_at),
          ...actorField("claimed_by", claim.claimed_by),
        }));
      }
    }

    let focus: ProjectFocus | undefined;
    if (row.updated_at !== null) {
      const focusRows = yield* sql<{
        readonly id: number;
        readonly title: string;
        readonly frontier: Frontier;
        readonly live: number;
        readonly done: number;
        readonly total: number;
      }>`
        WITH RECURSIVE
        ${liveClaimsCte},
        roots(id) AS (
          SELECT t.id FROM things_live t
          WHERE t.status = 'open' AND t.type = 'plan'
            AND NOT EXISTS (
              SELECT 1 FROM edges_live e
              JOIN things_live p ON p.id = e.target_id
              WHERE e.source_id = t.id AND e.type = 'child_of' AND p.status = 'open'
            )
        ),
        tree(root_id, id) AS (
          SELECT id, id FROM roots
          UNION
          SELECT tr.root_id, e.source_id
          FROM tree tr
          JOIN edges_live e ON e.target_id = tr.id AND e.type = 'child_of'
          JOIN things_live c ON c.id = e.source_id
        )
        SELECT r.id, rt.title, COALESCE(rf.frontier, rt.status) AS frontier,
               MAX(CASE WHEN h.thing_id IS NOT NULL THEN 1 ELSE 0 END) AS live,
               SUM(CASE WHEN tr.id != r.id AND d.type != 'note' AND d.status = 'done' THEN 1 ELSE 0 END) AS done,
               SUM(CASE WHEN tr.id != r.id AND d.type != 'note' AND d.status != 'canceled' THEN 1 ELSE 0 END) AS total
        FROM roots r
        JOIN things_live rt ON rt.id = r.id
        LEFT JOIN things_frontier rf ON rf.id = r.id
        JOIN tree tr ON tr.root_id = r.id
        JOIN things_live d ON d.id = tr.id
        LEFT JOIN held h ON h.thing_id = d.id
        GROUP BY r.id
        ORDER BY
          MAX(CASE WHEN h.thing_id IS NOT NULL THEN 1 ELSE 0 END) DESC,
          MAX(CASE WHEN h.claimed_at IS NOT NULL AND h.claimed_at > d.updated_at THEN h.claimed_at ELSE d.updated_at END) DESC,
          CASE
            WHEN rf.frontier = 'reviewable' THEN 0
            WHEN EXISTS (SELECT 1 FROM held h0 WHERE h0.thing_id = r.id) THEN 1
            WHEN rf.frontier = 'ready' THEN 2
            ELSE 3
          END ASC,
          r.id DESC
        LIMIT 1
      `;
      const picked = focusRows[0];
      if (picked !== undefined) {
        focus = {
          id: picked.id,
          title: picked.title,
          frontier: picked.frontier,
          live: picked.live > 0,
          done: picked.done,
          total: picked.total,
        };
      }
    }

    return {
      counts: {
        needs_you: row.needs_you,
        reviewable: row.reviewable,
        claimed: row.claimed,
        ready: row.ready,
        inbox: row.inbox,
      },
      ...(row.updated_at === null ? {} : { updated_at: formatMs(row.updated_at) }),
      ...(activeClaims === undefined ? {} : { active_claims: activeClaims }),
      ...(focus === undefined ? {} : { focus }),
    };
  }),
);
