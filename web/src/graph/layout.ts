import dagre from "@dagrejs/dagre";
import type { EdgeLabel, GraphLabel, NodeLabel } from "@dagrejs/dagre";

// The focused graph's geometry. Framework-agnostic pure functions: nodes and
// edges in, positions out. Nothing here imports Solid, touches the DOM, or knows
// what a `things` thing is — a node is an id, an edge is a pair of ids. The
// component draws boxes at these coordinates and nothing more.
//
// Ranking, ordering within a rank, crossing minimisation and edge routing all come
// from dagre. What used to be here was a longest-path ranker with no crossing
// minimisation and one shared vertical trunk per group of connected edges, which
// could not say which source reached which target: it drew the complete bipartite
// graph for a many-to-many group, and drew collinear runs that read as edges
// nobody had created. dagre returns a point list per edge, so every stroke on
// screen is exactly one edge.
//
// What this module still owns is the node box's own metrics — the height, and how
// much title fits once the extras have taken their rows. Those are the numbers the
// stylesheet has to agree with, and layout.test.ts reads the stylesheet back to
// check that it does.

// The node box. These are the implementation's own numbers, not the handoff's:
// docs/design/dashboard-2026-07/README.md specifies 118–130px wide in the pane and
// 174–190px expanded, at 88px tall, and none of that survived. The two densities
// collapsed into one when the lane started being scaled to fit rather than drawn at
// a size per context, and the same document's connector-column primitive (its stubs
// and trunks) was replaced by dagre's per-edge routing. Read it for the design's
// intent, not for these values.
//
// Several of these are also written in CSS, because a stylesheet cannot read a TS
// constant: NODE_WIDTH and NODE_HEIGHT as `--node-w` and `--node-h`,
// NODE_PADDING_Y as `--node-pad-y`, NODE_BORDER_Y as the node's 1px border, and
// STRIP_HEIGHT / META_HEIGHT as the fixed heights of `.strip` and `.meta` — all in
// components/Graph.module.css. Drift there clips titles or pushes a node's extras
// out of its box, which is a look-hard-to-see failure, so layout.test.ts reads that
// stylesheet and asserts each value against the constant here.
//
// The width is here rather than only in CSS because dagre needs it: a layout engine
// cannot place a node it does not know the size of. That is also why there is one
// width now instead of the two densities the hand-drawn layout carried — the graph
// is laid out once and scaled to fit whatever it is drawn into, so the pane and the
// expanded overlay show the same geometry at two scales rather than two geometries.
export const NODE_WIDTH = 180;
export const NODE_HEIGHT = 68;

// The node's own chrome, subtracted from NODE_HEIGHT to get the title's box:
// 8px padding top and bottom, 1px border top and bottom.
export const NODE_PADDING_Y = 16;
export const NODE_BORDER_Y = 2;
// The two optional rows a node can carry below its title, each of which shortens
// the title by its own height.
export const STRIP_HEIGHT = 10;
export const META_HEIGHT = 17;

// The gaps dagre lays out with: RANK_SEP between one rank and the next (the space
// the edges route through), NODE_SEP between two nodes sharing a rank.
export const RANK_SEP = 48;
export const NODE_SEP = 14;

// GRID_ASPECT biases the grid the unsequenced members are laid into (see
// layoutLane): above 1 it prefers more columns than rows, because the pane the
// grid is scaled into is much wider than it is tall. GRID_MAX_COLUMNS caps it, so a
// plan with forty loose children doesn't lay out as a strip too wide to scale into
// the pane without the titles vanishing.
export const GRID_ASPECT = 1.8;
export const GRID_MAX_COLUMNS = 6;

// NodeExtras names the optional rows a node carries. Each one shortens the title.
export interface NodeExtras {
  // strip is the child progress strip, on any node with children.
  strip?: boolean;
  // meta is the second meta line (a claim, an outside blocker, a note's kind).
  meta?: boolean;
}

// titleHeight is the height the title clips to, derived from which extras the
// node carries: 50 plain, 40 with a strip, 33 with a meta line, 23 with both.
// Deriving it is the point — hard-coding one value per node is what clips titles
// on the nodes that carry extras.
export function titleHeight(extras: NodeExtras = {}): number {
  let h = NODE_HEIGHT - NODE_PADDING_Y - NODE_BORDER_Y;
  if (extras.strip) h -= STRIP_HEIGHT;
  if (extras.meta) h -= META_HEIGHT;
  return h;
}

// TITLE_LINE_HEIGHT is the title's rendered line box: 12.5px at 1.3, both written
// in `.nodeTitle` (the test reads them back out of the stylesheet). It is here
// rather than only in CSS because titleLines has to divide by it.
export const TITLE_LINE_HEIGHT = 12.5 * 1.3;

// titleLines is how many whole lines fit the height the extras leave: 3 plain, 2
// with either extra, 1 with both. The box is not a whole number of lines — 40px
// holds 2.46 of them — and clipping at the raw height shows the top few pixels of
// the line that doesn't fit, which reads as a rendering fault rather than as a
// title that ran long. Clamping to whole lines ends the title on a line boundary
// with an ellipsis instead. Never less than one: a node always shows some title.
export function titleLines(extras: NodeExtras = {}): number {
  return Math.max(1, Math.floor(titleHeight(extras) / TITLE_LINE_HEIGHT));
}

// LayoutEdge is one dependency between two laid-out nodes, source to target
// (`blocks`: from must land before to). Ids naming nodes outside the set handed
// to layoutLane are ignored.
export interface LayoutEdge {
  from: string;
  to: string;
}

// Point is a coordinate in the lane's own space, origin at its top-left.
export interface Point {
  x: number;
  y: number;
}

// PlacedNode is where one node ended up. x/y are its top-left corner, not its
// centre — dagre works in centres and this converts once, here, so nothing
// downstream has to remember which convention it is holding.
export interface PlacedNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

// PlacedEdge is one edge's route: the polyline dagre threaded between the ranks,
// from the source's boundary to the target's. One edge, one point list, always —
// two edges never share a stroke, which is the property the hand-drawn connectors
// could not hold.
export interface PlacedEdge {
  from: string;
  to: string;
  points: Point[];
}

// Lane is the laid-out containment box, in its own coordinate space. The component
// draws it into an SVG viewBox of exactly width × height and scales that to fit
// whatever it has room for, so nothing here knows or cares how big the pane is.
export interface Lane {
  width: number;
  height: number;
  nodes: PlacedNode[];
  edges: PlacedEdge[];
}

// gridColumns is how wide to lay the unsequenced members out. Roughly square, then
// biased wider by GRID_ASPECT and capped: a column count near √n keeps the block
// compact, which is what scales into the pane with the most title still legible.
//
// Never more columns than there are nodes to put in them. Rounding up from √n
// overshoots at the bottom of the range — one member came out as two columns — and
// the lane then reports a width for a column that holds nothing, so the canvas
// scales the drawing down to fit space no node occupies.
export function gridColumns(count: number): number {
  if (count <= 0) return 0;
  const wanted = Math.ceil(Math.sqrt(count * GRID_ASPECT));
  return Math.min(GRID_MAX_COLUMNS, count, Math.max(1, wanted));
}

// layoutGrid places nodes left to right, row by row, in a block `columns` wide. It
// is what the members nothing has sequenced get: they carry no order, so dagre
// would rank them all 0 and stack them into a single column — the shape that turned
// a plan with ten undecomposed children into a 700px vertical strip.
function layoutGrid(ids: string[], columns: number, originY: number): PlacedNode[] {
  return ids.map((id, i) => ({
    id,
    x: (i % columns) * (NODE_WIDTH + NODE_SEP),
    y: originY + Math.floor(i / columns) * (NODE_HEIGHT + NODE_SEP),
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
  }));
}

// layoutLane places the box's members and routes the edges between them.
//
// The members split in two first. Anything touching a within-lane `blocks` edge is
// sequenced, and dagre lays that part out as a left-to-right DAG. Everything else
// is loose — siblings nobody has ordered, which in a real store is most of a plan's
// children — and goes into a grid below it.
//
// Splitting is the fix for a specific bug: the old layout chose between "ranks" and
// "grid" for the whole lane on whether it held *any* edge at all, so three `blocks`
// edges among eighteen children turned wrapping off for the other fifteen and piled
// them into one column taller than the pane. The two shapes can coexist, because
// they describe different members.
export function layoutLane(ids: string[], edges: LayoutEdge[]): Lane {
  const members = new Set(ids);
  const within = edges.filter((e) => e.from !== e.to && members.has(e.from) && members.has(e.to));

  const sequenced = new Set<string>();
  for (const e of within) {
    sequenced.add(e.from);
    sequenced.add(e.to);
  }
  // Input order is preserved within each part — it is the server's child order, and
  // it is the tiebreak dagre orders a rank by.
  const ranked = ids.filter((id) => sequenced.has(id));
  const loose = ids.filter((id) => !sequenced.has(id));

  const nodes: PlacedNode[] = [];
  const placedEdges: PlacedEdge[] = [];
  let height = 0;
  let width = 0;

  if (ranked.length > 0) {
    const g = new dagre.graphlib.Graph<GraphLabel, NodeLabel, EdgeLabel>({ directed: true });
    g.setGraph({ rankdir: "LR", ranksep: RANK_SEP, nodesep: NODE_SEP, marginx: 0, marginy: 0 });
    g.setDefaultEdgeLabel(() => ({}));
    for (const id of ranked) g.setNode(id, { width: NODE_WIDTH, height: NODE_HEIGHT });
    for (const e of within) g.setEdge(e.from, e.to);
    dagre.layout(g);

    for (const id of ranked) {
      const n = g.node(id);
      // x/y are optional on dagre's node label because they are only set once it has
      // run; it has, so they are there. Defaulting keeps a node on the canvas rather
      // than at NaN if that ever stops being true.
      const cx = n.x ?? n.width / 2;
      const cy = n.y ?? n.height / 2;
      // dagre positions by centre; every coordinate leaving this module is a
      // top-left corner.
      nodes.push({ id, x: cx - n.width / 2, y: cy - n.height / 2, width: n.width, height: n.height });
    }
    for (const e of within) {
      const routed = g.edge(e.from, e.to);
      if (!routed?.points?.length) continue;
      placedEdges.push({ from: e.from, to: e.to, points: routed.points.map((p) => ({ x: p.x, y: p.y })) });
    }

    const graph = g.graph();
    width = graph.width ?? 0;
    height = graph.height ?? 0;
  }

  if (loose.length > 0) {
    // The grid sits below the ranked part, separated by a rank gap when there is
    // one above it to be separated from.
    const originY = ranked.length > 0 ? height + RANK_SEP : 0;
    const columns = gridColumns(loose.length);
    const placed = layoutGrid(loose, columns, originY);
    nodes.push(...placed);
    const rows = Math.ceil(loose.length / columns);
    width = Math.max(width, columns * NODE_WIDTH + (columns - 1) * NODE_SEP);
    height = originY + rows * NODE_HEIGHT + (rows - 1) * NODE_SEP;
  }

  return { width, height, nodes, edges: placedEdges };
}

// edgePath is one edge's `d` attribute: a polyline through dagre's points, with the
// corners rounded off into curves. dagre routes orthogonally-ish through the rank
// gap, and drawing that raw gives hard elbows that read as a grid rather than as
// dependency; a Catmull-Rom-style smoothing over the same points keeps the route
// dagre chose (so a line still cannot cut through a node) and softens it.
//
// Two points is a straight line, which is most edges in a small plan.
export function edgePath(points: Point[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M${points[0].x},${points[0].y}`;
  if (points.length === 2) {
    return `M${points[0].x},${points[0].y}L${points[1].x},${points[1].y}`;
  }
  let d = `M${points[0].x},${points[0].y}`;
  // Each interior point becomes the corner of a quadratic: line to the midpoint
  // before it, curve through it to the midpoint after. The endpoints stay exact,
  // which matters — they sit on the node boundaries the edge has to meet.
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const here = points[i];
    const next = points[i + 1];
    const inX = (prev.x + here.x) / 2;
    const inY = (prev.y + here.y) / 2;
    const outX = (here.x + next.x) / 2;
    const outY = (here.y + next.y) / 2;
    d += `L${inX},${inY}Q${here.x},${here.y} ${outX},${outY}`;
  }
  const last = points[points.length - 1];
  d += `L${last.x},${last.y}`;
  return d;
}
