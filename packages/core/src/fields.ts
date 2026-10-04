// Field projection: what `fields` selects from a result. A read takes `fields`
// as a list of the top-level names its result items have, which its input
// schema lists; omitted, the read returns its default view. Writes take no
// `fields` and return their default view.

/** What a result is narrowed to: every field, or the named ones. */
export type Selector =
  | { readonly all: true }
  | { readonly all: false; readonly names: ReadonlyArray<string> };

const named = (...names: ReadonlyArray<string>): Selector => ({ all: false, names });

const ALL: Selector = { all: true };

/** Every field of a thing as a read returns it. */
export const thingFieldNames = [
  "id",
  "title",
  "status",
  "frontier",
  "frontier_reasons",
  "claimed",
  "claim",
  "stale",
  "type",
  "subtype",
  "body",
  "goals",
  "tags",
  "properties",
  "edges",
  "parent_ids",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
] as const;

/**
 * The working view every thing-shaped result starts from: the columns you scan
 * a batch by. claimed and stale are left out of a row when false.
 */
export const workingFieldNames = [
  "id",
  "title",
  "status",
  "frontier",
  "claimed",
  "stale",
  "type",
  "subtype",
] as const;
const baseDefaults = workingFieldNames;

/** The fields one result type can return, and the view it returns when none are named. */
export interface ProjectionSets {
  readonly names: ReadonlyArray<string>;
  readonly default: Selector;
}

/** list: the working view plus the thing's summary and who last wrote it. */
export const listSets = {
  names: [...thingFieldNames, "summary"] as const,
  default: named(...baseDefaults, "summary", "updated_by"),
} satisfies ProjectionSets;

/** tree: the working view and the summary on every node. children is structural, not a field. */
export const treeSets = {
  names: [...thingFieldNames, "summary"] as const,
  default: named(...baseDefaults, "summary"),
} satisfies ProjectionSets;

/**
 * show: the full detail by default, with its comments and ancestor_ids. A
 * thing's own summary is sent only when named: the thing already arrives in
 * full. The ancestors ancestor_ids names come once per call, beside the items.
 */
export const showSets = {
  names: [...thingFieldNames, "comments", "ancestor_ids", "summary"] as const,
  default: named(...thingFieldNames, "comments", "ancestor_ids"),
} satisfies ProjectionSets;

/** ready: the working view plus the summary, the unblocks count and, for a claimed row, its claim. */
export const readySets = {
  names: [...thingFieldNames, "summary", "unblocks"] as const,
  default: named(...baseDefaults, "summary", "unblocks", "claim"),
} satisfies ProjectionSets;

/** What create, update and reopen return: the working view. */
export const mutationView = named(...baseDefaults);

/** What close, move and delete return: the working view plus the write's effects. */
export const effectsMutationView = named(...baseDefaults, "effects");

/** What the goal tools return: the working view plus the plan's goals. A goal write has no effects. */
export const goalMutationView = named(...baseDefaults, "goals");

/** What approve_goals returns: the goal tools' view plus the goals it skipped. */
export const approveGoalsView = named(...baseDefaults, "goals", "skipped");

/** What link and unlink return. */
export const edgeResultNames = [
  "source_id",
  "target_id",
  "type",
  "updated_at",
  "updated_by",
] as const;
export const edgeView = named(...edgeResultNames);

/** What add_comment and delete_comment return. */
export const commentResultNames = ["id", "thing_id", "body", "created_at", "created_by"] as const;
export const commentView = named(...commentResultNames);

/** Every field. */
export const allFields = ALL;

/**
 * The selector for a read's `fields`: omitted, the read's default view, else
 * the names given. The input schema has already checked each name.
 */
export const resolveSelector = (
  fields: ReadonlyArray<string> | undefined,
  sets: ProjectionSets,
): Selector => (fields === undefined ? sets.default : named(...fields));

/** Whether a selector includes the field `name`. */
export const selects = (selector: Selector, name: string) =>
  selector.all || selector.names.includes(name);

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
  "claim",
  "claimed_by",
  "claimed_at",
  "expires_at",
  "yours",
  "stale",
  "type",
  "subtype",
  "body",
  "goals",
  "summary",
  "tags",
  "properties",
  "edges",
  "parent_ids",
  "ancestor_ids",
  "verdict",
  "description",
  "created_at",
  "updated_at",
  "created_by",
  "updated_by",
  "unblocks",
  "children",
  "comments",
  "effects",
  "skipped",
  "record",
  "relation",
  "actor",
  "from_status",
  "to_status",
  "kind",
  "reason",
  // An actor's parts.
  "user",
  "host",
  "agent",
  "model",
  "session",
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
 * Narrows one result to the selected fields, in canonical key order. A field
 * the record doesn't have is skipped. A projection keeps any subset of the
 * record's keys, so it is typed as the record with every key optional.
 */
export const project = <T extends object>(record: T, selector: Selector): Partial<T> => {
  if (selector.all) {
    return ordered(record) as Partial<T>;
  }
  const source = record as Json;
  const out: Json = {};
  for (const name of selector.names) {
    if (name in source) out[name] = source[name];
  }
  return ordered(out) as Partial<T>;
};
