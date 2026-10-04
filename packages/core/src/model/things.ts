import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { NotFoundError } from "../errors.ts";
import { parseThingId, type ThingId } from "../ThingId.ts";
import type { EdgeType, Frontier, Status, ThingType, Verdict } from "../tools/inputs.ts";
import { FrontierReasonType, type GoalState } from "../tools/outputs.ts";
import { actorField, actorJson } from "./actors.ts";
import type { EdgeRef, FrontierReason, GoalRecord, ThingRecord } from "./records.ts";
import { formatMs, now, omitEmpty } from "./records.ts";

// Reading things: one row, a set of rows, and the details a read attaches to
// them (properties, edges, goals, and the derived frontier, reasons, claimed
// and stale signals). Id sets are bound as one JSON array and read with
// json_each, so a bulk read binds one parameter whatever its size.

/** The columns of a thing row, as read. */
export interface ThingRow {
  readonly id: ThingId;
  readonly title: string;
  readonly body: string;
  readonly type: ThingType;
  readonly status: Status;
  readonly subtype: string | null;
  readonly tags: string;
  readonly created_at: number;
  /** The actor as actorJson reads it. */
  readonly created_by: string | null;
  readonly updated_at: number;
  readonly updated_by: string | null;
}

/** The thing columns for a SELECT, qualified by alias when one is given. */
export const thingColumns = (alias?: string) => {
  const p = alias === undefined ? "" : `${alias}.`;
  return `${p}id, ${p}title, ${p}body, ${p}type, ${p}status, ${p}subtype, ${p}tags, ${p}created_at, ${actorJson(`${p}created_by`)} AS created_by, ${p}updated_at, ${actorJson(`${p}updated_by`)} AS updated_by`;
};

export const toRecord = (row: ThingRow): ThingRecord => {
  const tags = JSON.parse(row.tags) as Array<string>;
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    type: row.type,
    status: row.status,
    ...(row.subtype === null || row.subtype === "" ? {} : { subtype: row.subtype }),
    created_at: formatMs(row.created_at),
    updated_at: formatMs(row.updated_at),
    ...actorField("created_by", row.created_by),
    ...actorField("updated_by", row.updated_by),
    ...(tags.length === 0 ? {} : { tags }),
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
  };
};

/** A JSON array of ids, for `IN (SELECT value FROM json_each(?))`. */
export const idSet = (ids: Iterable<number>) => JSON.stringify([...ids]);

/** How long live work goes untouched before it reads stale. */
export const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Every frontier reason the derivation emits, in the order a thing's reasons
 * sort in: what's above it, its children, its goals, then the review agenda.
 */
export const frontierReasonTypes = FrontierReasonType.literals;

const reasonRank: Record<string, number> = Object.fromEntries(
  frontierReasonTypes.map((type, rank) => [type, rank]),
);

/** Loads a live thing's row, if it exists. */
export const findThingRow = (id: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<ThingRow>`
      SELECT ${sql.literal(thingColumns())} FROM things_live WHERE id = ${id}
    `;
    return Option.fromNullishOr(rows[0]);
  });

/** A live thing's row, or not found. */
export const loadThingRow = (id: ThingId) =>
  Effect.flatMap(findThingRow(id), (row) =>
    Option.isSome(row)
      ? Effect.succeed(row.value)
      : Effect.fail(new NotFoundError({ kind: "thing", id })),
  );

/**
 * The live thing a tool's integer id names. An id that isn't a positive
 * integer, or names no live thing, is not found.
 */
export const resolveThingId = (ref: number) =>
  Effect.gen(function* () {
    const notFound = new NotFoundError({ kind: "thing", id: ref });
    const id = parseThingId(ref);
    if (Option.isNone(id)) {
      return yield* notFound;
    }
    const row = yield* findThingRow(id.value);
    if (Option.isNone(row)) {
      return yield* notFound;
    }
    return row.value.id;
  });

/** Attaches live properties to each thing that has any. */
export const attachProperties = (things: ReadonlyArray<ThingRecord>) =>
  Effect.gen(function* () {
    if (things.length === 0) return;
    const sql = yield* SqlClient;
    const byId = new Map(things.map((t) => [t.id as number, t]));
    const rows = yield* sql<{
      readonly thing_id: number;
      readonly key: string;
      readonly value: string;
    }>`
      SELECT thing_id, key, value FROM properties
      WHERE deleted_at IS NULL AND thing_id IN (SELECT value FROM json_each(${idSet(byId.keys())}))
      ORDER BY thing_id, key
    `;
    for (const row of rows) {
      const thing = byId.get(row.thing_id);
      if (thing === undefined) continue;
      thing.properties ??= {};
      thing.properties[row.key] = JSON.parse(row.value);
    }
  });

interface EdgeRow {
  readonly type: EdgeType;
  readonly source_id: ThingId;
  readonly target_id: ThingId;
  readonly source_title: string;
  readonly source_status: Status;
  readonly target_title: string;
  readonly target_status: Status;
  readonly updated_at: number;
  readonly updated_by: string | null;
}

/** Attaches each thing's live edges, grouped by direction and type, to things that have any. */
export const attachEdges = (things: ReadonlyArray<ThingRecord>) =>
  Effect.gen(function* () {
    if (things.length === 0) return;
    const sql = yield* SqlClient;
    const byId = new Map(things.map((t) => [t.id as number, t]));
    const ids = idSet(byId.keys());
    const rows = yield* sql<EdgeRow>`
      SELECT e.type, e.source_id, e.target_id,
             src.title AS source_title, src.status AS source_status,
             tgt.title AS target_title, tgt.status AS target_status,
             e.updated_at, ${sql.literal(actorJson("e.updated_by"))} AS updated_by
      FROM edges_live e
      JOIN things_live src ON src.id = e.source_id
      JOIN things_live tgt ON tgt.id = e.target_id
      WHERE e.source_id IN (SELECT value FROM json_each(${ids}))
         OR e.target_id IN (SELECT value FROM json_each(${ids}))
      ORDER BY e.type, e.created_at, e.source_id, e.target_id
    `;
    for (const row of rows) {
      // Edge references always carry title and status; empty provenance is omitted.
      // attachEdgeSummaries adds summaries for the reads that send them.
      const stamp = {
        ...omitEmpty({ updated_at: formatMs(row.updated_at) }),
        ...actorField("updated_by", row.updated_by),
      };
      const source = byId.get(row.source_id);
      if (source !== undefined) {
        source.edges ??= {};
        source.edges.outgoing ??= {};
        (source.edges.outgoing[row.type] ??= []).push({
          id: row.target_id,
          title: row.target_title,
          status: row.target_status,
          ...stamp,
        } satisfies EdgeRef);
      }
      const target = byId.get(row.target_id);
      if (target !== undefined) {
        target.edges ??= {};
        target.edges.incoming ??= {};
        (target.edges.incoming[row.type] ??= []).push({
          id: row.source_id,
          title: row.source_title,
          status: row.source_status,
          ...stamp,
        } satisfies EdgeRef);
      }
    }
  });

/** Attaches each thing's child_of parents, oldest first, to things that have any. */
export const attachParents = (things: ReadonlyArray<ThingRecord>) =>
  Effect.gen(function* () {
    if (things.length === 0) return;
    const sql = yield* SqlClient;
    const byId = new Map(things.map((t) => [t.id as number, t]));
    const rows = yield* sql<{ readonly source_id: number; readonly target_id: ThingId }>`
      SELECT e.source_id, e.target_id FROM edges_live e
      JOIN things_live t ON t.id = e.target_id
      WHERE e.type = 'child_of' AND e.source_id IN (SELECT value FROM json_each(${idSet(byId.keys())}))
      ORDER BY t.created_at, t.id
    `;
    for (const row of rows) {
      const thing = byId.get(row.source_id);
      if (thing !== undefined) (thing.parent_ids ??= []).push(row.target_id);
    }
  });

interface GoalRow {
  readonly thing_id: ThingId;
  readonly id: number;
  readonly outcome: string;
  readonly verification: string;
  readonly position: number;
  readonly created_at: number;
  readonly created_by: string | null;
  readonly updated_at: number;
  readonly updated_by: string | null;
  readonly verdict: Verdict | null;
  readonly state: GoalState;
  readonly description: string | null;
  readonly stamped_at: number | null;
  readonly stamp_actor: string | null;
}

/**
 * Each thing's live goals with their derived state, ordered by position.
 * Positions read contiguous from 1 per thing whatever is stored.
 */
export const loadGoals = (ids: ReadonlyArray<ThingId>) =>
  Effect.gen(function* () {
    const byThing = new Map<number, Array<GoalRecord>>();
    if (ids.length === 0) return byThing;
    const sql = yield* SqlClient;
    const rows = yield* sql<GoalRow>`
      SELECT thing_id, id, outcome, verification,
             ROW_NUMBER() OVER (PARTITION BY thing_id ORDER BY position, id) AS position,
             created_at, ${sql.literal(actorJson("created_by"))} AS created_by,
             updated_at, ${sql.literal(actorJson("updated_by"))} AS updated_by,
             verdict, state, description, stamped_at,
             ${sql.literal(actorJson("stamp_actor"))} AS stamp_actor
      FROM goals_current
      WHERE thing_id IN (SELECT value FROM json_each(${idSet(ids)}))
      ORDER BY thing_id, position, id
    `;
    for (const row of rows) {
      // Required goal fields stay present even when empty. Only optional
      // provenance and stamp fields are omitted.
      const goal: GoalRecord = {
        id: row.id,
        thing_id: row.thing_id,
        outcome: row.outcome,
        verification: row.verification,
        position: row.position,
        created_at: formatMs(row.created_at),
        ...actorField("created_by", row.created_by),
        ...omitEmpty({ updated_at: formatMs(row.updated_at) }),
        ...actorField("updated_by", row.updated_by),
        ...(row.verdict === null ? {} : { verdict: row.verdict }),
        state: row.state,
        ...omitEmpty({
          description: row.description ?? "",
          stamped_at: row.stamped_at === null ? "" : formatMs(row.stamped_at),
        }),
        ...actorField("stamp_actor", row.stamp_actor),
      };
      const list = byThing.get(row.thing_id) ?? [];
      list.push(goal);
      byThing.set(row.thing_id, list);
    }
    return byThing;
  });

/** Attaches live goals to each thing that has any. */
export const attachGoals = (things: ReadonlyArray<ThingRecord>) =>
  Effect.gen(function* () {
    const goals = yield* loadGoals(things.map((t) => t.id));
    for (const thing of things) {
      const list = goals.get(thing.id);
      if (list !== undefined) thing.goals = list;
    }
  });

/**
 * Attaches the derived signals: frontier (from things_frontier), its reasons
 * (frontier_reasons), claimed and claim (a live claim is held: who took it,
 * when, and when it expires; with token, whether that token holds it) and
 * stale (open and untouched for 14 days). The things must still be live.
 */
export const attachFrontier = (things: ReadonlyArray<ThingRecord>, token?: string) =>
  Effect.gen(function* () {
    if (things.length === 0) return;
    const sql = yield* SqlClient;
    const at = yield* now;
    const byId = new Map(things.map((t) => [t.id as number, t]));
    const ids = idSet(byId.keys());
    const frontiers = yield* sql<{ readonly id: number; readonly frontier: Frontier }>`
      SELECT id, frontier FROM things_frontier WHERE id IN (SELECT value FROM json_each(${ids}))
    `;
    for (const row of frontiers) {
      const thing = byId.get(row.id);
      if (thing !== undefined) thing.frontier = row.frontier;
    }
    const claims = yield* sql<{
      readonly thing_id: number;
      readonly token: string;
      readonly claimed_at: number;
      readonly claimed_by: string | null;
      readonly expires_at: number;
    }>`
      SELECT thing_id, token, claimed_at, ${sql.literal(actorJson("claimed_by"))} AS claimed_by,
             expires_at
      FROM claims
      WHERE thing_id IN (SELECT value FROM json_each(${ids})) AND expires_at > ${at}
    `;
    for (const row of claims) {
      const thing = byId.get(row.thing_id);
      if (thing === undefined) continue;
      thing.claimed = true;
      thing.claim = {
        ...actorField("claimed_by", row.claimed_by),
        claimed_at: formatMs(row.claimed_at),
        expires_at: formatMs(row.expires_at),
        ...(token !== undefined && row.token === token ? { yours: true } : {}),
      };
    }
    const cutoff = at - STALE_AFTER_MS;
    for (const thing of things) {
      if (thing.status === "open" && thing.updatedAtMs < cutoff) thing.stale = true;
    }
    const reasons = yield* sql<{
      readonly thing_id: number;
      readonly type: FrontierReasonType;
      readonly source_id: number;
    }>`
      SELECT thing_id, type, source_id FROM frontier_reasons
      WHERE thing_id IN (SELECT value FROM json_each(${ids}))
    `;
    const grouped = new Map<number, Array<FrontierReason>>();
    for (const row of reasons) {
      const list = grouped.get(row.thing_id) ?? [];
      list.push({ type: row.type, thing_id: row.source_id });
      grouped.set(row.thing_id, list);
    }
    for (const [id, list] of grouped) {
      const thing = byId.get(id);
      if (thing === undefined) continue;
      thing.frontier_reasons = list.toSorted(
        (a, b) =>
          (reasonRank[a.type] ?? 99) - (reasonRank[b.type] ?? 99) || a.thing_id - b.thing_id,
      );
    }
  });

/** Which details a read attaches. */
export interface Details {
  readonly edges: boolean;
  /** A claim token: the live claims it holds are marked yours. */
  readonly token?: string;
}

/** Attaches properties, parents, goals, the derived signals and, when asked, edges. */
export const attachDetails = (things: ReadonlyArray<ThingRecord>, details: Details) =>
  Effect.gen(function* () {
    yield* attachProperties(things);
    yield* attachParents(things);
    if (details.edges) yield* attachEdges(things);
    yield* attachGoals(things);
    yield* attachFrontier(things, details.token);
  });

/** A live thing with its properties, edges, goals and derived signals: what show, and a mutation's result, read. */
export const getThing = (id: ThingId) =>
  Effect.gen(function* () {
    const thing = toRecord(yield* loadThingRow(id));
    yield* attachDetails([thing], { edges: true });
    return thing;
  });
