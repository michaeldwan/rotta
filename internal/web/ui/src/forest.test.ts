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
} from "./forest";

// Minimal thing builder; only the fields the forest logic reads.
function thing(over: Partial<Thing> & { id: string; title: string }): Thing {
  return {
    body: "",
    status: "planned",
    type: "work",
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

  it("breaks ties by priority, then seq, then created_at", () => {
    // All planned (same actionability bucket): priority orders critical<high<unset,
    // then numeric seq asc, then created_at asc.
    const forest: Forest = [
      node(thing({ id: "late", title: "z", properties: { priority: "high" }, created_at: "2026-06-19T02:00:00.000Z" })),
      node(thing({ id: "early", title: "y", properties: { priority: "high" }, created_at: "2026-06-19T01:00:00.000Z" })),
      node(thing({ id: "crit", title: "x", properties: { priority: "critical" } })),
      node(thing({ id: "noprio", title: "w" })),
      node(thing({ id: "seq1", title: "v", properties: { priority: "high", seq: 1 } })),
    ];
    // critical first; then the three "high" by seq (seq:1 before the seqless pair),
    // the seqless pair by created_at (early before late); unset priority last.
    expect(ids(forest, { ...noFilter, showAll: true })).toEqual(["crit", "seq1", "early", "late", "noprio"]);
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

describe("priorityGlyph / prop / effective", () => {
  it("condenses priority words", () => {
    expect(priorityGlyph("critical")).toBe("P0");
    expect(priorityGlyph("low")).toBe("P3");
    expect(priorityGlyph("weird")).toBe("weird");
  });

  it("reads string properties from the bag, empty for non-strings", () => {
    const t = thing({ id: "x", title: "x", properties: { priority: "high", area: "web", seq: 5 } });
    expect(prop(t, "priority")).toBe("high");
    expect(prop(t, "missing")).toBe("");
    // seq is a JSON number; prop is string-only so it reads empty (seqRank reads it numerically).
    expect(prop(t, "seq")).toBe("");
  });

  it("falls back from effective_status to raw status", () => {
    expect(effective(thing({ id: "x", title: "x", status: "planned", effective_status: "ready" }))).toBe("ready");
    expect(effective(thing({ id: "x", title: "x", status: "active" }))).toBe("active");
  });
});
