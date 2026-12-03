import "./graph.css";
import { Chevron, StatusGlyph } from "#components/Glyph";
import type { ListThing } from "#domain/Api";
import {
  indexThings,
  isClosed,
  progressOf,
  stateLabel,
  stateTone,
  thingState,
  type ThingIndex,
} from "#domain/Thing";
import { ThingList } from "#queries/ThingList";
import { Overlay, Shell, ShellAction } from "#shell/Shell";
import { keySubscription } from "#shell/keys";
import { Component, Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
  curveBetween,
  Layout,
  openingView,
  type Rect,
  roundedPath,
  Size,
  ViewBox,
  zoomAt,
} from "./geometry.ts";
import { GraphKeys } from "./keys.ts";
import { LayOutGraph, type LayoutOutcome } from "./layout.ts";
import {
  blocked,
  blockers,
  buildGraph,
  containedIn,
  type DrawnId,
  focusFor,
  type GraphEdge,
  type GraphModel,
  hashText,
  related,
  type Trace,
  traceOf,
} from "./model.ts";
import { TrackViewport, type ViewportEvent } from "./viewport.ts";

// The full-screen graph. The shell mounts it while the graph overlay is
// open, from a chunk of its own (`Component.lazy` in App.ts), so the graph's
// code loads only when it first opens; elkjs loads with the first layout
// (layout.ts) and runs in a Web Worker.
//
// Props: the open project, the thing the person opened it from (`id`), or
// null for every root plan, and the open overlay (`overlay`, for
// `keySubscription`). The graph is drawn around `id` when it has work under
// it, else around the plan or task it sits in (`focusFor`), with `id`
// outlined.
//
// The Model holds what the person did (the toggles, expanded plans, the
// picked node, the pan and zoom) and what the mounts reported (the layout,
// the viewport's size, the hovered node). The view and the pick belong to
// one focus: when the shell refocuses the graph, they start over.

export const GraphViewProps = Schema.Struct({
  project: Schema.String,
  id: Schema.NullOr(Schema.Number),
  overlay: Overlay,
});
export type GraphViewProps = typeof GraphViewProps.Type;

export const GraphViewModel = Schema.Struct({
  /** Draw closed things. */
  closed: Schema.Boolean,
  /** Draw `relates_to` links. */
  related: Schema.Boolean,
  /** Show the legend; null for the default, shown on a laptop and hidden on a phone. */
  legend: Schema.NullOr(Schema.Boolean),
  /** Plans expanded (true) or collapsed (false) by the person, by id. */
  expanded: Schema.Record(Schema.String, Schema.Boolean),
  /** The focus and thing the view and the pick below belong to (`viewKey`). */
  viewFor: Schema.String,
  /** The node whose summary shows. */
  picked: Schema.NullOr(Schema.Number),
  /** The pan and zoom, or null for the opening view. */
  view: Schema.NullOr(ViewBox),
  /** The node under the pointer or keyboard focus. */
  hovered: Schema.NullOr(Schema.Number),
  dragging: Schema.Boolean,
  size: Schema.NullOr(Size),
  /** The latest layout, and the focus it was made for. */
  layout: Schema.NullOr(Layout),
  layoutFor: Schema.String,
  failure: Schema.NullOr(Schema.String),
});
export type GraphViewModel = typeof GraphViewModel.Type;

const NodeId = { id: Schema.Number };

export const GraphViewMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  ClickedCrumb: { id: Schema.NullOr(Schema.Number) },
  ToggledClosed: {},
  ToggledRelated: {},
  ToggledLegend: {},
  ClickedExpandAll: {},
  ClickedCollapseAll: {},
  ClickedExpand: NodeId,
  ClickedNode: NodeId,
  OpenedNode: NodeId,
  ClickedOpen: NodeId,
  ClickedGraphFromHere: NodeId,
  ClickedClosePeek: {},
  ClickedZoomIn: {},
  ClickedZoomOut: {},
  ClickedFit: {},
  PressedKey: { key: Schema.String },
  CompletedLayout: { layout: Layout },
  FailedLayout: { message: Schema.String },
  ResizedViewport: { width: Schema.Number, height: Schema.Number },
  PannedViewport: { dx: Schema.Number, dy: Schema.Number },
  ZoomedViewport: { cx: Schema.Number, cy: Schema.Number, factor: Schema.Number },
  HoveredNode: { id: Schema.NullOr(Schema.Number) },
  DraggedViewport: { dragging: Schema.Boolean },
});
export type GraphViewMessage = typeof GraphViewMessage.Type;
const M = GraphViewMessage;

// ---------------------------------------------------------------------------
// Derived, and kept beside what it came from
// ---------------------------------------------------------------------------

const expandedMaps = new WeakMap<object, ReadonlyMap<number, boolean>>();
const expandedMap = (record: Readonly<Record<string, boolean>>) => {
  const known = expandedMaps.get(record);
  if (known !== undefined) return known;
  const map = new Map(Object.entries(record).map(([id, open]) => [Number(id), open] as const));
  expandedMaps.set(record, map);
  return map;
};

let lastGraph:
  | {
      readonly index: ThingIndex;
      readonly focus: number | null;
      readonly closed: boolean;
      readonly related: boolean;
      readonly expanded: object;
      readonly graph: GraphModel;
    }
  | undefined;

/** The graph for these inputs, built once while they hold. */
export const graphOf = (
  index: ThingIndex,
  focus: number | null,
  model: Pick<GraphViewModel, "closed" | "related" | "expanded">,
): GraphModel => {
  const last = lastGraph;
  if (
    last !== undefined &&
    last.index === index &&
    last.focus === focus &&
    last.closed === model.closed &&
    last.related === model.related &&
    last.expanded === model.expanded
  )
    return last.graph;
  const graph = buildGraph(index, focus, {
    closed: model.closed,
    related: model.related,
    expanded: expandedMap(model.expanded),
  });
  lastGraph = { index, focus, ...model, graph };
  return graph;
};

const inputs = new WeakMap<GraphModel, { readonly json: string; readonly sig: string }>();
/** The ELK input as JSON, and its signature. */
const elkInput = (graph: GraphModel) => {
  const known = inputs.get(graph);
  if (known !== undefined) return known;
  const json = JSON.stringify(graph.elk);
  const input = { json, sig: hashText(json) };
  inputs.set(graph, input);
  return input;
};

const traces = new WeakMap<GraphModel, Map<number, Trace>>();
const traceFor = (index: ThingIndex, graph: GraphModel, id: number): Trace => {
  let byId = traces.get(graph);
  if (byId === undefined) {
    byId = new Map();
    traces.set(graph, byId);
  }
  const known = byId.get(id);
  if (known !== undefined) return known;
  const trace = traceOf(index, graph, id);
  byId.set(id, trace);
  return trace;
};

const indexOf = (
  result: AsyncResult.AsyncResult<{ readonly things: ReadonlyArray<ListThing> }, unknown>,
) =>
  Option.getOrUndefined(Option.map(AsyncResult.value(result), ({ things }) => indexThings(things)));

/** The focus for the props: the thing opened, or what it sits in. */
const focusOf = (index: ThingIndex | undefined, id: number | null) =>
  id === null || index === undefined ? null : focusFor(index, id);

const viewKey = (focus: number | null, id: number | null) => `${focus ?? "all"}:${id ?? ""}`;

/** The Model as it applies to this focus: a view or pick made for another focus is dropped. */
const current = (model: GraphViewModel, key: string): GraphViewModel =>
  model.viewFor === key ? model : { ...model, viewFor: key, view: null, picked: null };

/** Whether the legend shows: as the person set it, else on a laptop and not on a phone. */
const legendShown = (model: GraphViewModel, narrow: boolean) => model.legend ?? !narrow;

/** The view in effect: the person's, or the opening view once there is a layout and a size. */
const viewIn = (
  model: GraphViewModel,
  focus: number | null,
  id: number | null,
): ViewBox | undefined => {
  if (model.view !== null) return model.view;
  if (model.layout === null || model.size === null) return undefined;
  const on = id !== null && id !== focus ? model.layout.rects[String(id)] : undefined;
  return openingView(model.size, model.layout, on);
};

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

const GraphViewDef = Html.component({
  name: "GraphView",
  props: GraphViewProps,
  model: GraphViewModel,
  message: GraphViewMessage,
  reads: { shell: Shell },
  queries: {
    things: { query: ThingList, args: ({ props }) => ({ project: props.project }), restore: false },
  },
  restore: false,
});

const zoomStep = 1.25;

export const initialGraphModel: GraphViewModel = {
  closed: true,
  related: true,
  legend: null,
  expanded: {},
  viewFor: "",
  picked: null,
  view: null,
  hovered: null,
  dragging: false,
  size: null,
  layout: null,
  layoutFor: "",
  failure: null,
};

export const GraphViewNoDeps = GraphViewDef.make({
  init: () => initialGraphModel,
  update: ($, message) => {
    const index = indexOf($.queries.things);
    const id = $.props.id;
    const focus = focusOf(index, id);
    const model = current($.model, viewKey(focus, id));
    const close = () => $.set(model).send(Shell, ShellAction.RequestedCloseOverlay());
    const zoomBy = (factor: number): GraphViewModel => {
      const view = viewIn(model, focus, id);
      if (view === undefined || model.size === null) return model;
      return {
        ...model,
        view: zoomAt(view, model.size.width / 2, model.size.height / 2, factor),
      };
    };
    const fit = (): GraphViewModel =>
      model.layout === null || model.size === null
        ? model
        : { ...model, view: openingView(model.size, model.layout, undefined, true) };
    const expandAll = (open: boolean): GraphViewModel => {
      if (index === undefined) return model;
      const ids =
        focus === null
          ? index.things.filter((thing) => thing.type === "plan").map((thing) => thing.id)
          : index.descendants(focus).map((thing) => thing.id);
      const expanded = { ...model.expanded };
      for (const plan of ids) if (containedIn(index, plan).length > 0) expanded[plan] = open;
      if (focus !== null) expanded[focus] = true;
      return { ...model, expanded };
    };
    const open = (thing: number) =>
      $.set(model).send(Shell, ShellAction.RequestedOpenThing({ id: thing }));
    const refocus = (thing: number | null) =>
      $.set(model).send(Shell, ShellAction.RequestedOpenGraph({ id: thing }));
    return GraphViewMessage.match(message, {
      ClickedClose: close,
      ClickedCrumb: ({ id: thing }) => refocus(thing),
      ToggledClosed: () => ({ ...model, closed: !model.closed }),
      ToggledRelated: () => ({ ...model, related: !model.related }),
      ToggledLegend: () => ({ ...model, legend: !legendShown(model, $.reads.shell.narrow) }),
      ClickedExpandAll: () => expandAll(true),
      ClickedCollapseAll: () => expandAll(false),
      ClickedExpand: ({ id: plan }) => {
        if (index === undefined) return model;
        const expand = graphOf(index, focus, model).drawn.get(plan)?.kind !== "box";
        return { ...model, expanded: { ...model.expanded, [plan]: expand } };
      },
      ClickedNode: ({ id: picked }) => ({ ...model, picked }),
      OpenedNode: ({ id: thing }) => open(thing),
      ClickedOpen: ({ id: thing }) => open(thing),
      ClickedGraphFromHere: ({ id: thing }) => refocus(thing),
      ClickedClosePeek: () => ({ ...model, picked: null }),
      ClickedZoomIn: () => zoomBy(zoomStep),
      ClickedZoomOut: () => zoomBy(1 / zoomStep),
      ClickedFit: fit,
      PressedKey: ({ key }) => {
        switch (key) {
          case "fit":
            return fit();
          case "zoomIn":
            return zoomBy(zoomStep);
          case "zoomOut":
            return zoomBy(1 / zoomStep);
          case "dismiss":
            return model.picked !== null ? { ...model, picked: null } : close();
          case "close":
            return close();
          default:
            return model;
        }
      },
      CompletedLayout: ({ layout }) => ({
        ...model,
        layout,
        layoutFor: String(focus),
        failure: null,
      }),
      FailedLayout: ({ message: failure }) => ({ ...model, failure }),
      ResizedViewport: (size) => ({ ...model, size: { width: size.width, height: size.height } }),
      PannedViewport: ({ dx, dy }) => {
        const view = viewIn(model, focus, id);
        return view === undefined
          ? model
          : { ...model, view: { ...view, x: view.x + dx, y: view.y + dy } };
      },
      ZoomedViewport: ({ cx, cy, factor }) => {
        const view = viewIn(model, focus, id);
        return view === undefined ? model : { ...model, view: zoomAt(view, cx, cy, factor) };
      },
      HoveredNode: ({ id: hovered }) => ({ ...model, hovered }),
      DraggedViewport: ({ dragging }) => ({ ...model, dragging }),
    });
  },
  subscriptions: ({ props }) => [
    keySubscription(GraphKeys, props.overlay, (key) => M.PressedKey({ key })),
  ],
  view: (h, stored) => {
    const index = indexOf(h.queries.things);
    const id = h.props.id;
    const focus = focusOf(index, id);
    const model = current(stored, viewKey(focus, id));
    const frame = h.div
      .class("mapfull")
      .attr("role", "dialog")
      .attr("aria-label", "graph")
      .children(Header(h, index, focus));
    if (index === undefined) {
      const failed = AsyncResult.isFailure(h.queries.things);
      return frame.children(
        h.div.class("map").children(Waiting(h, failed ? "Couldn't load the graph." : "Loading…")),
      );
    }
    const graph = graphOf(index, focus, model);
    const { json, sig } = elkInput(graph);
    const layout =
      model.layout !== null && (model.layout.sig === sig || model.layoutFor === String(focus))
        ? model.layout
        : null;
    const view = layout === null ? undefined : viewIn({ ...model, layout }, focus, id);
    const traced = model.hovered ?? model.picked;
    const trace =
      traced !== null && (graph.drawn.has(traced) || graph.rep(traced) !== null)
        ? traceFor(index, graph, traced)
        : null;
    const picked = model.picked === null ? undefined : index.byId.get(model.picked);
    const status =
      graph.drawn.size === 0
        ? focus === null
          ? "There are no plans yet."
          : "Nothing to draw."
        : model.failure !== null
          ? `Couldn't draw the graph. ${model.failure}`
          : layout === null
            ? "Laying out…"
            : undefined;
    return frame.children(
      h.div
        .class("map")
        .onMount(
          LayOutGraph({ graph: json }).pipe(
            Mount.map((outcome: LayoutOutcome) =>
              outcome._tag === "Laid"
                ? M.CompletedLayout({ layout: outcome.layout })
                : M.FailedLayout({ message: outcome.message }),
            ),
          ),
        )
        .children(
          Tools(h, model, legendShown(model, h.reads.shell.narrow)),
          h.div
            .class("mvp", model.dragging && "drag")
            .onMount(TrackViewport().pipe(Mount.map(viewportMessage)))
            .children(
              h.div
                .class("mworld", trace !== null && "lit")
                .style({
                  width: `${layout?.width ?? 0}px`,
                  height: `${layout?.height ?? 0}px`,
                  transform:
                    view === undefined
                      ? "none"
                      : `translate(${view.x}px,${view.y}px) scale(${view.k})`,
                  visibility: view === undefined ? "hidden" : "visible",
                })
                .children(
                  layout !== null && h.lazy(World, graph, index, layout, trace, model.picked, id),
                ),
              legendShown(model, h.reads.shell.narrow) && Legend(h),
              h.div
                .class("mhint")
                .children(
                  layout !== null && layout.sig !== sig
                    ? "Laying out…"
                    : "Scroll or drag to pan · pinch or ⌘-scroll to zoom",
                ),
              status !== undefined && Waiting(h, status),
            ),
          picked !== undefined && Peek(h, index, picked, focus),
        ),
    );
  },
});

export const GraphView = GraphViewNoDeps.pipe(Component.provide([ThingList.layer]));

const viewportMessage = (event: ViewportEvent): GraphViewMessage => {
  switch (event._tag) {
    case "Resized":
      return M.ResizedViewport({ width: event.width, height: event.height });
    case "Panned":
      return M.PannedViewport({ dx: event.dx, dy: event.dy });
    case "Zoomed":
      return M.ZoomedViewport({ cx: event.cx, cy: event.cy, factor: event.factor });
    case "Hovered":
      return M.HoveredNode({ id: event.id });
    case "Dragged":
      return M.DraggedViewport({ dragging: event.dragging });
  }
};

// ---------------------------------------------------------------------------
// The view's parts
// ---------------------------------------------------------------------------

type H = Html.H<GraphViewMessage>;

const Waiting = (h: H, text: string) => h.div.class("mwait").children(text);

const shortTitle = (title: string) => (title.length > 48 ? `${title.slice(0, 46)}…` : title);

/** The title bar: the breadcrumb from All plans down to the focus, and Close. */
const Header = (h: H, index: ThingIndex | undefined, focus: number | null) => {
  const focused = focus === null ? undefined : index?.byId.get(focus);
  const path =
    focus === null || index === undefined || focused === undefined
      ? []
      : [...index.ancestors(focus).toReversed(), focused];
  return h.header.class("mfh").children(
    h.h2("Graph"),
    h.nav
      .class("crumbs")
      .attr("aria-label", "graph focus")
      .children(
        h.button
          .attr("aria-current", focus === null ? "page" : undefined)
          .on("click", M.ClickedCrumb({ id: null }))
          .children("All plans"),
        path.flatMap((thing) => [
          h.span.key(`s${thing.id}`).attr("aria-hidden", "true").children("/"),
          h.button
            .key(`c${thing.id}`)
            .attr("title", `R${thing.id} ${thing.title}`)
            .attr("aria-current", thing.id === focus ? "page" : undefined)
            .on("click", M.ClickedCrumb({ id: thing.id }))
            .children(shortTitle(thing.title)),
        ]),
      ),
    h.button.class("btn").on("click", M.ClickedClose()).children("Close ", h.kbd("esc")),
  );
};

/** The toolbar: the two toggles, expand and collapse, zoom and fit. */
const Tools = (h: H, model: GraphViewModel, legend: boolean) => {
  const toggle = (on: boolean, label: string, tip: string, message: GraphViewMessage) =>
    h.button
      .class("tg", on && "on")
      .attr("title", tip)
      .attr("aria-pressed", `${on}`)
      .on("click", message)
      .children(h.i.attr("aria-hidden", "true").children(on ? "✓" : ""), label);
  return h.div.class("mtools").children(
    toggle(model.closed, "Closed", "Show done and canceled things", M.ToggledClosed()),
    toggle(model.related, "Related", "Show relates-to links", M.ToggledRelated()),
    toggle(legend, "Key", "Show what the marks mean", M.ToggledLegend()),
    h.span.class("vr"),
    h.button.class("tg").on("click", M.ClickedExpandAll()).children("Expand all"),
    h.button.class("tg").on("click", M.ClickedCollapseAll()).children("Collapse"),
    h.span.class("sp"),
    h.button
      .class("zb")
      .attr("aria-label", "zoom out")
      .attr("title", "Zoom out (−)")
      .on("click", M.ClickedZoomOut())
      .children("−"),
    h.button
      .class("zb")
      .attr("aria-label", "fit to view")
      .attr("title", "Fit (F)")
      .on("click", M.ClickedFit())
      .children(
        h.svg
          .attrs({ width: "16", height: "16", viewBox: "0 0 16 16", "aria-hidden": "true" })
          .children(
            h.path.attrs({
              d: "M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10",
              fill: "none",
              stroke: "currentColor",
              "stroke-width": "1.5",
              "stroke-linecap": "round",
              "stroke-linejoin": "round",
            }),
          ),
      ),
    h.button
      .class("zb")
      .attr("aria-label", "zoom in")
      .attr("title", "Zoom in (+)")
      .on("click", M.ClickedZoomIn())
      .children("+"),
  );
};

/** What the drawing's marks mean: the edges, a plan box, the state colours, and the two counts. */
const Legend = (h: H) =>
  h.div
    .class("mlegend")
    .attr("aria-hidden", "true")
    .children(
      h.span.children(
        h.svg
          .attrs({ width: "26", height: "8" })
          .children(
            h.path.attrs({ d: "M1 4h19", stroke: "var(--ink3)", "stroke-width": "1.4" }),
            h.path.attrs({ d: "M19 1l5 3-5 3z", fill: "var(--ink3)" }),
          ),
        "blocks",
      ),
      h.span.children(
        h.svg.attrs({ width: "22", height: "8" }).children(
          h.path.attrs({
            d: "M1 4h20",
            stroke: "var(--teal)",
            "stroke-width": "1.4",
            "stroke-dasharray": "4 4",
          }),
        ),
        "related",
      ),
      h.span.children(
        h.svg.attrs({ width: "16", height: "10" }).children(
          h.rect.attrs({
            x: "1",
            y: "1",
            width: "14",
            height: "8",
            rx: "3",
            fill: "none",
            stroke: "var(--ink3)",
          }),
        ),
        "plan and its work",
      ),
      h.span.children(h.b.class("lk", "you"), "needs review"),
      h.span.children(h.b.class("lk", "agent"), "claimed"),
      h.span.children(h.b.class("lk", "ready"), "ready"),
      h.span.children(h.b.class("lk", "fin"), "closed, drawn smaller"),
      h.span.children(h.span.class("mono").children("+N"), "more inside"),
      h.span.children(h.span.class("mono").children("↗N"), "related outside"),
    );

/** The progress figure in a box's header: done work of all work under it, and open notes. */
const Progress = (h: H, index: ThingIndex, thing: ListThing) => {
  const { done, total, openNotes } = progressOf(index, thing.id);
  return [
    total > 0 &&
      h.span
        .key("pg")
        .class("pg")
        .attr("title", `${done} of ${total} done`)
        .children(
          h.i.class("pbar").children(h.i.style({ width: `${Math.round((done / total) * 100)}%` })),
          `${done}/${total}`,
        ),
    openNotes > 0 &&
      h.span
        .key("nt")
        .class("nt")
        .children(`${openNotes} ${openNotes === 1 ? "note" : "notes"}`),
  ];
};

const at = (rect: Rect) => ({
  left: `${rect.x}px`,
  top: `${rect.y}px`,
  width: `${rect.width}px`,
  height: `${rect.height}px`,
});

const arrow = "graph-arrow";
const arrowLit = "graph-arrow-lit";

/**
 * The drawing: boxes, then the edges over them, then the nodes. Built again
 * only when the graph, its layout, the trace or the pick changes, so panning
 * and zooming touch only the world's transform.
 */
const World = (
  h: H,
  graph: GraphModel,
  index: ThingIndex,
  layout: Layout,
  trace: Trace | null,
  picked: number | null,
  cur: number | null,
) => {
  const rect = (id: DrawnId) => layout.rects[String(id)];
  const path = (edge: GraphEdge, d: string, cross: boolean) => {
    const lit = trace?.edges.has(edge.id) === true;
    return h.path
      .key(edge.id)
      .class(edge.type === "relates_to" && "rel", cross && "cross", lit && "hl")
      .attrs({
        d,
        "data-edge": edge.id,
        ...(edge.type === "blocks" ? { "marker-end": `url(#${lit ? arrowLit : arrow})` } : {}),
      });
  };
  const paths = [
    ...graph.routed.flatMap((edge) => {
      const route = layout.routes[edge.id];
      return route === undefined ? [] : [path(edge, roundedPath(route), false)];
    }),
    ...graph.curves.flatMap((edge) => {
      const a = rect(edge.from);
      const b = rect(edge.to);
      return a === undefined || b === undefined ? [] : [path(edge, curveBetween(a, b), true)];
    }),
  ];
  const marker = (name: string, color: string) =>
    h.marker
      .attrs({
        id: name,
        viewBox: "0 0 8 8",
        refX: "7.5",
        refY: "4",
        markerWidth: "7",
        markerHeight: "7",
        orient: "auto-start-reverse",
      })
      .children(h.path.attrs({ d: "M0,0.5L8,4L0,7.5z", fill: color }));

  const boxes = [];
  const nodes = [];
  for (const [key, drawn] of graph.drawn) {
    const r = rect(key);
    if (r === undefined) continue;
    if (drawn.kind === "out") {
      boxes.push(
        h.div
          .key("out")
          .class("mbox", "out", trace !== null && "keep")
          .style(at(r))
          .children(
            h.div
              .class("mbh")
              .children(graph.focus === null ? "Outside" : `Outside R${graph.focus}`),
          ),
      );
      continue;
    }
    const thing = drawn.thing;
    const state = thingState(thing);
    const outRel = isClosed(thing) ? 0 : (graph.outRel.get(thing.id) ?? 0);
    const outRelMark =
      outRel > 0 &&
      h.span
        .key("rel")
        .class("mxr")
        .attr("title", `${outRel} related outside this graph: see Links`)
        .children(`↗${outRel}`);
    if (drawn.kind === "box") {
      boxes.push(
        h.div
          .key(`b${thing.id}`)
          .class(
            "mbox",
            `d${drawn.depth % 2}`,
            isClosed(thing) && "closed",
            thing.id === cur && "cur",
            trace?.boxes.has(thing.id) === true && "keep",
          )
          .style(at(r))
          .children(
            h.div.class("mbh").children(
              h.button
                .class("car")
                .attr("aria-label", `collapse R${thing.id}`)
                .attr("title", "Collapse")
                .on("click", M.ClickedExpand({ id: thing.id }))
                .children(Chevron(h, true)),
              StatusGlyph(h, state, 12),
              h.button
                .class("mbt", picked === thing.id && "pick")
                .attr("data-mn", String(thing.id))
                .attr("title", thing.title)
                .on("click", M.ClickedNode({ id: thing.id }))
                .on("dblclick", M.OpenedNode({ id: thing.id }))
                .children(thing.title),
              h.span.class("mono").children(`R${thing.id}`),
              h.span.class("sp"),
              outRelMark,
              Progress(h, index, thing),
            ),
          ),
      );
      continue;
    }
    const role = trace?.roles.get(thing.id);
    const closed = isClosed(thing);
    const tone = stateTone[state];
    const more = drawn.kind === "leaf" ? drawn.more : 0;
    const moreMark =
      more > 0 &&
      h.button
        .key("more")
        .class("mx")
        .attr("title", `Show the ${more} things under it`)
        .attr("aria-label", `expand R${thing.id}: ${more} inside`)
        .on("click", M.ClickedExpand({ id: thing.id }))
        .children(`+${more}`);
    const kept = graph.kept.has(thing.id);
    const node = h.div
      .key(`n${thing.id}`)
      .class(
        "mn",
        tone,
        thing.type === "note" && "note",
        closed && "fin",
        thing.status === "canceled" && "x",
        drawn.kind === "ext" && "ext",
        thing.id === cur && "cur",
        picked === thing.id && "pick",
        role,
      )
      .attr("role", "button")
      .attr("tabindex", "0")
      .attr("data-mn", String(thing.id))
      .attr(
        "aria-label",
        `R${thing.id} ${thing.title}, ${stateLabel[state]}${drawn.kind === "ext" ? ", outside" : ""}`,
      )
      .style(at(r))
      .on("click", M.ClickedNode({ id: thing.id }))
      .on("dblclick", M.OpenedNode({ id: thing.id }))
      .on(
        "keydown",
        ({ key }) =>
          key === "Enter"
            ? M.OpenedNode({ id: thing.id })
            : key === " "
              ? M.ClickedNode({ id: thing.id })
              : undefined,
        { preventDefault: true },
      );
    nodes.push(
      closed
        ? node
            .attr(
              "title",
              `R${thing.id} ${thing.title} · ${thing.status}${kept ? " · shown because it blocks open work" : ""}`,
            )
            .children(StatusGlyph(h, state, 12), h.span.class("mt").children(thing.title), moreMark)
        : node.children(
            h.span
              .class("mm")
              .children(
                StatusGlyph(h, state, 12),
                h.span.class("mono").children(`R${thing.id}`),
                thing.type === "note" && h.span.children(thing.subtype ?? "note"),
                drawn.kind === "ext" &&
                  thing.parent_ids?.[0] !== undefined &&
                  h.span.children(`in R${thing.parent_ids[0]}`),
                h.span.class("sp"),
                tone !== undefined && h.span.class("lbl", tone).children(stateLabel[state]),
                outRelMark,
                moreMark,
              ),
            h.span.class("mt").children(thing.title),
          ),
    );
  }
  return h.div
    .class("mlayer")
    .style({ width: `${layout.width}px`, height: `${layout.height}px` })
    .children(
      boxes,
      h.svg
        .class("medges")
        .attrs({
          width: String(layout.width),
          height: String(layout.height),
          "aria-hidden": "true",
        })
        .children(
          h.defs.children(marker(arrow, "var(--ink3)"), marker(arrowLit, "var(--ink)")),
          paths,
        ),
      nodes,
    );
};

/** The summary of the picked node: its state, title, summary and links, with Open and Graph from here. */
const Peek = (h: H, index: ThingIndex, thing: ListThing, focus: number | null) => {
  const state = thingState(thing);
  const tone = stateTone[state];
  const counts = [
    [blockers(index, thing.id).length, "blocked by"],
    [blocked(index, thing.id).length, "blocks"],
    [related(index, thing.id).length, "related"],
    [index.children(thing.id).length, "under it"],
  ] as const;
  const cx = counts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(" · ");
  const canFocus = containedIn(index, thing.id).length > 0 && thing.id !== focus;
  return h.div
    .class("mpeek")
    .attr("role", "region")
    .attr("aria-label", `R${thing.id} summary`)
    .children(
      h.div.children(
        h.span.class("badge", tone).children(StatusGlyph(h, state, 12), stateLabel[state]),
        " ",
        h.b(thing.title),
        " ",
        h.span.class("mono", "tid").children(`R${thing.id}`),
        thing.summary !== undefined && h.p(thing.summary),
        cx !== "" && h.div.class("cx").children(cx),
      ),
      h.div.class("btns").children(
        canFocus &&
          h.button
            .class("btn")
            .on("click", M.ClickedGraphFromHere({ id: thing.id }))
            .children("Graph from here"),
        h.button
          .class("btn", "pri")
          .on("click", M.ClickedOpen({ id: thing.id }))
          .children("Open"),
        h.button
          .class("ib")
          .attr("aria-label", "close the summary")
          .on("click", M.ClickedClosePeek())
          .children("✕"),
      ),
    );
};
