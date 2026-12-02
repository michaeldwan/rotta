import { assert, describe, it } from "@effect/vitest";
import type { ListThing } from "#domain/Api";
import { indexThings } from "#domain/Thing";
import {
  buildGraph,
  closedHeight,
  focusFor,
  type GraphOptions,
  openHeight,
  traceOf,
} from "./model.ts";

const at = "2026-12-01T12:00:00Z";

type Links = {
  readonly blocks?: ReadonlyArray<number>;
  readonly relates_to?: ReadonlyArray<number>;
};

const thing = (id: number, fields: Partial<ListThing> = {}): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "task",
  status: "open",
  frontier: "blocked",
  updated_at: at,
  ...fields,
});

/** Things with their edges filled in both directions from `out`: id → its outgoing edges. */
const project = (
  things: ReadonlyArray<ListThing>,
  out: Readonly<Record<number, Links>> = {},
): ReadonlyArray<ListThing> => {
  const incoming = new Map<number, { blocks: Array<number>; relates_to: Array<number> }>();
  const into = (id: number) => {
    let entry = incoming.get(id);
    if (entry === undefined) {
      entry = { blocks: [], relates_to: [] };
      incoming.set(id, entry);
    }
    return entry;
  };
  for (const [from, links] of Object.entries(out)) {
    for (const to of links.blocks ?? []) into(to).blocks.push(Number(from));
    for (const to of links.relates_to ?? []) into(to).relates_to.push(Number(from));
  }
  return things.map((t) => {
    const o = out[t.id];
    const i = incoming.get(t.id);
    if (o === undefined && i === undefined) return t;
    return {
      ...t,
      edges: {
        ...(o === undefined ? {} : { outgoing: o }),
        ...(i === undefined ? {} : { incoming: i }),
      },
    };
  });
};

const shown: GraphOptions = { closed: true, related: true, expanded: new Map() };

// A plan (1) holding: a task chain 2 → 3, a nested open plan 4 holding 5 and
// 6, a closed plan 7 holding 8, and a note 9. Outside it: plan 20 with task
// 21, which blocks 5 and relates to 3; a root note 30.
const fixture = (out: Readonly<Record<number, Links>> = {}) =>
  indexThings(
    project(
      [
        thing(1, { type: "plan" }),
        thing(2, { parent_ids: [1], frontier: "ready" }),
        thing(3, { parent_ids: [1] }),
        thing(4, { type: "plan", parent_ids: [1] }),
        thing(5, { parent_ids: [4] }),
        thing(6, { parent_ids: [4], status: "done" }),
        thing(7, { type: "plan", parent_ids: [1], status: "done" }),
        thing(8, { parent_ids: [7], status: "done" }),
        thing(9, { type: "note", parent_ids: [1], frontier: "open" }),
        thing(20, { type: "plan" }),
        thing(21, { parent_ids: [20] }),
        thing(30, { type: "note", frontier: "open" }),
      ],
      { 2: { blocks: [3] }, 21: { blocks: [5], relates_to: [3] }, 3: { blocks: [5] }, ...out },
    ),
  );

const kinds = (graph: ReturnType<typeof buildGraph>) =>
  Object.fromEntries([...graph.drawn].map(([id, drawn]) => [String(id), drawn.kind]));

describe("buildGraph", () => {
  it("draws the focus and its open nested plans as boxes, the rest as nodes", () => {
    const graph = buildGraph(fixture(), 1, shown);
    assert.deepStrictEqual(kinds(graph), {
      "1": "box",
      "2": "leaf",
      "3": "leaf",
      "4": "box",
      "5": "leaf",
      "6": "leaf",
      "9": "leaf",
      "7": "leaf",
      out: "out",
      "21": "ext",
    });
    // A closed plan stays a node, with a count of what is under it.
    const closedPlan = graph.drawn.get(7);
    assert.strictEqual(closedPlan?.kind === "leaf" && closedPlan.more, 1);
  });

  it("orders a box: open work by dependency, then open notes, then closed things", () => {
    const graph = buildGraph(fixture(), 1, shown);
    const box = graph.elk.children?.find((node) => node.id === "n1");
    assert.deepStrictEqual(
      box?.children?.map((node) => node.id),
      ["n2", "n4", "n3", "n9", "n7"],
    );
    const closed = box?.children?.find((node) => node.id === "n7");
    const open = box?.children?.find((node) => node.id === "n2");
    assert.strictEqual(closed?.height, closedHeight);
    assert.strictEqual(open?.height, openHeight);
  });

  it("routes an edge between siblings and curves one between boxes, lifting it to keep order", () => {
    const graph = buildGraph(fixture(), 1, shown);
    assert.deepStrictEqual(
      graph.routed.map((edge) => edge.id),
      ["blocks:2:3"],
    );
    assert.deepStrictEqual(graph.curves.map((edge) => edge.id).toSorted(), [
      "blocks:21:5",
      "blocks:3:5",
    ]);
    const box = graph.elk.children?.find((node) => node.id === "n1");
    // 3 → 5 is lifted to 3 → 4 inside the focus box, where 3 and 4 are siblings.
    assert.deepStrictEqual(
      box?.edges?.map((edge) => [edge.id, edge.sources, edge.targets]),
      [
        ["blocks:2:3", ["n2"], ["n3"]],
        ["lift:3:4", ["n3"], ["n4"]],
      ],
    );
    // The outside blocker is lifted to the Outside box → the focus box, at the root.
    assert.deepStrictEqual(
      graph.elk.edges?.map((edge) => [edge.sources, edge.targets]),
      [[["nout"], ["n1"]]],
    );
  });

  it("puts outside blockers in the Outside box and counts related links that leave", () => {
    const graph = buildGraph(fixture(), 1, shown);
    const outside = graph.elk.children?.find((node) => node.id === "nout");
    assert.deepStrictEqual(
      outside?.children?.map((node) => node.id),
      ["n21"],
    );
    assert.deepStrictEqual([...graph.outRel], [[3, 1]]);
    assert.isFalse(graph.drawn.has(20));
  });

  it("leaves out what something inside blocks outside, and edges between a box and its contents", () => {
    const graph = buildGraph(fixture({ 5: { blocks: [21] }, 1: { blocks: [2] } }), 4, shown);
    const ids = [...graph.routed, ...graph.curves].map((edge) => edge.id).toSorted();
    // Around 4: 21 and 3 block 5 from outside; 5 blocking 21 isn't drawn.
    assert.deepStrictEqual(ids, ["blocks:21:5", "blocks:3:5"]);
    const whole = buildGraph(fixture({ 1: { blocks: [2] } }), 1, shown);
    assert.isFalse([...whole.routed, ...whole.curves].some((edge) => edge.id === "blocks:1:2"));
  });

  it("draws an edge to a collapsed plan when its end is inside it", () => {
    const graph = buildGraph(fixture(), 1, { ...shown, expanded: new Map([[4, false]]) });
    assert.strictEqual(graph.drawn.get(4)?.kind, "leaf");
    assert.isFalse(graph.drawn.has(5));
    assert.deepStrictEqual(
      graph.routed.map((edge) => edge.id),
      ["blocks:2:3", "blocks:3:4"],
    );
    assert.deepStrictEqual(
      graph.curves.map((edge) => edge.id),
      ["blocks:21:4"],
    );
  });

  it("without related links, draws none and counts none", () => {
    const graph = buildGraph(fixture({ 2: { blocks: [3], relates_to: [9] } }), 1, {
      ...shown,
      related: false,
    });
    assert.isFalse([...graph.routed, ...graph.curves].some((edge) => edge.type === "relates_to"));
    assert.strictEqual(graph.outRel.size, 0);
    const withThem = buildGraph(fixture({ 2: { blocks: [3], relates_to: [9] } }), 1, shown);
    assert.isTrue(withThem.routed.some((edge) => edge.id === "relates_to:2:9"));
  });

  it("with closed things hidden, keeps a closed prerequisite of open work, and nothing behind it", () => {
    const index = indexThings(
      project(
        [
          thing(1, { type: "plan" }),
          thing(2, { parent_ids: [1], status: "done" }),
          thing(3, { parent_ids: [1], status: "done" }),
          thing(4, { parent_ids: [1], frontier: "ready" }),
          thing(5, { parent_ids: [1], status: "canceled" }),
        ],
        { 3: { blocks: [2] }, 2: { blocks: [4] } },
      ),
    );
    const graph = buildGraph(index, 1, { ...shown, closed: false });
    assert.deepStrictEqual(kinds(graph), { "1": "box", "4": "leaf", "2": "leaf" });
    assert.deepStrictEqual([...graph.kept], [2]);
    assert.deepStrictEqual(
      graph.routed.map((edge) => edge.id),
      ["blocks:2:4"],
    );
    // Shown, every closed thing is drawn and none is kept.
    assert.strictEqual(buildGraph(index, 1, shown).kept.size, 0);
  });

  it("with closed things hidden, leaves out a closed blocker outside the focus", () => {
    const index = fixture();
    const closedOutside = indexThings(
      index.things.map((t) => (t.id === 21 ? { ...t, status: "done" as const } : t)),
    );
    const graph = buildGraph(closedOutside, 1, { ...shown, closed: false });
    assert.isFalse(graph.drawn.has("out"));
    assert.isFalse(graph.drawn.has(21));
  });

  it("draws every root plan, open first, as nodes, with edges between them", () => {
    const index = indexThings(
      project(
        [
          thing(1, { type: "plan", status: "done" }),
          thing(2, { type: "plan" }),
          thing(3, { parent_ids: [2] }),
          thing(4, { type: "plan" }),
          thing(5, { type: "note", frontier: "open" }),
        ],
        { 3: { blocks: [4] } },
      ),
    );
    const graph = buildGraph(index, null, shown);
    assert.deepStrictEqual(
      graph.elk.children?.map((node) => node.id),
      ["n2", "n4", "n1"],
    );
    assert.strictEqual(graph.drawn.get(2)?.kind, "leaf");
    assert.deepStrictEqual(
      graph.routed.map((edge) => edge.id),
      ["blocks:2:4"],
    );
    assert.isFalse(graph.drawn.has("out"));
  });

  it("draws a thing with two parents once, under its first", () => {
    const index = indexThings([
      thing(1, { type: "plan" }),
      thing(2, { type: "plan", parent_ids: [1] }),
      thing(3, { parent_ids: [1, 2] }),
      thing(4, { parent_ids: [2] }),
    ]);
    const graph = buildGraph(index, 1, shown);
    assert.strictEqual(graph.drawn.get(3)?.parent, 1);
    const box2 = graph.elk.children?.[0]?.children?.find((node) => node.id === "n2");
    assert.deepStrictEqual(
      box2?.children?.map((node) => node.id),
      ["n4"],
    );
  });
});

describe("focusFor", () => {
  it("is the thing when it has work under it, else the plan it sits in", () => {
    const index = fixture();
    assert.strictEqual(focusFor(index, 4), 4);
    assert.strictEqual(focusFor(index, 5), 4);
    assert.strictEqual(focusFor(index, 30), 30);
    assert.strictEqual(focusFor(index, 999), null);
  });
});

describe("traceOf", () => {
  it("lights what blocks a thing and what it blocks, through boxes, and what it relates to", () => {
    const index = fixture();
    const graph = buildGraph(index, 1, shown);
    const trace = traceOf(index, graph, 3);
    assert.deepStrictEqual(Object.fromEntries(trace.roles), {
      "3": "self",
      "2": "up",
      "5": "down",
      "21": "rl",
    });
    assert.deepStrictEqual([...trace.edges].toSorted(), ["blocks:2:3", "blocks:3:5"]);
    assert.deepStrictEqual([...trace.boxes].toSorted(), [1, 4, "out"].toSorted());
  });
});
