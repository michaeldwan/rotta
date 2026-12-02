import { Schema } from "effect";

// The graph's geometry: the laid-out positions ELK returns, the paths drawn
// over them, and the view's pan and zoom. Pure, so the update and the tests
// share it.

export const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number });
export type Point = typeof Point.Type;

export const Rect = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
export type Rect = typeof Rect.Type;

/**
 * A laid-out graph: its size, each drawn thing's rectangle by its id (`"12"`,
 * `"out"`), and each routed edge's points by the edge's id. `sig` names the
 * graph it was laid out from (`hashText` of the ELK input).
 */
export const Layout = Schema.Struct({
  sig: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
  rects: Schema.Record(Schema.String, Rect),
  routes: Schema.Record(Schema.String, Schema.Array(Point)),
});
export type Layout = typeof Layout.Type;

/** How the world sits in the viewport: translated by x and y, scaled by k. */
export const ViewBox = Schema.Struct({ x: Schema.Number, y: Schema.Number, k: Schema.Number });
export type ViewBox = typeof ViewBox.Type;

export const Size = Schema.Struct({ width: Schema.Number, height: Schema.Number });
export type Size = typeof Size.Type;

/** The zoom's bounds. */
export const minZoom = 0.2;
export const maxZoom = 2;
/** Below this, a fitted graph's titles are too small to read. */
export const readableZoom = 0.62;
/** The zoom the graph opens at when fitting would go below `readableZoom`. */
export const openingZoom = 0.8;
const margin = 24;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/**
 * The view the graph opens at. When the whole graph fits at a readable size,
 * it fits, centred. Otherwise it opens at a readable zoom centred on `on`
 * (the thing the person came from) or, without one, at the graph's top left.
 * `fit` fits whatever the size, down to the smallest zoom: the F key and the
 * fit button.
 */
export const openingView = (
  size: Size,
  graph: { readonly width: number; readonly height: number },
  on: Rect | undefined,
  fit = false,
): ViewBox => {
  const { width: vw, height: vh } = size;
  const { width: W, height: H } = graph;
  const whole = Math.min(
    1.1,
    (vw - 2 * margin) / Math.max(W, 1),
    (vh - 2 * margin) / Math.max(H, 1),
  );
  if (whole < readableZoom && !fit) {
    const k = openingZoom;
    const c = on ?? { x: 0, y: 0, width: (vw - 2 * margin) / k, height: (vh - 2 * margin) / k };
    return {
      x: Math.min(margin, Math.max(vw - W * k - margin, vw / 2 - (c.x + c.width / 2) * k)),
      y: Math.min(margin, Math.max(vh - H * k - margin, vh / 2 - (c.y + c.height / 2) * k)),
      k,
    };
  }
  const k = clamp(whole, minZoom, maxZoom);
  return { x: Math.max(margin, (vw - W * k) / 2), y: Math.max(margin, (vh - H * k) / 2), k };
};

/** Zooms by `factor` about a point in the viewport, which stays where it is. */
export const zoomAt = (view: ViewBox, cx: number, cy: number, factor: number): ViewBox => {
  const k = clamp(view.k * factor, minZoom, maxZoom);
  return { x: cx - ((cx - view.x) * k) / view.k, y: cy - ((cy - view.y) * k) / view.k, k };
};

/** A route through points, its corners rounded. */
export const roundedPath = (points: ReadonlyArray<Point>, radius = 7): string => {
  const first = points[0];
  if (first === undefined) return "";
  let d = `M${first.x},${first.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1] as Point;
    const b = points[i] as Point;
    const c = points[i + 1] as Point;
    const d1 = Math.hypot(b.x - a.x, b.y - a.y);
    const d2 = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r === 0) {
      d += ` L${b.x},${b.y}`;
      continue;
    }
    d += ` L${b.x + ((a.x - b.x) * r) / d1},${b.y + ((a.y - b.y) * r) / d1}`;
    d += ` Q${b.x},${b.y} ${b.x + ((c.x - b.x) * r) / d2},${b.y + ((c.y - b.y) * r) / d2}`;
  }
  const last = points[points.length - 1] as Point;
  return points.length > 1 ? `${d} L${last.x},${last.y}` : d;
};

/**
 * A curve from one rectangle to another, for an edge between boxes: side to
 * side when they don't overlap across, else bottom to top.
 */
export const curveBetween = (a: Rect, b: Rect): string => {
  const ac = { x: a.x + a.width / 2, y: a.y + a.height / 2 };
  const bc = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  let s: Point;
  let t: Point;
  let across = true;
  if (b.x >= a.x + a.width + 8) {
    s = { x: a.x + a.width, y: ac.y };
    t = { x: b.x, y: bc.y };
  } else if (a.x >= b.x + b.width + 8) {
    s = { x: a.x, y: ac.y };
    t = { x: b.x + b.width, y: bc.y };
  } else {
    across = false;
    if (b.y >= a.y + a.height) {
      s = { x: ac.x, y: a.y + a.height };
      t = { x: bc.x, y: b.y };
    } else {
      s = { x: ac.x, y: a.y };
      t = { x: bc.x, y: b.y + b.height };
    }
  }
  const dx = Math.max(Math.abs(t.x - s.x) * 0.5, 30) * Math.sign(t.x - s.x || 1);
  const dy = Math.max(Math.abs(t.y - s.y) * 0.5, 30) * Math.sign(t.y - s.y || 1);
  return across
    ? `M${s.x},${s.y} C${s.x + dx},${s.y} ${t.x - dx},${t.y} ${t.x},${t.y}`
    : `M${s.x},${s.y} C${s.x},${s.y + dy} ${t.x},${t.y - dy} ${t.x},${t.y}`;
};
