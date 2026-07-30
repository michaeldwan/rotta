import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_WIDTH,
  META_HEIGHT,
  NODE_BORDER_Y,
  NODE_HEIGHT,
  NODE_PADDING_Y,
  PITCH,
  STACK_GAP,
  STRIP_HEIGHT,
  STUB_WIDTH,
  centre,
  columnHeight,
  columnOffset,
  layoutLane,
  titleHeight,
} from "./layout";

// These tests pin the derivations, not a table of pixels. A test asserting
// `centre(2) === 236` passes just as well when the formula is a lookup table with
// three entries in it, and says nothing about the fourth node — which is exactly the
// failure the geometry is trying to avoid, since a hand-placed stub that misses its
// node looks close enough until someone measures it. So each assertion states the
// relationship the constants have to hold to each other, and the concrete design
// values appear only where the design itself fixes them.

describe("centre", () => {
  it("is half a node down, then one pitch per row", () => {
    expect(centre(0)).toBe(NODE_HEIGHT / 2);
    for (let n = 0; n < 8; n++) {
      expect(centre(n)).toBe(NODE_HEIGHT / 2 + n * PITCH);
    }
  });

  it("steps by exactly the pitch, so consecutive centres are a node plus a gap apart", () => {
    for (let n = 1; n < 8; n++) {
      expect(centre(n) - centre(n - 1)).toBe(NODE_HEIGHT + STACK_GAP);
    }
  });

  it("keeps every centre inside its own node's box", () => {
    // The nth node's box runs from n*PITCH to n*PITCH + NODE_HEIGHT. A stub at
    // centre(n) has to land inside it, or the connector misses the node.
    for (let n = 0; n < 8; n++) {
      const top = n * PITCH;
      expect(centre(n)).toBeGreaterThan(top);
      expect(centre(n)).toBeLessThan(top + NODE_HEIGHT);
    }
  });
});

describe("columnHeight", () => {
  it("is the nodes plus the gaps between them", () => {
    expect(columnHeight(0)).toBe(0);
    for (let n = 1; n < 8; n++) {
      expect(columnHeight(n)).toBe(n * NODE_HEIGHT + (n - 1) * STACK_GAP);
    }
  });

  it("grows by one pitch per node", () => {
    for (let n = 2; n < 8; n++) {
      expect(columnHeight(n) - columnHeight(n - 1)).toBe(PITCH);
    }
  });

  it("ends one half-node below the last centre, so the column bounds its own nodes", () => {
    for (let n = 1; n < 8; n++) {
      expect(columnHeight(n)).toBe(centre(n - 1) + NODE_HEIGHT / 2);
    }
  });
});

describe("columnOffset", () => {
  it("splits the leftover height evenly above and below", () => {
    const track = columnHeight(4);
    const content = columnHeight(2);
    expect(columnOffset(track, content)).toBe((track - content) / 2);
    // Which is what centres it: the space above equals the space below.
    const offset = columnOffset(track, content);
    expect(track - content - offset).toBe(offset);
  });

  it("is zero for a column that fills its track", () => {
    expect(columnOffset(columnHeight(3), columnHeight(3))).toBe(0);
  });

  it("never lifts a column above the top of its track", () => {
    expect(columnOffset(columnHeight(1), columnHeight(3))).toBe(0);
  });

  it("lands on whole pixels for any pair of columns", () => {
    // Both heights are k*NODE_HEIGHT + (k-1)*STACK_GAP, so their difference is a
    // multiple of the pitch and half of it is still an integer. Nothing in the lane
    // is ever positioned on a fraction of a pixel.
    for (let track = 1; track < 9; track++) {
      for (let content = 1; content <= track; content++) {
        expect(Number.isInteger(columnOffset(columnHeight(track), columnHeight(content)))).toBe(true);
      }
    }
  });
});

describe("titleHeight", () => {
  it("is the node minus its own padding and border when it carries no extras", () => {
    expect(titleHeight()).toBe(NODE_HEIGHT - NODE_PADDING_Y - NODE_BORDER_Y);
  });

  it("gives back exactly what each extra takes", () => {
    const plain = titleHeight();
    expect(plain - titleHeight({ strip: true })).toBe(STRIP_HEIGHT);
    expect(plain - titleHeight({ meta: true })).toBe(META_HEIGHT);
    expect(plain - titleHeight({ strip: true, meta: true })).toBe(STRIP_HEIGHT + META_HEIGHT);
  });

  it("leaves the node's content box exactly full whichever extras it carries", () => {
    // This is the property that stops titles clipping: title + extras + chrome is
    // always the node height, so no extra is ever pushed out of the box and no title
    // is ever cut short of the room it has.
    const content = NODE_HEIGHT - NODE_PADDING_Y - NODE_BORDER_Y;
    for (const strip of [false, true]) {
      for (const meta of [false, true]) {
        const extras = (strip ? STRIP_HEIGHT : 0) + (meta ? META_HEIGHT : 0);
        expect(titleHeight({ strip, meta }) + extras).toBe(content);
      }
    }
  });

  it("still fits whole lines of the design's 12.5/1.3 title", () => {
    // The design decides four lines plain and three with either extra. A derivation
    // that drifted far enough to change that answer is a design change, not a
    // refactor.
    const lineHeight = 12.5 * 1.3;
    expect(Math.floor(titleHeight() / lineHeight)).toBe(4);
    expect(Math.floor(titleHeight({ strip: true }) / lineHeight)).toBe(3);
    expect(Math.floor(titleHeight({ meta: true }) / lineHeight)).toBe(3);
  });
});

describe("layoutLane", () => {
  it("places an empty lane as nothing", () => {
    const lane = layoutLane([], []);
    expect(lane.columns).toEqual([]);
    expect(lane.track).toBe(0);
    expect(lane.connectors).toEqual([]);
  });

  it("puts independent siblings in one column, in the order handed in", () => {
    const lane = layoutLane(["a", "b", "c"], []);
    expect(lane.columns).toEqual([["a", "b", "c"]]);
    expect(lane.track).toBe(columnHeight(3));
    expect(lane.connectors).toEqual([]);
    expect(lane.placed.get("b")!.centreY).toBe(centre(1));
  });

  it("puts a chain in work order, one column per link", () => {
    const lane = layoutLane(
      ["a", "b", "c"],
      [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
      ],
    );
    expect(lane.columns).toEqual([["a"], ["b"], ["c"]]);
    // Every column is one node tall, so nothing is offset and every stub is on the
    // one centre.
    expect(lane.track).toBe(NODE_HEIGHT);
    // A chain has no fork, so every gutter is a single group at slot 0 — the
    // geometry a single-group gutter always had.
    expect(lane.connectors.every((c) => c.groups.length === 1)).toBe(true);
    expect(lane.connectors.every((c) => c.width === CONNECTOR_WIDTH)).toBe(true);
    expect(lane.connectors.map((c) => [c.groups[0].leftStubs, c.groups[0].rightStubs])).toEqual([
      [[centre(0)], [centre(0)]],
      [[centre(0)], [centre(0)]],
    ]);
    expect(lane.connectors.every((c) => c.groups[0].trunkX === STUB_WIDTH)).toBe(true);
    // A straight through-line needs no spine.
    expect(lane.connectors.every((c) => c.groups[0].trunk === null)).toBe(true);
  });

  it("ranks a node one column right of its furthest-right prerequisite", () => {
    // a → c and b → c, plus a → b: c must sit right of b, not beside it.
    const lane = layoutLane(
      ["a", "b", "c"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "c" },
      ],
    );
    expect(lane.columns).toEqual([["a"], ["b"], ["c"]]);
  });

  it("fans out to a column of targets, with every stub on a target centre", () => {
    const lane = layoutLane(
      ["a", "b", "c", "d"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "a", to: "d" },
      ],
    );
    expect(lane.columns).toEqual([["a"], ["b", "c", "d"]]);
    expect(lane.track).toBe(columnHeight(3));
    const [connector] = lane.connectors;
    // One source feeding three targets is one connected group, at slot 0 — the
    // gutter's width and trunk x do not move for a fan-out.
    expect(connector.groups).toHaveLength(1);
    expect(connector.width).toBe(CONNECTOR_WIDTH);
    const [group] = connector.groups;
    expect(group.trunkX).toBe(STUB_WIDTH);
    // The single source is centred in the taller track, so its stub sits at the
    // middle target's centre rather than at the top.
    expect(group.leftStubs).toEqual([lane.placed.get("a")!.centreY]);
    expect(group.leftStubs).toEqual([centre(1)]);
    expect(group.rightStubs).toEqual(["b", "c", "d"].map((id) => lane.placed.get(id)!.centreY));
    // The trunk spans the outermost stubs and nothing more.
    expect(group.trunk).toEqual({ top: centre(0), height: centre(2) - centre(0) });
  });

  it("fans in with every source stub on its own node centre", () => {
    const lane = layoutLane(
      ["a", "b", "c", "d"],
      [
        { from: "a", to: "d" },
        { from: "b", to: "d" },
        { from: "c", to: "d" },
      ],
    );
    expect(lane.columns).toEqual([["a", "b", "c"], ["d"]]);
    const [connector] = lane.connectors;
    expect(connector.groups).toHaveLength(1);
    const [group] = connector.groups;
    expect(group.leftStubs).toEqual(["a", "b", "c"].map((id) => lane.placed.get(id)!.centreY));
    expect(group.rightStubs).toEqual([lane.placed.get("d")!.centreY]);
  });

  it("centres a short middle column against the tallest one", () => {
    // A diamond: one, then two, then one. The design's worked example — a 2-node
    // column in a 3-node track — falls straight out of columnOffset.
    const lane = layoutLane(
      ["a", "b", "c", "d"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "d" },
        { from: "c", to: "d" },
      ],
    );
    expect(lane.columns).toEqual([["a"], ["b", "c"], ["d"]]);
    const offset = columnOffset(lane.track, columnHeight(2));
    expect(lane.placed.get("b")!.centreY).toBe(offset + centre(0));
    expect(lane.placed.get("c")!.centreY).toBe(offset + centre(1));
  });

  it("meets a node centre with every stub it draws", () => {
    // The property the whole module exists for: a stub position is always some
    // placed node's centre, in the column that stub's side belongs to.
    const lane = layoutLane(
      ["a", "b", "c", "d", "e"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "b", to: "d" },
        { from: "c", to: "d" },
        { from: "d", to: "e" },
      ],
    );
    const placed = [...lane.placed.values()];
    for (const connector of lane.connectors) {
      for (const group of connector.groups) {
        for (const top of group.leftStubs) {
          expect(placed.some((p) => p.column === connector.index && p.centreY === top)).toBe(true);
        }
        for (const top of group.rightStubs) {
          expect(placed.some((p) => p.column === connector.index + 1 && p.centreY === top)).toBe(true);
        }
      }
    }
  });

  it("draws a spanning edge as a pass-through rather than a stub against a column it misses", () => {
    // b → c → d ranks d at column 2, so a → d skips a gutter. It leaves a stub in the
    // gutter after a and arrives in the gutter before d; neither stub is placed
    // against a column the edge does not touch.
    const lane = layoutLane(
      ["a", "b", "c", "d"],
      [
        { from: "b", to: "c" },
        { from: "c", to: "d" },
        { from: "a", to: "d" },
      ],
    );
    expect(lane.columns).toEqual([["a", "b"], ["c"], ["d"]]);
    const [first, second] = lane.connectors;
    const firstStubs = first.groups.flatMap((g) => g.leftStubs);
    const secondRightStubs = second.groups.flatMap((g) => g.rightStubs);
    const secondLeftStubs = second.groups.flatMap((g) => g.leftStubs);
    // a's stub is in the first gutter, at a's own centre — the source it leaves.
    expect(firstStubs).toContain(lane.placed.get("a")!.centreY);
    // and d's is in the last one, at d's own centre — the target it arrives at.
    expect(secondRightStubs).toEqual([lane.placed.get("d")!.centreY]);
    // Nothing is drawn against the intervening column on a's behalf: the only left
    // stub in the second gutter is c's, from the c → d edge.
    expect(secondLeftStubs).toEqual([lane.placed.get("c")!.centreY]);
  });

  it("ignores an edge naming something outside the lane", () => {
    const lane = layoutLane(
      ["a"],
      [
        { from: "a", to: "elsewhere" },
        { from: "elsewhere", to: "a" },
      ],
    );
    expect(lane.columns).toEqual([["a"]]);
    expect(lane.connectors).toEqual([]);
  });

  it("terminates on a cycle, and leaves no empty column behind", () => {
    const lane = layoutLane(
      ["a", "b", "c"],
      [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
        { from: "c", to: "a" },
      ],
    );
    // Every node lands in exactly one column, and every column holds something — a
    // skipped rank would be a gap in the lane holding nothing.
    expect(lane.columns.flat().sort()).toEqual(["a", "b", "c"]);
    expect(lane.columns.every((column) => column.length > 0)).toBe(true);
  });

  it("leaves room for both stubs and the trunk in the connector's own width", () => {
    expect(STUB_WIDTH * 2).toBe(CONNECTOR_WIDTH);
  });

  // v2pmw4bky36q58cy: a gutter used to draw one trunk per gap, so two edge
  // groups that share no node merged into a single spine — a reader could not
  // tell D also blocks E from the drawing, only that some line ran through the
  // gutter. Grouping by connected component is what stops that: the drawing
  // says D blocks E and A blocks {B, C}, never anything wider.
  it("gives independent prerequisites at the same rank their own group, sharing no line", () => {
    // a and d are both roots (no incoming edges), landing in one column; their
    // targets b, c, e land in the next. a → b, a → c, d → e: two groups that
    // share no node, so nothing should draw a line between d and b or c.
    const lane = layoutLane(
      ["a", "d", "b", "c", "e"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "d", to: "e" },
      ],
    );
    expect(lane.columns).toEqual([["a", "d"], ["b", "c", "e"]]);
    const [connector] = lane.connectors;
    expect(connector.groups).toHaveLength(2);

    const aGroup = connector.groups.find((g) => g.leftStubs.includes(lane.placed.get("a")!.centreY))!;
    const dGroup = connector.groups.find((g) => g.leftStubs.includes(lane.placed.get("d")!.centreY))!;
    expect(aGroup).not.toBe(dGroup);
    expect(aGroup.rightStubs.sort((x, y) => x - y)).toEqual(
      ["b", "c"].map((id) => lane.placed.get(id)!.centreY).sort((x, y) => x - y),
    );
    expect(dGroup.rightStubs).toEqual([lane.placed.get("e")!.centreY]);
    // D's line never reaches b or c's centre.
    expect(dGroup.rightStubs).not.toContain(lane.placed.get("b")!.centreY);
    expect(dGroup.rightStubs).not.toContain(lane.placed.get("c")!.centreY);

    // a's group and d's group don't overlap vertically here (a is above d, b/c
    // are above e), so both still land at slot 0 — the ordinary shape costs
    // nothing extra.
    expect(aGroup.trunkX).toBe(dGroup.trunkX);
    expect(connector.width).toBe(CONNECTOR_WIDTH);
  });

  it("gives two vertically interleaved groups their own vertical line", () => {
    // a and c are both roots; a feeds b and d, c feeds e. Placing c between a's
    // own row and its targets' rows (a row 0, c row 1; b row 0, e row 1, d row
    // 2 in the target column) makes the two groups' vertical ranges overlap:
    // {a, b, d} spans centre(0)'s track position down to centre(2)'s, and {c,
    // e} sits inside that span. One shared x would draw c → e crossing through
    // a's spine, reading as though they touch.
    //
    // This only pins the two trunks to distinct x's — it does not claim the
    // drawn lines never appear to merge. They still can: assignSlots separates
    // groups vertically, not horizontally, so a group in a left slot still
    // crosses a right slot's x on its way to its own column (the known
    // limitation filed as kgbesaeta8w9eajg, documented above assignSlots).
    const lane = layoutLane(
      ["a", "c", "b", "e", "d"],
      [
        { from: "a", to: "b" },
        { from: "a", to: "d" },
        { from: "c", to: "e" },
      ],
    );
    expect(lane.columns).toEqual([["a", "c"], ["b", "e", "d"]]);
    const [connector] = lane.connectors;
    expect(connector.groups).toHaveLength(2);

    const acGroup = connector.groups.find((g) => g.leftStubs.includes(lane.placed.get("a")!.centreY))!;
    const ceGroup = connector.groups.find((g) => g.leftStubs.includes(lane.placed.get("c")!.centreY))!;
    expect(acGroup).not.toBe(ceGroup);

    // The two ranges genuinely overlap — this is the case a shared slot would
    // draw wrong.
    const acTops = [...acGroup.leftStubs, ...acGroup.rightStubs];
    const ceTops = [...ceGroup.leftStubs, ...ceGroup.rightStubs];
    const acRange = [Math.min(...acTops), Math.max(...acTops)];
    const ceRange = [Math.min(...ceTops), Math.max(...ceTops)];
    expect(ceRange[0]).toBeGreaterThanOrEqual(acRange[0]);
    expect(ceRange[1]).toBeLessThanOrEqual(acRange[1]);

    // Different slots, different x, and the gutter pays for the extra slot.
    expect(acGroup.trunkX).not.toBe(ceGroup.trunkX);
    expect(connector.width).toBeGreaterThan(CONNECTOR_WIDTH);
  });

  it("gives two groups that only touch — one's bottom exactly the other's top — different x too", () => {
    // n0 -> m1 and n1 -> m2, two edges sharing no node, so two groups. Centres
    // are 44/140/236: group {n0, m1} spans 44..140 and group {n1, m2} spans
    // 140..236 — they touch at 140 without overlapping. A non-strict overlap
    // test lets both land at slot 0, so their trunks meet at y=140 and read as
    // one unbroken line from 44 to 236 — n0 reaching m2 and n1 reaching m1,
    // neither of which is an edge that exists.
    const lane = layoutLane(
      ["n0", "n1", "n2", "m0", "m1", "m2"],
      [
        { from: "n0", to: "m1" },
        { from: "n1", to: "m2" },
      ],
    );
    const [connector] = lane.connectors;
    expect(connector.groups).toHaveLength(2);
    const n0Group = connector.groups.find((g) => g.leftStubs.includes(lane.placed.get("n0")!.centreY))!;
    const n1Group = connector.groups.find((g) => g.leftStubs.includes(lane.placed.get("n1")!.centreY))!;
    expect(n0Group).not.toBe(n1Group);
    // The ranges genuinely touch rather than overlap.
    expect(n0Group.trunk!.top + n0Group.trunk!.height).toBe(n1Group.trunk!.top);
    expect(n0Group.trunkX).not.toBe(n1Group.trunkX);
  });

  it("gives three pairwise-overlapping trunked groups three distinct slots", () => {
    // Three sources, each feeding a near and a far target: p0 -> q0/q3, p1 ->
    // q1/q4, p2 -> q2/q5. Their trunks stagger — {p0}'s spans q0's row through
    // q3's, {p1}'s spans q1's through q4's, {p2}'s spans q2's through q5's — so
    // every pair overlaps but no single range contains another. Two slots isn't
    // enough: by the time the third group is placed, both existing slots' last
    // group ends after this group's top, so the greedy loop must open a third.
    const lane = layoutLane(
      ["p0", "p1", "p2", "q0", "q1", "q2", "q3", "q4", "q5"],
      [
        { from: "p0", to: "q0" },
        { from: "p0", to: "q3" },
        { from: "p1", to: "q1" },
        { from: "p1", to: "q4" },
        { from: "p2", to: "q2" },
        { from: "p2", to: "q5" },
      ],
    );
    const [connector] = lane.connectors;
    expect(connector.groups).toHaveLength(3);

    const groupOf = (id: string) => connector.groups.find((g) => g.leftStubs.includes(lane.placed.get(id)!.centreY))!;
    const g0 = groupOf("p0");
    const g1 = groupOf("p1");
    const g2 = groupOf("p2");

    // Every pair of ranges genuinely overlaps — none is a plain non-overlapping
    // pair that two slots would already handle.
    const rangeOf = (g: (typeof connector.groups)[number]) => {
      const ys = [...g.leftStubs, ...g.rightStubs];
      return [Math.min(...ys), Math.max(...ys)];
    };
    const [r0, r1, r2] = [g0, g1, g2].map(rangeOf);
    expect(r1[0]).toBeLessThanOrEqual(r0[1]);
    expect(r2[0]).toBeLessThanOrEqual(r1[1]);

    // Three groups, three distinct trunks, and a gutter three slots wide.
    const trunkXs = new Set([g0.trunkX, g1.trunkX, g2.trunkX]);
    expect(trunkXs.size).toBe(3);
    expect(connector.width).toBe(STUB_WIDTH * 4);
  });

  it("keeps a trunkless group at slot 0 rather than paying for a line it never draws", () => {
    // p and z both feed r (a real trunk spanning p's and z's rows), r feeds t
    // one column over, and q's only presence in this gutter is a pass-through
    // stub on its way to t two columns over — a single point, no partner here,
    // so no line to merge with anything. q's row sits between p's and z's, so
    // its point falls inside {p, z}'s range: if a trunkless group competed for
    // slots like a trunked one, it would be pushed to a slot of its own and
    // widen the gutter for a line that is never drawn.
    const lane = layoutLane(
      ["p", "q", "z", "r", "t"],
      [
        { from: "p", to: "r" },
        { from: "z", to: "r" },
        { from: "r", to: "t" },
        { from: "q", to: "t" },
      ],
    );
    expect(lane.columns).toEqual([["p", "q", "z"], ["r"], ["t"]]);
    const [gutter] = lane.connectors;
    expect(gutter.groups).toHaveLength(2);

    const prGroup = gutter.groups.find((g) => g.leftStubs.includes(lane.placed.get("p")!.centreY))!;
    const qGroup = gutter.groups.find((g) => g.leftStubs.includes(lane.placed.get("q")!.centreY))!;
    expect(qGroup.trunk).toBeNull();
    // q's lone point genuinely falls inside {p, z}'s spanned range.
    expect(lane.placed.get("q")!.centreY).toBeGreaterThan(prGroup.trunk!.top);
    expect(lane.placed.get("q")!.centreY).toBeLessThan(prGroup.trunk!.top + prGroup.trunk!.height);

    // The trunkless group still sits at slot 0, and the gutter pays for
    // nothing extra.
    expect(qGroup.trunkX).toBe(STUB_WIDTH);
    expect(gutter.width).toBe(CONNECTOR_WIDTH);
  });
});

// A stylesheet cannot read a TS constant, so Graph.module.css writes the node's own
// heights out by hand. When the two drift, titles clip or a node's extras spill past
// its box — visible only to someone looking hard at a screenshot. These read the
// stylesheet and pin each copy to the constant it came from, so the drift fails here
// instead.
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

  it("declares the node box's height, gap and padding from the same numbers", () => {
    expect(css).toContain(`--node-h: ${NODE_HEIGHT}px`);
    expect(css).toContain(`--stack-gap: ${STACK_GAP}px`);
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
});
