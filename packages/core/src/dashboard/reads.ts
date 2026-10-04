import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import type { Caller } from "../Caller.ts";
import type { ThingsError } from "../errors.ts";
import type { IdCounter } from "../IdCounter.ts";
import { composeDetails } from "../model/detail.ts";
import { sortNodes, type ForestNode } from "../model/forest.ts";
import { thingJson, thingResultJson, type ThingRecord } from "../model/records.ts";
import {
  attachDetails,
  getThing,
  loadThingRow,
  thingColumns,
  toRecord,
  type ThingRow,
} from "../model/things.ts";
import { allFields, project } from "../fields.ts";
import { writeTransaction } from "../model/transaction.ts";
import { setStatus } from "../operations/mutations.ts";
import type { ThingId } from "../ThingId.ts";
import { Frontier, Status } from "../tools/inputs.ts";
import type {
  Forest,
  Meta,
  SearchResponse,
  StatusWriteRequest,
  StatusWriteResponse,
  Thing,
  TreeNode,
} from "./schema.ts";
import {
  parseThingRef,
  resolveAlias,
  resolveThingRef,
  type AmbiguousPrefixError,
} from "./thingRef.ts";

// The dashboard's reads and its one write, over a project's database. The
// server's /<project>/-/api routes run these and encode the results with
// the schemas in schema.ts.

/** A SQL failure is a defect here, as in the operations: the host reports it as internal. */
const orDie = <A, E, R>(program: Effect.Effect<A, E | SqlError, R>) =>
  program.pipe(Effect.catchIf(isSqlError, (error) => Effect.die(error))) as Effect.Effect<
    A,
    Exclude<E, SqlError>,
    R
  >;

const asThing = (thing: ThingRecord): Thing => thingJson(thing);

const toTreeNode = (node: ForestNode): TreeNode =>
  node.children.length === 0
    ? { thing: asThing(node.thing) }
    : { thing: asThing(node.thing), children: node.children.map(toTreeNode) };

/**
 * Every root (a live thing with no live child_of parent, or the oldest member
 * of a child_of cycle with no parent outside it) and its child_of subtree, in
 * the order `tree` shows siblings. A thing with several parents appears under
 * each. Reads the whole project in a fixed number of queries.
 */
export const forest: Effect.Effect<Forest, never, SqlClient> = orDie(
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<ThingRow>`
      SELECT ${sql.literal(thingColumns())} FROM things_live ORDER BY created_at, id
    `;
    const things = rows.map(toRecord);
    yield* attachDetails(things, { edges: true });
    const byId = new Map(things.map((thing) => [thing.id as number, thing]));
    const edges = yield* sql<{ readonly source_id: number; readonly target_id: number }>`
      SELECT e.source_id, e.target_id FROM edges_live e
      JOIN things_live s ON s.id = e.source_id
      JOIN things_live t ON t.id = e.target_id
      WHERE e.type = 'child_of'
      ORDER BY s.created_at, s.id
    `;
    const children = new Map<number, Array<ThingRecord>>();
    const parents = new Map<number, Array<number>>();
    for (const edge of edges) {
      const child = byId.get(edge.source_id);
      if (child === undefined || !byId.has(edge.target_id)) continue;
      const siblings = children.get(edge.target_id) ?? [];
      siblings.push(child);
      children.set(edge.target_id, siblings);
      const above = parents.get(edge.source_id) ?? [];
      above.push(edge.target_id);
      parents.set(edge.source_id, above);
    }
    const latest = new Map(
      (yield* sql<{ readonly thing_id: number; readonly latest: number }>`
        SELECT thing_id, MAX(created_at) AS latest FROM comments
        WHERE deleted_at IS NULL GROUP BY thing_id
      `).map((row) => [row.thing_id, row.latest]),
    );
    // link refuses a child_of cycle, but imported data can carry one, so a
    // child already on the path from the root is shown without its children,
    // as `tree` shows it.
    const build = (thing: ThingRecord, path: ReadonlySet<number>): ForestNode => {
      const below = new Set(path).add(thing.id);
      const node: ForestNode = {
        thing,
        children: path.has(thing.id)
          ? []
          : (children.get(thing.id) ?? []).map((child) => build(child, below)),
        recency: 0,
      };
      node.recency = Math.max(
        thing.updatedAtMs,
        latest.get(thing.id) ?? 0,
        ...node.children.map((child) => child.recency),
      );
      sortNodes(node.children);
      return node;
    };
    const below = (id: number) => (children.get(id) ?? []).map((child) => child.id);
    const above = (id: number) => parents.get(id) ?? [];
    /** The ids reachable from `start` along `next`; `start` itself only when a cycle returns to it. */
    const reach = (start: number, next: (id: number) => ReadonlyArray<number>) => {
      const seen = new Set<number>();
      const queue = [...next(start)];
      for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        if (seen.has(id)) continue;
        seen.add(id);
        queue.push(...next(id));
      }
      return seen;
    };
    const rootThings = things.filter((thing) => !parents.has(thing.id));
    const reached = new Set<number>();
    for (const root of rootThings) for (const id of reach(root.id, below)) reached.add(id);
    // A child_of cycle with no parent outside it, such as a thing whose only
    // parent is itself, has no root above it, so it would be missing with
    // everything under it. Its oldest member roots it: an unreached thing
    // whose every ancestor is also its descendant is in such a cycle, and
    // `things` is oldest first.
    for (const thing of things) {
      if (!parents.has(thing.id) || reached.has(thing.id)) continue;
      const descendants = reach(thing.id, below);
      if (![...reach(thing.id, above)].every((id) => descendants.has(id))) continue;
      rootThings.push(thing);
      for (const id of descendants) reached.add(id);
    }
    const roots = rootThings.map((thing) => build(thing, new Set()));
    sortNodes(roots);
    return roots.map(toTreeNode);
  }),
);

/**
 * A thing with its edges, goals, comments, ancestor_ids and own summary, and
 * the ancestors those name: the same read as show's, with the ancestors on the
 * thing.
 */
export const thingDetail = (ref: string) =>
  orDie(
    Effect.gen(function* () {
      const thing = yield* getThing(yield* resolveThingRef(ref));
      const { items, ancestors } = yield* composeDetails([thing], {
        ancestors: true,
        summaries: true,
      });
      const detail: Thing = { ...items[0]!, ...(ancestors.length === 0 ? {} : { ancestors }) };
      return detail;
    }),
  );

/** The most results a search returns. */
export const searchLimit = 50;

const isTerminal = (status: string) => status === "done" || status === "canceled";

/**
 * Finds things by id or title, whatever their status. A blank query returns
 * the most recently updated things. Otherwise a thing matches when the query
 * names it (42, #42, or an imported id or a unique prefix of one) or its title
 * contains the query or every word of it; the thing named comes first, then an
 * exact title, the query as a phrase, the words, then live before closed,
 * newest first.
 */
export const search = (query: string): Effect.Effect<SearchResponse, never, SqlClient> =>
  orDie(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const q = query.trim().toLowerCase();
      if (q === "") {
        const rows = yield* sql<ThingRow>`
          SELECT ${sql.literal(thingColumns())} FROM things_live
          ORDER BY updated_at DESC, id LIMIT ${searchLimit + 1}
        `;
        const things = rows.map(toRecord);
        yield* attachDetails(things, { edges: false });
        return {
          items: things.slice(0, searchLimit).map(asThing),
          has_more: things.length > searchLimit,
        };
      }
      let named: ThingId | undefined;
      const ref = parseThingRef(q);
      if (Option.isSome(ref)) {
        named =
          ref.value._tag === "Id"
            ? ref.value.id
            : yield* resolveAlias(ref.value.prefix).pipe(
                Effect.catchTags({
                  NotFoundError: () => Effect.succeed(undefined),
                  AmbiguousPrefixError: () => Effect.succeed(undefined),
                }),
              );
      }
      const terms = q.split(/\s+/u).filter((term) => term !== "");
      const rows = yield* sql<ThingRow>`
        SELECT ${sql.literal(thingColumns())} FROM things_live
        WHERE id = ${named ?? null} OR ${sql.or(
          terms.map((term) => sql`instr(lower(title), ${term}) > 0`),
        )}
      `;
      const rank = (thing: ThingRecord): number | undefined => {
        const title = thing.title.toLowerCase();
        if (thing.id === named) return 0;
        if (title === q) return 1;
        if (title.includes(q)) return 2;
        if (terms.every((term) => title.includes(term))) return 3;
        return undefined;
      };
      const ranked = rows
        .map(toRecord)
        .flatMap((thing) => {
          const r = rank(thing);
          return r === undefined ? [] : [{ thing, rank: r }];
        })
        .toSorted(
          (a, b) =>
            a.rank - b.rank ||
            Number(isTerminal(a.thing.status)) - Number(isTerminal(b.thing.status)) ||
            b.thing.updatedAtMs - a.thing.updatedAtMs ||
            a.thing.id - b.thing.id,
        );
      const things = ranked.slice(0, searchLimit).map((entry) => entry.thing);
      yield* attachDetails(things, { edges: false });
      return { items: things.map(asThing), has_more: ranked.length > searchLimit };
    }),
  );

/**
 * A number that changes whenever another connection commits to the database:
 * SQLite's `PRAGMA data_version`. Read it on a connection that never writes,
 * so every write, the dashboard's own included, moves it.
 */
export const dataVersion: Effect.Effect<number, never, SqlClient> = orDie(
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql.unsafe<{ readonly data_version: number }>("PRAGMA data_version");
    return rows[0]?.data_version ?? 0;
  }),
);

/** The vocabularies the dashboard's controls read, for `Meta`. */
export const vocabulary: Pick<Meta, "statuses" | "frontiers" | "terminal"> = {
  statuses: Status.literals,
  frontiers: Frontier.literals,
  terminal: Status.literals.filter(isTerminal),
};

/** A status write that lost the race: the thing no longer has the status the client saw. */
export class StatusConflictError extends Schema.TaggedError<StatusConflictError>()(
  "StatusConflictError",
  { expected: Status, current: Status },
) {
  get code() {
    return "conflict" as const;
  }
  override get message() {
    return `status conflict: expected ${this.expected}, but it is ${this.current}`;
  }
  get detail(): Record<string, unknown> {
    return { expected: this.expected, current: this.current };
  }
}

/**
 * Changes a thing's status if it still has the status the client saw
 * (`from`), as `close` or `reopen` would change it: a done or canceled needs a message,
 * a close is refused while its gates hold, and a cancel cascades. The check
 * and the write are one transaction.
 */
export const writeStatus = (
  ref: string,
  request: StatusWriteRequest,
): Effect.Effect<
  StatusWriteResponse,
  ThingsError | AmbiguousPrefixError | StatusConflictError,
  SqlClient | IdCounter | Caller
> =>
  Effect.gen(function* () {
    // One write transaction holds the check and the write, so its
    // CommitListener runs after the commit, not inside an enclosing one.
    return yield* orDie(
      writeTransaction(
        Effect.gen(function* () {
          const id = yield* resolveThingRef(ref);
          const before = yield* loadThingRow(id);
          if (before.status !== request.from) {
            return yield* new StatusConflictError({
              expected: request.from,
              current: before.status,
            });
          }
          const result = yield* setStatus(id, request.status, request.message);
          return project(thingResultJson(result), allFields);
        }),
      ),
    );
  }) as Effect.Effect<
    StatusWriteResponse,
    ThingsError | AmbiguousPrefixError | StatusConflictError,
    SqlClient | IdCounter | Caller
  >;
