import type { SearchResponse } from "#domain/Api";
import { indexThings, type ListThing } from "#domain/Thing";
import { viewInfo, views, type ViewName } from "#domain/View";

// What the palette lists, as plain functions over the search's result: the
// things, grouped (recent before typing; under the plan being viewed, then
// everywhere else, after), whether the server cut the results off, and the
// actions whose names hold every word typed.

/** A thing as the search returns it. */
export type FoundThing = SearchResponse["items"][number];

/** What an action does: the shell action it sends. */
export type PaletteActionId =
  | "graph"
  | "project"
  | "projects"
  | "capture"
  | "theme"
  | `view:${ViewName}`;

export interface PaletteAction {
  readonly id: PaletteActionId;
  readonly label: string;
  /** The key that does the same, as help shows it. */
  readonly key?: string | undefined;
}

/** Every action, in the palette's order. */
export const paletteActions: ReadonlyArray<PaletteAction> = [
  { id: "graph", label: "Open the graph", key: "G" },
  { id: "project", label: "Switch project…", key: "P" },
  { id: "projects", label: "All projects" },
  { id: "capture", label: "Capture a note, task or plan", key: "C" },
  ...views.map((view, i): PaletteAction => ({
    id: `view:${view}`,
    label: `Go to ${viewInfo[view].label}`,
    key: String(i + 1),
  })),
  { id: "theme", label: "Switch theme" },
];

/** How many recent things show before anything is typed. */
export const recentCount = 8;

/** The words of a query, lowercased, as the server splits it. */
export const queryWords = (query: string): ReadonlyArray<string> =>
  query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((word) => word !== "");

/**
 * The query the server is sent. The dashboard writes ids as `T12`, which the
 * search doesn't read, so `T12` goes as `12`.
 */
export const searchText = (query: string): string => {
  const text = query.trim();
  return /^t\d+$/iu.test(text) ? text.slice(1) : text;
};

/**
 * The plan being viewed, whose things the palette lists first: the root of
 * the open thing's tree (its outermost ancestor, or itself), when anything is
 * under it. Null with nothing open, or a thing with nothing under it.
 */
export const paletteScope = (
  things: ReadonlyArray<ListThing> | undefined,
  thingId: number | null,
): { readonly id: number; readonly ids: ReadonlySet<number> } | null => {
  if (things === undefined || thingId === null) return null;
  const index = indexThings(things);
  if (!index.byId.has(thingId)) return null;
  const root = index.ancestors(thingId).at(-1)?.id ?? thingId;
  const under = index.descendants(root);
  if (under.length === 0) return null;
  return { id: root, ids: new Set([root, ...under.map((thing) => thing.id)]) };
};

export interface PaletteGroup<Row> {
  readonly heading: string;
  readonly rows: ReadonlyArray<Row>;
}

export type PaletteRow =
  | { readonly _tag: "Thing"; readonly thing: FoundThing }
  | { readonly _tag: "Action"; readonly action: PaletteAction };

export interface PaletteList {
  /** The groups in order, each non-empty: things first, then Actions. */
  readonly groups: ReadonlyArray<PaletteGroup<PaletteRow>>;
  /** Every row in order, as the arrow keys move through them. */
  readonly rows: ReadonlyArray<PaletteRow>;
  /** The server matched more things than it sent. */
  readonly cutOff: boolean;
}

/**
 * The palette's rows for a query. Before typing: the most recent things and
 * every action. After: the things the search found, those under the plan
 * being viewed first, each part in the server's order, then the actions
 * whose names hold every word. `found` is undefined while the search hasn't
 * answered, or failed, so only the actions show.
 */
export const paletteList = (options: {
  readonly query: string;
  readonly found: SearchResponse | undefined;
  readonly scope: { readonly id: number; readonly ids: ReadonlySet<number> } | null;
  readonly actions?: ReadonlyArray<PaletteAction> | undefined;
}): PaletteList => {
  const { query, found, scope } = options;
  const words = queryWords(query);
  const typed = words.length > 0;
  const groups: Array<PaletteGroup<PaletteRow>> = [];
  const thingRows = (items: ReadonlyArray<FoundThing>) =>
    items.map((thing): PaletteRow => ({ _tag: "Thing", thing }));
  const items = found?.items ?? [];
  if (!typed) groups.push({ heading: "Recent", rows: thingRows(items.slice(0, recentCount)) });
  else if (scope === null) groups.push({ heading: "Things", rows: thingRows(items) });
  else {
    groups.push({
      heading: `Under T${scope.id}`,
      rows: thingRows(items.filter((thing) => scope.ids.has(thing.id))),
    });
    groups.push({
      heading: "Everywhere else",
      rows: thingRows(items.filter((thing) => !scope.ids.has(thing.id))),
    });
  }
  const actions = (options.actions ?? paletteActions).filter((action) =>
    words.every((word) => action.label.toLowerCase().includes(word)),
  );
  groups.push({
    heading: "Actions",
    rows: actions.map((action): PaletteRow => ({ _tag: "Action", action })),
  });
  const shown = groups.filter((group) => group.rows.length > 0);
  return {
    groups: shown,
    rows: shown.flatMap((group) => group.rows),
    cutOff: typed && found?.has_more === true,
  };
};

/** A row's stable key, for the view and the highlight. */
export const rowKey = (row: PaletteRow): string =>
  row._tag === "Thing" ? `t${row.thing.id}` : `a:${row.action.id}`;

/**
 * A text split where any of `words` occurs, case-insensitively, so the view
 * can mark the matches: `[{text, marked}]`, in order, joining to the text.
 */
export const markWords = (
  text: string,
  words: ReadonlyArray<string>,
): ReadonlyArray<{ readonly text: string; readonly marked: boolean }> => {
  const lower = text.toLowerCase();
  // A few letters change length when lowercased; leave such a title unmarked.
  if (lower.length !== text.length) return [{ text, marked: false }];
  const marked = Array.from({ length: text.length }, () => false);
  for (const word of words) {
    if (word === "") continue;
    let at = lower.indexOf(word);
    while (at >= 0) {
      for (let i = at; i < at + word.length; i++) marked[i] = true;
      at = lower.indexOf(word, at + word.length);
    }
  }
  const parts: Array<{ text: string; marked: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const last = parts.at(-1);
    if (last !== undefined && last.marked === marked[i]) last.text += text[i];
    else parts.push({ text: text[i]!, marked: marked[i]! });
  }
  return parts;
};
