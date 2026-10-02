import { Option, Schema } from "effect";

/**
 * A thing's id: a positive integer from the project's counter (`IdCounter`),
 * never reused. Written `#42` in prose and returned in JSON as a number.
 */
export const ThingId = Schema.Int.pipe(
  Schema.check(Schema.isGreaterThan(0)),
  Schema.brand("ThingId"),
);
export type ThingId = typeof ThingId.Type;

const decodeId = Schema.decodeUnknownOption(ThingId);

/**
 * Reads an integer id: `42`, `"42"` or `"#42"`. Returns `None` for anything
 * else, including a number or digit string that isn't a positive integer
 * (`0`, `"#0"`, `1.5`).
 */
export const parseThingId = (input: string | number): Option.Option<ThingId> => {
  if (typeof input === "number") {
    return decodeId(input);
  }
  const text = input.trim();
  const digits = text.startsWith("#") ? text.slice(1) : text;
  return /^[0-9]+$/u.test(digits) ? decodeId(Number(digits)) : Option.none();
};

/**
 * The property an imported thing's old 16-character id is kept in, as a
 * JSON string like every property value.
 */
export const oldIdProperty = "thing_oid";
