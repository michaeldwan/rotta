import { describe, it, expect } from "vitest";
import type { Forest, Thing, TreeNode } from "./types.gen";
import {
  flattenForest,
  progressRollup,
  priorityGlyph,
  prop,
  effective,
  freshnessLevel,
  ancestorIds,
  idPrefixMatches,
  deriveFacetVocab,
  deriveSubtypes,
  nextCursorIndex,
  pickDeclaredFacets,
  type FlattenOptions,
} from "./forest";

// Minimal thing builder; only the fields the forest logic reads.
function thing(over: Partial<Thing> & { id: string; title: string }): Thing {
  return {
    body: "",
    status: "observed",
    priority: 0,
    created_at: "2026-06-19T00:00:00.000Z",
    updated_at: "2026-06-19T00:00:00.000Z",
    ...over,
  };
}

function node(t: Thing, children: TreeNode[] = []): TreeNode {
  return { thing: t, children };
}

const noFilter: FlattenOptions = {
  collapsed: new Set<string>(),
  showAll: false,
  searchIds: null,
  status: [],
  subtype: [],
  facets: {},
};

// ids returns the flattened row ids for the given forest/options.
function ids(forest: Forest, opts = noFilter): string[] {
  return flattenForest(forest, opts).rows.map((r) => r.thing.id);
}

describe("flattenForest", () => {
  it("flattens an expanded tree depth-first in order", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "observed" }), [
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
      node(thing({ id: "p", title: "Plan", status: "observed" }), [node(thing({ id: "c", title: "Child" }))]),
    ];
    const { rows } = flattenForest(forest, { ...noFilter, collapsed: new Set(["p"]) });
    expect(rows.map((r) => r.thing.id)).toEqual(["p"]);
    expect(rows[0].hasChildren).toBe(true);
    expect(rows[0].expanded).toBe(false);
  });

  it("hides terminal roots by default and reveals them with showAll", () => {
    const forest: Forest = [
      node(thing({ id: "open", title: "Open", status: "observed" })),
      node(thing({ id: "done", title: "Closed", status: "done" })),
    ];
    expect(ids(forest)).toEqual(["open"]);
    expect(ids(forest, { ...noFilter, showAll: true }).sort()).toEqual(["done", "open"]);
  });

  it("hides a root terminal by frontier, not just raw status", () => {
    // status is live but frontier is terminal — hiddenStatus checks both.
    const forest: Forest = [
      node(thing({ id: "open", title: "Open", status: "observed" })),
      node(thing({ id: "eff", title: "Eff terminal", status: "observed", frontier: "canceled" })),
    ];
    expect(ids(forest)).toEqual(["open"]);
    expect(ids(forest, { ...noFilter, showAll: true }).sort()).toEqual(["eff", "open"]);
  });

  it("hides a done child under a live root, keeping the live sibling", () => {
    // The done/canceled filter is per-node, not root-only: a done leaf under a
    // shown live parent is hidden by default and revealed only by showAll.
    const forest: Forest = [
      node(thing({ id: "plan", title: "Plan", status: "observed" }), [
        node(thing({ id: "dk", title: "DoneKid", status: "done" })),
        node(thing({ id: "pk", title: "LiveKid", status: "observed" })),
      ]),
    ];
    expect(ids(forest).sort()).toEqual(["pk", "plan"]);
    expect(ids(forest, { ...noFilter, showAll: true }).sort()).toEqual(["dk", "pk", "plan"]);
  });

  it("hides a terminal subtree under a live root, including live descendants", () => {
    // A done child takes its whole subtree with it — the canceled grandchild and
    // any descendant — so only the live root remains by default.
    const forest: Forest = [
      node(thing({ id: "root", title: "Root", status: "observed" }), [
        node(thing({ id: "dc", title: "DoneChild", status: "done" }), [
          node(thing({ id: "gc", title: "GC", status: "canceled" })),
        ]),
      ]),
    ];
    expect(ids(forest)).toEqual(["root"]);
    expect(ids(forest, { ...noFilter, showAll: true }).sort()).toEqual(["dc", "gc", "root"]);
  });

  it("narrows to the search hit set (and its ancestors) when searchIds is set", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Parent", status: "observed" }), [
        node(thing({ id: "a", title: "apple" })),
        node(thing({ id: "b", title: "banana" })),
      ]),
    ];
    // The server matched "a"; its ancestor "p" stays so the hit is reachable.
    expect(ids(forest, { ...noFilter, searchIds: new Set(["a"]) })).toEqual(["p", "a"]);
  });

  it("returns no rows when the search hit set is empty", () => {
    const forest: Forest = [node(thing({ id: "a", title: "apple", status: "observed" }))];
    expect(ids(forest, { ...noFilter, searchIds: new Set() })).toEqual([]);
  });

  it("a search hit does NOT reveal a terminal root — only showAll gates terminal", () => {
    // The decided rule: showAll ALONE gates terminal. The hidden gate is
    // !showAll && isTerminal, independent of any lens — so a search matching a done
    // root keeps it hidden while the toggle is off, revealed only once showAll is on.
    const forest: Forest = [node(thing({ id: "done", title: "closed task", status: "done" }))];
    expect(ids(forest)).toEqual([]); // hidden by default
    expect(ids(forest, { ...noFilter, searchIds: new Set(["done"]) })).toEqual([]); // a lens can't surface it
    expect(ids(forest, { ...noFilter, showAll: true, searchIds: new Set(["done"]) })).toEqual(["done"]); // showAll does
  });

  // Sibling order is the server's job (view.Forest's subtree-max sort, tested in
  // internal/view); flattenForest renders the order it receives, so the ordering
  // cases live in the Go view tests, not here.

  it("rolls up N/M done over the whole subtree regardless of expand state", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "observed" }), [
        node(thing({ id: "c1", title: "c1", status: "done" })),
        node(thing({ id: "c2", title: "c2", status: "observed" }), [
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
      node(thing({ id: "p", title: "Plan", status: "observed", updated_at: "2026-06-19T00:00:00.000Z" }), [
        node(thing({ id: "c", title: "c", updated_at: "2026-06-19T05:00:00.000Z" })),
      ]),
    ];
    const { rows } = flattenForest(forest, noFilter);
    // The parent's lastTouchedMS is lifted to the freshest descendant (the child),
    // so both visible rows report the child's timestamp.
    expect(rows[0].lastTouchedMS).toBe(Date.parse("2026-06-19T05:00:00.000Z"));
    expect(rows[1].lastTouchedMS).toBe(Date.parse("2026-06-19T05:00:00.000Z"));
  });

  it("collects the sorted distinct lastTouchedMS across visible rows", () => {
    const forest: Forest = [
      node(thing({ id: "old", title: "old", status: "observed", updated_at: "2026-06-19T00:00:00.000Z" })),
      node(thing({ id: "new", title: "new", status: "observed", updated_at: "2026-06-19T05:00:00.000Z" })),
    ];
    const { freshSorted } = flattenForest(forest, noFilter);
    expect(freshSorted).toEqual([Date.parse("2026-06-19T00:00:00.000Z"), Date.parse("2026-06-19T05:00:00.000Z")]);
  });

  it("maps newest to the top level and a single distinct value to the top level", () => {
    expect(freshnessLevel(100, [0, 100])).toBe(7);
    expect(freshnessLevel(0, [0, 100])).toBe(0);
    expect(freshnessLevel(50, [50])).toBe(7); // single distinct value → newest
  });

  it("spreads a clustered set of recent rows across at least 4 distinct levels", () => {
    // Real activity clusters: many rows touched within the last day, one
    // outlier months old. A value-lerp over [min,max] would put nearly every
    // clustered row at the top level and only the outlier at the bottom — the
    // bug this fix addresses. Ranking by position among the distinct visible
    // values spreads the cluster across the ramp instead.
    const day = 24 * 60 * 60 * 1000;
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const forest: Forest = [
      node(thing({ id: "outlier", title: "outlier", status: "observed", updated_at: new Date(base - 180 * day).toISOString() })),
      node(thing({ id: "r1", title: "r1", status: "observed", updated_at: new Date(base).toISOString() })),
      node(thing({ id: "r2", title: "r2", status: "observed", updated_at: new Date(base + 1 * day).toISOString() })),
      node(thing({ id: "r3", title: "r3", status: "observed", updated_at: new Date(base + 2 * day).toISOString() })),
      node(thing({ id: "r4", title: "r4", status: "observed", updated_at: new Date(base + 3 * day).toISOString() })),
      node(thing({ id: "r5", title: "r5", status: "observed", updated_at: new Date(base + 4 * day).toISOString() })),
      node(thing({ id: "r6", title: "r6", status: "observed", updated_at: new Date(base + 5 * day).toISOString() })),
    ];
    const { rows, freshSorted } = flattenForest(forest, noFilter);
    const levels = new Map(rows.map((r) => [r.thing.id, freshnessLevel(r.lastTouchedMS, freshSorted)]));
    expect(levels.get("outlier")).toBe(0);
    expect(levels.get("r6")).toBe(7);
    const distinctLevels = new Set(levels.values());
    expect(distinctLevels.size).toBeGreaterThanOrEqual(4);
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

describe("facet lenses (status / subtype)", () => {
  const forest: Forest = [
    node(thing({ id: "p", title: "Plan", status: "observed", frontier: "blocked", subtype: "plan" }), [
      node(thing({ id: "ready", title: "ready leaf", status: "observed", frontier: "ready" })),
      node(thing({ id: "blocked", title: "blocked leaf", status: "observed", frontier: "blocked" })),
      node(thing({ id: "bug", title: "a bug", status: "observed", subtype: "issue" })),
    ]),
  ];

  it("keeps only rows matching the status facet, plus their ancestors", () => {
    // status=ready matches by frontier; the parent stays visible as an
    // ancestor of the match, the other leaves drop.
    expect(ids(forest, { ...noFilter, status: ["ready"] })).toEqual(["p", "ready"]);
  });

  it("matches the status facet by frontier, which mirrors raw status when unset", () => {
    // The bug has no frontier set, so effective() falls back to its raw status
    // "observed" — status=observed still reaches it.
    expect(ids(forest, { ...noFilter, status: ["observed"] })).toEqual(["p", "bug"]);
  });

  it("matches frontier only — a raw status with a different derived frontier is not reached by its raw value", () => {
    // The "blocked" leaf is authored status=observed but derives to
    // frontier=blocked, so status=observed (the raw value) must NOT reach it —
    // only frontier=blocked does.
    expect(ids(forest, { ...noFilter, status: ["observed"] })).not.toContain("blocked");
    expect(ids(forest, { ...noFilter, status: ["blocked"] })).toContain("blocked");
  });

  it("unions multiple status values", () => {
    expect(ids(forest, { ...noFilter, status: ["ready", "blocked"] })).toEqual(["p", "ready", "blocked"]);
  });

  it("filters by subtype", () => {
    expect(ids(forest, { ...noFilter, subtype: ["issue"] })).toEqual(["p", "bug"]);
  });

  it("ANDs status and subtype with the search hit set", () => {
    // The search matched the bug; subtype=issue keeps it, subtype=plan drops it.
    expect(ids(forest, { ...noFilter, searchIds: new Set(["bug"]), subtype: ["issue"] })).toEqual(["p", "bug"]);
    expect(ids(forest, { ...noFilter, searchIds: new Set(["bug"]), subtype: ["plan"] })).toEqual([]);
  });

  it("a status facet does NOT reveal a terminal root while showAll is off", () => {
    // showAll ALONE gates terminal: selecting status=done with the toggle off
    // shows nothing; the same lens with showAll on surfaces the closed work.
    const closed: Forest = [node(thing({ id: "done", title: "shipped", status: "done" }))];
    expect(ids(closed)).toEqual([]);
    expect(ids(closed, { ...noFilter, status: ["done"] })).toEqual([]);
    expect(ids(closed, { ...noFilter, showAll: true, status: ["done"] })).toEqual(["done"]);
  });
});

describe("isMatch (hit vs context)", () => {
  const forest: Forest = [
    node(thing({ id: "p", title: "Plan", status: "observed" }), [
      node(thing({ id: "a", title: "apple" })),
      node(thing({ id: "b", title: "banana" })),
    ]),
  ];

  // isMatch reads the per-row flag the tree styles a hit with, distinct from an
  // ancestor shown only for context.
  function matchMap(opts: FlattenOptions): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    for (const r of flattenForest(forest, opts).rows) out[r.thing.id] = r.isMatch;
    return out;
  }

  it("marks only the directly-matched row, not the ancestor kept for context", () => {
    // The search matched "a"; "p" rides along as its ancestor but is not itself a
    // hit, so the parent reads as context (isMatch false) and the leaf as a match.
    expect(matchMap({ ...noFilter, searchIds: new Set(["a"]) })).toEqual({ p: false, a: true });
  });

  it("leaves every row unmarked when no lens is active", () => {
    expect(matchMap(noFilter)).toEqual({ p: false, a: false, b: false });
  });
});

describe("declared facet lenses (f.<key>)", () => {
  const forest: Forest = [
    node(thing({ id: "p", title: "Plan", status: "observed" }), [
      node(thing({ id: "web", title: "web leaf", properties: { area: "web" } })),
      node(thing({ id: "db", title: "db leaf", properties: { area: "db" } })),
      node(thing({ id: "tagged", title: "tagged leaf", properties: { tags: ["api", "ui"] } })),
      node(thing({ id: "none", title: "no area leaf" })),
    ]),
  ];

  it("keeps rows whose property value is in the selected set, plus ancestors", () => {
    expect(ids(forest, { ...noFilter, facets: { area: ["web"] } })).toEqual(["p", "web"]);
  });

  it("unions multiple values within one facet", () => {
    expect(ids(forest, { ...noFilter, facets: { area: ["web", "db"] } })).toEqual(["p", "web", "db"]);
  });

  it("matches a multi-value facet by any member", () => {
    expect(ids(forest, { ...noFilter, facets: { tags: ["ui"] } })).toEqual(["p", "tagged"]);
  });

  it("ignores non-string members of a multi-value facet without crashing", () => {
    const f: Forest = [
      node(thing({ id: "p", title: "Plan", status: "observed" }), [
        node(thing({ id: "mixed", title: "mixed tags", properties: { tags: [1, "ui"] } })),
      ]),
    ];
    expect(ids(f, { ...noFilter, facets: { tags: ["ui"] } })).toEqual(["p", "mixed"]);
  });

  it("ANDs across distinct facet keys", () => {
    // area=web AND tags=ui share no row, so nothing matches.
    expect(ids(forest, { ...noFilter, facets: { area: ["web"], tags: ["ui"] } })).toEqual([]);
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

  it("falls back from frontier to raw status", () => {
    expect(effective(thing({ id: "x", title: "x", status: "observed", frontier: "ready" }))).toBe("ready");
    expect(effective(thing({ id: "x", title: "x", status: "observed" }))).toBe("observed");
  });
});

describe("idPrefixMatches", () => {
  const forest: Forest = [
    node(thing({ id: "je9v430hxk2sv1fs", title: "Target", status: "observed" }), [
      node(thing({ id: "je9v999900000000", title: "Sibling by prefix" })),
      node(thing({ id: "qd0pm4958fxyany9", title: "Unrelated" })),
    ]),
  ];

  it("matches a pasted full id exactly", () => {
    expect([...idPrefixMatches(forest, "je9v430hxk2sv1fs")]).toEqual(["je9v430hxk2sv1fs"]);
  });

  it("matches every id sharing a pasted prefix", () => {
    expect([...idPrefixMatches(forest, "je9v")].sort()).toEqual(["je9v430hxk2sv1fs", "je9v999900000000"]);
  });

  it("is case-insensitive on the query", () => {
    expect([...idPrefixMatches(forest, "JE9V430H")]).toEqual(["je9v430hxk2sv1fs"]);
  });

  it("ignores a query that isn't an id fragment (spaces, excluded letters)", () => {
    // 'l'/'o' aren't in the id alphabet, and a space can't be in an id — these are
    // ordinary text, so the id-prefix scan stays out of the way (text search owns them).
    expect(idPrefixMatches(forest, "plan").size).toBe(0);
    expect(idPrefixMatches(forest, "je9v 430h").size).toBe(0);
  });

  it("matches a two-character id prefix", () => {
    expect([...idPrefixMatches(forest, "je")].sort()).toEqual(["je9v430hxk2sv1fs", "je9v999900000000"]);
  });

  it("ignores a too-short fragment to avoid coincidental matches", () => {
    // Below ID_FRAGMENT_MIN a base32-valid word would id-match by accident; the
    // floor keeps short queries as pure text.
    expect(idPrefixMatches(forest, "j").size).toBe(0);
  });
});

describe("deriveFacetVocab / deriveSubtypes", () => {
  const forest: Forest = [
    node(
      thing({
        id: "p",
        title: "Plan",
        status: "observed",
        subtype: "plan",
        properties: {
          area: "web",
          created_by: "md",
          session: "abc",
          found_during: "review",
          junk: "noise",
          subtype: "property-plan",
        },
      }),
      [
        node(thing({ id: "a", title: "a", subtype: "issue", properties: { area: "db", tags: ["api", "ui"] } })),
        node(thing({ id: "b", title: "b", subtype: "issue", properties: { area: "web", created_by: "agent" } })),
        node(thing({ id: "c", title: "c", properties: { scope: "project:x" } })),
      ],
    ),
  ];

  it("collects distinct values only for declared facet keys", () => {
    expect(deriveFacetVocab(forest, ["area", "tags"])).toEqual([
      { key: "area", values: ["db", "web"] },
      { key: "tags", values: ["api", "ui"] },
    ]);
  });

  it("ignores incidental properties and property-level subtype when undeclared", () => {
    expect(deriveFacetVocab(forest, ["area"])).toEqual([
      { key: "area", values: ["db", "web"] },
    ]);
  });

  it("renders and filters a declared multi-value facet", () => {
    expect(deriveFacetVocab(forest, ["tags"])).toEqual([{ key: "tags", values: ["api", "ui"] }]);
    expect(ids(forest, { ...noFilter, facets: pickDeclaredFacets({ tags: ["ui"] }, ["tags"]) })).toEqual(["p", "a"]);
  });

  it("collects distinct non-empty subtypes, sorted", () => {
    expect(deriveSubtypes(forest)).toEqual(["issue", "plan"]);
  });

  it("returns empty vocabularies for an empty forest", () => {
    expect(deriveFacetVocab([], ["area"])).toEqual([]);
    expect(deriveSubtypes([])).toEqual([]);
  });
});

describe("pickDeclaredFacets", () => {
  it("passes only declared facet selections into flattenForest", () => {
    const forest: Forest = [
      node(thing({ id: "p", title: "Plan", status: "observed" }), [
        node(thing({ id: "web", title: "web leaf", properties: { area: "web", junk: "hide-me" } })),
        node(thing({ id: "db", title: "db leaf", properties: { area: "db", junk: "hide-me" } })),
      ]),
    ];

    expect(ids(forest, { ...noFilter, facets: pickDeclaredFacets({ junk: ["hide-me"] }, ["area"]) })).toEqual(["p", "web", "db"]);
    expect(ids(forest, { ...noFilter, facets: pickDeclaredFacets({ area: ["web"], junk: ["hide-me"] }, ["area"]) })).toEqual([
      "p",
      "web",
    ]);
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
