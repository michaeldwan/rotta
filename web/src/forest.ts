import type { Forest, TreeNode, Thing } from "./types.gen";
import { composeState, isTerminal, MARKER_COLOR, type ComposedState, type StateMarker } from "./state";

// The work list: the forest the server returns turned into the rows the left pane
// scans. Order is the server's — sortForestNodes and placePrerequisites in
// internal/view/forest.go rank by terminal status, type, priority descending,
// recency descending and id, then walk `blocks` edges to put unfinished
// prerequisites ahead of the work they enable. This renders that order as
// received and never re-sorts.
//
// There is no tree. The root holds plans and notes only — the model guarantees it,
// since a live task requires a live plan-or-task parent and so can never be a
// forest root — and a plan's children are represented by its progress strip and
// reached by focusing it.

// SegmentKind is what one child contributes to a plan's progress strip: `done`,
// or the child's own composed marker. Done and blocked are the only quiet ones;
// the rest carry the same hue they'd carry as a row.
export type SegmentKind = "done" | StateMarker;

// SEGMENT_COLOR names the CSS custom property each segment paints with. A segment
// takes its marker's hue so the strip and the row markers say the same thing. Two
// differ: done is green dimmed by .segmentDone, since dimmed green means finished,
// and blocked drops to the empty-segment grey — a bar has no text to keep legible,
// so it can go quieter than the marker word has to. Written out rather than spread
// from MARKER_COLOR so one lookup answers the whole table.
export const SEGMENT_COLOR: Record<SegmentKind, string> = {
  done: "--state-ready",
  reviewable: MARKER_COLOR.reviewable,
  ready: MARKER_COLOR.ready,
  claimed: MARKER_COLOR.claimed,
  blocked: "--segment-empty",
};

// SUMMARY_ORDER is the order the strip's summary names its buckets, and the order
// segments are counted in. Done first (what's behind you), then what needs you,
// then what's moving, then what's available, then what isn't.
const SUMMARY_ORDER: SegmentKind[] = ["done", "reviewable", "claimed", "ready", "blocked"];

// ChildSegment is one segment of a plan's progress strip: one per direct
// child_of child.
export interface ChildSegment {
  id: string;
  kind: SegmentKind;
}

// WorkRow is one row of the list — a root plan or note, with everything the row
// renders already derived.
export interface WorkRow {
  thing: Thing;
  // state is the composed marker and claim dot (see state.ts): folded over the
  // row and its whole child_of subtree, not the row's own frontier.
  state: ComposedState;
  // segments is the progress strip: one entry per direct child, in the order the
  // server returned them. Canceled children are left out entirely — abandoned
  // work is not part of the plan any more, and counting it as done would lie.
  segments: ChildSegment[];
  // summary is the strip's caption ("2 done · 1 ready"), naming only the buckets
  // that have members; empty when the row has no children.
  summary: string;
  // lastTouchedMS is MAX(updated_at) as epoch ms over the row and its whole
  // child_of subtree — the row's last activity, whatever moved.
  lastTouchedMS: number;
}

export interface ListOptions {
  // subtype and tags are the two surviving lenses (the URL's ?subtype= / ?tag=).
  // A row matches when its own subtype / one of its own tags is in the set; an
  // empty set is no constraint, and the two AND together the way the URL stacks.
  // No UI sets them yet — they arrive from a link.
  subtype: string[];
  tags: string[];
}

// matchesLenses reports whether a thing's own fields satisfy every active lens.
function matchesLenses(thing: Thing, opts: ListOptions): boolean {
  if (opts.subtype.length > 0 && !(thing.subtype != null && opts.subtype.includes(thing.subtype))) return false;
  if (opts.tags.length > 0 && !opts.tags.some((tag) => thing.tags?.includes(tag))) return false;
  return true;
}

// subtreeMatches reports whether the row or anything under it satisfies the
// lenses. A root row stands for its whole subtree, so a lens that only a child
// carries must not hide the one row that would lead you to it.
function subtreeMatches(node: TreeNode, opts: ListOptions): boolean {
  if (matchesLenses(node.thing, opts)) return true;
  return (node.children ?? []).some((c) => subtreeMatches(c, opts));
}

// touchedMS parses a thing's updated_at into epoch ms; an empty or unparseable
// timestamp folds in as 0.
function touchedMS(thing: Thing): number {
  const ms = Date.parse(thing.updated_at);
  return Number.isNaN(ms) ? 0 : ms;
}

// lastTouchedMS is MAX(updated_at) over a node and its whole subtree.
function lastTouchedMS(node: TreeNode): number {
  let last = touchedMS(node.thing);
  for (const c of node.children ?? []) last = Math.max(last, lastTouchedMS(c));
  return last;
}

// segmentsOf builds a plan's progress strip from its direct children. A live child
// takes its own composed marker, so a child plan holding ready work reads ready; a
// canceled one is left out; a done one reads done — unless its own subtree still
// holds something actionable, in which case it keeps the composed marker. That last
// case is why the check isn't a plain isTerminal: a done child with a ready
// descendant under it (the model makes it rare but nothing forbids linking a new
// child under a closed plan) would otherwise render `done` beside a row marker
// reading `ready`, hiding the very work the marker promises.
function segmentsOf(node: TreeNode): ChildSegment[] {
  const out: ChildSegment[] = [];
  for (const c of node.children ?? []) {
    if (c.thing.status === "canceled" || c.thing.frontier === "canceled") continue;
    const composed = composeState(c);
    const actionable = composed.marker !== "blocked";
    const kind: SegmentKind = isTerminal(c.thing) && !actionable ? "done" : composed.marker;
    out.push({ id: c.thing.id, kind });
  }
  return out;
}

// summarize captions the strip by counting its segments — "2 done · 1 ready",
// naming only the buckets with members. Empty when there are no segments.
export function summarize(segments: ChildSegment[]): string {
  const counts = new Map<SegmentKind, number>();
  for (const s of segments) counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1);
  return SUMMARY_ORDER.filter((kind) => counts.has(kind))
    .map((kind) => `${counts.get(kind)} ${kind}`)
    .join(" · ");
}

// buildRow derives everything a row renders from one forest node. Exported so the
// detail pane can render the composed state of a focused thing that isn't a root
// (a child task has no row of its own).
export function buildRow(node: TreeNode): WorkRow {
  const segments = segmentsOf(node);
  return {
    thing: node.thing,
    state: composeState(node),
    segments,
    summary: summarize(segments),
    lastTouchedMS: lastTouchedMS(node),
  };
}

// listRows turns the forest into the list's rows: every live root, in the order
// the server ranked them, narrowed by the active lenses. Terminal roots never
// appear — the list shows live work only, and closed things are reached through
// the detail pane, the graph and the palette instead.
export function listRows(forest: Forest, opts: ListOptions): WorkRow[] {
  const rows: WorkRow[] = [];
  for (const root of forest) {
    if (isTerminal(root.thing)) continue;
    if (!subtreeMatches(root, opts)) continue;
    rows.push(buildRow(root));
  }
  return rows;
}

// findNode returns the forest node for an id at any depth, or undefined. The
// detail pane focuses things that have no row of their own (a plan's children are
// not rows), so it looks its subject up here rather than in the visible rows.
export function findNode(forest: Forest, id: string): TreeNode | undefined {
  for (const root of forest) {
    if (root.thing.id === id) return root;
    const hit = findNode(root.children ?? [], id);
    if (hit) return hit;
  }
  return undefined;
}

// relatedByTag finds the things beside this one: everything in the loaded forest
// that shares at least one tag with it, itself excluded, in the forest's own
// ranked order. This is the detail rail's adjacency — a different question from
// the graph's dependencies, and a different question from the `tag` lens, which
// narrows the list to a tag the URL names.
//
// A thing with no tags has no same-tag neighbours, so it returns nothing rather
// than everything. The forest is the current scope's, so a neighbour in another
// project isn't found — the same bound every other client-side derivation here has.
export function relatedByTag(forest: Forest, thing: Thing): Thing[] {
  const tags = new Set(thing.tags ?? []);
  if (tags.size === 0) return [];
  const out: Thing[] = [];
  walkForest(forest, (candidate) => {
    if (candidate.id === thing.id) return;
    if ((candidate.tags ?? []).some((tag) => tags.has(tag))) out.push(candidate);
  });
  return out;
}

// effective returns the status word a surface shows for a thing: its derived
// frontier, falling back to raw status when no derivation applies.
export function effective(thing: Thing): string {
  return thing.frontier || thing.status;
}

// walkForest visits every thing in the forest, depth-first — the shared traversal
// for the header counts and the id-prefix scan below.
function walkForest(forest: Forest, visit: (thing: Thing) => void): void {
  const walk = (node: TreeNode) => {
    visit(node.thing);
    for (const c of node.children ?? []) walk(c);
  };
  for (const root of forest) walk(root);
}

// WorkCounts is what the header counters show: how much of the loaded forest an
// agent is on right now, and how much only the user can move.
export interface WorkCounts {
  // claimed things — an agent holds a claim, which is why the counter's dot pulses.
  claimed: number;
  // things whose frontier is reviewable — the one state nobody but the user can move.
  reviewable: number;
}

// countWork counts the two header states over every node at any depth, not just
// roots: a claimed task three levels down still means an agent is working. Terminal
// things never count — the live list already excludes them, but the forest the API
// returns can still carry them.
export function countWork(forest: Forest): WorkCounts {
  const counts: WorkCounts = { claimed: 0, reviewable: 0 };
  walkForest(forest, (thing) => {
    if (isTerminal(thing)) return;
    if (thing.claimed) counts.claimed++;
    if (thing.frontier === "reviewable") counts.reviewable++;
  });
  return counts;
}

// idPrefixMatches and the two constants below have no caller in the list any more —
// the search box they served is gone. They stay for the palette unit
// (bqz4cxr39c08krce), which is where pasting an id or an id prefix has to land you
// on that exact thing.
//
// ID_FRAGMENT_RE matches a string made entirely of id-alphabet characters
// (Crockford base32 minus i/l/o/u, lowercase) — a plausible id or id-prefix the
// user pasted. A query carrying any other character (a space, an excluded letter)
// can't be an id, so it skips the id-prefix scan entirely.
export const ID_FRAGMENT_RE = /^[0-9a-hjkmnp-tv-z]+$/;

// ID_FRAGMENT_MIN is the shortest query treated as an id prefix. Two characters
// is enough to jump by a visible prefix while keeping one-letter text searches
// from coincidentally id-matching rows.
const ID_FRAGMENT_MIN = 2;

// idPrefixMatches returns the ids of forest things whose id begins with the
// query (lowercased), when the query looks like an id fragment of at least
// ID_FRAGMENT_MIN chars. A query that isn't an id fragment (or is too short)
// yields the empty set.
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

// subtreeContains reports whether id is the root itself or anywhere in its
// child_of subtree.
function subtreeContains(node: TreeNode, id: string): boolean {
  if (node.thing.id === id) return true;
  return (node.children ?? []).some((c) => subtreeContains(c, id));
}

// resolveRowIndex finds the row whose subtree contains id — the row for id
// itself when id is a root, or the row of the root above it when id is a
// descendant with no row of its own (a graph node click, a rail link, a
// frontier-reason link can all land a child id in the URL). Returns -1 when
// id is in neither the rows nor anything under them, which nextCursorIndex
// still has to cover: a selection filtered out by a lens, or deleted
// underneath you.
export function resolveRowIndex(rows: WorkRow[], forest: Forest, id: string): number {
  // One pass over the forest to index roots by id, then one pass over rows —
  // O(forest + rows) rather than the O(rows × forest) a `forest.find` per row
  // was. The lookup can't miss: every row's thing is a forest root that
  // listRows pushed straight through, so its id is always a key here.
  const rootsById = new Map(forest.map((root) => [root.thing.id, root]));
  for (let i = 0; i < rows.length; i++) {
    if (subtreeContains(rootsById.get(rows[i].thing.id)!, id)) return i;
  }
  return -1;
}

// priorityGlyph maps the priority column to a direction arrow: 1 (more important)
// → ↑, 0 (normal) → ·, -1 (less important) → ↓. The bound is {-1,0,1}; an
// out-of-bound value falls through to the neutral dot.
export function priorityGlyph(value: number): string {
  if (value > 0) return "↑";
  if (value < 0) return "↓";
  return "·";
}

// priorityToken names the CSS color token for a priority value by sign: positive
// (more important) amber, negative (less) dim, zero (normal) default. Callers
// render it as var(--<token>).
export function priorityToken(value: number): string {
  if (value > 0) return "priority-pos";
  if (value < 0) return "priority-neg";
  return "priority-zero";
}
