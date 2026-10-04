import { describe, it, expect } from "vitest";
import type { Forest, Thing, TreeNode } from "./types";
import {
  listRows,
  buildRow,
  findNode,
  SEGMENT_COLOR,
  effective,
  relatedByTag,
  countWork,
  nextClaimExpiry,
  nextCursorIndex,
  resolveRowIndex,
  containingIds,
  type ListOptions,
} from "./forest";
import { tid, tname } from "./fixtureIds";

// Minimal thing builder; only the fields the list logic reads.
function thing(over: Partial<Thing> & { id: number; title: string }): Thing {
  return {
    body: "",
    status: "open",
    type: "note",
    created_at: "2026-06-19T00:00:00.000Z",
    updated_at: "2026-06-19T00:00:00.000Z",
    ...over,
  };
}

function node(t: Thing, children: TreeNode[] = []): TreeNode {
  return { thing: t, children };
}

const noLens: ListOptions = { subtype: [], tags: [] };

// ids returns the list's row ids for the given forest/options.
function ids(forest: Forest, opts = noLens): string[] {
  return listRows(forest, opts).map((r) => tname(r.thing.id));
}

describe("listRows", () => {
  // Order is the server's (the core's forest sort, tested in packages/core);
  // listRows renders the order it receives, so the ordering cases live there.

  it("renders roots only — a plan's children never become rows", () => {
    const forest: Forest = [
      node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
        node(thing({ id: tid("c1"), title: "Child one", type: "task" })),
        node(thing({ id: tid("c2"), title: "Child two", type: "task" })),
      ]),
      node(thing({ id: tid("n"), title: "A note" })),
    ];
    expect(ids(forest)).toEqual(["p", "n"]);
  });

  it("drops terminal roots — the list shows live work only", () => {
    const forest: Forest = [
      node(thing({ id: tid("open"), title: "Open" })),
      node(thing({ id: tid("done"), title: "Closed", status: "done" })),
      node(thing({ id: tid("eff"), title: "Terminal by frontier", frontier: "canceled" })),
    ];
    expect(ids(forest)).toEqual(["open"]);
  });

  it("keeps a row whose subtype or tag matches, and drops the rest", () => {
    const forest: Forest = [
      node(thing({ id: tid("idea"), title: "An idea", subtype: "idea", tags: ["web"] })),
      node(thing({ id: tid("bug"), title: "A bug", subtype: "issue", tags: ["db"] })),
    ];
    expect(ids(forest, { ...noLens, subtype: ["idea"] })).toEqual(["idea"]);
    expect(ids(forest, { ...noLens, tags: ["db"] })).toEqual(["bug"]);
    // Lenses AND together, the way the URL stacks.
    expect(ids(forest, { subtype: ["idea"], tags: ["db"] })).toEqual([]);
  });

  it("keeps a root whose only match is a descendant's", () => {
    // A root row stands for its whole subtree, so a lens carried by a child must
    // not hide the one row that leads you to it.
    const forest: Forest = [
      node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
        node(thing({ id: tid("c"), title: "Tagged child", type: "task", tags: ["web"] })),
      ]),
      node(thing({ id: tid("other"), title: "Untagged" })),
    ];
    expect(ids(forest, { ...noLens, tags: ["web"] })).toEqual(["p"]);
  });
});

describe("progress strip", () => {
  it("gives each live child its own composed marker and a done child `done`", () => {
    const plan = node(thing({ id: tid("p"), title: "Plan", type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("d"), title: "shipped", type: "task", status: "done" })),
      node(
        thing({ id: tid("c"), title: "in flight", type: "task", frontier: "ready", claimed: true }),
      ),
      node(thing({ id: tid("r"), title: "pickable", type: "task", frontier: "ready" })),
      node(thing({ id: tid("b"), title: "waiting", type: "task", frontier: "blocked" })),
    ]);
    const row = buildRow(plan);
    expect(row.segments).toEqual([
      { id: tid("d"), kind: "done" },
      { id: tid("c"), kind: "claimed" },
      { id: tid("r"), kind: "ready" },
      { id: tid("b"), kind: "blocked" },
    ]);
  });

  it("lifts a child plan's segment to its own subtree's state", () => {
    // The child plan is blocked on its own open child, but there's ready work in
    // there — the segment says so, exactly as the child's own row would.
    const plan = node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
      node(thing({ id: tid("sub"), title: "Subplan", type: "plan", frontier: "blocked" }), [
        node(thing({ id: tid("leaf"), title: "leaf", type: "task", frontier: "ready" })),
      ]),
    ]);
    expect(buildRow(plan).segments).toEqual([{ id: tid("sub"), kind: "ready" }]);
  });

  it("marks a reviewable child, and a claimed one that is also blocked", () => {
    const plan = node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
      node(thing({ id: tid("rv"), title: "needs review", type: "task", frontier: "reviewable" })),
      node(
        thing({
          id: tid("bc"),
          title: "held but blocked",
          type: "task",
          frontier: "blocked",
          claimed: true,
        }),
      ),
    ]);
    const row = buildRow(plan);
    expect(row.segments).toEqual([
      { id: tid("rv"), kind: "reviewable" },
      { id: tid("bc"), kind: "claimed" },
    ]);
  });

  it("keeps a done child's composed marker when actionable work still sits under it", () => {
    // Nothing forbids linking a new child under a closed plan, and when that happens
    // the row marker reads READY. A segment reading `done` there would hide the very
    // work the marker promises.
    const plan = node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
      node(thing({ id: tid("closed"), title: "shipped", type: "plan", status: "done" }), [
        node(thing({ id: tid("live"), title: "picked up later", type: "task", frontier: "ready" })),
      ]),
    ]);
    expect(buildRow(plan).segments).toEqual([{ id: tid("closed"), kind: "ready" }]);
  });

  it("paints a segment with its marker's token, quieting done and blocked", () => {
    // The strip and the row markers say the same thing, so the hues match — except
    // done (dimmed green by .segmentDone) and blocked, which drops to the
    // empty-segment grey a bar can afford.
    expect(SEGMENT_COLOR).toEqual({
      done: "--state-ready",
      reviewable: "--state-attention",
      ready: "--state-ready",
      claimed: "--state-working",
      blocked: "--segment-empty",
    });
  });

  it("leaves canceled children out entirely", () => {
    // Abandoned work is no longer part of the plan, and counting it as done would
    // overstate the progress.
    const plan = node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
      node(thing({ id: tid("x"), title: "abandoned", type: "task", status: "canceled" })),
      node(thing({ id: tid("d"), title: "shipped", type: "task", status: "done" })),
    ]);
    const row = buildRow(plan);
    expect(row.segments).toEqual([{ id: tid("d"), kind: "done" }]);
  });

  it("leaves a childless row with no strip", () => {
    expect(buildRow(node(thing({ id: tid("n"), title: "A note" }))).segments).toEqual([]);
  });
});

describe("lastTouchedMS", () => {
  it("lifts a row's last activity to its freshest descendant", () => {
    const forest: Forest = [
      node(
        thing({
          id: tid("p"),
          title: "Plan",
          type: "plan",
          updated_at: "2026-06-19T00:00:00.000Z",
        }),
        [
          node(
            thing({
              id: tid("c"),
              title: "c",
              type: "task",
              updated_at: "2026-06-19T05:00:00.000Z",
            }),
          ),
        ],
      ),
    ];
    expect(listRows(forest, noLens)[0].lastTouchedMS).toBe(Date.parse("2026-06-19T05:00:00.000Z"));
  });

  it("folds an unparseable timestamp in as 0 rather than NaN", () => {
    expect(buildRow(node(thing({ id: tid("x"), title: "x", updated_at: "" }))).lastTouchedMS).toBe(
      0,
    );
  });
});

describe("findNode", () => {
  const forest: Forest = [
    node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
      node(thing({ id: tid("c"), title: "Child", type: "task" }), [
        node(thing({ id: tid("g"), title: "Grandchild", type: "task" })),
      ]),
    ]),
  ];

  it("finds a thing at any depth", () => {
    expect(findNode(forest, tid("g"))?.thing.title).toBe("Grandchild");
    expect(findNode(forest, tid("p"))?.thing.title).toBe("Plan");
  });

  it("returns undefined for an id the forest doesn't carry", () => {
    expect(findNode(forest, tid("missing"))).toBeUndefined();
    expect(findNode([], tid("anything"))).toBeUndefined();
  });
});

describe("effective", () => {
  it("falls back from frontier to raw status", () => {
    expect(effective(thing({ id: tid("x"), title: "x", status: "open", frontier: "ready" }))).toBe(
      "ready",
    );
    expect(effective(thing({ id: tid("x"), title: "x", status: "open" }))).toBe("open");
  });
});

describe("nextCursorIndex", () => {
  it("lands a downward move from no visible selection on the first row", () => {
    // The bug: a -1 findIndex collapsed to 0 and then stepped to 1, skipping row 0.
    expect(nextCursorIndex(-1, 1, 5)).toBe(0);
  });

  it("lands an upward move from no visible selection on the last row", () => {
    expect(nextCursorIndex(-1, -1, 5)).toBe(4);
  });

  it("steps and clamps within the list when a selection is visible", () => {
    expect(nextCursorIndex(2, 1, 5)).toBe(3);
    expect(nextCursorIndex(0, -1, 5)).toBe(0); // clamp at the top
    expect(nextCursorIndex(4, 1, 5)).toBe(4); // clamp at the bottom
  });

  it("returns -1 for an empty list", () => {
    expect(nextCursorIndex(-1, 1, 0)).toBe(-1);
  });
});

describe("resolveRowIndex", () => {
  const forest: Forest = [
    node(thing({ id: tid("p1"), title: "Plan one", type: "plan" }), [
      node(thing({ id: tid("p1-c1"), title: "Child one", type: "task" })),
      node(thing({ id: tid("p1-c2"), title: "Child two", type: "task" }), [
        node(thing({ id: tid("p1-c2-g1"), title: "Grandchild", type: "task" })),
      ]),
    ]),
    node(thing({ id: tid("p2"), title: "Plan two", type: "plan" }), [
      node(thing({ id: tid("p2-c1"), title: "Other child", type: "task" })),
    ]),
  ];
  const rows = listRows(forest, noLens);

  it("resolves a root id to its own row", () => {
    expect(resolveRowIndex(rows, forest, tid("p2"))).toBe(1);
  });

  it("resolves a direct child with no row of its own to its root's row", () => {
    expect(resolveRowIndex(rows, forest, tid("p1-c1"))).toBe(0);
  });

  it("resolves a grandchild to the row of the root above it", () => {
    expect(resolveRowIndex(rows, forest, tid("p1-c2-g1"))).toBe(0);
  });

  it("returns -1 for an id that isn't in the forest at all", () => {
    expect(resolveRowIndex(rows, forest, tid("nope"))).toBe(-1);
  });

  it("resolves past a root with no row of its own, so rows and forest aren't positionally aligned", () => {
    // p0 is a terminal root — listRows drops it, so rows[0] is p1's row while
    // forest[0] is p0. A lookup by position (forest[i]) would check p0's
    // subtree at i=0 and fail to find p1-c1, even though the id-keyed lookup
    // finds it fine.
    const withTerminalRoot: Forest = [
      node(thing({ id: tid("p0"), title: "Done plan", type: "plan", status: "done" }), [
        node(thing({ id: tid("p0-c1"), title: "Done child", type: "task", status: "done" })),
      ]),
      ...forest,
    ];
    const withTerminalRows = listRows(withTerminalRoot, noLens);
    expect(withTerminalRows.map((r) => tname(r.thing.id))).toEqual(["p1", "p2"]);

    expect(resolveRowIndex(withTerminalRows, withTerminalRoot, tid("p1-c1"))).toBe(0);
    expect(resolveRowIndex(withTerminalRows, withTerminalRoot, tid("p2"))).toBe(1);
  });

  it("finds a thing under a live root when a finished root holds it too", () => {
    // child_of gives a thing more than one parent, and most of a real backlog's
    // roots are finished — so the first parent in forest order is routinely one
    // with no row. Following only that one leaves the cursor nowhere for a thing
    // that is plainly on screen under its live parent.
    const shared = thing({ id: tid("shared"), title: "Held by two plans", type: "task" });
    const twoParents: Forest = [
      node(thing({ id: tid("closed"), title: "Finished plan", type: "plan", status: "done" }), [
        node(shared),
      ]),
      node(thing({ id: tid("live"), title: "Live plan", type: "plan" }), [node(shared)]),
    ];
    const twoParentRows = listRows(twoParents, noLens);
    expect(twoParentRows.map((r) => tname(r.thing.id))).toEqual(["live"]);
    expect(resolveRowIndex(twoParentRows, twoParents, tid("shared"))).toBe(0);
  });
});

describe("relatedByTag", () => {
  const subject = thing({ id: tid("s"), title: "Subject", tags: ["dashboard", "web"] });
  const forest: Forest = [
    node(subject, [node(thing({ id: tid("kid"), title: "Tagged child", tags: ["web"] }))]),
    node(thing({ id: tid("other"), title: "One shared tag", tags: ["dashboard", "cli"] })),
    node(thing({ id: tid("none"), title: "No shared tag", tags: ["cli"] })),
    node(thing({ id: tid("bare"), title: "No tags at all" })),
  ];

  it("finds things sharing any tag, at any depth, in forest order", () => {
    expect(relatedByTag(forest, subject).map((t) => tname(t.id))).toEqual(["kid", "other"]);
  });

  it("never includes the subject itself", () => {
    expect(relatedByTag(forest, subject).some((t) => t.id === tid("s"))).toBe(false);
  });

  it("finds nothing for a thing with no tags, rather than everything", () => {
    expect(relatedByTag(forest, thing({ id: tid("x"), title: "Untagged" }))).toEqual([]);
  });
});

describe("nextClaimExpiry", () => {
  const claim = (expires_at: string) => ({
    claimed_by: { agent: "claude-code" },
    claimed_at: "2026-10-02T12:00:00.000Z",
    expires_at,
  });

  it("is the soonest expiry of any claim, at any depth", () => {
    const forest: Forest = [
      node(thing({ id: tid("p"), title: "Plan", type: "plan" }), [
        node(
          thing({
            id: tid("c1"),
            title: "Later",
            claimed: true,
            claim: claim("2026-10-02T12:30:00.000Z"),
          }),
        ),
        node(thing({ id: tid("c2"), title: "Open" }), [
          node(
            thing({
              id: tid("g1"),
              title: "Sooner",
              claimed: true,
              claim: claim("2026-10-02T12:10:00.000Z"),
            }),
          ),
        ]),
      ]),
    ];
    expect(nextClaimExpiry(forest)).toBe(Date.parse("2026-10-02T12:10:00.000Z"));
  });

  it("is undefined when nothing is claimed", () => {
    expect(nextClaimExpiry([node(thing({ id: tid("x"), title: "Free" }))])).toBeUndefined();
  });
});

describe("countWork", () => {
  it("counts claimed and reviewable things at any depth", () => {
    const forest: Forest = [
      node(thing({ id: tid("p"), title: "Plan", type: "plan", frontier: "blocked" }), [
        node(thing({ id: tid("c1"), title: "Claimed task", claimed: true, frontier: "ready" })),
        node(thing({ id: tid("c2"), title: "Reviewable task", frontier: "reviewable" }), [
          node(
            thing({ id: tid("g1"), title: "Deep claimed", claimed: true, frontier: "reviewable" }),
          ),
        ]),
        node(thing({ id: tid("c3"), title: "Just ready", frontier: "ready" })),
      ]),
    ];
    // A thing can be both: g1 counts once in each.
    expect(countWork(forest)).toEqual({ claimed: 2, reviewable: 2 });
  });

  it("excludes terminal things the API still returns in the tree", () => {
    const forest: Forest = [
      node(thing({ id: tid("done"), title: "Done but claimed", status: "done", claimed: true }), [
        node(
          thing({
            id: tid("canceled"),
            title: "Canceled",
            status: "canceled",
            frontier: "reviewable",
          }),
        ),
      ]),
      node(thing({ id: tid("live"), title: "Live", claimed: true, frontier: "reviewable" })),
    ];
    expect(countWork(forest)).toEqual({ claimed: 1, reviewable: 1 });
  });

  it("counts nothing for an empty forest", () => {
    expect(countWork([])).toEqual({ claimed: 0, reviewable: 0 });
  });
});

describe("listRows nesting", () => {
  // A plan holding a subplan, a task and a note, plus a subplan of its own.
  const forest: Forest = [
    node(thing({ id: tid("root"), title: "Root plan", type: "plan" }), [
      node(thing({ id: tid("sub"), title: "Subplan", type: "plan" }), [
        node(thing({ id: tid("deep"), title: "Deeper subplan", type: "plan" })),
        node(thing({ id: tid("sub-task"), title: "Sub task", type: "task" })),
      ]),
      node(thing({ id: tid("task"), title: "A task", type: "task" })),
      node(thing({ id: tid("note"), title: "A note", type: "note" })),
      node(thing({ id: tid("closed"), title: "Finished subplan", type: "plan", status: "done" })),
    ]),
  ];

  it("nests every live child plan, depth-first, and nothing else", () => {
    const rows = listRows(forest, noLens);
    // The task, the note and the done subplan get no rows at any depth.
    expect(rows.map((r) => [tname(r.thing.id), r.depth])).toEqual([
      ["root", 0],
      ["sub", 1],
      ["deep", 2],
    ]);
  });

  it("marks each row's connector column and every ancestor column still in use", () => {
    // Two children under the root, and the first of them has a child of its own:
    //   root
    //   ├─ sub          <- sibling follows, so its column joins
    //   │  └─ deep      <- ancestor `sub` still has `after` below it, so the
    //   └─ after           column left of `deep` carries through
    const withSibling: Forest = [
      node(thing({ id: tid("root"), title: "Root plan", type: "plan" }), [
        node(thing({ id: tid("sub"), title: "Subplan", type: "plan" }), [
          node(thing({ id: tid("deep"), title: "Deeper subplan", type: "plan" })),
        ]),
        node(thing({ id: tid("after"), title: "Later subplan", type: "plan" })),
      ]),
    ];
    expect(listRows(withSibling, noLens).map((r) => [tname(r.thing.id), r.nesting])).toEqual([
      ["root", []],
      ["sub", [true]],
      ["deep", [true, false]],
      ["after", [false]],
    ]);
  });

  it("blanks an ancestor's column once nothing follows it", () => {
    // The same shape without the trailing sibling: `sub` is now the last child, so
    // the column beside `deep` is spent and draws nothing.
    expect(listRows(forest, noLens).map((r) => r.nesting)).toEqual([[], [false], [false, false]]);
  });

  it("puts the cursor on the deepest row containing the selection", () => {
    const rows = listRows(forest, noLens);
    expect(resolveRowIndex(rows, forest, tid("deep"))).toBe(2);
    // A task never has a row, so it resolves to the plan that holds it.
    expect(resolveRowIndex(rows, forest, tid("sub-task"))).toBe(1);
    expect(resolveRowIndex(rows, forest, tid("task"))).toBe(0);
  });
});

describe("containingIds", () => {
  const forest: Forest = [
    node(thing({ id: tid("a"), title: "A", type: "plan" }), [
      node(thing({ id: tid("b"), title: "B", type: "plan" }), [
        node(thing({ id: tid("c"), title: "C", type: "task" })),
      ]),
    ]),
    node(thing({ id: tid("z"), title: "Z", type: "plan" })),
  ];

  it("returns the chain from the root down to the id, id included", () => {
    expect([...containingIds(forest, tid("c"))].map(tname)).toEqual(["c", "b", "a"]);
    expect([...containingIds(forest, tid("z"))].map(tname)).toEqual(["z"]);
  });

  it("returns nothing for an id the forest doesn't hold", () => {
    expect(containingIds(forest, tid("nope")).size).toBe(0);
  });

  it("collects every parent of a thing that has more than one", () => {
    const shared = thing({ id: tid("shared"), title: "Two parents", type: "task" });
    const both: Forest = [
      node(thing({ id: tid("first"), title: "First", type: "plan" }), [node(shared)]),
      node(thing({ id: tid("second"), title: "Second", type: "plan" }), [node(shared)]),
    ];
    expect([...containingIds(both, tid("shared"))].map(tname).sort()).toEqual([
      "first",
      "second",
      "shared",
    ]);
  });
});
