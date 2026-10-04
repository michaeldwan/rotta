import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Fragment } from "effect/sql/Statement";
import {
  refusalOf,
  Refused,
  type ErrorRefusal,
  type IdRefusal,
  type ThingsError,
} from "../errors.ts";
import {
  listSets,
  ordered,
  project,
  resolveSelector,
  selects,
  showSets,
  treeSets,
  type Selector,
} from "../fields.ts";
import { composeDetails } from "../model/detail.ts";
import { subtree, subtreeThings, type ForestNode } from "../model/forest.ts";
import { thingJson, type ThingRecord } from "../model/records.ts";
import { attachEdgeSummaries, attachSummaries } from "../model/summaries.ts";
import {
  attachDetails,
  getThing,
  resolveThingId,
  thingColumns,
  toRecord,
  type ThingRow,
} from "../model/things.ts";
import { normalizeTags } from "../model/validate.ts";
import { parseThingId } from "../ThingId.ts";
import type { ListFilter, ListInput, ShowInput, TreeInput } from "../tools/inputs.ts";
import type { ListOutput, ShowOutput, TreeNodeOutput, TreeOutput } from "../tools/outputs.ts";

/**
 * What a call over several ids returns: the result of each id that worked, in
 * the order given, and, when any failed, a refusal per failed id with the id.
 */
export interface EachId<A> {
  readonly items: Array<A>;
  readonly errors?: Array<IdRefusal>;
}

/**
 * Runs one lookup per id, in order. The ids that worked are the items, and a
 * refused id is an entry in errors. The call fails only when every id was
 * refused: with that refusal when there was one id, else with `ids_failed`
 * listing each.
 */
export const eachId = <A, R>(
  ids: ReadonlyArray<number>,
  lookup: (id: number) => Effect.Effect<A, ThingsError | SqlError, R>,
) =>
  Effect.gen(function* () {
    const items: Array<A> = [];
    const errors: Array<ErrorRefusal & { readonly id: number }> = [];
    for (const id of ids) {
      const result = yield* Effect.result(lookup(id));
      if (result._tag === "Success") {
        items.push(result.success);
      } else if (result.failure._tag === "SqlError") {
        return yield* result.failure;
      } else {
        // The refusal names the id it is about, over a not_found's own id.
        errors.push(refusalOf(result.failure, { id }) as ErrorRefusal & { readonly id: number });
      }
    }
    if (items.length === 0) {
      return yield* new Refused({
        refusal:
          errors.length === 1
            ? errors[0]!
            : {
                code: "ids_failed",
                message: `every id failed: ${errors.map((error) => `#${error.id}: ${error.message}`).join("; ")}`,
                errors,
              },
      });
    }
    return (errors.length === 0 ? { items } : { items, errors }) satisfies EachId<A>;
  });

/**
 * Shows each thing: the row with its edges, goals, comments, ancestor_ids and
 * its own summary. When the items carry ancestor_ids, the result carries each
 * ancestor they name once, under ancestors, with its summary and children.
 */
export const show = (input: ShowInput) =>
  Effect.gen(function* () {
    const selector = resolveSelector(input.fields, showSets);
    const found = yield* eachId(input.ids, (ref) => Effect.flatMap(resolveThingId(ref), getThing));
    if (selects(selector, "edges")) yield* attachEdgeSummaries(found.items);
    const { items, ancestors } = yield* composeDetails(found.items, {
      ancestors: selects(selector, "ancestor_ids"),
      summaries: selects(selector, "summary"),
    });
    return {
      items: items.map((item) => project(item, selector)),
      ...(ancestors.length === 0
        ? {}
        : { ancestors: ancestors.map((a) => ordered(a) as typeof a) }),
      ...(found.errors === undefined ? {} : { errors: found.errors }),
    } satisfies ShowOutput;
  });

const asList = <T>(value: ReadonlyArray<T> | undefined): ReadonlyArray<T> => value ?? [];

/** The properties filter as key to the stored JSON texts it accepts. */
const propertyFilter = (properties: Readonly<Record<string, ReadonlyArray<unknown>>>) =>
  Object.entries(properties).map(
    ([key, values]) => [key, values.map((value) => JSON.stringify(value))] as const,
  );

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
    for (const [key, values] of propertyFilter(filter.properties ?? {})) {
      conditions.push(sql`EXISTS (
        SELECT 1 FROM properties p WHERE p.thing_id = things_live.id AND p.deleted_at IS NULL
          AND p.key = ${key} AND p.value IN ${sql.in(values)})`);
    }
    const terms = (filter.search ?? "").split(/\s+/u).filter((term) => term !== "");
    if (terms.length > 0) {
      // Every term, case-insensitively, in the title, body, a live goal or a
      // live comment. A term naming a thing id (42, #42) also matches that thing.
      conditions.push(
        sql.and(
          terms.map((term) => {
            const byId = Option.getOrNull(parseThingId(term));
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
    const selector = resolveSelector(input.fields, listSets);
    const things = yield* listThings(input.filter ?? {});
    if (selects(selector, "summary")) yield* attachSummaries(things);
    if (selects(selector, "edges")) yield* attachEdgeSummaries(things);
    return {
      items: things.map((thing) => project(thingJson(thing), selector)),
    } satisfies ListOutput;
  });

const renderTree = (node: ForestNode, selector: Selector): TreeNodeOutput => ({
  ...project(thingJson(node.thing), selector),
  children: node.children.map((child) => renderTree(child, selector)),
});

/** Each thing's child_of subtree, depth levels deep (omitted for all). */
export const tree = (input: TreeInput) =>
  Effect.gen(function* () {
    const selector = resolveSelector(input.fields, treeSets);
    const found = yield* eachId(input.ids, (ref) =>
      Effect.gen(function* () {
        const root = yield* getThing(yield* resolveThingId(ref));
        return yield* subtree(root, input.depth ?? 0);
      }),
    );
    const things: Array<ThingRecord> = found.items.flatMap((node) => subtreeThings(node));
    if (selects(selector, "summary")) yield* attachSummaries(things);
    if (selects(selector, "edges")) yield* attachEdgeSummaries(things);
    return {
      items: found.items.map((node) => renderTree(node, selector)),
      ...(found.errors === undefined ? {} : { errors: found.errors }),
    } satisfies TreeOutput;
  });
