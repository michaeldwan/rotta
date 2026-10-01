import { Effect } from "effect";
import { ValidationError } from "../errors.ts";
import type { Status } from "../tools/inputs.ts";

// The input rules a tool's schema can't state, checked before a write.

/** Control characters (C0, DEL, C1): refused in single-line labels. */
const controlCharacter = /\p{Cc}/u;
/** Control and invisible format characters (bidi overrides): refused in tags. */
const tagDisallowed = /[\p{Cc}\p{Cf}]/u;

/** The thing columns. A properties key naming one would shadow the column, so it is refused. */
export const reservedPropertyKeys: ReadonlySet<string> = new Set([
  "id",
  "title",
  "body",
  "status",
  "type",
  "subtype",
  "tags",
  "created_at",
  "created_by",
  "updated_at",
  "updated_by",
]);

export const isTerminal = (status: Status) => status === "done" || status === "canceled";

/** A subtype is a free-form label: any non-blank single line. Empty means none. */
export const validateSubtype = (subtype: string) => {
  if (subtype === "") return Effect.void;
  if (subtype.trim() === "") {
    return Effect.fail(new ValidationError({ field: "subtype", reason: "must not be blank" }));
  }
  const match = controlCharacter.exec(subtype);
  if (match !== null) {
    const code = match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return Effect.fail(
      new ValidationError({ field: "subtype", reason: `contains control character U+${code}` }),
    );
  }
  return Effect.void;
};

/**
 * Canonical tags: whitespace runs become one hyphen, lowercased, deduplicated
 * and sorted. A comma, a control character or an invisible format character is
 * refused, and so is a tag that is empty once trimmed.
 */
export const normalizeTags = (tags: ReadonlyArray<string>) => {
  const out = new Set<string>();
  for (const raw of tags) {
    if (raw.includes(",") || tagDisallowed.test(raw)) {
      return Effect.fail(
        new ValidationError({
          field: "tags",
          reason:
            "tags cannot contain commas, control characters, or invisible formatting characters",
        }),
      );
    }
    const tag = raw
      .trim()
      .split(/\s+/u)
      .filter((part) => part !== "")
      .join("-")
      .toLowerCase();
    if (tag === "") {
      return Effect.fail(new ValidationError({ field: "tags", reason: "tags cannot be empty" }));
    }
    out.add(tag);
  }
  return Effect.succeed([...out].toSorted());
};

/**
 * Refuses a properties key that names a column. On update, `allowNull` lets a
 * reserved key be deleted with null, for a row that carries one from before.
 */
export const validateProperties = (
  properties: Readonly<Record<string, unknown>>,
  allowNull: boolean,
) => {
  for (const [key, value] of Object.entries(properties)) {
    if (key === "") {
      return Effect.fail(new ValidationError({ field: "properties", reason: "key is required" }));
    }
    if (reservedPropertyKeys.has(key) && !(allowNull && value === null)) {
      return Effect.fail(
        new ValidationError({
          field: `properties.${key}`,
          reason: `${key} is a column, not a property: set it as a top-level field`,
        }),
      );
    }
  }
  return Effect.void;
};

/** A write that lands a thing done or canceled must say why. */
export const validateClosingMessage = (status: Status | undefined, message: string | undefined) =>
  status !== undefined && isTerminal(status) && (message ?? "").trim() === ""
    ? Effect.fail(
        new ValidationError({
          field: "message",
          reason: `required when status is ${status}: say why the thing closed`,
        }),
      )
    : Effect.void;
