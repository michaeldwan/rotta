import { Effect } from "effect";
import { ValidationError } from "./errors.ts";

// Field projection: what `fields` selects from a result. A selector is `all`,
// `slim`, or a comma-separated list of dotted paths ("id,properties.area").
// Projection keeps the shape: "properties.area" returns {properties: {area}}.
// A path that is missing on a row is skipped; a top-level name a result type
// doesn't have is refused. Ported from Go's internal/fieldselect and
// cmd/things/fields.go.

/** A parsed `fields` value. */
export type Selector =
  | { readonly all: true }
  | { readonly all: false; readonly paths: ReadonlyArray<ReadonlyArray<string>> };

const paths = (...names: ReadonlyArray<string>): Selector => ({
  all: false,
  paths: names.map((name) => name.split(".")),
});

const ALL: Selector = { all: true };

/** The fields a request may name: exact top-level names, and prefixes for free-form maps. */
interface AllowSet {
  readonly top: ReadonlySet<string>;
  readonly prefixes: ReadonlyArray<string>;
}

const allow = (top: ReadonlyArray<string>, prefixes: ReadonlyArray<string> = []): AllowSet => ({
  top: new Set(top),
  prefixes,
});

/** Every field of a thing as a read returns it. */
const thingFieldNames = [
  "id",
  "title",
  "status",
  "frontier",
  "frontier_reasons",
  "claimed",
  "stale",
  "type",
  "subtype",
  "body",
  "goals",
  "tags",
  "properties",
  "edges",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
];
const thingPrefixes = ["properties.", "edges."];

/**
 * The working view every thing-shaped result starts from: the columns you scan
 * a batch by. claimed and stale are left out of a row when false.
 */
const baseDefaults = ["id", "title", "status", "frontier", "claimed", "stale", "type", "subtype"];
const thingSlim = paths("id", "title", "status");

/** The field vocabulary for one result type. */
export interface ProjectionSets {
  readonly allowed: AllowSet;
  readonly default: Selector;
  readonly slim: Selector;
}

/** list: the working view plus who last wrote the thing. */
export const listSets: ProjectionSets = {
  allowed: allow(thingFieldNames, thingPrefixes),
  default: paths(...baseDefaults, "updated_by"),
  slim: thingSlim,
};

/** tree: the working view on every node. children is structural, not a field. */
export const treeSets: ProjectionSets = {
  allowed: allow(thingFieldNames, thingPrefixes),
  default: paths(...baseDefaults),
  slim: thingSlim,
};

/** show: the full detail by default, with its comments, inherited context and siblings. */
export const showSets: ProjectionSets = {
  allowed: allow([...thingFieldNames, "comments", "inherited_context", "siblings"], thingPrefixes),
  default: ALL,
  slim: thingSlim,
};

/** ready: the working view plus the unblocks count and, for a claimed row, claimed_at. */
export const readySets: ProjectionSets = {
  allowed: allow([...thingFieldNames, "unblocks", "claimed_at"], thingPrefixes),
  default: paths(...baseDefaults, "unblocks", "claimed_at"),
  slim: thingSlim,
};

/** new, update and delete: the working view plus the write's effects. */
export const mutationSets: ProjectionSets = {
  allowed: allow([...thingFieldNames, "effects"], thingPrefixes),
  default: paths(...baseDefaults, "effects"),
  slim: thingSlim,
};

const edgeFieldNames = [
  "source_id",
  "target_id",
  "type",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
];

/** link and unlink. */
export const edgeSets: ProjectionSets = {
  allowed: allow(edgeFieldNames),
  default: paths("source_id", "target_id", "type", "updated_at", "updated_by"),
  slim: paths("source_id", "target_id", "type"),
};

/** comment. */
export const commentSets: ProjectionSets = {
  allowed: allow([
    "id",
    "thing_id",
    "title",
    "body",
    "created_at",
    "created_by",
    "updated_at",
    "updated_by",
    "from_status",
    "to_status",
  ]),
  default: paths("id", "thing_id", "body", "created_at", "created_by"),
  slim: paths("id", "thing_id", "body"),
};

const fieldsError = (reason: string) => new ValidationError({ field: "fields", reason });

const parse = (raw: string): Effect.Effect<Selector, ValidationError> => {
  const text = raw.trim();
  if (text === "all") {
    return Effect.succeed(ALL);
  }
  const out: Array<ReadonlyArray<string>> = [];
  for (const part of text.split(",")) {
    const name = part.trim();
    if (name === "") {
      return Effect.fail(fieldsError("empty field name"));
    }
    const segments = name.split(".");
    if (segments.includes("")) {
      return Effect.fail(fieldsError(`empty path segment in ${name}`));
    }
    out.push(segments);
  }
  return Effect.succeed({ all: false, paths: out });
};

const permits = (allowed: AllowSet, path: ReadonlyArray<string>) => {
  if (path.length === 1 && allowed.top.has(path[0]!)) {
    return true;
  }
  const joined = path.join(".");
  return allowed.prefixes.some((prefix) => joined.startsWith(prefix));
};

const validate = (selector: Selector, allowed: AllowSet): Effect.Effect<void, ValidationError> => {
  if (selector.all) {
    return Effect.void;
  }
  for (const path of selector.paths) {
    if (!permits(allowed, path)) {
      const joined = path.join(".");
      const hint =
        path.length === 1 && allowed.prefixes.includes("properties.")
          ? ` (did you mean properties.${joined}?)`
          : "";
      return Effect.fail(fieldsError(`unknown field: ${joined}${hint}`));
    }
  }
  return Effect.void;
};

/**
 * Turns a `fields` value into the selector for one result type: omitted or
 * blank is the type's default, `slim` its smallest confirmation shape, `all` no
 * projection, anything else a validated path list. A named set is recognized
 * only as the whole value.
 */
export const resolveSelector = (
  fields: string | undefined,
  sets: ProjectionSets,
): Effect.Effect<Selector, ValidationError> => {
  const text = (fields ?? "").trim();
  if (text === "") {
    return Effect.succeed(sets.default);
  }
  if (text === "slim") {
    return Effect.succeed(sets.slim);
  }
  return Effect.tap(parse(text), (selector) => validate(selector, sets.allowed));
};

/** An apply `fields` value resolved per result type: things and edges project differently. */
export interface ApplySelectors {
  readonly thing: Selector;
  readonly edge: Selector;
}

/**
 * Resolves apply's `fields` once, before any op runs. Omitted, each op gets its
 * result type's default; `slim` expands per type; an explicit list is checked
 * against the union of thing and edge fields and applied to both, so a field
 * only the other type has is skipped rather than refused.
 */
export const resolveApplySelectors = (
  fields: string | undefined,
): Effect.Effect<ApplySelectors, ValidationError> => {
  const text = (fields ?? "").trim();
  if (text === "") {
    return Effect.succeed({ thing: mutationSets.default, edge: edgeSets.default });
  }
  if (text === "slim") {
    return Effect.succeed({ thing: mutationSets.slim, edge: edgeSets.slim });
  }
  const union = allow(
    [...mutationSets.allowed.top, ...edgeSets.allowed.top],
    mutationSets.allowed.prefixes,
  );
  return Effect.map(
    Effect.tap(parse(text), (selector) => validate(selector, union)),
    (selector) => ({ thing: selector, edge: selector }),
  );
};

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const copyPath = (src: Json, dst: Json, path: ReadonlyArray<string>) => {
  const [key, ...rest] = path;
  if (key === undefined || !(key in src)) {
    return;
  }
  if (rest.length === 0) {
    dst[key] = src[key];
    return;
  }
  const sub = src[key];
  if (!isObject(sub)) {
    return;
  }
  const existing = dst[key];
  const target: Json = isObject(existing) ? existing : {};
  copyPath(sub, target, rest);
  if (Object.keys(target).length > 0) {
    dst[key] = target;
  }
};

/**
 * The key order every result is written in: the leading keys an agent scans
 * first, then anything else alphabetically. Applied to nested objects too.
 */
const keyOrder = [
  "id",
  "thing_id",
  "source_id",
  "target_id",
  "goal_id",
  "title",
  "status",
  "frontier",
  "frontier_reasons",
  "claimed",
  "stale",
  "type",
  "subtype",
  "body",
  "goals",
  "tags",
  "properties",
  "edges",
  "verdict",
  "description",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
  "unblocks",
  "children",
  "comments",
  "inherited_context",
  "siblings",
  "effects",
  "record",
  "relation",
  "actor",
  "from_status",
  "to_status",
  "kind",
  "reason",
];
const rank = new Map(keyOrder.map((key, index) => [key, index]));

const compareKeys = (a: string, b: string) => {
  const ra = rank.get(a);
  const rb = rank.get(b);
  if (ra !== undefined && rb !== undefined) return ra - rb;
  if (ra !== undefined) return -1;
  if (rb !== undefined) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** Rewrites every object in value with its keys in the canonical order. */
export const ordered = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(ordered);
  }
  if (isObject(value)) {
    const out: Json = {};
    for (const key of Object.keys(value).toSorted(compareKeys)) {
      out[key] = ordered(value[key]);
    }
    return out;
  }
  return value;
};

/**
 * Narrows one result to the selected fields, in canonical key order. A
 * projection keeps any subset of the record's keys, and of a free-form map's
 * keys below them, so it is typed as the record with every key optional.
 */
export const project = <T extends object>(record: T, selector: Selector): Partial<T> => {
  if (selector.all) {
    return ordered(record) as Partial<T>;
  }
  const out: Json = {};
  for (const path of selector.paths) {
    copyPath(record as Json, out, path);
  }
  return ordered(out) as Partial<T>;
};
