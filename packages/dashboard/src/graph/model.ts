import type { ElkExtendedEdge, ElkNode } from "elkjs/lib/elk-api.js";
import { isClosed, type ListThing, type ThingIndex } from "#domain/Thing";

// The graph's model: what is drawn and how ELK lays it out, from the project's
// things and nothing else. Pure: no DOM, no layout engine.
//
// A plan that is expanded is a box holding its work; everything else is a
// node. ELK lays out each box on its own (its default, SEPARATE_CHILDREN), so
// a `blocks` edge between two things in one box is routed by ELK, and an edge
// between things in different boxes is drawn as a curve after layout. For
// that curve, a "lifted" edge between the two boxes (or nodes) that hold its
// ends, at the level where they are siblings, keeps them in dependency order.
//
// Around a focus, things outside it that block something inside sit in the
// Outside box, and a `relates_to` link to something outside becomes a count
// on the node inside. The all-plans view draws root plans and nothing outside.
//
// Containment follows each thing's first parent, as the breadcrumb does, so a
// thing with two parents is drawn once.

/** A node's width, an open node's height, and a closed node's, which is drawn smaller. */
export const nodeWidth = 224;
export const openHeight = 74;
export const closedHeight = 36;

/** The things drawn: by thing id, plus `"out"` for the Outside box. */
export type DrawnId = number | "out";

export type Drawn =
  | {
      /** An expanded plan or task, holding its work. */
      readonly kind: "box";
      readonly id: number;
      readonly parent: number | null;
      readonly depth: number;
      readonly thing: ListThing;
    }
  | {
      /** A thing drawn as a node; `more` counts what is under it and not drawn (the +N marker). */
      readonly kind: "leaf";
      readonly id: number;
      readonly parent: number | null;
      readonly depth: number;
      readonly thing: ListThing;
      readonly more: number;
    }
  | {
      /** A thing outside the focus that blocks something inside, in the Outside box. */
      readonly kind: "ext";
      readonly id: number;
      readonly parent: "out";
      readonly thing: ListThing;
    }
  | { readonly kind: "out"; readonly parent: null };

export type EdgeType = "blocks" | "relates_to";

/** An edge as drawn, between the drawn things standing for its ends. */
export interface GraphEdge {
  /** Stable across layouts, so an old layout's route can be found while a new one runs. */
  readonly id: string;
  readonly from: DrawnId;
  readonly to: DrawnId;
  readonly type: EdgeType;
}

export interface GraphOptions {
  /** Draw done and canceled things. */
  readonly closed: boolean;
  /** Draw `relates_to` links, and count those that leave the focus. */
  readonly related: boolean;
  /** Plans the person expanded (true) or collapsed (false), over the default. */
  readonly expanded: ReadonlyMap<number, boolean>;
}

export interface GraphModel {
  /** The plan or task the graph is drawn around, or null for every root plan. */
  readonly focus: number | null;
  /** The graph ELK lays out: node ids are `n<id>` and `nout`. */
  readonly elk: ElkNode;
  /** What is drawn, in drawing order: each box before what it holds. */
  readonly drawn: ReadonlyMap<DrawnId, Drawn>;
  /** Edges between things in one box, which ELK routes. */
  readonly routed: ReadonlyArray<GraphEdge>;
  /** Edges between things in different boxes, drawn as curves after layout. */
  readonly curves: ReadonlyArray<GraphEdge>;
  /** For a thing inside the focus, how many `relates_to` links lead outside it (the ↗N marker). */
  readonly outRel: ReadonlyMap<number, number>;
  /** Closed things drawn although closed things are hidden, because they block open work (T970). */
  readonly kept: ReadonlySet<number>;
  /** The drawn thing standing for a thing: itself, or the nearest drawn box above it; null outside the graph. */
  readonly rep: (id: number) => number | null;
}

/** The ELK options of every box: layered, left to right, orthogonal routes, components packed. */
export const boxLayout: Readonly<Record<string, string>> = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.separateConnectedComponents": "true",
  "elk.aspectRatio": "2.2",
  "elk.spacing.nodeNode": "14",
  "elk.spacing.componentComponent": "18",
  "elk.layered.spacing.nodeNodeBetweenLayers": "44",
  "elk.layered.spacing.edgeNodeBetweenLayers": "14",
  "elk.spacing.edgeEdge": "8",
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.considerModelOrder.components": "MODEL_ORDER",
};

const none: ReadonlyArray<number> = [];
const blockersOf = (thing: ListThing | undefined) => thing?.edges?.incoming?.blocks ?? none;
const blocksOf = (thing: ListThing | undefined) => thing?.edges?.outgoing?.blocks ?? none;
const relatedOf = (thing: ListThing | undefined) => [
  ...new Set([
    ...(thing?.edges?.outgoing?.relates_to ?? none),
    ...(thing?.edges?.incoming?.relates_to ?? none),
  ]),
];
const isOpen = (thing: ListThing) => !isClosed(thing);
const firstParent = (thing: ListThing | undefined) => thing?.parent_ids?.[0];

/** What blocks a thing, by id: the other ends of its incoming `blocks` edges. */
export const blockers = (index: ThingIndex, id: number) => blockersOf(index.byId.get(id));
/** What a thing blocks, by id. */
export const blocked = (index: ThingIndex, id: number) => blocksOf(index.byId.get(id));
/** What a thing relates to, either way, by id. */
export const related = (index: ThingIndex, id: number) => relatedOf(index.byId.get(id));

/** The things a thing contains in the graph: its children whose first parent it is. */
export const containedIn = (index: ThingIndex, id: number): ReadonlyArray<ListThing> =>
  index.children(id).filter((child) => firstParent(child) === id);

/**
 * The thing the graph opened from a thing is drawn around: the thing itself
 * when it has work under it, else the plan or task it sits in.
 */
export const focusFor = (index: ThingIndex, id: number): number | null => {
  const thing = index.byId.get(id);
  if (thing === undefined) return null;
  if (containedIn(index, id).length > 0) return id;
  return firstParent(thing) ?? id;
};

/** Siblings in dependency order: what must finish first comes first, then by id. */
export const dependencyOrder = (things: ReadonlyArray<ListThing>): ReadonlyArray<ListThing> => {
  const ids = new Set(things.map((thing) => thing.id));
  const byId = new Map(things.map((thing) => [thing.id, thing]));
  const levels = new Map<number, number>();
  const level = (id: number, seen: Set<number>): number => {
    const known = levels.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    seen.add(id);
    const before = blockersOf(byId.get(id)).filter((other) => ids.has(other));
    const value = before.length === 0 ? 0 : 1 + Math.max(...before.map((x) => level(x, seen)));
    levels.set(id, value);
    return value;
  };
  return things.toSorted((a, b) => level(a.id, new Set()) - level(b.id, new Set()) || a.id - b.id);
};

const byNewest = (a: ListThing, b: ListThing) =>
  Date.parse(b.updated_at) - Date.parse(a.updated_at);

/** Every edge drawn, once: each thing's outgoing `blocks` and `relates_to`. */
const edgesOf = (things: ReadonlyArray<ListThing>) => {
  const out: Array<readonly [number, EdgeType, number]> = [];
  for (const thing of things) {
    for (const to of thing.edges?.outgoing?.blocks ?? none) out.push([thing.id, "blocks", to]);
    for (const to of thing.edges?.outgoing?.relates_to ?? none)
      out.push([thing.id, "relates_to", to]);
  }
  return out;
};

/** Builds the graph around `focus`, or of every root plan when it is null. */
export const buildGraph = (
  index: ThingIndex,
  focus: number | null,
  options: GraphOptions,
): GraphModel => {
  const overview = focus === null || !index.byId.has(focus);
  const focusId = overview ? null : focus;

  // The things inside the focus: it and everything it contains, at any depth.
  const inside = new Set<number>();
  if (focusId !== null) {
    const walk = (id: number) => {
      if (inside.has(id)) return;
      inside.add(id);
      for (const child of containedIn(index, id)) walk(child.id);
    };
    walk(focusId);
  }
  const inScope = (id: number) => overview || inside.has(id);

  // A closed thing stays drawn with closed things hidden when it blocks open
  // work in the graph, so a `blocks` chain keeps its upstream end. One hop:
  // what blocks a kept thing isn't kept for it.
  const kept = new Set<number>();
  const keepsClosed = (thing: ListThing) =>
    blocksOf(thing).some((id) => {
      const other = index.byId.get(id);
      return other !== undefined && isOpen(other) && inScope(id);
    });
  const visible = (thing: ListThing) => {
    if (isOpen(thing) || options.closed) return true;
    if (!keepsClosed(thing)) return false;
    kept.add(thing.id);
    return true;
  };

  const expandedByDefault = (thing: ListThing, depth: number) =>
    !overview && (depth === 0 || (depth === 1 && isOpen(thing) && thing.type === "plan"));
  const isExpanded = (thing: ListThing, depth: number) =>
    options.expanded.get(thing.id) ?? expandedByDefault(thing, depth);

  const drawn = new Map<DrawnId, Drawn>();
  const containers = new Map<DrawnId | null, ElkNode>();

  const build = (thing: ListThing, depth: number, parent: number | null): ElkNode => {
    const contents = containedIn(index, thing.id).filter(visible);
    if (contents.length > 0 && isExpanded(thing, depth)) {
      drawn.set(thing.id, { kind: "box", id: thing.id, parent, depth, thing });
      const work = contents.filter((k) => isOpen(k) && k.type !== "note");
      const notes = contents.filter((k) => isOpen(k) && k.type === "note").toSorted(byNewest);
      const closed = contents.filter(isClosed);
      const order = [...dependencyOrder(work), ...notes, ...dependencyOrder(closed)];
      const node: ElkNode = {
        id: `n${thing.id}`,
        layoutOptions: { ...boxLayout, "elk.padding": "[top=48,left=12,bottom=12,right=12]" },
        children: order.map((k) => build(k, depth + 1, thing.id)),
        edges: [],
      };
      containers.set(thing.id, node);
      return node;
    }
    drawn.set(thing.id, {
      kind: "leaf",
      id: thing.id,
      parent,
      depth,
      thing,
      more: contents.length,
    });
    return {
      id: `n${thing.id}`,
      width: nodeWidth,
      height: isOpen(thing) ? openHeight : closedHeight,
    };
  };

  const root: ElkNode = {
    id: "root",
    layoutOptions: {
      ...boxLayout,
      "elk.json.shapeCoords": "ROOT",
      "elk.json.edgeCoords": "ROOT",
      "elk.padding": "[top=12,left=12,bottom=12,right=12]",
      "elk.aspectRatio": overview ? "1.5" : "2.4",
    },
    children: [],
    edges: [],
  };
  containers.set(null, root);
  const rootChildren = root.children ?? [];
  if (focusId === null) {
    const roots = index.things
      .filter(
        (thing) =>
          thing.type === "plan" && (thing.parent_ids ?? none).length === 0 && visible(thing),
      )
      .toSorted((a, b) => Number(isClosed(a)) - Number(isClosed(b)) || a.id - b.id);
    for (const thing of roots) rootChildren.push(build(thing, 1, null));
  } else {
    const thing = index.byId.get(focusId);
    if (thing !== undefined) rootChildren.push(build(thing, 0, null));
  }

  const outside: ElkNode = {
    id: "nout",
    layoutOptions: {
      ...boxLayout,
      "elk.padding": "[top=36,left=12,bottom=12,right=12]",
      "elk.aspectRatio": "1",
    },
    children: [],
    edges: [],
  };
  const outsideNode = (thing: ListThing): number => {
    if (drawn.has(thing.id)) return thing.id;
    if (!drawn.has("out")) {
      drawn.set("out", { kind: "out", parent: null });
      containers.set("out", outside);
      rootChildren.push(outside);
    }
    drawn.set(thing.id, { kind: "ext", id: thing.id, parent: "out", thing });
    outside.children?.push({
      id: `n${thing.id}`,
      width: nodeWidth,
      height: isOpen(thing) ? openHeight : closedHeight,
    });
    return thing.id;
  };

  const rep = (id: number): number | null => {
    if (!inScope(id)) return null;
    let at: number | undefined = id;
    const seen = new Set<number>();
    while (at !== undefined && !drawn.has(at) && !seen.has(at)) {
      seen.add(at);
      at = firstParent(index.byId.get(at));
    }
    return at === undefined || !drawn.has(at) ? null : at;
  };
  const parentOf = (id: DrawnId): DrawnId | null => drawn.get(id)?.parent ?? null;
  const chainUp = (id: DrawnId): ReadonlyArray<DrawnId> => {
    const out: Array<DrawnId> = [];
    let at: DrawnId | null = id;
    while (at !== null) {
      out.unshift(at);
      at = parentOf(at);
    }
    return out;
  };

  const routed: Array<GraphEdge> = [];
  const curves: Array<GraphEdge> = [];
  const outRel = new Map<number, number>();
  const seen = new Set<string>();
  const lifted = new Set<string>();
  const elkEdges = (container: DrawnId | null) => containers.get(container)?.edges ?? [];
  const pushEdge = (container: DrawnId | null, edge: ElkExtendedEdge) =>
    elkEdges(container).push(edge);

  for (const [a, type, b] of edgesOf(index.things)) {
    if (type === "relates_to" && !options.related) continue;
    const from = index.byId.get(a);
    const to = index.byId.get(b);
    if (from === undefined || to === undefined) continue;
    let ra: DrawnId | null = rep(a);
    let rb: DrawnId | null = rep(b);
    if (ra === null && rb === null) continue;
    if (!options.closed && (isClosed(from) || isClosed(to))) {
      // With closed things hidden, only a kept prerequisite's edge to the
      // open work it blocks is drawn.
      const keptEdge = type === "blocks" && kept.has(a) && isOpen(to) && ra !== null && rb !== null;
      if (!keptEdge) continue;
    }
    if (overview && (ra === null || rb === null)) continue;
    if ((ra === null || rb === null) && type !== "blocks") {
      const end = (ra ?? rb) as number;
      outRel.set(end, (outRel.get(end) ?? 0) + 1);
      continue;
    }
    if (ra === null) ra = outsideNode(from);
    if (rb === null) {
      // Something inside blocking something outside isn't the graph's to show.
      continue;
    }
    if (ra === rb) continue;
    const ca = chainUp(ra);
    const cb = chainUp(rb);
    if (ca.includes(rb) || cb.includes(ra)) continue;
    const key =
      type === "relates_to"
        ? `relates_to:${[ra, rb].map(String).toSorted().join(":")}`
        : `blocks:${ra}:${rb}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const edge: GraphEdge = { id: key, from: ra, to: rb, type };
    const pa = parentOf(ra);
    const pb = parentOf(rb);
    if (pa === pb) {
      pushEdge(pa, { id: key, sources: [`n${ra}`], targets: [`n${rb}`] });
      routed.push(edge);
      continue;
    }
    curves.push(edge);
    let i = 0;
    while (i < ca.length && i < cb.length && ca[i] === cb[i]) i++;
    const la = ca[i];
    const lb = cb[i];
    const lca = i > 0 ? (ca[i - 1] ?? null) : null;
    if (
      la !== undefined &&
      lb !== undefined &&
      (type === "blocks" || lca === null) &&
      !lifted.has(`${la}>${lb}`) &&
      !lifted.has(`${lb}>${la}`)
    ) {
      lifted.add(`${la}>${lb}`);
      pushEdge(lca, { id: `lift:${la}:${lb}`, sources: [`n${la}`], targets: [`n${lb}`] });
    }
  }

  for (const id of kept) if (!drawn.has(id)) kept.delete(id);
  return { focus: focusId, elk: root, drawn, routed, curves, outRel, kept, rep };
};

// ---------------------------------------------------------------------------
// The trace: what blocks a thing and what it blocks
// ---------------------------------------------------------------------------

/** How a drawn thing relates to the traced one: itself, upstream, downstream, or related. */
export type TraceRole = "self" | "up" | "down" | "rl";

export interface Trace {
  /** The traced thing and every drawn thing standing for what it waits on, unblocks or relates to. */
  readonly roles: ReadonlyMap<DrawnId, TraceRole>;
  /** Boxes kept bright: those holding a traced thing, and traced boxes. */
  readonly boxes: ReadonlySet<DrawnId>;
  /** The edges on the traced paths, by id. */
  readonly edges: ReadonlySet<string>;
}

/**
 * Traces a thing through the graph: everything that blocks it, transitively
 * (upstream), everything it blocks (downstream), and what it relates to,
 * each shown by the drawn thing standing for it.
 */
export const traceOf = (index: ThingIndex, graph: GraphModel, id: number): Trace => {
  const reach = (start: number, next: (id: number) => ReadonlyArray<number>) => {
    const out = new Set<number>();
    const stack = [...next(start)];
    while (stack.length > 0) {
      const at = stack.pop() as number;
      if (out.has(at)) continue;
      out.add(at);
      stack.push(...next(at));
    }
    return out;
  };
  const shown = (x: number): DrawnId | null => graph.rep(x) ?? (graph.drawn.has(x) ? x : null);
  const roles = new Map<DrawnId, TraceRole>([[shown(id) ?? id, "self"]]);
  const put = (ids: Iterable<number>, role: TraceRole) => {
    for (const x of ids) {
      const r = shown(x);
      if (r !== null && !roles.has(r)) roles.set(r, role);
    }
  };
  put(
    reach(id, (x) => blockers(index, x)),
    "up",
  );
  put(
    reach(id, (x) => blocked(index, x)),
    "down",
  );
  put(related(index, id), "rl");

  const boxes = new Set<DrawnId>();
  for (const r of roles.keys()) {
    if (graph.drawn.get(r)?.kind === "box") boxes.add(r);
    let parent = graph.drawn.get(r)?.parent ?? null;
    while (parent !== null) {
      boxes.add(parent);
      parent = graph.drawn.get(parent)?.parent ?? null;
    }
  }

  const self = shown(id) ?? id;
  const edges = new Set<string>();
  for (const edge of [...graph.routed, ...graph.curves]) {
    if (edge.type === "relates_to") {
      if (edge.from === self || edge.to === self) edges.add(edge.id);
      continue;
    }
    const a = roles.get(edge.from);
    const b = roles.get(edge.to);
    if (a === undefined || b === undefined) continue;
    const upstream = a !== "down" && b !== "down" && a !== "rl" && b !== "rl";
    const downstream = a !== "up" && b !== "up" && a !== "rl" && b !== "rl";
    if (upstream || downstream) edges.add(edge.id);
  }
  return { roles, boxes, edges };
};

// ---------------------------------------------------------------------------
// The layout's signature
// ---------------------------------------------------------------------------

/** A short hash of a string (FNV-1a, 32 bits), as hex. */
export const hashText = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};
