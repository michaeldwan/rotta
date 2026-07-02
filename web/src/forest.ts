import type { Forest, TreeNode, Thing } from "./types.gen";

// Forest flattening and filtering — the web port of internal/tui/tree.go.
// Sibling order is the server's job: /api/forest returns nodes in view.Forest's
// canonical subtree-max-actionability order, and this renders that order as
// received (the TUI does the same). The TUI is the parity bar for the rest: same
// default done/canceled filter (per-node, hiding terminal subtrees at any depth),
// same N/M-done rollup. Search is the one
// deliberate divergence — the q lens is a server full-text substring search (the
// searchIds set, via /api/search over title/body/outcome/conditions/comments),
// not the TUI's client-side fuzzy title find.

// Terminal statuses the default filter hides (db.TerminalStatuses()).
const TERMINAL = new Set(["done", "canceled"]);

// A flattened, currently-visible tree row.
export interface TreeRow {
  thing: Thing;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  // isMatch is true when an active lens (search/status/subtype/facet) matches this
  // row's own fields — distinct from a row shown only because a descendant matched
  // (an ancestor kept for context). false when no lens is active. The tree styles
  // a match distinctly so a hit stands out from its contextual ancestors.
  isMatch: boolean;
  // Done/total child_of descendants for the plan progress rollup.
  doneDesc: number;
  totalDesc: number;
  // MAX(updated_at) epoch-ms over the row and its whole child_of subtree — every
  // descendant, regardless of filter/expand state. Drives the freshness heat rail
  // (tree.go treeRow.lastTouchedMS).
  lastTouchedMS: number;
}

// FlattenResult carries the rows plus the distinct lastTouchedMS values over
// the visible rows, ascending (freshSorted). freshnessLevel ranks a row's
// position within that set for its rail glyph — tree.go's
// computeFreshnessRanks + freshnessLevel.
export interface FlattenResult {
  rows: TreeRow[];
  freshSorted: number[];
}

export interface FlattenOptions {
  // collapsed ids — a node here renders without its subtree.
  collapsed: Set<string>;
  // showAll turns off the default done/canceled filter (TUI's `a` toggle).
  showAll: boolean;
  // searchIds is the full-text search result set (the URL's ?q=, served by
  // /api/search over title/body/outcome/conditions/comments): a row matches when
  // its id is in the set. null is no search constraint (q empty); an empty set
  // matches nothing (a search with no hits, or one still in flight).
  searchIds: ReadonlySet<string> | null;
  // status / subtype are the facet lenses (the URL's ?status= / ?subtype=): a row
  // matches when its (effective or raw) status / its subtype is in the set. An
  // empty set is no constraint.
  status: string[];
  subtype: string[];
  // facets are the generic declared-facet lenses (the URL's ?f.<key>=): a row
  // matches when one of its property values for the key is in the selected set.
  // An empty selection is no constraint. All lenses AND together, the way the URL
  // stacks.
  facets: Record<string, string[]>;
}

// rowMatches reports whether a node's own fields satisfy every active lens —
// search hit, status facet, subtype facet, declared facets. A node passing this
// (or having a descendant that does) stays visible; see buildVisibleMap.
function rowMatches(thing: Thing, opts: FlattenOptions): boolean {
  if (opts.searchIds !== null && !opts.searchIds.has(thing.id)) return false;
  if (opts.status.length > 0 && !statusInSet(thing, opts.status)) return false;
  if (opts.subtype.length > 0 && !(thing.subtype != null && opts.subtype.includes(thing.subtype))) return false;
  for (const key in opts.facets) {
    const values = opts.facets[key];
    if (values.length > 0 && !facetMatch(thing, key, values)) return false;
  }
  return true;
}

// facetMatch reports whether any of a thing's property values for key is in the
// selected set. propValues reads both single-value (a string) and multi-value (a
// string array, e.g. tags) facets from the bag, so either kind filters.
function facetMatch(thing: Thing, key: string, values: string[]): boolean {
  return propValues(thing, key).some((v) => values.includes(v));
}

// propValues reads a facet's value(s) from the bag as a list of strings: a
// single string value yields one, a JSON array yields its string members, and
// any other shape (null, number, object) yields none.
function propValues(thing: Thing, key: string): string[] {
  const v = rawProp(thing, key);
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  return [];
}

// statusInSet matches a row against the status facet by either its raw status or
// its effective_status, so ?status=planned reaches a planned row whatever its
// derived effective state, and ?status=ready reaches it by the derived one.
function statusInSet(thing: Thing, wanted: string[]): boolean {
  if (wanted.includes(thing.status)) return true;
  return thing.effective_status != null && wanted.includes(thing.effective_status);
}

// rawProp reads a property's JSON value from the bag. Properties are JSON values
// (Go's map[string]json.RawMessage), so a value comes through already parsed:
// a string as a JS string, a number as a JS number.
function rawProp(thing: Thing, key: string): unknown {
  const props = thing.properties as Record<string, unknown> | undefined;
  return props?.[key];
}

// prop reads a string-valued property. Mirrors tree.go's propString, which is
// used for the string facets (priority, area). A non-string value reads as "".
export function prop(thing: Thing, key: string): string {
  const v = rawProp(thing, key);
  return typeof v === "string" ? v : "";
}

// effective returns the status word the row shows: effective_status, falling
// back to raw status — same as the tree's STATUS column.
export function effective(thing: Thing): string {
  return thing.effective_status || thing.status;
}

function isTerminal(thing: Thing): boolean {
  return TERMINAL.has(thing.status) || TERMINAL.has(thing.effective_status ?? "");
}

// buildVisibleMap builds the lens-visibility map: a node is visible when its own
// fields match every active lens (rowMatches) or any descendant does, so an
// ancestor of a match stays on screen (tree.go computeVisibleMap).
function buildVisibleMap(roots: Forest, opts: FlattenOptions): Map<TreeNode, boolean> {
  const visible = new Map<TreeNode, boolean>();
  const walk = (n: TreeNode): boolean => {
    let matches = rowMatches(n.thing, opts);
    for (const c of n.children ?? []) {
      if (walk(c)) matches = true;
    }
    visible.set(n, matches);
    return matches;
  };
  for (const n of roots) walk(n);
  return visible;
}

// touchedMS parses a thing's updated_at into epoch ms for the freshness rollup;
// an empty or unparseable timestamp folds in as 0 (tree.go touchedMS).
function touchedMS(thing: Thing): number {
  const ms = Date.parse(thing.updated_at);
  return Number.isNaN(ms) ? 0 : ms;
}

// Subtree fold result: descendant done/total counts and the MAX updated_at over
// the node and its whole subtree.
interface SubtreeFold {
  done: number;
  total: number;
  lastTouchedMS: number;
}

// subtreeProgress folds a node's child_of descendants — done/total counts and the
// MAX updated_at (incl. the node itself) — regardless of expand/filter state
// (tree.go subtreeProgress). Used for collapsed/hidden subtrees that the flatten
// fold doesn't descend into.
function subtreeProgress(node: TreeNode): SubtreeFold {
  let done = 0;
  let total = 0;
  let last = touchedMS(node.thing);
  for (const c of node.children ?? []) {
    total++;
    if (c.thing.status === "done") done++;
    const sub = subtreeProgress(c);
    done += sub.done;
    total += sub.total;
    last = Math.max(last, sub.lastTouchedMS);
  }
  return { done, total, lastTouchedMS: last };
}

// flattenForest turns the nested forest into the ordered, filtered, visible rows
// the tree renders — the web equivalent of TreePanel.rebuild. The N/M-done plan
// rollup is folded into this single traversal (tree.go appendNode): each child's
// counts accumulate inline as the recursion descends, so the rollup costs nothing
// beyond building the rows. Children that aren't descended into (a collapsed or
// hidden subtree) are counted with the standalone subtreeProgress walk.
export function flattenForest(forest: Forest, opts: FlattenOptions): FlattenResult {
  const rows: TreeRow[] = [];
  // Any active lens (search or a facet) restricts the tree to matches and their
  // ancestors. A lens narrows WITHIN the showAll-gated set — it never reveals a
  // terminal node on its own (the gate depends only on showAll), so a
  // search/facet can't surface done/canceled work while the toggle is off.
  const hasLens =
    opts.searchIds !== null ||
    opts.status.length > 0 ||
    opts.subtype.length > 0 ||
    Object.values(opts.facets).some((v) => v.length > 0);
  const visibleMap = hasLens ? buildVisibleMap(forest, opts) : null;

  // append emits node's row (and its descendants') and returns node's subtree
  // fold (done/total counts + MAX updated_at). Counts and freshness cover every
  // child_of descendant regardless of filter/expand state, so they're unaffected
  // by what's hidden.
  const append = (node: TreeNode, depth: number, hidden: boolean): SubtreeFold => {
    const children = node.children ?? [];
    const hasChildren = children.length > 0;
    const expanded = hasChildren && !opts.collapsed.has(node.thing.id);
    const visible = !hidden && (visibleMap === null || !!visibleMap.get(node));

    const rowIdx = visible ? rows.length : -1;
    if (visible) {
      // isMatch marks a row the active lens hit directly (vs an ancestor kept for
      // context). Only meaningful while a lens is active; rowMatches with no lens
      // is trivially true, so gate on hasLens to keep unlit rows unmarked.
      const isMatch = hasLens && rowMatches(node.thing, opts);
      rows.push({ thing: node.thing, depth, hasChildren, expanded, isMatch, doneDesc: 0, totalDesc: 0, lastTouchedMS: 0 });
    }

    const emitChildren = visible && expanded;
    let done = 0;
    let total = 0;
    let last = touchedMS(node.thing);
    for (const c of children) {
      total++;
      if (c.thing.status === "done") done++;
      // Each child re-runs the terminal gate: a done child under a shown active
      // parent is hidden (subtree suppressed but still counted via subtreeProgress).
      const childHidden = !opts.showAll && isTerminal(c.thing);
      const sub = emitChildren ? append(c, depth + 1, childHidden) : subtreeProgress(c);
      done += sub.done;
      total += sub.total;
      last = Math.max(last, sub.lastTouchedMS);
    }
    if (rowIdx >= 0) {
      rows[rowIdx].doneDesc = done;
      rows[rowIdx].totalDesc = total;
      rows[rowIdx].lastTouchedMS = last;
    }
    return { done, total, lastTouchedMS: last };
  };

  for (const root of forest) {
    // The default done/canceled filter hides any terminal node (and its whole
    // subtree) unless showAll — applied at every level, not just roots, so a done
    // child under an active parent is hidden too (the gate is recomputed per node
    // as `append` descends). showAll ALONE gates terminal — a lens narrows the
    // visible set but never reveals a terminal node.
    const hidden = !opts.showAll && isTerminal(root.thing);
    append(root, 0, hidden);
  }

  // Distinct lastTouchedMS values over the visible rows, ascending;
  // freshnessLevel ranks a row's position within this set (tree.go
  // computeFreshnessRanks).
  const freshSorted = [...new Set(rows.map((r) => r.lastTouchedMS))].sort((a, b) => a - b);
  return { rows, freshSorted };
}

// FRESHNESS_LEVELS is the number of steps in the freshness ramp (tree.go
// freshnessLevels): 0 oldest … 7 newest.
export const FRESHNESS_LEVELS = 8;

// freshnessLevel maps a row's lastTouchedMS into a 0..7 level by its ORDINAL
// rank among the distinct visible values (sorted ascending), not by where it
// falls in the raw time span: oldest distinct value → 0, newest → 7, and the
// values between spread evenly across the ramp regardless of how unevenly
// they're spaced in time. This is what keeps a cluster of recently touched
// rows from all collapsing to the same top level just because a single old
// outlier stretches the span. A single distinct value (one row, or all rows
// sharing a timestamp) renders at the newest level. touched need not be one of
// the tracked values — it ranks by insertion position, so it still clamps to
// the nearest end (tree.go freshnessLevel).
export function freshnessLevel(touched: number, sorted: number[]): number {
  const last = FRESHNESS_LEVELS - 1;
  const n = sorted.length;
  if (n <= 1) return last;
  let rank = sorted.findIndex((v) => v >= touched);
  if (rank < 0) rank = n - 1;
  const level = Math.round((rank / (n - 1)) * last);
  return Math.min(Math.max(level, 0), last);
}

// ancestorIds returns the ids of a target's ancestors, root-first, by walking
// the child_of forest. The result is empty when the target is a root or absent;
// found reports whether the target id exists anywhere in the forest. The caller
// expands these ancestors so the target's row is reachable in the tree.
export function ancestorIds(forest: Forest, id: string): { ancestors: string[]; found: boolean } {
  const path: string[] = [];
  const walk = (node: TreeNode): boolean => {
    if (node.thing.id === id) return true;
    path.push(node.thing.id);
    for (const c of node.children ?? []) {
      if (walk(c)) return true;
    }
    path.pop();
    return false;
  };
  for (const root of forest) {
    if (walk(root)) return { ancestors: [...path], found: true };
  }
  return { ancestors: [], found: false };
}

// claimant returns the identity to surface on an in-flight row — who is working
// it — as the `actor@host · session` composite db.FormatIdentity renders into
// updated_identity (the actor who last touched the row). Returns "" for a
// non-active row or one with no recorded actor (legacy/human-only writes), so the
// caller renders the badge only when there's something to show.
export function claimant(thing: Thing): string {
  if (thing.status !== "active") return "";
  return thing.updated_identity ?? "";
}

// walkForest visits every thing in the forest, depth-first, regardless of
// filter/expand state — the shared traversal for the client-derived vocabularies
// and the id-prefix scan below.
function walkForest(forest: Forest, visit: (thing: Thing) => void): void {
  const walk = (node: TreeNode) => {
    visit(node.thing);
    for (const c of node.children ?? []) walk(c);
  };
  for (const root of forest) walk(root);
}

// FacetVocab is one declared facet's client-derived vocabulary: the key and the
// sorted distinct values present on the loaded forest.
export interface FacetVocab {
  key: string;
  values: string[];
}

// normalizeFacetKeys turns the declared facet list from /api/meta into the set
// both vocabulary derivation and URL-lens filtering use.
function normalizeFacetKeys(keys: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const key of keys) {
    if (key !== "") out.add(key);
  }
  return out;
}

// pickDeclaredFacets keeps only selections for keys the server declared as
// facets. parseLenses still accepts any f.<key> param so old/shared URLs parse,
// but undeclared keys don't become invisible constraints on the tree.
export function pickDeclaredFacets(facets: Record<string, string[]>, declaredKeys: Iterable<string>): Record<string, string[]> {
  const declared = normalizeFacetKeys(declaredKeys);
  const out: Record<string, string[]> = {};
  for (const key of Object.keys(facets).sort()) {
    if (declared.has(key)) out[key] = facets[key];
  }
  return out;
}

// deriveFacetVocab builds the facet-chip vocabulary from the loaded forest and
// the server-declared facet keys. It collects distinct string values for those
// keys only (single strings and string members of array-valued props — the same
// shapes propValues filters on). Keys follow the declared facet set, and values
// sort so chip rows are stable across reloads.
export function deriveFacetVocab(forest: Forest, declaredKeys: Iterable<string>): FacetVocab[] {
  const declared = normalizeFacetKeys(declaredKeys);
  const byKey = new Map<string, Set<string>>();
  walkForest(forest, (thing) => {
    const props = thing.properties as Record<string, unknown> | undefined;
    if (!props) return;
    for (const key of declared) {
      const values = propValues(thing, key);
      if (values.length === 0) continue;
      let set = byKey.get(key);
      if (!set) byKey.set(key, (set = new Set()));
      for (const v of values) set.add(v);
    }
  });
  return [...byKey.entries()]
    .map(([key, set]) => ({ key, values: [...set].sort() }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

// deriveSubtypes collects the distinct subtype values present on the loaded
// forest (e.g. plan, issue, idea), sorted — the client-derived vocabulary for the
// subtype chip group, consistent with deriveFacetVocab. Empty/absent subtypes are
// skipped so a bare row contributes no chip.
export function deriveSubtypes(forest: Forest): string[] {
  const set = new Set<string>();
  walkForest(forest, (thing) => {
    if (thing.subtype != null && thing.subtype !== "") set.add(thing.subtype);
  });
  return [...set].sort();
}

// ID_FRAGMENT_RE matches a string made entirely of id-alphabet characters
// (Crockford base32 minus i/l/o/u, lowercase) — a plausible id or id-prefix the
// user pasted into the search box. A query carrying any other character (a space,
// an excluded letter) can't be an id, so it skips the id-prefix scan entirely.
export const ID_FRAGMENT_RE = /^[0-9a-hjkmnp-tv-z]+$/;

// ID_FRAGMENT_MIN is the shortest query treated as an id prefix. Two characters
// is enough to jump by a visible prefix while keeping one-letter text searches
// from coincidentally id-matching rows.
const ID_FRAGMENT_MIN = 2;

// idPrefixMatches returns the ids of forest things whose id begins with the
// query (lowercased), when the query looks like an id fragment of at least
// ID_FRAGMENT_MIN chars. This lets the search box surface an exact thing by a
// pasted id or id-prefix, unioned with the server's text hits. A query that
// isn't an id fragment (or is too short) yields the empty set.
export function idPrefixMatches(forest: Forest, query: string): Set<string> {
  const q = query.trim().toLowerCase();
  const out = new Set<string>();
  if (q.length < ID_FRAGMENT_MIN || !ID_FRAGMENT_RE.test(q)) return out;
  walkForest(forest, (thing) => {
    if (thing.id.startsWith(q)) out.add(thing.id);
  });
  return out;
}

// nextCursorIndex resolves the target row index for a keyboard cursor move.
// found is the selection's index in the visible list, or -1 when the selection
// isn't visible; delta is the move (+1 down, -1 up). With no visible selection a
// downward move lands on the first row and an upward move on the last — so 'down'
// never skips row 0 (the old Math.max(0, -1) collapsed to index 0 and then
// stepped to 1). Returns -1 for an empty list.
export function nextCursorIndex(found: number, delta: number, len: number): number {
  if (len === 0) return -1;
  if (found < 0) return delta > 0 ? 0 : len - 1;
  return Math.min(Math.max(found + delta, 0), len - 1);
}

// progressRollup formats a plan's descendant progress as "N/M done" (tree.go).
export function progressRollup(done: number, total: number): string {
  return `${done}/${total} done`;
}

// priorityGlyph maps the priority column to a direction arrow: 1 (more important)
// → ↑, 0 (normal) → ·, -1 (less important) → ↓ (tree.go priorityGlyph). The bound
// is {-1,0,1}; an out-of-bound value falls through to the neutral dot.
export function priorityGlyph(value: number): string {
  if (value > 0) return "↑";
  if (value < 0) return "↓";
  return "·";
}

// priorityToken names the CSS color token for a priority value by sign, mirroring
// the TUI's Priority() styler: positive (more important) yellow, negative (less)
// dim, zero (normal) default. Callers render it as var(--<token>) — Detail's
// stateParts cls field and Tree's --priority-color both follow that pattern.
export function priorityToken(value: number): string {
  if (value > 0) return "priority-pos";
  if (value < 0) return "priority-neg";
  return "priority-zero";
}
