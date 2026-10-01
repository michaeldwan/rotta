import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { ThingId } from "../ThingId.ts";
import type { ThingRecord } from "./records.ts";
import { formatMs } from "./records.ts";
import { attachDetails, idSet, thingColumns, toRecord, type ThingRow } from "./things.ts";

// The ready work: every thing whose frontier reads ready and that nothing still
// holds, the whole project's or what finishing some targets takes. Ported from
// Go's internal/db/ready.go.

/** A ready thing, with how many open things finishing it would unblock and, when claimed, since when. */
export interface ReadyCandidate {
  readonly thing: ThingRecord;
  readonly unblocks: number;
  readonly claimedAt?: string;
}

export interface ReadyParams {
  /** Resolved target ids. Empty means the whole project. */
  readonly targets: ReadonlyArray<ThingId>;
  /** Keep claimed things that are otherwise ready. */
  readonly includeClaimed: boolean;
}

interface ReadyRow extends ThingRow {
  readonly unblocks: number;
  readonly claimed_at: number | null;
}

/**
 * The ready work. A thing is in it when its frontier reads ready (a live task
 * or plan with its goals approved, no open blocker, no unsettled or blocked
 * ancestor, and no open task or plan child, looking through notes), nothing
 * blocks it here, and, unless includeClaimed, nobody holds a claim on it. A
 * parent with open work doesn't stand in for it: the work itself is listed.
 *
 * Without targets, a thing is held by any open blocker up its blocks chain,
 * even one behind a finished blocker. With targets, the candidates are their
 * completion closure: the targets, their child_of descendants (through
 * finished ones, whose open children are still work), and the open blocks
 * predecessors of every open member, with their own descendants, to a fixpoint
 * over both edge types. There a thing is held only by an open blocker in the
 * closure, so a chain stops at a finished blocker. Several targets union their
 * closures.
 *
 * Ordered by primary parent (the lowest parent id; unparented last), then
 * creation.
 */
export const listReady = (params: ReadyParams) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const targeted = params.targets.length > 0;
    const scope = targeted
      ? sql`
  closure(id, status) AS (
    SELECT id, status FROM things_live
    WHERE id IN (SELECT value FROM json_each(${idSet(params.targets)}))
    UNION
    SELECT c.id, c.status FROM closure m
      JOIN edges_live e ON e.target_id = m.id AND e.type = 'child_of'
      JOIN things_live c ON c.id = e.source_id
    UNION
    SELECT b.id, b.status FROM closure m
      JOIN edges_live e ON e.target_id = m.id AND e.type = 'blocks'
      JOIN things_live b ON b.id = e.source_id
    WHERE m.status NOT IN ('done', 'canceled') AND b.status NOT IN ('done', 'canceled')
  ),
  blocked_things(id) AS (
    SELECT DISTINCT e.target_id FROM edges_live e
    JOIN things_live b ON b.id = e.source_id
    WHERE e.type = 'blocks' AND b.status NOT IN ('done', 'canceled')
      AND b.id IN (SELECT id FROM closure)
  ),`
      : sql`
  blockers(blocked, blocker) AS (
    SELECT e.target_id, e.source_id FROM edges_live e WHERE e.type = 'blocks'
    UNION
    SELECT b.blocked, e.source_id FROM blockers b
      JOIN edges_live e ON e.target_id = b.blocker AND e.type = 'blocks'
  ),
  blocked_things(id) AS (
    SELECT DISTINCT b.blocked FROM blockers b
    JOIN things_live bt ON bt.id = b.blocker
    WHERE bt.status NOT IN ('done', 'canceled')
  ),`;
    const inScope = targeted ? sql`AND tf.id IN (SELECT id FROM closure)` : sql.literal("");
    const unclaimed = params.includeClaimed
      ? sql.literal("")
      : sql`AND NOT EXISTS (SELECT 1 FROM claims cl WHERE cl.thing_id = tf.id)`;
    const rows = yield* sql<ReadyRow>`
      WITH RECURSIVE ${scope}
      ready_things(id) AS (
        SELECT tf.id FROM things_frontier tf
        WHERE tf.frontier = 'ready'
          AND tf.id NOT IN (SELECT id FROM blocked_things)
          ${unclaimed}
          ${inScope}
      ),
      unblocks_count(id, n) AS (
        SELECT e.source_id, COUNT(*) FROM edges_live e
        JOIN things_live bt ON bt.id = e.target_id
        WHERE e.type = 'blocks' AND bt.status NOT IN ('done', 'canceled')
        GROUP BY e.source_id
      ),
      primary_parent(id, parent) AS (
        SELECT source_id, MIN(target_id) FROM edges_live WHERE type = 'child_of' GROUP BY source_id
      )
      SELECT ${sql.literal(thingColumns("t"))}, COALESCE(u.n, 0) AS unblocks, cl.claimed_at AS claimed_at
      FROM things_live t
      LEFT JOIN claims cl ON cl.thing_id = t.id
      LEFT JOIN unblocks_count u ON u.id = t.id
      LEFT JOIN primary_parent pp ON pp.id = t.id
      WHERE t.id IN (SELECT id FROM ready_things)
      ORDER BY CASE WHEN pp.parent IS NULL THEN 1 ELSE 0 END, pp.parent, t.created_at, t.id
    `;
    const things = rows.map(toRecord);
    yield* attachDetails(things, { edges: true });
    return rows.map((row, index): ReadyCandidate => ({
      thing: things[index]!,
      unblocks: row.unblocks,
      ...(params.includeClaimed && row.claimed_at !== null
        ? { claimedAt: formatMs(row.claimed_at) }
        : {}),
    }));
  });
