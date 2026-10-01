import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Fragment } from "effect/sql/Statement";
import { errorEnvelope, PartialFailure, ValidationError, type ThingsError } from "../errors.ts";
import {
  listSets,
  project,
  resolveSelector,
  showSets,
  treeSets,
  type Selector,
} from "../fields.ts";
import { composeDetail } from "../model/detail.ts";
import { subtree, type ForestNode } from "../model/forest.ts";
import { thingJson } from "../model/records.ts";
import {
  attachDetails,
  getThing,
  resolveThingId,
  thingColumns,
  toRecord,
  type ThingRow,
} from "../model/things.ts";
import { normalizeTags } from "../model/validate.ts";
import { parseThingRef } from "../ThingId.ts";
import type {
  ListFilter,
  ListInput,
  ShowInput,
  ThingRefInput,
  TreeInput,
} from "../tools/inputs.ts";
import type { ListOutput, ShowOutput, TreeNodeOutput, TreeOutput } from "../tools/outputs.ts";

/**
 * Runs one lookup per id, in order. When every id succeeds the results are the
 * items; when any is refused the call fails with a PartialFailure holding each
 * id's result or refusal in the order given.
 */
export const eachId = <A, R>(
  ids: ReadonlyArray<ThingRefInput>,
  lookup: (id: ThingRefInput) => Effect.Effect<A, ThingsError | SqlError, R>,
) =>
  Effect.gen(function* () {
    const lines: Array<unknown> = [];
    const items: Array<A> = [];
    let failed = false;
    for (const id of ids) {
      const result = yield* Effect.result(lookup(id));
      if (result._tag === "Success") {
        items.push(result.success);
        lines.push(result.success);
      } else if (result.failure._tag === "SqlError") {
        return yield* result.failure;
      } else {
        failed = true;
        lines.push(errorEnvelope(result.failure, id));
      }
    }
    if (failed) {
      return yield* new PartialFailure({ lines });
    }
    return items;
  });

/** Shows each thing: the row with its edges, goals, comments, inherited context and siblings. */
export const show = (input: ShowInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, showSets);
    const items = yield* eachId(input.ids, (ref) =>
      Effect.gen(function* () {
        const thing = yield* getThing(yield* resolveThingId(ref));
        return project(yield* composeDetail(thing), selector);
      }),
    );
    return { items } satisfies ShowOutput;
  });

const asList = <T extends string>(value: T | ReadonlyArray<T> | undefined): ReadonlyArray<T> =>
  value === undefined ? [] : typeof value === "string" ? [value] : value;

/** The properties filter as key to the stored JSON texts it accepts. */
const propertyFilter = (properties: Readonly<Record<string, unknown>>) => {
  const out: Array<readonly [string, ReadonlyArray<string>]> = [];
  for (const [key, value] of Object.entries(properties)) {
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0) {
      return Effect.fail(
        new ValidationError({
          field: `properties.${key}`,
          reason: "filter array must not be empty",
        }),
      );
    }
    out.push([key, values.map((v) => JSON.stringify(v))]);
  }
  return Effect.succeed(out);
};

/**
 * The things matching a filter, oldest first. Status defaults to open; frontier
 * narrows within the status matched and never widens it.
 */
export const listThings = (filter: ListFilter) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const statuses = asList(filter.status);
    const conditions: Array<Fragment> = [
      sql`status IN ${sql.in(statuses.length === 0 ? ["open"] : statuses)}`,
    ];
    const types = asList(filter.type);
    if (types.length > 0) conditions.push(sql`type IN ${sql.in(types)}`);
    const subtypes = asList(filter.subtype);
    if (subtypes.length > 0) conditions.push(sql`subtype IN ${sql.in(subtypes)}`);
    if (filter.unparented === true) {
      conditions.push(sql`NOT EXISTS (
        SELECT 1 FROM edges_live e WHERE e.source_id = things_live.id AND e.type = 'child_of')`);
    }
    if (filter.tags !== undefined) {
      for (const tag of yield* normalizeTags(filter.tags)) {
        conditions.push(
          sql`EXISTS (SELECT 1 FROM json_each(things_live.tags) WHERE value = ${tag})`,
        );
      }
    }
    for (const [key, values] of yield* propertyFilter(filter.properties ?? {})) {
      conditions.push(sql`EXISTS (
        SELECT 1 FROM properties p WHERE p.thing_id = things_live.id AND p.deleted_at IS NULL
          AND p.key = ${key} AND p.value IN ${sql.in(values)})`);
    }
    const terms = (filter.search ?? "").split(/\s+/u).filter((term) => term !== "");
    if (terms.length > 0) {
      // Any term, case-insensitively, in the title, body, a live goal or a live
      // comment. A term naming a thing id (42, #42) also matches that thing.
      conditions.push(
        sql.or(
          terms.map((term) => {
            const ref = parseThingRef(term);
            const byId = ref._tag === "Some" && ref.value._tag === "Id" ? ref.value.id : null;
            return sql`(
              instr(lower(things_live.title), lower(${term})) > 0
              OR instr(lower(things_live.body), lower(${term})) > 0
              OR EXISTS (SELECT 1 FROM goals_current g WHERE g.thing_id = things_live.id
                AND (instr(lower(g.outcome), lower(${term})) > 0 OR instr(lower(g.verification), lower(${term})) > 0))
              OR EXISTS (SELECT 1 FROM comments c WHERE c.thing_id = things_live.id AND c.deleted_at IS NULL
                AND (instr(lower(c.title), lower(${term})) > 0 OR instr(lower(c.body), lower(${term})) > 0))
              OR things_live.id = ${byId}
            )`;
          }),
        ),
      );
    }
    const rows = yield* sql<ThingRow>`
      SELECT ${sql.literal(thingColumns())} FROM things_live
      WHERE ${sql.and(conditions)}
      ORDER BY created_at, id
    `;
    let things = rows.map(toRecord);
    yield* attachDetails(things, { edges: false });
    const frontiers = asList(filter.frontier);
    if (frontiers.length > 0) {
      things = things.filter(
        (t) => t.frontier !== undefined && frontiers.includes(t.frontier as never),
      );
    }
    if (filter.stale === true) {
      things = things.filter((t) => t.stale === true);
    }
    return things;
  });

/** Lists things matching the filter, projected. */
export const list = (input: ListInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, listSets);
    const things = yield* listThings(input.filter ?? {});
    return {
      items: things.map((thing) => project(thingJson(thing), selector)),
    } satisfies ListOutput;
  });

const renderTree = (node: ForestNode, selector: Selector): TreeNodeOutput => ({
  ...project(thingJson(node.thing), selector),
  children: node.children.map((child) => renderTree(child, selector)),
});

/** Each thing's child_of subtree, depth levels deep (0 or omitted for all). */
export const tree = (input: TreeInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, treeSets);
    const items = yield* eachId(input.ids, (ref) =>
      Effect.gen(function* () {
        const root = yield* getThing(yield* resolveThingId(ref));
        return renderTree(yield* subtree(root, input.depth ?? 0), selector);
      }),
    );
    return { items } satisfies TreeOutput;
  });
