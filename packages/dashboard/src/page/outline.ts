import {
  isClosed,
  thingState,
  type ListThing,
  type ThingIndex,
  type ThingState,
} from "#domain/Thing";

// What the page's Work outline and Links section show, from the slim list:
// the things under a thing level by level, in the order they're worked, the
// matches of the outline's filter with their paths, and a thing's links by
// relationship.

/** The things that block it: the other ends of its incoming `blocks` edges. */
export const blockersOf = (thing: ListThing): ReadonlyArray<number> =>
  thing.edges?.incoming?.blocks ?? [];

/**
 * Siblings in dependency order: a thing that must finish before another
 * comes before it, then by id. Only `blocks` edges between the siblings
 * count; a cycle ends where it closes.
 */
export const dependencyOrder = (things: ReadonlyArray<ListThing>): ReadonlyArray<ListThing> => {
  const byId = new Map(things.map((thing) => [thing.id, thing]));
  const depth = new Map<number, number>();
  const depthOf = (thing: ListThing, seen: Set<number>): number => {
    const known = depth.get(thing.id);
    if (known !== undefined) return known;
    if (seen.has(thing.id)) return 0;
    seen.add(thing.id);
    let level = 0;
    for (const id of blockersOf(thing)) {
      const blocker = byId.get(id);
      if (blocker !== undefined) level = Math.max(level, depthOf(blocker, seen) + 1);
    }
    seen.delete(thing.id);
    depth.set(thing.id, level);
    return level;
  };
  return things
    .map((thing) => ({ thing, level: depthOf(thing, new Set()) }))
    .sort((a, b) => a.level - b.level || a.thing.id - b.thing.id)
    .map(({ thing }) => thing);
};

const newestFirst = (a: ListThing, b: ListThing) =>
  a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : b.id - a.id;

/** One level of the outline: open work in dependency order, open notes newest first, then what is closed. */
export interface OutlineLevel {
  readonly work: ReadonlyArray<ListThing>;
  readonly notes: ReadonlyArray<ListThing>;
  readonly closed: ReadonlyArray<ListThing>;
}

export const outlineLevel = (index: ThingIndex, id: number): OutlineLevel => {
  const children = index.children(id);
  return {
    work: dependencyOrder(children.filter((t) => !isClosed(t) && t.type !== "note")),
    notes: children.filter((t) => !isClosed(t) && t.type === "note").sort(newestFirst),
    closed: dependencyOrder(children.filter(isClosed)),
  };
};

/** How many of a thing's children are open and closed: "3 open · 2 closed". */
export const childCountText = (index: ThingIndex, id: number): string => {
  const children = index.children(id);
  const closed = children.filter(isClosed).length;
  const open = children.length - closed;
  return [open > 0 ? `${open} open` : "", closed > 0 ? `${closed} closed` : ""]
    .filter((part) => part !== "")
    .join(" · ");
};

/** The ids under a thing that have children: what Expand all opens. */
export const expandable = (index: ThingIndex, id: number): ReadonlyArray<number> =>
  [id, ...index.descendants(id).map((thing) => thing.id)].filter(
    (each) => index.children(each).length > 0,
  );

/** How many tasks and plans under a thing, at any depth and not canceled, are in each state: the Work bar's segments. */
export const workStates = (
  index: ThingIndex,
  id: number,
): ReadonlyArray<{ readonly state: ThingState; readonly count: number }> => {
  const counts = new Map<ThingState, number>();
  for (const thing of index.descendants(id)) {
    if (thing.type === "note" || thing.status === "canceled") continue;
    const state = thingState(thing);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const order: ReadonlyArray<ThingState> = ["done", "reviewable", "claimed", "ready", "blocked"];
  return order.flatMap((state) => {
    const count = counts.get(state) ?? 0;
    return count === 0 ? [] : [{ state, count }];
  });
};

// ---------------------------------------------------------------------------
// The filter
// ---------------------------------------------------------------------------

/** What a filter query looks for: an id prefix (`12`, `R12`), or words that must all be in the title. */
export type OutlineQuery =
  | { readonly _tag: "Id"; readonly prefix: string }
  | { readonly _tag: "Words"; readonly words: ReadonlyArray<string> };

export const parseQuery = (query: string): OutlineQuery | undefined => {
  const text = query.trim();
  if (text === "") return undefined;
  const id = /^[Rr#]?(\d+)$/.exec(text);
  if (id !== null) return { _tag: "Id", prefix: id[1]! };
  return { _tag: "Words", words: text.toLowerCase().split(/\s+/) };
};

/** A thing the filter found, with the things between the outline's root and it, outermost first. */
export interface OutlineMatch {
  readonly thing: ListThing;
  readonly path: ReadonlyArray<ListThing>;
}

/** Everything under `rootId`, at any depth, that the query matches: open things first, then newest first. */
export const filterOutline = (
  index: ThingIndex,
  rootId: number,
  query: OutlineQuery,
): ReadonlyArray<OutlineMatch> => {
  const matches = (thing: ListThing) =>
    query._tag === "Id"
      ? String(thing.id).startsWith(query.prefix)
      : query.words.every((word) => thing.title.toLowerCase().includes(word));
  return index
    .descendants(rootId)
    .filter(matches)
    .sort((a, b) => Number(isClosed(a)) - Number(isClosed(b)) || newestFirst(a, b))
    .map((thing) => ({ thing, path: pathBetween(index, rootId, thing.id) }));
};

/**
 * The things between an ancestor and a thing under it, outermost first,
 * following each thing's first parent; empty for a child of the ancestor or
 * when the first parents don't lead to it.
 */
export const pathBetween = (
  index: ThingIndex,
  ancestorId: number,
  id: number,
): ReadonlyArray<ListThing> => {
  const up = index.ancestors(id);
  const at = up.findIndex((thing) => thing.id === ancestorId);
  return at < 0 ? [] : up.slice(0, at).reverse();
};

/** A title split into the parts a query's words match, for `<mark>`. Case is kept; matching ignores it. */
export const highlight = (
  title: string,
  query: OutlineQuery | undefined,
): ReadonlyArray<{ readonly text: string; readonly hit: boolean }> => {
  if (query === undefined || query._tag !== "Words") return [{ text: title, hit: false }];
  const escaped = query.words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(${escaped.join("|")})`, "gi");
  return title
    .split(pattern)
    .filter((text) => text !== "")
    .map((text) => ({ text, hit: query.words.includes(text.toLowerCase()) }));
};

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** One group of the Links section: a relationship and the things at its other end. */
export interface LinkGroup {
  readonly label: string;
  readonly things: ReadonlyArray<ListThing>;
}

/**
 * A thing's links by relationship, in the page's order, each group only when
 * it has things: Blocked by, Blocks, Related (either direction), Supersedes,
 * Superseded by, Duplicate of, Duplicated by.
 */
export const linkGroups = (index: ThingIndex, thing: ListThing): ReadonlyArray<LinkGroup> => {
  const out = thing.edges?.outgoing;
  const into = thing.edges?.incoming;
  const lookup = (ids: ReadonlyArray<number> | undefined) =>
    [...new Set(ids ?? [])].flatMap((id) => {
      const found = index.byId.get(id);
      return found === undefined ? [] : [found];
    });
  const groups: ReadonlyArray<LinkGroup> = [
    { label: "Blocked by", things: lookup(into?.blocks) },
    { label: "Blocks", things: lookup(out?.blocks) },
    {
      label: "Related",
      things: lookup([...(out?.relates_to ?? []), ...(into?.relates_to ?? [])]),
    },
    { label: "Supersedes", things: lookup(out?.supersedes) },
    { label: "Superseded by", things: lookup(into?.supersedes) },
    { label: "Duplicate of", things: lookup(out?.duplicate_of) },
    { label: "Duplicated by", things: lookup(into?.duplicate_of) },
  ];
  return groups.filter((group) => group.things.length > 0);
};
