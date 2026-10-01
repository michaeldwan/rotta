import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { ThingId } from "../ThingId.ts";
import type { Status } from "../tools/inputs.ts";
import type { ThingRecord } from "./records.ts";
import { formatMs, thingJson } from "./records.ts";
import { commentColumns, toCommentRecord } from "./writes.ts";

// What show adds to a thing: its own comments, the context it inherits along
// child_of (every ancestor's body and the comments homed on them), and its
// siblings (things sharing a child_of parent). Other edge types carry nothing.

/**
 * Every strict child_of ancestor of the thing bound first, with its depth (1 =
 * parent). No ancestor is further than the number of child_of edges, so the
 * walk stops there: a cycle in stored data would otherwise never end it.
 */
const ancestorsCte = `
  WITH RECURSIVE ancestors(id, depth) AS (
    SELECT target_id, 1 FROM edges_live WHERE source_id = ? AND type = 'child_of'
    UNION
    SELECT e.target_id, a.depth + 1 FROM edges_live e
      JOIN ancestors a ON e.source_id = a.id
      WHERE e.type = 'child_of'
        AND a.depth < (SELECT COUNT(*) FROM edges_live WHERE type = 'child_of')
  )`;

/** Whether ancestor is a strict child_of ancestor of thing. */
export const hasAncestor = (thing: ThingId, ancestor: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe(`${ancestorsCte} SELECT 1 FROM ancestors WHERE id = ? LIMIT 1`, [
      thing,
      ancestor,
    ]);
    return rows.length > 0;
  });

/**
 * A thing with what show composes onto it. A thing inside a child_of cycle in
 * stored data is its own ancestor; it's left out of its inherited context, and
 * its comments stay under comments. A child_of edge to itself doesn't make its
 * children its siblings.
 */
export const composeDetail = (thing: ThingRecord) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const ancestors = yield* sql.unsafe<{
      readonly id: ThingId;
      readonly title: string;
      readonly body: string;
    }>(
      `${ancestorsCte}
      SELECT t.id, t.title, t.body FROM ancestors a JOIN things_live t ON t.id = a.id
      WHERE a.id != ?
      GROUP BY t.id ORDER BY MIN(a.depth), t.created_at, t.id`,
      [thing.id, thing.id],
    );
    const ancestorComments = yield* sql.unsafe<Parameters<typeof toCommentRecord>[0]>(
      `${ancestorsCte}
      SELECT ${commentColumns("c")} FROM ancestors a
      JOIN comments c ON c.thing_id = a.id AND c.deleted_at IS NULL
      WHERE a.id != ?
      GROUP BY c.id ORDER BY MIN(a.depth), c.created_at, c.id`,
      [thing.id, thing.id],
    );
    const own = yield* sql<Parameters<typeof toCommentRecord>[0]>`
      SELECT ${sql.literal(commentColumns())} FROM comments
      WHERE thing_id = ${thing.id} AND deleted_at IS NULL ORDER BY created_at, id
    `;
    const siblings = yield* sql<{
      readonly id: ThingId;
      readonly title: string;
      readonly status: Status;
    }>`
      SELECT t.id, t.title, t.status FROM things_live t
      WHERE t.id IN (
        SELECT DISTINCT e.source_id FROM edges_live e
        WHERE e.type = 'child_of' AND e.source_id != ${thing.id}
          AND e.target_id IN (
            SELECT target_id FROM edges_live
            WHERE source_id = ${thing.id} AND type = 'child_of' AND target_id != ${thing.id}
          )
      )
      ORDER BY t.created_at, t.id
    `;

    const comments = own.map((row) => {
      const c = toCommentRecord(row);
      return {
        id: c.id,
        body: c.body,
        created_at: c.created_at,
        ...(c.created_by === undefined ? {} : { created_by: c.created_by }),
        ...(c.from_status === undefined ? {} : { from_status: c.from_status }),
        ...(c.to_status === undefined ? {} : { to_status: c.to_status }),
      };
    });
    const inherited = [
      ...ancestors.map((a) => ({ id: a.id, title: a.title, body: a.body })),
      // Comment ids count separately from thing ids, so a comment entry names
      // its comment and its ancestor under their own keys, never under id.
      ...ancestorComments.map((row) => ({
        comment_id: row.id,
        thing_id: row.thing_id,
        title: row.title,
        body: row.body,
        kind: "comment" as const,
        created_at: formatMs(row.created_at),
        ...(row.created_by === "" ? {} : { created_by: row.created_by }),
      })),
    ];
    return {
      ...thingJson(thing),
      ...(comments.length === 0 ? {} : { comments }),
      ...(inherited.length === 0 ? {} : { inherited_context: inherited }),
      ...(siblings.length === 0
        ? {}
        : { siblings: siblings.map((s) => ({ id: s.id, title: s.title, status: s.status })) }),
    };
  });
