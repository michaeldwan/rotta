import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { CycleError, DuplicateEdgeError, EdgeNotFoundError, ValidationError } from "../errors.ts";
import type { ThingId } from "../ThingId.ts";
import type { EdgeType } from "../tools/inputs.ts";
import type { EdgeRecord } from "./records.ts";
import { formatMs } from "./records.ts";
import { registerTaskParentCheck } from "./transaction.ts";

// Creating and removing edges between two live things. child_of and blocks
// order things, so a link that would close a cycle in either is refused.
// Removing or adding a child_of edge queues the task-parent check on the child.

interface EdgeRow {
  readonly source_id: ThingId;
  readonly target_id: ThingId;
  readonly type: EdgeType;
  readonly created_at: number;
  readonly created_by: string;
  readonly updated_at: number;
  readonly updated_by: string;
}

const edgeColumns = "source_id, target_id, type, created_at, created_by, updated_at, updated_by";

const toEdgeRecord = (row: EdgeRow): EdgeRecord => ({
  source_id: row.source_id,
  target_id: row.target_id,
  type: row.type,
  created_at: formatMs(row.created_at),
  ...(row.created_by === "" ? {} : { created_by: row.created_by }),
  ...(row.updated_at === 0 ? {} : { updated_at: formatMs(row.updated_at) }),
  ...(row.updated_by === "" ? {} : { updated_by: row.updated_by }),
});

/** Whether source is already reachable from target along edges of this type. */
const wouldCycle = (source: ThingId, target: ThingId, type: EdgeType) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql`
      WITH RECURSIVE reachable(id) AS (
        SELECT target_id FROM edges_live WHERE source_id = ${target} AND type = ${type}
        UNION
        SELECT e.target_id FROM edges_live e JOIN reachable r ON e.source_id = r.id WHERE e.type = ${type}
      )
      SELECT 1 FROM reachable WHERE id = ${source} LIMIT 1
    `;
    return rows.length > 0;
  });

/**
 * Links two live things. A removed edge of the same triple is brought back as a
 * new link; a live one is a duplicate.
 */
export const createEdge = (
  source: ThingId,
  target: ThingId,
  type: EdgeType,
  at: number,
  actor: string,
) =>
  Effect.gen(function* () {
    if (source === target) {
      return yield* new ValidationError({
        field: "source_id,target_id",
        reason: "self-edge not allowed",
      });
    }
    if ((type === "child_of" || type === "blocks") && (yield* wouldCycle(source, target, type))) {
      return yield* new CycleError({ edge_type: type, source_id: source, target_id: target });
    }
    const sql = yield* SqlClient;
    const [row] = yield* sql<EdgeRow>`
      INSERT INTO edges (source_id, target_id, type, created_at, created_by, updated_at, updated_by, deleted_at, deleted_by)
      VALUES (${source}, ${target}, ${type}, ${at}, ${actor}, ${at}, ${actor}, NULL, NULL)
      ON CONFLICT (source_id, target_id, type) DO UPDATE SET
        created_at = excluded.created_at, created_by = excluded.created_by,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by,
        deleted_at = NULL, deleted_by = NULL
      WHERE edges.deleted_at IS NOT NULL
      RETURNING ${sql.literal(edgeColumns)}
    `;
    if (row === undefined) {
      return yield* new DuplicateEdgeError({
        source_id: source,
        target_id: target,
        edge_type: type,
      });
    }
    if (type === "child_of") {
      yield* registerTaskParentCheck(source);
    }
    return toEdgeRecord(row);
  });

/** Removes a live edge, returning it as the removal left it. */
export const deleteEdge = (
  source: ThingId,
  target: ThingId,
  type: EdgeType,
  at: number,
  actor: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<EdgeRow>`
      UPDATE edges SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE source_id = ${source} AND target_id = ${target} AND type = ${type} AND deleted_at IS NULL
      RETURNING ${sql.literal(edgeColumns)}
    `;
    if (row === undefined) {
      return yield* new EdgeNotFoundError({
        source_id: source,
        target_id: target,
        edge_type: type,
      });
    }
    if (type === "child_of") {
      yield* registerTaskParentCheck(source);
    }
    return toEdgeRecord(row);
  });

/** Each thing's live child_of parents, keyed by the child and ordered by parent id. */
export const liveChildOfParents = (ids: ReadonlyArray<ThingId>) =>
  Effect.gen(function* () {
    const parents = new Map<ThingId, Array<ThingId>>();
    if (ids.length === 0) return parents;
    const sql = yield* SqlClient;
    const rows = yield* sql<{ readonly source_id: ThingId; readonly target_id: ThingId }>`
      SELECT source_id, target_id FROM edges_live
      WHERE type = 'child_of' AND source_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
      ORDER BY source_id, target_id
    `;
    for (const row of rows) {
      const list = parents.get(row.source_id) ?? [];
      list.push(row.target_id);
      parents.set(row.source_id, list);
    }
    return parents;
  });
