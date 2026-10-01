import { cleanup, render, fireEvent } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Forest, Thing, TreeNode } from "../types";
import { Graph, chipClasses } from "./Graph";
import styles from "./Graph.module.css";
import { tid, type Draft } from "../fixtureIds";

// The graph's geometry and its semantics are pinned directly, without a DOM
// (graph/layout.test.ts, graph/model.test.ts). What only exists in the component is
// the wiring: which click navigates where, and the expand/collapse state machine. That
// is what this file covers — Solid's failure mode is silent, so wiring that is never
// rendered is wiring nobody has checked.

afterEach(cleanup);

function thing(over: Partial<Thing> & { id: number; title: string }): Thing {
  return {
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

// A plan with a parent, two children joined by a `blocks` edge, and one neighbour on
// each side — enough to render every part the component owns: the parent chip, both
// flanks, the box label, a connector, and two node columns.
function fixture(): { forest: Forest; focus: number } {
  const parent = thing({ id: tid("gp"), title: "The umbrella plan", type: "plan" });
  const focus = thing({ id: tid("p"), title: "The focused plan", type: "plan" });
  const up = thing({ id: tid("up"), title: "A prerequisite" });
  const down = thing({ id: tid("down"), title: "What this releases" });
  const a = thing({ id: tid("a"), title: "First child", frontier: "ready" });
  const b = thing({ id: tid("b"), title: "Second child" });
  (focus as Draft<Thing>).edges = {
    outgoing: { child_of: [ref(parent)], blocks: [ref(down)] },
    incoming: { blocks: [ref(up)] },
  };
  (a as Draft<Thing>).edges = { outgoing: { blocks: [ref(b)] } };
  return {
    forest: [node(parent, [node(focus, [node(a), node(b)])]), node(down), node(up)],
    focus: tid("p"),
  };
}

function renderGraph(onNavigate = vi.fn()) {
  const { forest, focus } = fixture();
  const result = render(() => <Graph forest={forest} id={focus} onNavigate={onNavigate} />);
  return { ...result, onNavigate };
}

describe("Graph", () => {
  it("draws the parent chip, both flanks, and the box's members and edge", () => {
    const result = renderGraph();
    expect(result.getByText("THIS PLAN · 2 TASKS")).toBeTruthy();
    expect(result.getByText("The umbrella plan")).toBeTruthy();
    expect(result.getByText("A prerequisite")).toBeTruthy();
    expect(result.getByText("What this releases")).toBeTruthy();
    // Both children are drawn into the canvas, each in its own foreignObject, and
    // the one `blocks` edge between them is drawn as exactly one path — one stroke
    // per edge is the property the old shared-trunk connectors could not hold.
    const svg = result.container.querySelector("svg")!;
    expect(svg.querySelectorAll("foreignObject")).toHaveLength(2);
    expect(svg.querySelectorAll("path")).toHaveLength(1);
  });

  it("navigates from a node in the box, from a flank, and from the parent chip", () => {
    const result = renderGraph();
    fireEvent.click(result.getByTitle("First child"));
    expect(result.onNavigate).toHaveBeenLastCalledWith(tid("a"));
    fireEvent.click(result.getByTitle("A prerequisite"));
    expect(result.onNavigate).toHaveBeenLastCalledWith(tid("up"));
    fireEvent.click(result.getByTitle("The umbrella plan"));
    expect(result.onNavigate).toHaveBeenLastCalledWith(tid("gp"));
  });

  it("opens the expanded view, and closes it on Escape and on the close button", () => {
    const result = renderGraph();
    const labelCount = () => result.queryAllByText("THIS PLAN · 2 TASKS").length;
    expect(labelCount()).toBe(1);

    fireEvent.click(result.getByText("⤢ expand"));
    // The overlay renders the same graph a second time, at the wide density.
    expect(labelCount()).toBe(2);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(labelCount()).toBe(1);

    fireEvent.click(result.getByText("⤢ expand"));
    fireEvent.click(result.getByText("✕ close"));
    expect(labelCount()).toBe(1);
  });

  it("collapses the finished members to a row, and opens the overlay that draws them", () => {
    // The pane and the overlay hold different members, so the wiring worth checking
    // is that the row stands where the finished node would have been and that
    // clicking it gets you to the graph that has the node.
    const parent = thing({ id: tid("p"), title: "The focused plan", type: "plan" });
    const live = thing({ id: tid("live"), title: "Still going", frontier: "ready" });
    const finished = thing({
      id: tid("fin"),
      title: "Finished child",
      status: "done",
      frontier: "done",
    });
    const dropped = thing({
      id: tid("gone"),
      title: "Abandoned child",
      status: "canceled",
      frontier: "canceled",
    });
    const forest: Forest = [node(parent, [node(live), node(finished), node(dropped)])];
    const result = render(() => <Graph forest={forest} id={tid("p")} onNavigate={vi.fn()} />);

    expect(result.getByText("1 done · 1 canceled")).toBeTruthy();
    expect(result.getByTitle("Still going")).toBeTruthy();
    expect(result.queryByTitle("Finished child")).toBeNull();

    fireEvent.click(result.getByText("1 done · 1 canceled"));
    expect(result.getByTitle("Finished child")).toBeTruthy();
    expect(result.getByTitle("Abandoned child")).toBeTruthy();
    // The overlay draws them all, so it has nothing left to collapse.
    expect(result.queryAllByText("1 done · 1 canceled").length).toBe(1);
  });

  it("says only the word it has a count for", () => {
    const parent = thing({ id: tid("p"), title: "The focused plan", type: "plan" });
    const live = thing({ id: tid("live"), title: "Still going", frontier: "ready" });
    const finished = thing({
      id: tid("fin"),
      title: "Finished child",
      status: "done",
      frontier: "done",
    });
    const forest: Forest = [node(parent, [node(live), node(finished)])];
    const result = render(() => <Graph forest={forest} id={tid("p")} onNavigate={vi.fn()} />);
    // `1 done`, not `1 done · 0 canceled`.
    expect(result.getByText("1 done")).toBeTruthy();
  });

  it("leaves Escape to an overlay opened over it", () => {
    // ⌘K opens the palette from anywhere, including over the expanded graph. This
    // listener captures on window and stops the event, so it used to close the graph
    // behind a palette that stayed up. Esc belongs to whichever overlay is on top.
    const result = renderGraph();
    fireEvent.click(result.getByText("⤢ expand"));
    // Stand in for the palette: another Overlay backdrop, later in document order,
    // which is what "on top" means at the one z-index they all share.
    const above = document.body.appendChild(document.createElement("div"));
    above.setAttribute("data-overlay", "");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(result.queryAllByText("THIS PLAN · 2 TASKS")).toHaveLength(2);

    // Once it is gone the graph owns Esc again.
    above.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(result.queryAllByText("THIS PLAN · 2 TASKS")).toHaveLength(1);
  });

  it("closes the expanded view when a click in it navigates away", () => {
    // Otherwise the overlay stays up over the thing you just asked to look at.
    const result = renderGraph();
    fireEvent.click(result.getByText("⤢ expand"));
    const [, expanded] = result.getAllByTitle("Second child");
    fireEvent.click(expanded);
    expect(result.onNavigate).toHaveBeenLastCalledWith(tid("b"));
    expect(result.queryByText("✕ close")).toBeNull();
  });

  it("renders nothing for a thing the loaded forest does not hold", () => {
    const result = render(() => (
      <Graph forest={[]} id={tid("nobody")} onNavigate={() => undefined} />
    ));
    expect(result.container.textContent).toBe("");
  });

  // The thing you are looking at sits under a finished plan, and the chip is how you
  // get back to it — the list drops the plan, so this is the way in. Both closed words
  // are rendered, because they look different: canceled also strikes the title.
  it.each([
    { status: "canceled" as const, struck: true },
    { status: "done" as const, struck: false },
  ])("dims a $status parent, names its state, and still navigates to it", ({ status, struck }) => {
    const closed = thing({
      id: tid("gp"),
      title: "The umbrella plan",
      type: "plan",
      status,
      frontier: status,
    });
    const focus = thing({ id: tid("p"), title: "The focused plan", type: "plan" });
    const child = thing({ id: tid("a"), title: "First child" });
    (focus as Draft<Thing>).edges = { outgoing: { child_of: [ref(closed)] } };
    const onNavigate = vi.fn();
    const result = render(() => (
      <Graph
        forest={[node(closed, [node(focus, [node(child)])])]}
        id={tid("p")}
        onNavigate={onNavigate}
      />
    ));

    const chip = result.getByTitle("The umbrella plan");
    expect(chip.className).toContain("dimmed");
    expect(result.getByLabelText(status)).toBeTruthy();
    expect(result.getByText("The umbrella plan").className.includes("struck")).toBe(struck);
    fireEvent.click(chip);
    expect(onNavigate).toHaveBeenLastCalledWith(tid("gp"));
  });

  it("teaches each state on the chip, in the model's own word", () => {
    const result = renderGraph();
    // The ready child's chip names its state; the queued one carries no chip at all.
    expect(result.getByTitle("ready")).toBeTruthy();
    expect(result.queryByTitle("blocked")).toBeNull();
  });

  // Chip only emits a shape class when the shape has a rule of its own — "circle" is
  // the base ring, so `styles["chip-circle"]` is undefined and emitting it would put a
  // literal "undefined" in the class attribute. This is only checkable because the
  // component project runs with `css: true`; under the default CSS-module proxy every
  // key resolves, so the guard and the bug it fixes look identical.
  it("only adds a shape class when the shape has a rule of its own", () => {
    // A task's chip is a circle, which is the base ring itself and has no rule of its
    // own — the shape the guard must not emit a class for. Asserted on the class
    // decision itself, not a rendered className: Solid's classList runtime already
    // discards a key literally named "undefined" before it reaches the DOM, so a
    // className assertion here would pass even if the guard were deleted.
    const circleClasses = chipClasses("circle");
    expect(Object.keys(circleClasses)).toEqual([styles.chip]);
    expect(circleClasses[styles.chip]).toBe(true);

    // The other direction, so this isn't just asserting that nothing is ever added: a
    // dashed shape does have a rule, and must carry its own class alongside the base.
    const dashedClasses = chipClasses("dashed");
    expect(Object.keys(dashedClasses)).toEqual([styles.chip, styles["chip-dashed"]]);
    expect(dashedClasses[styles["chip-dashed"]]).toBe(true);
  });
});
