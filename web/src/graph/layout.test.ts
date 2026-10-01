import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tid, tname } from "../fixtureIds";
import {
  GRID_MAX_COLUMNS,
  META_HEIGHT,
  NODE_BORDER_Y,
  NODE_HEIGHT,
  NODE_PADDING_Y,
  NODE_SEP,
  NODE_WIDTH,
  STRIP_HEIGHT,
  TITLE_LINE_HEIGHT,
  edgePath,
  gridColumns,
  layoutLane,
  titleHeight,
  titleLines,
} from "./layout";

// dagre owns ranking, ordering and routing, so these tests do not re-derive its
// arithmetic — asserting an exact x for a node would pin dagre's version of the
// answer, not this module's behaviour. What they pin is what this module decides:
// the node metrics the stylesheet has to match, the sequenced/loose split, the grid
// shape, and the invariants a caller relies on — one point list per edge, every node
// inside the reported bounds, coordinates given as top-left corners.

describe("titleHeight", () => {
  it("takes the node's own chrome off the box", () => {
    expect(titleHeight()).toBe(NODE_HEIGHT - NODE_PADDING_Y - NODE_BORDER_Y);
  });

  it("gives up a row to each extra the node carries", () => {
    expect(titleHeight({ strip: true })).toBe(titleHeight() - STRIP_HEIGHT);
    expect(titleHeight({ meta: true })).toBe(titleHeight() - META_HEIGHT);
    expect(titleHeight({ strip: true, meta: true })).toBe(
      titleHeight() - STRIP_HEIGHT - META_HEIGHT,
    );
  });
});

describe("titleLines", () => {
  it("clamps to whole lines, so a title never ends mid-line-box", () => {
    for (const extras of [{}, { strip: true }, { meta: true }, { strip: true, meta: true }]) {
      const lines = titleLines(extras);
      expect(lines).toBe(Math.max(1, Math.floor(titleHeight(extras) / TITLE_LINE_HEIGHT)));
    }
  });

  it("always leaves at least one line", () => {
    expect(titleLines({ strip: true, meta: true })).toBeGreaterThanOrEqual(1);
  });
});

describe("gridColumns", () => {
  it("stays roughly square rather than running to a strip", () => {
    // The failure this replaces: everything in one column, which made a plan with
    // ten undecomposed children stand taller than the pane.
    for (const n of [2, 5, 9, 16, 25]) {
      const cols = gridColumns(n);
      expect(cols).toBeGreaterThan(1);
      expect(Math.ceil(n / cols)).toBeLessThanOrEqual(cols);
    }
  });

  it("never runs wider than the cap", () => {
    expect(gridColumns(400)).toBe(GRID_MAX_COLUMNS);
  });

  it("never opens a column with nothing to put in it", () => {
    // Rounding up from √n overshoots at the bottom of the range: one member came out
    // as two columns, so the lane reported width for a column holding nothing.
    expect(gridColumns(1)).toBe(1);
    for (const n of [1, 2, 3]) expect(gridColumns(n)).toBeLessThanOrEqual(n);
  });

  it("has nothing to lay out for an empty set", () => {
    expect(gridColumns(0)).toBe(0);
  });
});

describe("layoutLane", () => {
  // The lane takes thing ids; these tests name them, through tid.
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`);
  const lay = (names: string[], edges: { from: string; to: string }[]) =>
    layoutLane(
      names.map(tid),
      edges.map((e) => ({ from: tid(e.from), to: tid(e.to) })),
    );
  const at = (lane: ReturnType<typeof layoutLane>, name: string) =>
    lane.nodes.find((n) => n.id === tid(name))!;

  it("lays an empty lane out as nothing", () => {
    const lane = lay([], []);
    expect(lane.nodes).toEqual([]);
    expect(lane.edges).toEqual([]);
    expect(lane.width).toBe(0);
    expect(lane.height).toBe(0);
  });

  it("places every member exactly once, whatever the edges", () => {
    const lane = lay(ids(7), [
      { from: "n0", to: "n1" },
      { from: "n1", to: "n2" },
    ]);
    expect(lane.nodes.map((n) => tname(n.id)).sort()).toEqual(ids(7).sort());
  });

  it("puts a chain in work order, left to right", () => {
    const lane = lay(
      ["a", "b", "c"],
      [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
      ],
    );
    expect(at(lane, "a").x).toBeLessThan(at(lane, "b").x);
    expect(at(lane, "b").x).toBeLessThan(at(lane, "c").x);
  });

  it("gives a fan-out's targets the same rank", () => {
    const lane = lay(
      ["a", "b", "c"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
      ],
    );
    expect(at(lane, "b").x).toBe(at(lane, "c").x);
    expect(at(lane, "b").y).not.toBe(at(lane, "c").y);
  });

  it("draws one point list per edge and never shares a stroke", () => {
    // The property the hand-drawn connectors could not hold: a group of connected
    // edges shared one trunk, so a->b, a->c, d->c drew the line d->b as well.
    const lane = lay(
      ["a", "b", "c", "d"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "d", to: "c" },
      ],
    );
    expect(lane.edges.map((e) => `${tname(e.from)}->${tname(e.to)}`).sort()).toEqual([
      "a->b",
      "a->c",
      "d->c",
    ]);
    for (const edge of lane.edges) expect(edge.points.length).toBeGreaterThanOrEqual(2);
  });

  it("ignores an edge naming something outside the lane, and a self-edge", () => {
    const lane = lay(
      ["a", "b"],
      [
        { from: "a", to: "elsewhere" },
        { from: "a", to: "a" },
      ],
    );
    expect(lane.edges).toEqual([]);
    // Neither edge sequences anything, so both members are loose and lay out as a
    // one-row grid.
    expect(lane.nodes.map((n) => n.y)).toEqual([0, 0]);
  });

  it("grids the members nothing has sequenced instead of stacking them", () => {
    const lane = lay(ids(9), []);
    expect(new Set(lane.nodes.map((n) => n.y)).size).toBeGreaterThan(1);
    expect(new Set(lane.nodes.map((n) => n.x)).size).toBeGreaterThan(1);
    expect(lane.height).toBeLessThan(9 * NODE_HEIGHT);
  });

  it("grids the loose members even when some siblings are sequenced", () => {
    // The bug this exists for: the old layout chose ranks-or-grid for the whole lane
    // on whether it held any edge at all, so one `blocks` edge among many children
    // turned wrapping off for all the rest and piled them into a single column.
    const members = ids(12);
    const lane = lay(members, [{ from: "n0", to: "n1" }]);
    const loose = lane.nodes.filter((n) => n.id !== tid("n0") && n.id !== tid("n1"));
    expect(new Set(loose.map((n) => n.x)).size).toBeGreaterThan(1);
    expect(lane.height).toBeLessThan(members.length * NODE_HEIGHT);
  });

  it("keeps the sequenced part clear of the loose one", () => {
    const lane = lay(["a", "b", "x", "y"], [{ from: "a", to: "b" }]);
    const rankedBottom = Math.max(
      at(lane, "a").y + at(lane, "a").height,
      at(lane, "b").y + at(lane, "b").height,
    );
    expect(at(lane, "x").y).toBeGreaterThanOrEqual(rankedBottom);
    expect(at(lane, "y").y).toBeGreaterThanOrEqual(rankedBottom);
  });

  it("reports a width the nodes actually fill", () => {
    // Bounds that merely contain the nodes are not enough: the canvas scales the
    // drawing to fit the width the lane reports, so width nothing occupies is width
    // every node is shrunk to make room for. A single-child plan was reporting 374px
    // for a 180px node and drawing it at half scale in a half-empty box.
    for (const n of [1, 2, 3, 5, 9]) {
      const lane = lay(ids(n), []);
      const occupied = Math.max(...lane.nodes.map((node) => node.x + node.width));
      expect(lane.width, `${n} loose members`).toBe(occupied);
    }
  });

  it("reports bounds that actually contain every node", () => {
    // The component draws the lane into a viewBox of exactly these bounds and scales
    // that to fit, so a node outside them is a node drawn off the canvas.
    const cases: { from: string; to: string }[][] = [
      [],
      [{ from: "n0", to: "n3" }],
      [
        { from: "n0", to: "n1" },
        { from: "n1", to: "n4" },
      ],
    ];
    for (const edges of cases) {
      const lane = lay(ids(6), edges);
      for (const n of lane.nodes) {
        expect(n.x).toBeGreaterThanOrEqual(0);
        expect(n.y).toBeGreaterThanOrEqual(0);
        expect(n.x + n.width).toBeLessThanOrEqual(lane.width + 0.5);
        expect(n.y + n.height).toBeLessThanOrEqual(lane.height + 0.5);
      }
    }
  });

  it("reports x/y as the node's top-left, at the size it told dagre", () => {
    const lane = lay(["only"], []);
    expect(lane.nodes[0]).toMatchObject({ x: 0, y: 0, width: NODE_WIDTH, height: NODE_HEIGHT });
  });

  it("lays a two-member grid out one gap apart", () => {
    const lane = lay(["a", "b"], []);
    expect(at(lane, "b").x - at(lane, "a").x).toBe(NODE_WIDTH + NODE_SEP);
  });

  it("does not hang on a cycle", () => {
    const lane = lay(
      ["a", "b", "c"],
      [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
        { from: "c", to: "a" },
      ],
    );
    expect(lane.nodes).toHaveLength(3);
  });
});

describe("edgePath", () => {
  it("draws nothing for no points", () => {
    expect(edgePath([])).toBe("");
  });

  it("draws a straight line between two points", () => {
    expect(
      edgePath([
        { x: 0, y: 0 },
        { x: 10, y: 4 },
      ]),
    ).toBe("M0,0L10,4");
  });

  it("keeps both endpoints exact through the smoothing", () => {
    // The endpoints sit on the node boundaries the edge has to meet, so rounding the
    // corners must not move them.
    const d = edgePath([
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 0 },
      { x: 30, y: 30 },
    ]);
    expect(d.startsWith("M0,0")).toBe(true);
    expect(d.endsWith("L30,30")).toBe(true);
  });

  it("curves through every interior point", () => {
    const d = edgePath([
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 0 },
      { x: 30, y: 30 },
    ]);
    expect(d.match(/Q/g)).toHaveLength(2);
  });
});

describe("the stylesheet's copy of the geometry", () => {
  const css = readFileSync(new URL("../components/Graph.module.css", import.meta.url), "utf8");

  // ruleBody returns the declarations inside one class's rule, so a height can be
  // pinned to the rule it belongs to rather than to the first match anywhere in the
  // file. It takes the bare class name and writes the dot itself; a caller passing the
  // selector would leave the escaping ambiguous. It throws rather than returning empty,
  // so renaming a class here fails loudly instead of silently asserting nothing.
  // The `m` flag plus `^` pins the match to a rule that starts its own line, so the
  // class's own rule is read and not a compound selector that happens to end in it
  // (`.flank .node { … }` would otherwise match `.node`).
  function ruleBody(className: string): string {
    const match = css.match(new RegExp(`^\\.${className}\\s*\\{([^}]*)\\}`, "m"));
    if (!match) throw new Error(`Graph.module.css has no .${className} rule`);
    return match[1];
  }

  it("declares the node box at the size layout.ts hands dagre", () => {
    // dagre places nodes at the size it is told, and routes every edge to that
    // boundary. A stylesheet drawing them at a different size puts every edge short
    // or long of the node it meets — close enough to miss until someone measures.
    expect(css).toContain(`--node-w: ${NODE_WIDTH}px`);
    expect(css).toContain(`--node-h: ${NODE_HEIGHT}px`);
    // Padding is a per-side value; layout.ts subtracts both sides.
    expect(css).toContain(`--node-pad-y: ${NODE_PADDING_Y / 2}px`);
  });

  it("gives the node the border width titleHeight subtracts", () => {
    expect(ruleBody("node")).toContain(`border: ${NODE_BORDER_Y / 2}px solid`);
  });

  it("holds each extra to the height it is budgeted", () => {
    expect(ruleBody("strip")).toContain(`height: ${STRIP_HEIGHT}px`);
    expect(ruleBody("meta")).toContain(`height: ${META_HEIGHT}px`);
  });

  it("takes the title's line height from the rule that renders it", () => {
    // titleLines divides by TITLE_LINE_HEIGHT, so a font-size or line-height edit
    // that didn't come with it would clamp the title to the wrong number of lines.
    const title = ruleBody("nodeTitle");
    expect(title).toContain("font-size: 12.5px");
    expect(title).toContain("line-height: 1.3");
    expect(title).toContain("line-clamp: var(--title-lines)");
    expect(TITLE_LINE_HEIGHT).toBe(12.5 * 1.3);
  });

  it("lets the box shrink so its lane can be fitted into what is left", () => {
    // A flex item's default minimum is its content width. Without min-width: 0 the
    // box refuses to shrink, the frame never measures narrower than the lane, the fit
    // is always 1 — and that is the old overflow behaviour with extra steps.
    const box = ruleBody("box");
    expect(box).toContain("min-width: 0");
    expect(box).toMatch(/flex:\s*1 1 auto/);
  });

  it("scales the canvas by transform, out of flow, and clips it", () => {
    // Three rules that only work together, and the bug they replace was invisible to
    // measurement — layout reported the scaled geometry correctly in both engines
    // while paint drew every node full size.
    //
    // A CSS transform is the only scaling that reaches the HTML inside a
    // foreignObject; a viewBox scale does not, in Chromium or WebKit. A transform
    // contributes nothing to layout, so the SVG has to leave the flow or its
    // unscaled natural width (1794px on this repo's biggest plan) sizes the column
    // and the pane overflows sideways. And the frame has to clip, because the SVG
    // still paints at its natural size outside the height the fit reserved.
    //
    // jsdom does not paint, so this is as close as a unit test gets: it fails if any
    // of the three is dropped, which is what a well-meaning revert would do.
    const svg = ruleBody("svg");
    expect(svg).toContain("position: absolute");
    expect(svg).toContain("transform-origin: 0 0");
    expect(svg).not.toContain("overflow: visible");
    expect(ruleBody("canvas")).toContain("overflow: hidden");
  });
});
