import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { ThingId } from "../ThingId.ts";
import type { Status, ThingType } from "../tools/inputs.ts";
import type { GoalState } from "../tools/outputs.ts";
import type { CommentRecord, ThingRecord } from "./records.ts";
import { formatMs, thingJson, type ThingJson } from "./records.ts";
import { idSet, loadGoals } from "./things.ts";
import { commentColumns, toCommentRecord } from "./writes.ts";

// What a thing's detail read (show, and the dashboard's api/things/{id}) adds
// to a thing: its own comments and the ids of its child_of ancestors, and, once
// for every thing read together, each of those ancestors with its body, goal
// outcomes, comments and children. Other edge types carry nothing.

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

/** A comment as a detail read carries it. */
export interface DetailComment {
  readonly id: number;
  readonly title?: string;
  readonly body: string;
  readonly created_at: string;
  readonly created_by?: string;
  readonly from_status?: string;
  readonly to_status?: string;
}

const detailComment = (c: CommentRecord): DetailComment => ({
  id: c.id,
  ...(c.title === undefined ? {} : { title: c.title }),
  body: c.body,
  created_at: c.created_at,
  ...(c.created_by === undefined ? {} : { created_by: c.created_by }),
  ...(c.from_status === undefined ? {} : { from_status: c.from_status }),
  ...(c.to_status === undefined ? {} : { to_status: c.to_status }),
});

/**
 * A child_of ancestor as a detail read carries it. Its content (body, goals,
 * comments) can be joined or replaced by a summary without changing the rest.
 */
export interface AncestorEntry {
  readonly id: ThingId;
  readonly title: string;
  readonly type: ThingType;
  readonly status: Status;
  readonly body?: string;
  readonly goals?: ReadonlyArray<{
    readonly id: number;
    readonly outcome: string;
    readonly state: GoalState;
  }>;
  readonly updated_at: string;
  readonly comments?: ReadonlyArray<DetailComment>;
  readonly children?: ReadonlyArray<{
    readonly id: ThingId;
    readonly title: string;
    readonly status: Status;
  }>;
}

/** A thing as a detail read returns it, before projection. */
export type Detail = ThingJson & {
  readonly comments?: ReadonlyArray<DetailComment>;
  readonly ancestor_ids?: ReadonlyArray<ThingId>;
};

/**
 * The thing's child_of ancestors, nearest first: by depth, then oldest. A thing
 * inside a child_of cycle in stored data is its own ancestor; it's left out.
 */
const ancestorIdsOf = (thing: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ readonly id: ThingId }>(
      `${ancestorsCte}
      SELECT t.id FROM ancestors a JOIN things_live t ON t.id = a.id
      WHERE a.id != ?
      GROUP BY t.id ORDER BY MIN(a.depth), t.created_at, t.id`,
      [thing, thing],
    );
    return rows.map((row) => row.id);
  });

/** The live comments homed on each thing, oldest first. */
const loadComments = (ids: ReadonlyArray<ThingId>) =>
  Effect.gen(function* () {
    const byThing = new Map<number, Array<DetailComment>>();
    if (ids.length === 0) return byThing;
    const sql = yield* SqlClient;
    const rows = yield* sql<Parameters<typeof toCommentRecord>[0]>`
      SELECT ${sql.literal(commentColumns())} FROM comments
      WHERE thing_id IN (SELECT value FROM json_each(${idSet(ids)})) AND deleted_at IS NULL
      ORDER BY created_at, id
    `;
    for (const row of rows) {
      const list = byThing.get(row.thing_id) ?? [];
      list.push(detailComment(toCommentRecord(row)));
      byThing.set(row.thing_id, list);
    }
    return byThing;
  });

/**
 * Each ancestor named, in the order given. A child_of edge from a thing to
 * itself doesn't make it its own child.
 */
const loadAncestors = (ids: ReadonlyArray<ThingId>) =>
  Effect.gen(function* () {
    if (ids.length === 0) return [];
    const sql = yield* SqlClient;
    const rows = yield* sql<{
      readonly id: ThingId;
      readonly title: string;
      readonly type: ThingType;
      readonly status: Status;
      readonly body: string;
      readonly updated_at: number;
    }>`
      SELECT id, title, type, status, body, updated_at FROM things_live
      WHERE id IN (SELECT value FROM json_each(${idSet(ids)}))
    `;
    const goals = yield* loadGoals(ids);
    const comments = yield* loadComments(ids);
    const childRows = yield* sql<{
      readonly parent_id: number;
      readonly id: ThingId;
      readonly title: string;
      readonly status: Status;
    }>`
      SELECT e.target_id AS parent_id, t.id, t.title, t.status FROM edges_live e
      JOIN things_live t ON t.id = e.source_id
      WHERE e.type = 'child_of' AND e.source_id != e.target_id
        AND e.target_id IN (SELECT value FROM json_each(${idSet(ids)}))
      ORDER BY t.created_at, t.id
    `;
    const children = new Map<number, Array<{ id: ThingId; title: string; status: Status }>>();
    for (const row of childRows) {
      const list = children.get(row.parent_id) ?? [];
      list.push({ id: row.id, title: row.title, status: row.status });
      children.set(row.parent_id, list);
    }
    const byId = new Map(rows.map((row) => [row.id as number, row]));
    const entries: Array<AncestorEntry> = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (row === undefined) continue;
      const ownGoals = goals.get(id) ?? [];
      const ownComments = comments.get(id) ?? [];
      const ownChildren = children.get(id) ?? [];
      entries.push({
        id: row.id,
        title: row.title,
        type: row.type,
        status: row.status,
        body: row.body,
        ...(ownGoals.length === 0
          ? {}
          : { goals: ownGoals.map((g) => ({ id: g.id, outcome: g.outcome, state: g.state })) }),
        updated_at: formatMs(row.updated_at),
        ...(ownComments.length === 0 ? {} : { comments: ownComments }),
        ...(ownChildren.length === 0 ? {} : { children: ownChildren }),
      });
    }
    return entries;
  });

/** How a detail read composes its things. */
export interface DetailOptions {
  /** Whether to read each thing's ancestor_ids and the ancestors they name. */
  readonly ancestors: boolean;
}

/**
 * The detail of things read together: each thing with its own comments and,
 * when asked, its ancestor_ids, plus every ancestor any of them names, once,
 * in the order first named.
 */
export const composeDetails = (things: ReadonlyArray<ThingRecord>, options: DetailOptions) =>
  Effect.gen(function* () {
    const comments = yield* loadComments(things.map((thing) => thing.id));
    const named: Array<ThingId> = [];
    const seen = new Set<number>();
    const items: Array<Detail> = [];
    for (const thing of things) {
      const own = comments.get(thing.id) ?? [];
      const ancestorIds = options.ancestors ? yield* ancestorIdsOf(thing.id) : [];
      for (const id of ancestorIds) {
        if (!seen.has(id)) {
          seen.add(id);
          named.push(id);
        }
      }
      items.push({
        ...thingJson(thing),
        ...(own.length === 0 ? {} : { comments: own }),
        ...(ancestorIds.length === 0 ? {} : { ancestor_ids: ancestorIds }),
      });
    }
    const ancestors = yield* loadAncestors(named);
    return { items, ancestors };
  });
