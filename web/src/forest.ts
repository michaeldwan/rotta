import type { Forest, TreeNode, Thing } from "./types.gen";

// Forest flattening, sorting, and filtering — the web port of internal/tui/tree.go.
// The TUI is the parity bar: same sort (subtree-max-actionability, then priority,
// created_at), same default done/canceled root filter, same fuzzy title find,
// same N/M-done plan rollup.

// Terminal statuses the default filter hides (db.TerminalStatuses()).
const TERMINAL = new Set(["done", "canceled"]);

// A flattened, currently-visible tree row.
export interface TreeRow {
  thing: Thing;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  // Done/total child_of descendants for the plan progress rollup.
  doneDesc: number;
  totalDesc: number;
  // MAX(updated_at) epoch-ms over the row and its whole child_of subtree — every
  // descendant, regardless of filter/expand state. Drives the freshness heat rail
  // (tree.go treeRow.lastTouchedMS).
  lastTouchedMS: number;
}

// FlattenResult carries the rows plus the freshness span (min/max lastTouchedMS
// over the visible rows). freshnessLevel lerps a row into [min,max] for its rail
// glyph — tree.go's computeFreshnessSpan + freshnessLevel.
export interface FlattenResult {
  rows: TreeRow[];
  freshMin: number;
  freshMax: number;
}

export interface FlattenOptions {
  // collapsed ids — a node here renders without its subtree.
  collapsed: Set<string>;
  // showAll turns off the default done/canceled root filter (TUI's `a` toggle).
  showAll: boolean;
  // query is the fuzzy title filter (TUI's `/` find); empty matches everything.
  query: string;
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

// fuzzyMatch reports whether query is a case-insensitive subsequence of title —
// every query char appears in order, not necessarily contiguously (tree.go's
// fuzzyMatch). An empty query matches everything.
export function fuzzyMatch(query: string, title: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const t = title.toLowerCase();
  let qi = 0;
  for (const ch of t) {
    if (qi < q.length && ch === q[qi]) qi++;
  }
  return qi === q.length;
}

// actionabilityRank: 0 active, 1 planned/ready, 2 everything else — lower floats
// up (tree.go actionabilityRank).
function actionabilityRank(thing: Thing): number {
  if (thing.status === "active") return 0;
  if (thing.status === "planned") return 1;
  if (thing.effective_status === "ready") return 1;
  return 2;
}

// subtreeRank: the minimum actionabilityRank over the node and all descendants,
// so a group sorts by its most-actionable member (tree.go cachedSubtreeRank).
function subtreeRank(node: TreeNode, memo: Map<TreeNode, number>): number {
  const cached = memo.get(node);
  if (cached !== undefined) return cached;
  let r = actionabilityRank(node.thing);
  for (const c of node.children ?? []) r = Math.min(r, subtreeRank(c, memo));
  memo.set(node, r);
  return r;
}

// sortNodes orders siblings by the tree-aware default sort: subtree-max-
// actionability, then priority desc, created_at asc, id asc (tree.go sortNodes).
// Priority is the signed-int column ({-1,0,1}); higher sorts first, matching
// ListRootThings' `ORDER BY t.priority DESC`. The trailing id makes the order
// total (created_at is wall-clock ms, so same-ms siblings would otherwise tie).
function sortNodes(nodes: TreeNode[], memo: Map<TreeNode, number>): TreeNode[] {
  return [...nodes].sort((a, b) => {
    return (
      subtreeRank(a, memo) - subtreeRank(b, memo) ||
      b.thing.priority - a.thing.priority ||
      a.thing.created_at.localeCompare(b.thing.created_at) ||
      a.thing.id.localeCompare(b.thing.id)
    );
  });
}

// nodeVisible builds the find-visibility map: a node is visible when its own
// title matches the query or any descendant does (tree.go computeVisibleMap).
function buildVisibleMap(roots: Forest, query: string): Map<TreeNode, boolean> {
  const visible = new Map<TreeNode, boolean>();
  const walk = (n: TreeNode): boolean => {
    let matches = fuzzyMatch(query, n.thing.title);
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
  const memo = new Map<TreeNode, number>();
  const visibleMap = opts.query ? buildVisibleMap(forest, opts.query) : null;

  // append emits node's row (and its descendants') and returns node's subtree
  // fold (done/total counts + MAX updated_at). Counts and freshness cover every
  // child_of descendant regardless of filter/expand state, so they're unaffected
  // by what's hidden.
  const append = (node: TreeNode, depth: number, rootHidden: boolean): SubtreeFold => {
    const children = node.children ?? [];
    const hasChildren = children.length > 0;
    const expanded = hasChildren && !opts.collapsed.has(node.thing.id);
    const visible = !rootHidden && (visibleMap === null || !!visibleMap.get(node));

    const rowIdx = visible ? rows.length : -1;
    if (visible) {
      rows.push({ thing: node.thing, depth, hasChildren, expanded, doneDesc: 0, totalDesc: 0, lastTouchedMS: 0 });
    }

    const emitChildren = visible && expanded;
    const ordered = emitChildren ? sortNodes(children, memo) : children;
    let done = 0;
    let total = 0;
    let last = touchedMS(node.thing);
    for (const c of ordered) {
      total++;
      if (c.thing.status === "done") done++;
      const sub = emitChildren ? append(c, depth + 1, rootHidden) : subtreeProgress(c);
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

  for (const root of sortNodes(forest, memo)) {
    // The default done/canceled filter is a forest-root gate: a terminal root
    // (and its whole subtree) is hidden unless showAll or a query is active.
    const rootHidden = !opts.showAll && !opts.query && isTerminal(root.thing);
    append(root, 0, rootHidden);
  }

  // Freshness span over the visible rows; freshnessLevel lerps into it.
  let freshMin = 0;
  let freshMax = 0;
  rows.forEach((r, i) => {
    if (i === 0) {
      freshMin = freshMax = r.lastTouchedMS;
    } else {
      freshMin = Math.min(freshMin, r.lastTouchedMS);
      freshMax = Math.max(freshMax, r.lastTouchedMS);
    }
  });
  return { rows, freshMin, freshMax };
}

// FRESHNESS_LEVELS is the number of steps in the freshness ramp (tree.go
// freshnessLevels): 0 oldest … 7 newest.
export const FRESHNESS_LEVELS = 8;

// freshnessLevel maps a row's lastTouchedMS into a 0..7 level by linear
// interpolation across [freshMin, freshMax]: newest → 7, oldest → 0. A zero span
// (one row, or all rows sharing a timestamp) renders at the newest level
// (tree.go freshnessLevel).
export function freshnessLevel(touched: number, freshMin: number, freshMax: number): number {
  const last = FRESHNESS_LEVELS - 1;
  const span = freshMax - freshMin;
  if (span <= 0) return last;
  const level = Math.round(((touched - freshMin) / span) * last);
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

// RevealChoice is the decision navigateInForest acts on: which client-side
// filters to relax to make a target visible, and the relaxation labels for the
// notice. relaxed is the labels of the filters that gave way (empty when the
// target was already visible). found is false when the target isn't in the
// forest at all — no relaxation can reveal it, so the caller clears the notice
// and falls through to plain selection.
export interface RevealChoice {
  found: boolean;
  showAll: boolean;
  query: string;
  relaxed: string[];
}

// chooseRevealCandidate is the pure core of navigateInForest's filter
// relaxation: given a forest, a target id, the ancestors-expanded collapsed set,
// and the current client-side filter state, it picks the least-disruptive filter
// relaxation that makes the target visible. It honors flattenForest's real
// semantics (notably that an active query suppresses the done/canceled gate, so
// dropping the query alone can re-hide a terminal target), so each candidate is
// tested directly rather than relaxed step by step. When no candidate reveals the
// target it's absent from the forest — found is false and relaxed is empty.
export function chooseRevealCandidate(
  forest: Forest,
  id: string,
  collapsed: Set<string>,
  current: { showAll: boolean; query: string },
): RevealChoice {
  const visibleUnder = (opts: { showAll: boolean; query: string }) =>
    flattenForest(forest, { collapsed, ...opts }).rows.some((r) => r.thing.id === id);

  // Candidates from least to most disruptive; the first that reveals the target
  // wins, so the minimal relaxation is applied and named.
  const candidates: { showAll: boolean; query: string; relaxed: string[] }[] = [
    { showAll: current.showAll, query: current.query, relaxed: [] },
    { showAll: current.showAll, query: "", relaxed: ["the title filter"] },
    { showAll: true, query: current.query, relaxed: ["the done/canceled filter"] },
    { showAll: true, query: "", relaxed: ["the title filter", "the done/canceled filter"] },
  ];
  const pick = candidates.find((c) => visibleUnder(c));
  if (!pick) return { found: false, showAll: current.showAll, query: current.query, relaxed: [] };
  return { found: true, showAll: pick.showAll, query: pick.query, relaxed: pick.relaxed };
}

// revealNotice composes the out-of-scope notice from the labels of the filters
// that were relaxed to reveal a target: "Revealed by clearing X." or
// "...clearing X and Y." for multiple. Returns null when nothing was relaxed
// (the target was already visible), so the caller clears any stale notice.
export function revealNotice(relaxed: string[]): string | null {
  return relaxed.length > 0 ? `Revealed by clearing ${relaxed.join(" and ")}.` : null;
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
