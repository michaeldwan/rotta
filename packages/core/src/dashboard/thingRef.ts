import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { NotFoundError } from "../errors.ts";
import { findThingRow } from "../model/things.ts";
import { oldIdProperty, parseThingId, type ThingId } from "../ThingId.ts";

// How the dashboard reads a thing named in a URL or a search: an integer id,
// or an imported thing's old 16-character id or a prefix of it. The tools take
// integer ids only; an agent finds an imported thing with list's properties
// filter on thing_oid.

/**
 * What a dashboard URL or search names a thing by, before it is looked up: an
 * integer id, or a prefix, lowercased, of an imported thing's old 16-character
 * id (a whole old id is a prefix of itself).
 */
export type ThingRef =
  | { readonly _tag: "Id"; readonly id: ThingId }
  | { readonly _tag: "Alias"; readonly prefix: string };

/**
 * Reads a reference to a thing. `"42"` and `"#42"` are an integer id, even
 * when the digits also begin an old id. Any other string is a prefix of an
 * imported thing's old id, matched case-insensitively. Returns `None` for a
 * blank string, and for a digit string that isn't a positive integer (`"0"`,
 * `"#0"`).
 */
export const parseThingRef = (input: string): Option.Option<ThingRef> => {
  const text = input.trim();
  if (/^#?[0-9]+$/u.test(text)) {
    return Option.map(parseThingId(text), (id) => ({ _tag: "Id", id }));
  }
  return text === "" ? Option.none() : Option.some({ _tag: "Alias", prefix: text.toLowerCase() });
};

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

/** The most candidates an ambiguous prefix refusal lists. */
export const ambiguousMatchLimit = 10;

/**
 * A prefix of an old id that several live things' imported ids start with.
 * `matches` lists the first `ambiguousMatchLimit` of them by old id; `count`
 * is how many there are. The dashboard API answers it with a 400.
 */
export class AmbiguousPrefixError extends Schema.TaggedError<AmbiguousPrefixError>()(
  "AmbiguousPrefixError",
  {
    prefix: Schema.String,
    matches: Schema.Array(
      Schema.Struct({ id: Schema.Int, alias: Schema.String, title: Schema.String }),
    ),
    count: Schema.Int,
  },
) {
  get code() {
    return "ambiguous_prefix" as const;
  }
  override get message() {
    const refs = this.matches.map((m) => `#${m.id} ${m.alias} (${m.title})`).join(", ");
    const more =
      this.count > this.matches.length ? `, and ${this.count - this.matches.length} more` : "";
    return `ambiguous prefix "${this.prefix}": matches ${this.count} things: ${refs}${more}`;
  }
  get detail() {
    return { prefix: this.prefix, matches: this.matches, count: this.count };
  }
}

/**
 * The live thing a prefix (lowercase) of an old id names: the one thing whose
 * `thing_oid` is exactly the prefix, or else the one live thing whose
 * `thing_oid` starts with it. No match is not found. Several are ambiguous:
 * several things holding the same old id, or, with none holding it exactly,
 * several whose old ids start with it. input is what the caller wrote, for
 * the not-found refusal.
 */
export const resolveAlias = (prefix: string, input: string = prefix) =>
  Effect.gen(function* () {
    const matches = yield* lookupAlias(prefix);
    if (matches.length === 0) {
      return yield* new NotFoundError({ kind: "thing", id: input });
    }
    const exact = matches.filter((match) => match.alias.toLowerCase() === prefix);
    const named = exact.length > 0 ? exact : matches;
    if (named.length === 1) {
      return named[0]!.id;
    }
    return yield* new AmbiguousPrefixError({
      prefix,
      matches: named.slice(0, ambiguousMatchLimit),
      count: named.length,
    });
  });

/**
 * The live thing a dashboard URL names: 42, "#42", or an imported thing's old
 * id or a unique prefix of it (`resolveAlias`). Anything else, or a deleted
 * thing, is not found, naming what the caller wrote.
 */
export const resolveThingRef = (ref: string) =>
  Effect.gen(function* () {
    const notFound = new NotFoundError({ kind: "thing", id: ref });
    const parsed = parseThingRef(ref);
    if (Option.isNone(parsed)) {
      return yield* notFound;
    }
    if (parsed.value._tag === "Alias") {
      return yield* resolveAlias(parsed.value.prefix, ref);
    }
    const row = yield* findThingRow(parsed.value.id);
    if (Option.isNone(row)) {
      return yield* notFound;
    }
    return row.value.id;
  });
