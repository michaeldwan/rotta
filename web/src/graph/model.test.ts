import { describe, expect, it } from "vitest";
import type { EdgeType, Forest, FrontierReason, Thing, TreeNode } from "../types";
import { titleHeight } from "./layout";
import { blockedFromOutside, buildGraph, buildNodeModel } from "./model";
import { tid, tname, type Draft } from "../fixtureIds";

function thing(over: Partial<Thing> & { id: number }): Thing {
  return {
    title: tname(over.id),
    body: "",
    status: "open",
    type: "task",
    frontier: "blocked",
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-01T00:00:00.000Z",
    ...over,
  } as Thing;
}

function node(t: Thing, children: TreeNode[] = []): TreeNode {
  return { thing: t, children };
}

function ref(t: Thing) {
  return { id: t.id, title: t.title, status: t.status };
}

function push(
  t: Thing,
  direction: "incoming" | "outgoing",
  type: EdgeType,
  entry: ReturnType<typeof ref>,
): void {
  const edges = ((t as Draft<Thing>).edges ??= {});
  const side = (edges[direction] ??= {});
  (side[type] ??= []).push(entry);
}

function blocks(from: Thing, to: Thing): void {
  push(from, "outgoing", "blocks", ref(to));
  push(to, "incoming", "blocks", ref(from));
}

function contains(parent: Thing, child: Thing): void {
  push(child, "outgoing", "child_of", ref(parent));
}

// The `blocker outside the plan` meta line is the graph's own derivation, and the
// only place the dashboard asks *why* something is blocked. Getting the
// classification wrong is not a corner case — a membership test applied to every
// reason type would mark most nodes as blocked from outside, because the reasons that
// dominate a real plan (ancestor_unapproved, goal_unapproved) name things a
// membership test can never find.
describe("blockedFromOutside", () => {
  const inside = new Set(["me", "sibling", "a-child-of-my-sibling"].map(tid));
  const reasons = (...pairs: [FrontierReason["type"], string][]) =>
    thing({
      id: tid("me"),
      frontier_reasons: pairs.map(([type, name]) => ({ type, thing_id: tid(name) })),
    });

  it("marks an ancestor_blocker without testing membership", () => {
    // The reason names the blocker to go land. It gates a live child_of ancestor's
    // whole subtree, so it is outside this plan by construction — even if the id
    // happened to be in the set.
    expect(blockedFromOutside(reasons(["ancestor_blocker", "elsewhere"]), inside)).toBe(true);
    expect(blockedFromOutside(reasons(["ancestor_blocker", "sibling"]), inside)).toBe(true);
  });

  it("does NOT mark ancestor_unapproved — the reason names the ancestor plan", () => {
    // The trap. The ancestor plan is never inside this node's own subtree, so a
    // membership test reads it as outside and marks a node waiting on its parent's
    // goals as snagged on something external.
    expect(blockedFromOutside(reasons(["ancestor_unapproved", "the-parent-plan"]), inside)).toBe(
      false,
    );
  });

  it("does NOT mark goal_unapproved — the reason names a goal's number, not a thing", () => {
    // A node blocked only by its own unsettled goals is not blocked from outside,
    // whatever thing id the goal's number happens to equal.
    const goal = (n: number) =>
      thing({ id: tid("me"), frontier_reasons: [{ type: "goal_unapproved", thing_id: n }] });
    expect(blockedFromOutside(goal(1), inside)).toBe(false);
    expect(blockedFromOutside(goal(999), inside)).toBe(false);
  });

  it("does NOT mark the routine reasons", () => {
    expect(blockedFromOutside(reasons(["no_goals", "me"]), inside)).toBe(false);
    expect(blockedFromOutside(reasons(["open_child", "sibling"]), inside)).toBe(false);
    expect(blockedFromOutside(reasons(["unplanned_child", "sibling"]), inside)).toBe(false);
    expect(blockedFromOutside(reasons(["open_descendant", "sibling"]), inside)).toBe(false);
  });

  it("marks an open_blocker only when the blocker is not in the plan", () => {
    expect(blockedFromOutside(reasons(["open_blocker", "sibling"]), inside)).toBe(false);
    expect(blockedFromOutside(reasons(["open_blocker", "a-child-of-my-sibling"]), inside)).toBe(
      false,
    );
    expect(blockedFromOutside(reasons(["open_blocker", "somewhere-else"]), inside)).toBe(true);
  });

  it("marks a mixed set when any one reason is an outside blocker", () => {
    expect(
      blockedFromOutside(
        reasons(["goal_unapproved", "a-goal-id"], ["ancestor_blocker", "elsewhere"]),
        inside,
      ),
    ).toBe(true);
  });

  it("does not mark a thing with no reasons at all", () => {
    expect(blockedFromOutside(thing({ id: tid("me") }), inside)).toBe(false);
  });
});

describe("buildNodeModel", () => {
  it("puts the snag line on a node blocked from outside and nothing on one that isn't", () => {
    const snagged = node(
      thing({
        id: tid("x"),
        frontier_reasons: [{ type: "ancestor_blocker", thing_id: tid("elsewhere") }],
      }),
    );
    expect(buildNodeModel(snagged).meta).toEqual({
      text: "blocker outside the plan",
      tone: "snag",
      hatched: false,
    });
    expect(buildNodeModel(snagged).chip?.glyph).toBe("!");

    const unsettled = node(
      thing({ id: tid("y"), frontier_reasons: [{ type: "goal_unapproved", thing_id: tid("g1") }] }),
    );
    expect(buildNodeModel(unsettled).meta).toBeNull();
    // Queued behind its own goals: no chip, no colour. That is the design's point.
    expect(buildNodeModel(unsettled).chip).toBeNull();
  });

  it("names the state in the model's own word, for the hover", () => {
    expect(buildNodeModel(node(thing({ id: tid("r"), frontier: "ready" }))).chip?.word).toBe(
      "ready",
    );
    expect(
      buildNodeModel(node(thing({ id: tid("c"), frontier: "ready", claimed: true }))).chip?.word,
    ).toBe("claimed");
    expect(buildNodeModel(node(thing({ id: tid("v"), frontier: "reviewable" }))).chip?.word).toBe(
      "reviewable",
    );
    expect(
      buildNodeModel(node(thing({ id: tid("d"), status: "done", frontier: "done" }))).chip?.word,
    ).toBe("done");
  });

  // The tone drives the node's border and tint AND the chip's colour, which is the
  // whole reason it is one field: a state cannot end up with a border saying one thing
  // and a chip saying another. Asserting the chip alone would let a swap slip through.
  it("gives every state its own tone", () => {
    const tone = (over: Partial<Thing> & { id: number }, children: TreeNode[] = []) =>
      buildNodeModel(node(thing(over), children)).tone;
    expect(tone({ id: tid("b") })).toBe("neutral");
    expect(tone({ id: tid("bp"), type: "plan" })).toBe("plan");
    expect(tone({ id: tid("r"), frontier: "ready" })).toBe("ready");
    expect(tone({ id: tid("c"), frontier: "ready", claimed: true })).toBe("working");
    expect(tone({ id: tid("v"), frontier: "reviewable" })).toBe("attention");
    expect(tone({ id: tid("d"), status: "done", frontier: "done" })).toBe("done");
    expect(tone({ id: tid("x"), status: "canceled", frontier: "canceled" })).toBe("canceled");
    expect(tone({ id: tid("n"), type: "note", frontier: "open" })).toBe("note");
    expect(
      tone({
        id: tid("s"),
        frontier_reasons: [{ type: "ancestor_blocker", thing_id: tid("elsewhere") }],
      }),
    ).toBe("snag");
  });

  it("carries the type in the chip's shape, never in its colour", () => {
    const shape = (type: Thing["type"]) =>
      buildNodeModel(node(thing({ id: tid(type), type, frontier: "ready" }))).chip?.shape;
    expect(shape("plan")).toBe("square");
    expect(shape("note")).toBe("dashed");
    expect(shape("task")).toBe("circle");
  });

  it("does not contradict itself when a blocked node's subtree still holds ready work", () => {
    // A plan's own blocked_flag comes from its own `blocks` predecessor and is
    // independent of whether its children are ready (internal/db/views/things_frontier.sql),
    // so this shape is reachable: an outside blocker in its own reasons, and a ready
    // child. Composing to `ready` means there is work to get on with in there, so the
    // node is not the obstruction and must not also show the red snag line — a green
    // ring over "blocker outside the plan" says two things at once.
    const p = thing({
      id: tid("p"),
      type: "plan",
      frontier: "blocked",
      frontier_reasons: [{ type: "ancestor_blocker", thing_id: tid("elsewhere") }],
    });
    const built = buildNodeModel(node(p, [node(thing({ id: tid("kid"), frontier: "ready" }))]));
    expect(built.tone).toBe("ready");
    expect(built.meta).toBeNull();
  });

  it("does not put a claim line on a closed node whose subtree still holds one", () => {
    // Reachable: cancel preserves a descendant another live parent also holds
    // (PreservedBoundaryDescendant, internal/db/child_closure.go), and composeState
    // keeps walking children even when the node itself is closed. "claim holder" under
    // a struck-through `✕` would read as an agent working on the canceled thing.
    const closed = node(thing({ id: tid("x"), status: "canceled", frontier: "canceled" }), [
      node(thing({ id: tid("kid"), frontier: "ready", claimed: true })),
    ]);
    const built = buildNodeModel(closed);
    expect(built.chip?.glyph).toBe("✕");
    expect(built.meta).toBeNull();
  });

  it("never puts a claim line on a note whose subtree holds the claim", () => {
    // A `child_of` chain can run task → note → plan, so a note's subtree can hold a
    // claimed descendant. The claim is that descendant's, not the note's.
    const noteWithClaim = node(
      thing({ id: tid("n"), type: "note", subtype: "idea", frontier: "open" }),
      [node(thing({ id: tid("kid"), frontier: "ready", claimed: true }))],
    );
    expect(buildNodeModel(noteWithClaim).meta).toBeNull();
  });

  it("spends no line on a note's type, subtype or age — the chip already says note", () => {
    // The meta row costs the title two of its three lines, so it is for the
    // exceptional node only. `note · idea · 21d` was on every note in the box and
    // duplicated the dashed chip.
    const iso = new Date(Date.now() - 21 * 86_400_000).toISOString();
    const built = buildNodeModel(
      node(
        thing({ id: tid("n"), type: "note", subtype: "idea", frontier: "open", updated_at: iso }),
      ),
    );
    expect(built.meta).toBeNull();
    // The chip still carries the type, so nothing was lost by dropping the line.
    expect(built.chip?.shape).toBe("dashed");
    // And the title gets the full box back.
    expect(built.titleHeight).toBe(titleHeight());
  });

  it("hatches the claim line, which has no backing", () => {
    const claimed = buildNodeModel(node(thing({ id: tid("c"), frontier: "ready", claimed: true })));
    expect(claimed.meta?.hatched).toBe(true);
  });

  it("shortens the title by exactly the extras the node carries", () => {
    const plain = buildNodeModel(node(thing({ id: tid("p") })));
    const withStrip = buildNodeModel(
      node(thing({ id: tid("q") }), [node(thing({ id: tid("q-c") }))]),
    );
    const withMeta = buildNodeModel(
      node(
        thing({
          id: tid("r"),
          frontier_reasons: [{ type: "ancestor_blocker", thing_id: tid("elsewhere") }],
        }),
      ),
    );
    expect(withStrip.titleHeight).toBeLessThan(plain.titleHeight);
    expect(withMeta.titleHeight).toBeLessThan(plain.titleHeight);
    expect(withStrip.strip).toEqual({ filled: [false], done: 0, total: 1 });
  });

  it("leaves canceled descendants out of the strip entirely", () => {
    // Abandoned work is not part of the plan any more, so counting it as done would
    // lie and counting it in the total would understate the progress. Same rule the
    // list's own strip follows (forest.ts segmentsOf).
    const children = [
      node(thing({ id: tid("d1"), status: "done", frontier: "done" })),
      node(thing({ id: tid("x1"), status: "canceled", frontier: "canceled" })),
      node(thing({ id: tid("o1") })),
    ];
    expect(
      buildNodeModel(node(thing({ id: tid("p"), type: "plan" }), children)).strip,
    ).toMatchObject({
      done: 1,
      total: 2,
    });
  });

  it("caps the strip at five segments and keeps the exact count", () => {
    const children = Array.from({ length: 31 }, (_, i) =>
      node(
        thing({
          id: tid(`c${i}`),
          status: i < 12 ? "done" : "open",
          frontier: i < 12 ? "done" : "blocked",
        }),
      ),
    );
    const strip = buildNodeModel(node(thing({ id: tid("deep"), type: "plan" }), children)).strip;
    expect(strip?.filled).toHaveLength(5);
    expect(strip).toMatchObject({ done: 12, total: 31 });
    // 12/31 of five segments rounds to two.
    expect(strip?.filled.filter(Boolean)).toHaveLength(2);
  });
});

describe("buildGraph", () => {
  it("returns null for a thing the loaded forest does not hold", () => {
    expect(buildGraph([], tid("nobody"))).toBeNull();
  });

  it("holds a plan's own children, with the parent as a chip and the blocks edges as flanks", () => {
    const parent = thing({ id: tid("gp"), title: "forest ordering", type: "plan" });
    const focus = thing({ id: tid("p"), title: "Sort the forest", type: "plan" });
    const up = thing({ id: tid("up"), title: "Squash migrations", status: "done" });
    const down = thing({ id: tid("down"), title: "Make search find things" });
    const a = thing({ id: tid("a") });
    const b = thing({ id: tid("b") });
    contains(parent, focus);
    blocks(up, focus);
    blocks(focus, down);
    blocks(a, b);
    const forest: Forest = [node(parent, [node(focus, [node(a), node(b)])])];

    const graph = buildGraph(forest, tid("p"))!;
    expect(graph.parent).toEqual({ id: tid("gp"), title: "forest ordering", terminal: null });
    expect(graph.upstream.map((n) => tname(n.id))).toEqual(["up"]);
    expect(graph.downstream.map((n) => tname(n.id))).toEqual(["down"]);
    expect(graph.box.kind).toBe("own");
    expect(graph.box.label).toBe("THIS PLAN · 2 TASKS");
    // a blocks b, so the lane sequences them left to right and draws the one edge.
    const at = (name: string) => graph.box.lane.nodes.find((n) => n.id === tid(name))!;
    expect(at("a").x).toBeLessThan(at("b").x);
    expect(graph.box.lane.edges.map((e) => [tname(e.from), tname(e.to)])).toEqual([["a", "b"]]);
  });

  it("counts the box's contents in its label, and only says TASKS when they all are", () => {
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const a = thing({ id: tid("a"), status: "done", frontier: "done" });
    const b = thing({ id: tid("b"), type: "plan" });
    const label = (members: TreeNode[]) => buildGraph([node(parent, members)], tid("p"))!.box.label;
    // A mixed box says CHILDREN, and a done member is counted.
    expect(label([node(a), node(b)])).toBe("THIS PLAN · 2 CHILDREN · 1 DONE");
    expect(label([node(b)])).toBe("THIS PLAN · 1 CHILD");
    expect(label([node(thing({ id: tid("t1") })), node(thing({ id: tid("t2") }))])).toBe(
      "THIS PLAN · 2 TASKS",
    );
    expect(label([node(thing({ id: tid("t1") }))])).toBe("THIS PLAN · 1 TASK");
  });

  it("borrows the containing plan for a childless task, dimming the siblings", () => {
    const parent = thing({ id: tid("p"), title: "Sort the forest", type: "plan" });
    const focus = thing({ id: tid("a") });
    const sibling = thing({ id: tid("b") });
    contains(parent, focus);
    contains(parent, sibling);
    const graph = buildGraph([node(parent, [node(focus), node(sibling)])], tid("a"))!;
    expect(graph.box.kind).toBe("parent");
    expect(graph.box.label).toBe("IN PLAN · Sort the forest ↗");
    expect(graph.box.link).toBe(tid("p"));
    // The box already names the parent, so there is no chip repeating it.
    expect(graph.parent).toBeNull();
    expect(graph.box.members.find((n) => n.id === tid("a"))).toMatchObject({
      focused: true,
      dimmed: false,
    });
    expect(graph.box.members.find((n) => n.id === tid("b"))).toMatchObject({
      focused: false,
      dimmed: true,
    });
  });

  it("gives a focused note its home box and nothing else — no lane", () => {
    const parent = thing({ id: tid("p"), title: "Make search find things", type: "plan" });
    const focus = thing({
      id: tid("n"),
      title: "Recall is too high",
      type: "note",
      frontier: "open",
    });
    contains(parent, focus);
    const graph = buildGraph([node(parent, [node(focus)])], tid("n"))!;
    expect(graph.box.kind).toBe("parent");
    expect(graph.box.label).toBe("ATTACHED TO · Make search find things ↗");
    expect(graph.box.members.map((n) => tname(n.id))).toEqual(["n"]);
    expect(graph.box.members[0].dimmed).toBe(false);
  });

  // A note or a task filed under a finished plan is how that plan's context gets
  // recovered, and neither the chip nor the box label carried any sign the plan was
  // closed. Both readings of the parent — the chip and the `parent` box's label — are
  // covered, because a thing borrows its container exactly when it has no children of
  // its own, so which one is drawn is not the caller's choice.
  it("marks a closed parent, in the chip and in the box label", () => {
    const closed = thing({
      id: tid("p"),
      title: "Refresh the docs",
      type: "plan",
      status: "done",
      frontier: "done",
    });
    const note = thing({
      id: tid("n"),
      title: "prime says the wrong thing",
      type: "note",
      frontier: "open",
    });
    const task = thing({ id: tid("t"), title: "A task with children" });
    const child = thing({ id: tid("tc") });
    contains(closed, note);
    contains(closed, task);
    contains(task, child);
    const forest: Forest = [node(closed, [node(note), node(task, [node(child)])])];

    // The note has no children, so it borrows its container and the label is the only
    // place the parent appears.
    expect(buildGraph(forest, tid("n"))!.box.label).toBe("ATTACHED TO · Refresh the docs · DONE ↗");
    // The task has children, so its own box shows them and the parent is the chip.
    expect(buildGraph(forest, tid("t"))!.parent).toEqual({
      id: tid("p"),
      title: "Refresh the docs",
      terminal: { glyph: "✓", word: "done" },
    });
  });

  it("marks a canceled parent the loaded forest does not hold, from the edge ref alone", () => {
    // A parent the loaded forest doesn't hold (it can lag the detail read) leaves
    // the ref's bare status as all there is — and it is enough to say the container
    // is abandoned.
    const gone = thing({
      id: tid("p"),
      title: "Move the manifest to R2",
      type: "plan",
      status: "canceled",
    });
    const focus = thing({ id: tid("t"), title: "A task with children" });
    const child = thing({ id: tid("tc") });
    contains(gone, focus);
    contains(focus, child);
    expect(buildGraph([node(focus, [node(child)])], tid("t"))!.parent).toEqual({
      id: tid("p"),
      title: "Move the manifest to R2",
      terminal: { glyph: "✕", word: "canceled" },
    });
  });

  it("still draws the box for a plan nobody has decomposed", () => {
    const p = thing({ id: tid("p"), title: "Unshaped", type: "plan" });
    const graph = buildGraph([node(p)], tid("p"))!;
    expect(graph.box).toMatchObject({
      kind: "own",
      empty: true,
      label: "THIS PLAN · NO TASKS YET",
    });
  });

  it("draws a root note with nothing attached as one bare node", () => {
    const n = thing({
      id: tid("n"),
      title: "Timestamps are string",
      type: "note",
      frontier: "open",
    });
    const graph = buildGraph([node(n)], tid("n"))!;
    expect(graph.box).toMatchObject({ kind: "none", label: "" });
    expect(graph.box.members.map((m) => tname(m.id))).toEqual(["n"]);
  });

  it("shows a task's children rather than its siblings — the box answers what it is made of", () => {
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const focus = thing({ id: tid("t"), title: "A task with children" });
    const child = thing({ id: tid("tc") });
    contains(parent, focus);
    contains(focus, child);
    const graph = buildGraph([node(parent, [node(focus, [node(child)])])], tid("t"))!;
    expect(graph.box.kind).toBe("own");
    expect(graph.box.members.map((m) => tname(m.id))).toEqual(["tc"]);
    expect(graph.parent).toEqual({ id: tid("p"), title: "A plan", terminal: null });
  });

  it("draws a neighbour outside the loaded forest from its edge ref, inventing nothing", () => {
    const focus = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const away = thing({ id: tid("away"), title: "In another project", status: "done" });
    blocks(focus, away);
    const graph = buildGraph([node(focus)], tid("p"))!;
    const [downstream] = graph.downstream;
    expect(downstream).toMatchObject({ id: tid("away"), title: "In another project" });
    // An EdgeRef carries no type, so the node carries none either rather than
    // guessing one and putting the wrong shape on the chip.
    expect(downstream.type).toBeUndefined();
    expect(downstream.strip).toBeNull();
    expect(downstream.meta).toBeNull();
    expect(downstream.chip?.word).toBe("done");
  });

  it("does not ask why a flanking neighbour is blocked", () => {
    // "the plan" in `blocker outside the plan` means this box. A flank is context, and
    // measuring its blocker against this box would call a blocker sitting beside it in
    // its own plan "outside" — which is how a whole row of neighbours ends up marked
    // snagged. Its own graph answers that question.
    const focus = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const up = thing({
      id: tid("up"),
      title: "A prerequisite that is itself stuck",
      frontier_reasons: [{ type: "ancestor_blocker", thing_id: tid("elsewhere") }],
    });
    blocks(up, focus);
    const graph = buildGraph([node(focus), node(up)], tid("p"))!;
    expect(graph.upstream[0].meta).toBeNull();
    expect(graph.upstream[0].chip).toBeNull();
  });

  it("reads a sibling blocker as inside the plan and an unrelated one as outside", () => {
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const a = thing({ id: tid("a") });
    const b = thing({
      id: tid("b"),
      frontier_reasons: [{ type: "open_blocker", thing_id: tid("a") }],
    });
    const c = thing({
      id: tid("c"),
      frontier_reasons: [{ type: "open_blocker", thing_id: tid("far-away") }],
    });
    blocks(a, b);
    const graph = buildGraph([node(parent, [node(a), node(b), node(c)])], tid("p"))!;
    expect(graph.box.members.find((n) => n.id === tid("b"))!.meta).toBeNull();
    expect(graph.box.members.find((n) => n.id === tid("c"))!.meta?.text).toBe(
      "blocker outside the plan",
    );
  });
});

// The pane and the overlay are two pictures, not one picture at two sizes: the pane
// collapses finished members to a count and the overlay draws them all. What the
// tests here pin is that only the drawn set differs — every other derivation the box
// makes still asks about the members it really has, because measuring against the
// drawn set is how a finished sibling becomes an outside blocker and a finished plan
// starts reading as one nobody decomposed.
describe("buildGraph scope", () => {
  const done = (name: string) => thing({ id: tid(name), status: "done", frontier: "done" });
  const canceled = (name: string) =>
    thing({ id: tid(name), status: "canceled", frontier: "canceled" });

  it("collapses finished members in the pane and draws them in the expanded graph", () => {
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const members = [
      node(thing({ id: tid("live") })),
      node(done("d1")),
      node(done("d2")),
      node(canceled("x1")),
    ];
    const forest: Forest = [node(parent, members)];

    const pane = buildGraph(forest, tid("p"), "pane")!;
    expect(pane.box.members.map((m) => tname(m.id))).toEqual(["live"]);
    expect(pane.box.collapsed).toEqual({ done: 2, canceled: 1 });

    const full = buildGraph(forest, tid("p"), "expanded")!;
    expect(full.box.members.map((m) => tname(m.id))).toEqual(["live", "d1", "d2", "x1"]);
    expect(full.box.collapsed).toBeNull();
  });

  it("defaults to the pane, which is what the graph in the detail pane asks for", () => {
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const forest: Forest = [node(parent, [node(thing({ id: tid("live") })), node(done("d1"))])];
    expect(buildGraph(forest, tid("p"))).toEqual(buildGraph(forest, tid("p"), "pane"));
  });

  it("leaves collapsed null when the pane had nothing to leave out", () => {
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const graph = buildGraph(
      [node(parent, [node(thing({ id: tid("a") })), node(thing({ id: tid("b") }))])],
      tid("p"),
      "pane",
    )!;
    expect(graph.box.collapsed).toBeNull();
  });

  it("keeps the focused thing drawn even when it is itself finished", () => {
    // Dropping the subject would leave you looking at a graph of everything except
    // the thing you opened.
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const focus = done("f");
    contains(parent, focus);
    const graph = buildGraph([node(parent, [node(focus), node(done("d1"))])], tid("f"), "pane")!;
    expect(graph.box.members.map((m) => tname(m.id))).toEqual(["f"]);
    expect(graph.box.collapsed).toEqual({ done: 1, canceled: 0 });
  });

  it("counts every member in the label, drawn or collapsed", () => {
    // `3 TASKS · 2 DONE` is the box's own truth and does not change with which graph
    // you are looking at.
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const forest: Forest = [
      node(parent, [node(thing({ id: tid("live") })), node(done("d1")), node(done("d2"))]),
    ];
    expect(buildGraph(forest, tid("p"), "pane")!.box.label).toBe("THIS PLAN · 3 TASKS · 2 DONE");
    expect(buildGraph(forest, tid("p"), "expanded")!.box.label).toBe(
      "THIS PLAN · 3 TASKS · 2 DONE",
    );
  });

  it("does not read a plan whose work is all behind it as one nobody decomposed", () => {
    const p = thing({ id: tid("p"), title: "Finished", type: "plan" });
    const graph = buildGraph([node(p, [node(done("d1"))])], tid("p"), "pane")!;
    expect(graph.box.empty).toBe(false);
    expect(graph.box.members).toEqual([]);
    expect(graph.box.collapsed).toEqual({ done: 1, canceled: 0 });
  });

  it("collapses the finished siblings of a focused task, in its borrowed parent box", () => {
    // The most common view there is: a task's own graph borrows its parent's box and
    // draws the siblings, and on a plan most of the way through, most of those are
    // done. The collapse runs after the box kind is settled, so it applies here too.
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const focus = thing({ id: tid("live") });
    contains(parent, focus);
    const graph = buildGraph(
      [node(parent, [node(focus), node(done("d1")), node(canceled("x1"))])],
      tid("live"),
      "pane",
    )!;
    expect(graph.box.kind).toBe("parent");
    expect(graph.box.members.map((m) => tname(m.id))).toEqual(["live"]);
    expect(graph.box.collapsed).toEqual({ done: 1, canceled: 1 });
  });

  it("still reads a collapsed sibling as inside the plan, not as an outside blocker", () => {
    // The membership set is taken over every member, not the drawn ones. Measured
    // against the drawn set, the one blocker a folded plan is most likely to have —
    // a finished sibling — would be reported as coming from outside.
    const parent = thing({ id: tid("p"), title: "A plan", type: "plan" });
    const finished = done("d1");
    const live = thing({
      id: tid("live"),
      frontier_reasons: [{ type: "open_blocker", thing_id: tid("d1") }],
    });
    blocks(finished, live);
    const graph = buildGraph([node(parent, [node(finished), node(live)])], tid("p"), "pane")!;
    expect(graph.box.members.map((m) => tname(m.id))).toEqual(["live"]);
    expect(graph.box.members.find((n) => n.id === tid("live"))!.meta).toBeNull();
  });
});
