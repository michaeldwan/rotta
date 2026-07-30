// The focused graph's geometry. Framework-agnostic pure functions: nodes and
// edges in, positions out. Nothing here imports Solid, touches the DOM, or knows
// what a `things` thing is — a node is an id, an edge is a pair of ids. The
// component draws boxes at these coordinates and nothing more.
//
// Two reasons that split is binding (the plan's decision): the geometry is
// exactly what a node-environment test can pin without a DOM, and a richer layout
// engine (elkjs, dagre) or a different renderer later replaces this module instead
// of the component.
//
// Every position is derived from the node box. Hand-placing a connector stub is
// how the lines end up missing the nodes they are supposed to join — it happened
// three times while the design was being drawn, which is why the specimen sheet
// prints the formula at the top and why the tests below assert the derivations
// rather than a table of pixels.

// The node box, from docs/design/dashboard-2026-07/README.md's geometry section.
// Heights are fixed; width is the component's (it varies with density) and does
// not enter any derivation here.
//
// Several of these are also written in CSS, because a stylesheet cannot read a TS
// constant: NODE_HEIGHT, STACK_GAP and NODE_PADDING_Y as `--node-h`, `--stack-gap`
// and `--node-pad-y`, NODE_BORDER_Y as the node's 1px border, and STRIP_HEIGHT /
// META_HEIGHT as the fixed heights of `.strip` and `.meta` — all in
// components/Graph.module.css. Drift there clips titles or pushes a node's extras out
// of its box, which is a look-hard-to-see failure, so layout.test.ts reads that
// stylesheet and asserts each value against the constant here.
export const NODE_HEIGHT = 88;
export const STACK_GAP = 8;
// PITCH is the distance between two stacked nodes' matching edges — the one
// constant the vertical rhythm comes from.
export const PITCH = NODE_HEIGHT + STACK_GAP;

// The node's own chrome, subtracted from NODE_HEIGHT to get the title's box:
// 9px padding top and bottom, 1px border top and bottom.
export const NODE_PADDING_Y = 18;
export const NODE_BORDER_Y = 2;
// The two optional rows a node can carry below its title, each of which shortens
// the title by its own height.
export const STRIP_HEIGHT = 10;
export const META_HEIGHT = 17;

// The connector column between two node columns: STUB_WIDTH out of the source,
// a 1px vertical trunk at STUB_WIDTH, then STUB_WIDTH into the target.
export const CONNECTOR_WIDTH = 26;
export const STUB_WIDTH = 13;

// centre is the vertical middle of the nth node in a column, measured from the
// column's top: 44, 140, 236, … Every stub sits at a centre.
export function centre(n: number): number {
  return NODE_HEIGHT / 2 + n * PITCH;
}

// columnHeight is how tall a column of count nodes stands: the nodes plus the
// gaps between them. 88, 184, 280, … An empty column is 0 tall.
export function columnHeight(count: number): number {
  if (count <= 0) return 0;
  return count * NODE_HEIGHT + (count - 1) * STACK_GAP;
}

// columnOffset is how far down a column starts when it is shorter than the track
// it sits in — the lane centres every column against its tallest, so a 2-node
// column in a 280px track starts at 48 and its nodes centre at 92 and 188. Never
// negative: a column taller than the track (which the lane's own track never is)
// starts at the top rather than above it.
export function columnOffset(trackHeight: number, contentHeight: number): number {
  return Math.max(0, (trackHeight - contentHeight) / 2);
}

// NodeExtras names the optional rows a node carries. Each one shortens the title.
export interface NodeExtras {
  // strip is the child progress strip, on any node with children.
  strip?: boolean;
  // meta is the second meta line (a claim, an outside blocker, a note's kind).
  meta?: boolean;
}

// titleHeight is the height the title clips to, derived from which extras the
// node carries: 68 plain, 58 with a strip, 51 with a meta line, 41 with both.
// Deriving it is the point — hard-coding one value per node is what clips titles
// on the nodes that carry extras.
export function titleHeight(extras: NodeExtras = {}): number {
  let h = NODE_HEIGHT - NODE_PADDING_Y - NODE_BORDER_Y;
  if (extras.strip) h -= STRIP_HEIGHT;
  if (extras.meta) h -= META_HEIGHT;
  return h;
}

// LayoutEdge is one dependency between two laid-out nodes, source to target
// (`blocks`: from must land before to). Ids naming nodes outside the set handed
// to layoutLane are ignored.
export interface LayoutEdge {
  from: string;
  to: string;
}

// PlacedNode is where one node ended up: which column, which row in it, and the
// absolute vertical centre within the lane's track — the y a connector stub
// meeting this node must sit at.
export interface PlacedNode {
  id: string;
  column: number;
  row: number;
  centreY: number;
}

// Trunk is a connector's vertical spine, spanning the stubs it joins. null when
// every stub in the connector sits at the same height (a straight through-line
// needs no spine).
export interface Trunk {
  top: number;
  height: number;
}

// ConnectorGroup is one connected component of edges crossing a gutter: a stub
// at every source centre it touches on the left, a stub at every target centre
// it touches on the right, and a trunk joining them, all confined to this
// group's own members. Two edges land in the same group exactly when they
// share a node — that is what stops an unrelated edge pair from reading as one
// spine. trunkX is the group's own vertical line, measured from the gutter's
// left edge; a stub runs from its column edge to trunkX, so two groups sharing
// a slot draw at the same x and two groups in different slots do not.
export interface ConnectorGroup {
  leftStubs: number[];
  rightStubs: number[];
  trunk: Trunk | null;
  trunkX: number;
}

// Connector is the gutter between column index and column index+1, holding one
// group per connected component of edges crossing it. This one primitive draws
// fan-out, fan-in, chains, diamonds and independent siblings — the only
// difference between them is how many stubs land on each side, and now how many
// groups the gutter carries.
export interface Connector {
  // index is the column to the connector's left; it sits between index and index+1.
  index: number;
  // height is the lane's track height — the connector spans the whole track so
  // its absolute stub positions and the columns' agree.
  height: number;
  // width is this gutter's own total width: STUB_WIDTH for the trunk's leg on
  // each side, plus one extra STUB_WIDTH per slot beyond the first. A gutter
  // whose groups never overlap vertically all share slot 0, so width stays
  // CONNECTOR_WIDTH — the geometry a single-group gutter always had.
  width: number;
  groups: ConnectorGroup[];
}

// assignSlots gives each group in a gutter a slot number by interval colouring:
// groups whose vertical ranges (top..bottom, inclusive of every stub) do not
// overlap share slot 0, and a group only moves to a new slot when every
// existing slot's last-placed group would overlap it. That is what keeps the
// non-overlapping case — the ordinary shape of two independent prerequisites at
// the same rank — at zero extra width, and only spreads groups that would
// otherwise draw through each other.
//
// The overlap test is strict: a slot is free only when its last group's bottom
// is strictly less than this group's top. Two ranges that only touch — one's
// bottom exactly on the other's top — still share a slot's x under a
// non-strict test, and their trunks abut into one continuous line: the same
// false-implied-edge this module exists to stop, just at the one row where the
// two groups happen to meet rather than overlap.
//
// Known limitations, filed as kgbesaeta8w9eajg and left in deliberately. Slots
// separate one group's vertical line from another's. They do not, and cannot,
// make the drawing carry edge identity. Three shapes still draw a line that is
// not an edge:
//
//   1. Collinear horizontal runs. A group in a left slot still has to cross the
//      right slot's x to reach its column, so two groups whose runs share a y
//      are collinear between their two trunkX values.
//      layoutLane(["a","b","c","d"], [a->d, b->c]) draws [13,39] and [0,26] at
//      y=140, together spanning the whole gutter, so b appears joined to d.
//   2. A many-to-many group draws the complete bipartite graph. leftStubs and
//      rightStubs are the component's whole centre sets joined by one trunk, so
//      a->b, a->c, d->c draws exactly what that plus a nonexistent d->b would.
//   3. A stub crossing another group's trunk. `.stub` and `.trunk` are styled
//      identically, so an intersection reads like a junction.
//
// All three are the same cause: a shared trunk cannot say which source reaches
// which target. Fixing it means one stroke per edge, which departs from the
// primitive the handoff drew — hence its own unit rather than a patch here.
function assignSlots(ranges: { top: number; bottom: number }[]): number[] {
  const order = [...ranges.keys()].sort(
    (a, b) => ranges[a].top - ranges[b].top || ranges[a].bottom - ranges[b].bottom,
  );
  // slotEnds[s] is the bottom of the last group placed in slot s so far.
  const slotEnds: number[] = [];
  const slots: number[] = new Array(ranges.length);
  for (const i of order) {
    const range = ranges[i];
    let slot = slotEnds.findIndex((end) => end < range.top);
    if (slot === -1) {
      slot = slotEnds.length;
      slotEnds.push(range.bottom);
    } else {
      slotEnds[slot] = range.bottom;
    }
    slots[i] = slot;
  }
  return slots;
}

// Lane is the laid-out containment box: nodes in dependency columns, with a
// connector in every gutter that carries an edge.
export interface Lane {
  // columns holds the node ids by column, in dependency order left to right, and
  // within a column in the order they were handed in (the server's child order).
  columns: string[][];
  // track is the tallest column's height — the lane's content height, and what
  // every column and connector is measured against.
  track: number;
  placed: Map<string, PlacedNode>;
  connectors: Connector[];
}

// rankNodes assigns each node its dependency column by longest path: a node sits
// one column right of its furthest-right prerequisite. That is what puts a chain
// in work order and a fan-out's targets in one column.
//
// The relaxation is capped at one pass per node, so a cycle in the `blocks` edges
// (which the model does not create, but a layout function should not hang on)
// stops after stretching the cycle out instead of looping forever.
function rankNodes(ids: string[], edges: LayoutEdge[]): Map<string, number> {
  const rank = new Map(ids.map((id) => [id, 0]));
  // Only edges between two nodes in this lane place anything — an edge to a
  // thing outside the box is drawn as an upstream/downstream flank, not here.
  const within = edges.filter((e) => e.from !== e.to && rank.has(e.from) && rank.has(e.to));
  for (let pass = 0; pass < ids.length; pass++) {
    let moved = false;
    for (const e of within) {
      const want = rank.get(e.from)! + 1;
      if (rank.get(e.to)! < want) {
        rank.set(e.to, want);
        moved = true;
      }
    }
    if (!moved) break;
  }
  // Close the gaps the cap can leave. A relaxation that ran out of passes on a cycle
  // stops at whatever ranks it had reached, which can skip numbers — and a skipped
  // rank is an empty column, stretching the lane with a gap holding nothing.
  // Compacting keeps the order and drops the holes.
  const used = [...new Set(rank.values())].sort((a, b) => a - b);
  const compact = new Map(used.map((value, index) => [value, index]));
  for (const [id, value] of rank) rank.set(id, compact.get(value)!);
  return rank;
}

// layoutLane places nodes into dependency columns and derives every coordinate
// the component needs. Order within a column is the input order.
//
// An edge that spans more than one gutter (a shortcut past an intermediate
// column) is drawn as a pass-through: it contributes a left stub in the gutter
// after its source and a right stub in the gutter before its target, so the route
// still reads as a line leaving the source and arriving at the target. Both stubs
// meet a real node centre; no stub is drawn against a column the edge does not
// touch.
export function layoutLane(ids: string[], edges: LayoutEdge[]): Lane {
  const rank = rankNodes(ids, edges);
  const columnCount = ids.length === 0 ? 0 : Math.max(...ids.map((id) => rank.get(id)!)) + 1;
  const columns: string[][] = Array.from({ length: columnCount }, () => []);
  for (const id of ids) columns[rank.get(id)!].push(id);

  const track = Math.max(0, ...columns.map((c) => columnHeight(c.length)));

  const placed = new Map<string, PlacedNode>();
  columns.forEach((column, index) => {
    const offset = columnOffset(track, columnHeight(column.length));
    column.forEach((id, row) => {
      placed.set(id, { id, column: index, row, centreY: offset + centre(row) });
    });
  });

  const crossing = edges.filter((e) => e.from !== e.to && placed.has(e.from) && placed.has(e.to));
  const connectors: Connector[] = [];
  for (let index = 0; index < columnCount - 1; index++) {
    // relevant is every edge that draws a stub in this specific gutter — its
    // source sits at the gutter's left column, or its target sits at the
    // gutter's right column (a pass-through edge only satisfies one of the two
    // here; the other side of that edge draws in a different gutter).
    const relevant = crossing.filter((e) => {
      const from = placed.get(e.from)!;
      const to = placed.get(e.to)!;
      if (to.column <= from.column) return false;
      return from.column === index || to.column === index + 1;
    });
    if (relevant.length === 0) continue;

    // Union-find over left/right endpoint keys: an edge with both a left and a
    // right stub in this gutter unions them, so two edges sharing a node land in
    // one group. An edge with only one side here (a pass-through's far end)
    // still gets its own key, and only merges with another group if it shares a
    // node with an edge that has both sides here.
    const parent = new Map<string, string>();
    const find = (key: string): string => {
      let root = parent.get(key) ?? key;
      while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
      parent.set(key, root);
      return root;
    };
    const union = (a: string, b: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    const leftKey = (id: string) => `L:${id}`;
    const rightKey = (id: string) => `R:${id}`;
    const keyY = new Map<string, number>();

    for (const e of relevant) {
      const from = placed.get(e.from)!;
      const to = placed.get(e.to)!;
      const hasLeft = from.column === index;
      const hasRight = to.column === index + 1;
      if (hasLeft) keyY.set(leftKey(e.from), from.centreY);
      if (hasRight) keyY.set(rightKey(e.to), to.centreY);
      if (hasLeft && hasRight) union(leftKey(e.from), rightKey(e.to));
    }

    const membersByRoot = new Map<string, { left: Set<number>; right: Set<number> }>();
    for (const [key, y] of keyY) {
      const root = find(key);
      let bucket = membersByRoot.get(root);
      if (!bucket) {
        bucket = { left: new Set(), right: new Set() };
        membersByRoot.set(root, bucket);
      }
      if (key.startsWith("L:")) bucket.left.add(y);
      else bucket.right.add(y);
    }

    const rawGroups = [...membersByRoot.values()].map((bucket) => {
      const leftStubs = [...bucket.left].sort((a, b) => a - b);
      const rightStubs = [...bucket.right].sort((a, b) => a - b);
      const all = [...leftStubs, ...rightStubs];
      return {
        leftStubs,
        rightStubs,
        top: Math.min(...all),
        bottom: Math.max(...all),
      };
    });
    // Deterministic order: top to bottom, so output does not depend on Map
    // iteration order.
    rawGroups.sort((a, b) => a.top - b.top || a.bottom - b.bottom);

    // Only a group with a trunk can draw a line that merges with another
    // group's, so only trunked groups compete for slots. A group with no
    // trunk (a single stub, top === bottom) always sits at slot 0 — giving it
    // its own slot would widen the gutter for a line that is never drawn.
    const trunked = rawGroups.filter((g) => g.bottom > g.top);
    const trunkedSlots = assignSlots(trunked);
    const slotByGroup = new Map(trunked.map((g, i) => [g, trunkedSlots[i]]));
    const slotCount = trunked.length === 0 ? 1 : Math.max(...trunkedSlots) + 1;
    const width = STUB_WIDTH * (slotCount + 1);
    const groups: ConnectorGroup[] = rawGroups.map((g) => {
      const slot = slotByGroup.get(g) ?? 0;
      const trunkX = STUB_WIDTH * (slot + 1);
      return {
        leftStubs: g.leftStubs,
        rightStubs: g.rightStubs,
        trunkX,
        trunk: g.bottom > g.top ? { top: g.top, height: g.bottom - g.top } : null,
      };
    });

    connectors.push({ index, height: track, width, groups });
  }

  return { columns, track, placed, connectors };
}
