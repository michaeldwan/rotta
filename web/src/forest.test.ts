import { describe, it, expect } from "vitest";
import type { Forest, Thing, TreeNode } from "./types.gen";
import {
  flattenForest,
  fuzzyMatch,
  progressRollup,
  priorityGlyph,
  prop,
  effective,
  freshnessLevel,
  ancestorIds,
  chooseRevealCandidate,
  revealNotice,
} from "./forest";

// Minimal thing builder; only the fields the forest logic reads.
function thing(over: Partial<Thing> & { id: string; title: string }): Thing {
  return {
    body: "",
    status: "planned",
    type: "work",
    priority: 0,
    created_at: "2026-06-19T00:00:00.000Z",
    updated_at: "2026-06-19T00:00:00.000Z",
    ...over,
  };
}

function node(t: Thing, children: TreeNode[] = []): TreeNode {
  return { thing: t, children };
}

const noFilter = { collapsed: new Set<string>(), showAll: false, query: "" };

// ids returns the flattened row ids for the given forest/options.
function ids(forest: Forest, opts = noFilter): string[] {
  return flattenForest(forest, opts).rows.map((r) => r.thing.id);
}

describe("flattenForest", () => {
  it("flattens an expanded tree depth-first in order", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "active" }), [
        node(thing({ id: "c1", title: "Child one" })),
        node(thing({ id: "c2", title: "Child two" })),
      ]),
    ];
    const { rows } = flattenForest(forest, noFilter);
    expect(rows.map((r) => r.thing.id)).toEqual(["p", "c1", "c2"]);
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 1]);
  });

  it("hides a collapsed node's subtree but keeps the node", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "active" }), [node(thing({ id: "c", title: "Child" }))]),
    ];
    const { rows } = flattenForest(forest, { ...noFilter, collapsed: new Set(["p"]) });
    expect(rows.map((r) => r.thing.id)).toEqual(["p"]);
    expect(rows[0].hasChildren).toBe(true);
    expect(rows[0].expanded).toBe(false);
  });

  it("hides terminal roots by default and reveals them with showAll", () => {
    const forest: Forest = [
      node(thing({ id: "open", title: "Open", status: "active" })),
      node(thing({ id: "done", title: "Closed", status: "done" })),
    ];
    expect(ids(forest)).toEqual(["open"]);
    expect(ids(forest, { ...noFilter, showAll: true }).sort()).toEqual(["done", "open"]);
  });

  it("hides a root terminal by effective_status, not just raw status", () => {
    // status is live but effective_status is terminal — hiddenStatus checks both.
    const forest: Forest = [
      node(thing({ id: "open", title: "Open", status: "active" })),
      node(thing({ id: "eff", title: "Eff terminal", status: "active", effective_status: "canceled" })),
    ];
    expect(ids(forest)).toEqual(["open"]);
    expect(ids(forest, { ...noFilter, showAll: true }).sort()).toEqual(["eff", "open"]);
  });

  it("narrows to title matches (and their ancestors) when a query is set", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Parent", status: "active" }), [
        node(thing({ id: "a", title: "apple" })),
        node(thing({ id: "b", title: "banana" })),
      ]),
    ];
    expect(ids(forest, { ...noFilter, query: "apl" })).toEqual(["p", "a"]);
  });

  it("returns no rows when the query matches nothing", () => {
    const forest: Forest = [node(thing({ id: "a", title: "apple", status: "active" }))];
    expect(ids(forest, { ...noFilter, query: "zzz" })).toEqual([]);
  });

  it("a query reveals a terminal root that matches, bypassing the default filter", () => {
    // rootHidden = !showAll && !query && isTerminal — a query drops the gate.
    const forest: Forest = [node(thing({ id: "done", title: "closed task", status: "done" }))];
    expect(ids(forest)).toEqual([]); // hidden by default
    expect(ids(forest, { ...noFilter, query: "closed" })).toEqual(["done"]); // shown under query
  });

  it("sorts active before planned before terminal among roots", () => {
    const forest: Forest = [
      node(thing({ id: "plan", title: "P", status: "planned" })),
      node(thing({ id: "act", title: "A", status: "active" })),
      node(thing({ id: "done", title: "D", status: "done" })),
    ];
    expect(ids(forest, { ...noFilter, showAll: true })).toEqual(["act", "plan", "done"]);
  });

  it("breaks ties by priority, then created_at, then id", () => {
    // All planned (same actionability bucket): priority is the signed-int column,
    // higher sorts first (1 before 0 before -1); then created_at asc; then id asc.
    const forest: Forest = [
      node(thing({ id: "late", title: "z", priority: 1, created_at: "2026-06-19T02:00:00.000Z" })),
      node(thing({ id: "early", title: "y", priority: 1, created_at: "2026-06-19T01:00:00.000Z" })),
      node(thing({ id: "low", title: "x", priority: -1 })),
      node(thing({ id: "normal", title: "w", priority: 0 })),
    ];
    // The two priority:1 first, by created_at (early before late); then priority:0;
    // then priority:-1 last.
    expect(ids(forest, { ...noFilter, showAll: true })).toEqual(["early", "late", "normal", "low"]);
  });

  it("breaks a same-priority same-created_at tie by id (monotonic ULID)", () => {
    // created_at is wall-clock ms, so two siblings can share it; id is the final
    // total-order tiebreak, ascending — matching siblingOrderBy's trailing t.id.
    const ts = "2026-06-19T01:00:00.000Z";
    const forest: Forest = [
      node(thing({ id: "02bbb", title: "b", priority: 0, created_at: ts })),
      node(thing({ id: "01aaa", title: "a", priority: 0, created_at: ts })),
    ];
    expect(ids(forest, { ...noFilter, showAll: true })).toEqual(["01aaa", "02bbb"]);
  });

  it("rolls up N/M done over the whole subtree regardless of expand state", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "active" }), [
        node(thing({ id: "c1", title: "c1", status: "done" })),
        node(thing({ id: "c2", title: "c2", status: "planned" }), [
          node(thing({ id: "g1", title: "g1", status: "done" })),
        ]),
      ]),
    ];
    const collapsed = flattenForest(forest, { ...noFilter, collapsed: new Set(["p"]) }).rows;
    expect(collapsed[0].doneDesc).toBe(2);
    expect(collapsed[0].totalDesc).toBe(3);
    expect(progressRollup(collapsed[0].doneDesc, collapsed[0].totalDesc)).toBe("2/3 done");
    // The rollup is identical whether the subtree is expanded or collapsed.
    const expanded = flattenForest(forest, noFilter).rows;
    expect(expanded[0].doneDesc).toBe(2);
    expect(expanded[0].totalDesc).toBe(3);
  });
});

describe("freshness", () => {
  it("lifts a node's freshness to its freshest descendant", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "active", updated_at: "2026-06-19T00:00:00.000Z" }), [
        node(thing({ id: "c", title: "c", updated_at: "2026-06-19T05:00:00.000Z" })),
      ]),
    ];
    const { rows } = flattenForest(forest, noFilter);
    // The parent's lastTouchedMS is lifted to the freshest descendant (the child),
    // so both visible rows report the child's timestamp.
    expect(rows[0].lastTouchedMS).toBe(Date.parse("2026-06-19T05:00:00.000Z"));
    expect(rows[1].lastTouchedMS).toBe(Date.parse("2026-06-19T05:00:00.000Z"));
  });

  it("spans freshMin/freshMax across distinct visible rows", () => {
    const forest: Forest = [
      node(thing({ id: "old", title: "old", status: "active", updated_at: "2026-06-19T00:00:00.000Z" })),
      node(thing({ id: "new", title: "new", status: "active", updated_at: "2026-06-19T05:00:00.000Z" })),
    ];
    const { freshMin, freshMax } = flattenForest(forest, noFilter);
    expect(freshMin).toBe(Date.parse("2026-06-19T00:00:00.000Z"));
    expect(freshMax).toBe(Date.parse("2026-06-19T05:00:00.000Z"));
  });

  it("maps newest to the top level and a zero span to the top level", () => {
    expect(freshnessLevel(100, 0, 100)).toBe(7);
    expect(freshnessLevel(0, 0, 100)).toBe(0);
    expect(freshnessLevel(50, 50, 50)).toBe(7); // zero span → newest
  });
});

describe("fuzzyMatch", () => {
  it("matches a case-insensitive subsequence", () => {
    expect(fuzzyMatch("wsv", "Web Server")).toBe(true);
    expect(fuzzyMatch("xyz", "Web Server")).toBe(false);
    expect(fuzzyMatch("", "anything")).toBe(true);
  });
});

describe("ancestorIds", () => {
  const forest: Forest = [
    node(thing({ id: "p", title: "Plan" }), [
      node(thing({ id: "c", title: "Child" }), [node(thing({ id: "g", title: "Grandchild" }))]),
    ]),
    node(thing({ id: "r", title: "Other root" })),
  ];

  it("returns the root-first ancestor chain for a nested target", () => {
    expect(ancestorIds(forest, "g")).toEqual({ ancestors: ["p", "c"], found: true });
  });

  it("returns an empty chain for a root that exists", () => {
    expect(ancestorIds(forest, "r")).toEqual({ ancestors: [], found: true });
  });

  it("reports not found for an id absent from the forest", () => {
    expect(ancestorIds(forest, "missing")).toEqual({ ancestors: [], found: false });
  });

  it("pops the path back out after descending a non-matching sibling branch", () => {
    // The target sits under the second root's later branch; the walker must fully
    // unwind the first root and the earlier sibling so their ids don't leak in.
    const f: Forest = [
      node(thing({ id: "r1", title: "Root 1" }), [node(thing({ id: "r1a", title: "R1 child" }))]),
      node(thing({ id: "r2", title: "Root 2" }), [
        node(thing({ id: "dead", title: "Dead sibling" }), [node(thing({ id: "deadkid", title: "Dead kid" }))]),
        node(thing({ id: "live", title: "Live branch" }), [node(thing({ id: "target", title: "Target" }))]),
      ]),
    ];
    expect(ancestorIds(f, "target")).toEqual({ ancestors: ["r2", "live"], found: true });
  });

  it("returns not found for an empty forest", () => {
    expect(ancestorIds([], "anything")).toEqual({ ancestors: [], found: false });
  });
});

describe("chooseRevealCandidate", () => {
  const noCollapsed = new Set<string>();

  it("relaxes nothing when the target is already in scope", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "active" }), [node(thing({ id: "c", title: "Child" }))]),
    ];
    const choice = chooseRevealCandidate(forest, "c", noCollapsed, { showAll: false, query: "" });
    expect(choice).toEqual({ found: true, showAll: false, query: "", relaxed: [] });
  });

  it("drops the done/canceled filter for a terminal target behind the gate", () => {
    // The target is terminal; without showAll it's hidden, so the choice flips
    // showAll on and names the done/canceled filter (and only that — the least
    // disruptive candidate wins).
    const forest: Forest = [node(thing({ id: "done", title: "closed", status: "done" }))];
    const choice = chooseRevealCandidate(forest, "done", noCollapsed, { showAll: false, query: "" });
    expect(choice).toEqual({ found: true, showAll: true, query: "", relaxed: ["the done/canceled filter"] });
  });

  it("drops the title filter for a target the active query hides", () => {
    // The query "apl" matches "apple" but not "banana"; revealing banana means
    // clearing the query, and only the query.
    const forest: Forest = [
      node(thing({ id: "p", title: "Parent", status: "active" }), [
        node(thing({ id: "a", title: "apple" })),
        node(thing({ id: "b", title: "banana" })),
      ]),
    ];
    const choice = chooseRevealCandidate(forest, "b", noCollapsed, { showAll: false, query: "apl" });
    expect(choice).toEqual({ found: true, showAll: false, query: "", relaxed: ["the title filter"] });
  });

  it("reports not found for a target absent from the forest", () => {
    // No candidate can reveal a target that isn't there; found is false and no
    // relaxation is credited, so the caller clears the notice.
    const forest: Forest = [node(thing({ id: "p", title: "Plan", status: "active" }))];
    const choice = chooseRevealCandidate(forest, "missing", noCollapsed, { showAll: true, query: "x" });
    expect(choice).toEqual({ found: false, showAll: true, query: "x", relaxed: [] });
  });

  it("finds a target under an unrelated collapse; absent under its own collapsed parent", () => {
    // navigateInForest expands the target's ancestors before calling this, so the
    // collapsed set it passes never contains an ancestor of the target. The first
    // case mirrors that: collapse an UNRELATED root and confirm the target is still
    // found. The second — collapsing the target's own parent — is a defensive
    // boundary check for a state the sole caller never produces: no candidate
    // reveals a target hidden under a collapsed parent.
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "active" }), [node(thing({ id: "c", title: "Child" }))]),
      node(thing({ id: "other", title: "Other", status: "active" }), [node(thing({ id: "oc", title: "Other child" }))]),
    ];
    const unrelatedCollapsed = chooseRevealCandidate(forest, "c", new Set(["other"]), { showAll: false, query: "" });
    expect(unrelatedCollapsed).toEqual({ found: true, showAll: false, query: "", relaxed: [] });

    const parentCollapsed = chooseRevealCandidate(forest, "c", new Set(["p"]), { showAll: false, query: "" });
    expect(parentCollapsed.found).toBe(false);
  });

  it("drops both filters for a terminal target the active query doesn't match", () => {
    // The target is terminal and the active query ("open") doesn't match it.
    // Clearing the query alone re-arms the done/canceled gate (a query had been
    // suppressing it), so the terminal target stays hidden — both the title filter
    // and the done/canceled filter must give way.
    const forest: Forest = [
      node(thing({ id: "open", title: "open task", status: "active" })),
      node(thing({ id: "done", title: "closed task", status: "done" })),
    ];
    const choice = chooseRevealCandidate(forest, "done", noCollapsed, { showAll: false, query: "open" });
    expect(choice).toEqual({
      found: true,
      showAll: true,
      query: "",
      relaxed: ["the title filter", "the done/canceled filter"],
    });
  });
});

describe("revealNotice", () => {
  it("returns null when nothing was relaxed", () => {
    expect(revealNotice([])).toBeNull();
  });

  it("names a single relaxed filter", () => {
    expect(revealNotice(["the title filter"])).toBe("Revealed by clearing the title filter.");
  });

  it("joins two relaxed filters with 'and'", () => {
    expect(revealNotice(["the title filter", "the done/canceled filter"])).toBe(
      "Revealed by clearing the title filter and the done/canceled filter.",
    );
  });

  it("joins the project scope ahead of client-side filters", () => {
    // navigateTo prepends "the project scope" to the candidate's own relaxed labels.
    expect(revealNotice(["the project scope", "the done/canceled filter"])).toBe(
      "Revealed by clearing the project scope and the done/canceled filter.",
    );
  });
});

describe("priorityGlyph / prop / effective", () => {
  it("maps the priority column to a direction arrow by sign", () => {
    expect(priorityGlyph(1)).toBe("↑");
    expect(priorityGlyph(0)).toBe("·");
    expect(priorityGlyph(-1)).toBe("↓");
  });

  it("reads string properties from the bag, empty for non-strings", () => {
    const t = thing({ id: "x", title: "x", properties: { area: "web", rank: 5 } });
    expect(prop(t, "area")).toBe("web");
    expect(prop(t, "missing")).toBe("");
    // rank is a JSON number; prop is string-only so a non-string value reads empty.
    expect(prop(t, "rank")).toBe("");
  });

  it("falls back from effective_status to raw status", () => {
    expect(effective(thing({ id: "x", title: "x", status: "planned", effective_status: "ready" }))).toBe("ready");
    expect(effective(thing({ id: "x", title: "x", status: "active" }))).toBe("active");
  });
});
