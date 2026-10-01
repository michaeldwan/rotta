import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

/**
 * A thing's id: a positive integer from the project's counter (`IdCounter`),
 * never reused. Written `#42` in prose and returned in JSON as a number.
 */
export const ThingId = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThan(0)),
  Schema.brand("ThingId"),
);
export type ThingId = typeof ThingId.Type;

/**
 * What a caller wrote to name a thing, before it is looked up: an integer id,
 * or a prefix, lowercased, of an imported thing's old 16-character id (a whole
 * old id is a prefix of itself).
 */
export type ThingRef =
  | { readonly _tag: "Id"; readonly id: ThingId }
  | { readonly _tag: "Alias"; readonly prefix: string };

const decodeId = Schema.decodeUnknownOption(ThingId);

/**
 * Reads a reference to a thing. `42`, `"42"` and `"#42"` are an integer id,
 * even when the digits also begin an old id. Any other string is a prefix of
 * an imported thing's old id, matched case-insensitively. Returns `None` for a
 * blank string, and for a number or digit string that isn't a positive
 * integer (`0`, `"#0"`, `1.5`).
 */
export const parseThingRef = (input: string | number): Option.Option<ThingRef> => {
  if (typeof input === "number") {
    return Option.map(decodeId(input), (id) => ({ _tag: "Id", id }));
  }
  const text = input.trim();
  const digits = text.startsWith("#") ? text.slice(1) : text;
  if (/^[0-9]+$/u.test(digits)) {
    return Option.map(decodeId(Number(digits)), (id) => ({ _tag: "Id", id }));
  }
  return text === "" ? Option.none() : Option.some({ _tag: "Alias", prefix: text.toLowerCase() });
};

/**
 * The property an imported thing's old 16-character Go id is kept in, as a
 * JSON string like every property value.
 */
export const oldIdProperty = "thing_oid";

/** A live thing whose `thing_oid` starts with the prefix looked up. */
export interface AliasMatch {
  readonly id: ThingId;
  readonly alias: string;
  readonly title: string;
}

/**
 * The live things with a live `thing_oid` property whose value starts with
 * `prefix` (lowercase), matched case-insensitively: exact matches first, then
 * the rest by old id. A deleted thing or a deleted property never matches, and
 * neither does a value that isn't a string.
 */
export const lookupAlias = (prefix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const pattern = `${prefix.replace(/[\\%_]/gu, (c) => `\\${c}`)}%`;
    return yield* sql<AliasMatch>`
      SELECT id, alias, title FROM (
        SELECT p.thing_id AS id, json_extract(p.value, '$') AS alias, t.title AS title
        FROM properties p JOIN things_live t ON t.id = p.thing_id
        WHERE p.key = ${oldIdProperty} AND p.deleted_at IS NULL AND json_type(p.value) = 'text'
      )
      WHERE alias LIKE ${pattern} ESCAPE '\\'
      ORDER BY lower(alias) = ${prefix} DESC, alias, id
    `;
  });
