import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import { composeDetails } from "../model/detail.ts";
import { thingJson, type ThingRecord } from "../model/records.ts";
import { attachDetails, getThing, thingColumns, toRecord, type ThingRow } from "../model/things.ts";
import type { ThingId } from "../ThingId.ts";
import type { SearchResponse, Thing } from "./schema.ts";
import { parseThingRef, resolveAlias, resolveThingRef } from "./thingRef.ts";

// The dashboard's reads, over a project's database. The
// server's /<project>/-/api routes run these and encode the results with
// the schemas in schema.ts.

/** A SQL failure is a defect here, as in the operations: the host reports it as internal. */
export const orDie = <A, E, R>(program: Effect.Effect<A, E | SqlError, R>) =>
  program.pipe(Effect.catchIf(isSqlError, (error) => Effect.die(error))) as Effect.Effect<
    A,
    Exclude<E, SqlError>,
    R
  >;

const asThing = (thing: ThingRecord): Thing => thingJson(thing);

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
