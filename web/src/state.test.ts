import { describe, it, expect } from "vitest";
import type { Thing, TreeNode } from "./types";
import { composeState, isTerminal, MARKER_COLOR, terminalMark } from "./state";
import { tid, tname } from "./fixtureIds";

function thing(over: Partial<Thing> & { id: number }): Thing {
  return {
    body: "",
    title: tname(over.id),
    status: "open",
    type: "task",
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-01T00:00:00.000Z",
    ...over,
  };
}

function node(t: Thing, children: TreeNode[] = []): TreeNode {
  return { thing: t, children };
}

describe("composeState", () => {
  it("collapses a leaf to its own state", () => {
    expect(composeState(node(thing({ id: tid("a"), frontier: "ready" })))).toEqual({
      marker: "ready",
      claimed: false,
    });
    expect(composeState(node(thing({ id: tid("b"), frontier: "blocked" })))).toEqual({
      marker: "blocked",
      claimed: false,
    });
    expect(composeState(node(thing({ id: tid("c"), frontier: "reviewable" })))).toEqual({
      marker: "reviewable",
      claimed: false,
    });
  });

  it("reads READY on a plan blocked on its own open child while a child is ready", () => {
    // The case the composition exists for: the plan's own frontier is blocked
    // (open_child) and a row reading BLOCKED there hides available work.
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("kid"), frontier: "ready" })),
    ]);
    expect(composeState(plan).marker).toBe("ready");
  });

  it("keeps READY with the dot when one of two ready children is claimed", () => {
    // `things ready <plan>` hands back the unclaimed sibling this second, so a row
    // reading CLAIMED would hide work you could pick up.
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("a"), frontier: "ready", claimed: true })),
      node(thing({ id: tid("b"), frontier: "ready" })),
    ]);
    expect(composeState(plan)).toEqual({ marker: "ready", claimed: true });
  });

  it("falls to CLAIMED once every ready child is claimed", () => {
    // Nothing is ready-and-unclaimed, so `things ready <plan>` returns nothing.
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("a"), frontier: "ready", claimed: true })),
      node(thing({ id: tid("b"), frontier: "ready", claimed: true })),
    ]);
    expect(composeState(plan)).toEqual({ marker: "claimed", claimed: true });
  });

  it("reads CLAIMED, never READY, on a claimed leaf", () => {
    // ready.go excludes claimed things from `things ready`, so a row reading READY
    // here would promise work the CLI refuses to hand over.
    expect(composeState(node(thing({ id: tid("a"), frontier: "ready", claimed: true })))).toEqual({
      marker: "claimed",
      claimed: true,
    });
  });

  it("keeps REVIEWABLE above everything, with the dot when anything beneath is claimed", () => {
    // A reviewable thing still needs your sign-off whether or not an agent holds a
    // claim somewhere beneath it — and the row itself carries no claim here.
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "reviewable" }), [
      node(thing({ id: tid("kid"), frontier: "ready", claimed: true })),
    ]);
    expect(composeState(plan)).toEqual({ marker: "reviewable", claimed: true });
  });

  it("composes the dot over the subtree, not the row's own claim", () => {
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("mid"), frontier: "blocked" }), [
        node(thing({ id: tid("deep"), frontier: "blocked", claimed: true })),
      ]),
    ]);
    expect(composeState(plan)).toEqual({ marker: "claimed", claimed: true });
  });

  it("keeps REVIEWABLE over a ready sibling, at any depth", () => {
    // Rule 1 wins wherever the reviewable thing sits, and the ready work that
    // rule 2 would have named is a level deeper than the reviewable row.
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("needsYou"), frontier: "reviewable" })),
      node(thing({ id: tid("mid"), frontier: "blocked" }), [
        node(thing({ id: tid("deep"), frontier: "ready" })),
      ]),
    ]);
    expect(composeState(plan).marker).toBe("reviewable");
  });

  it("finds ready work at depth past a claimed child", () => {
    // Fixture (b) of the goal's verification, one level deeper: the claim is on a
    // direct child and the unclaimed ready thing is a grandchild, so a walk that
    // stopped at the first claim it met would read CLAIMED and hide it.
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("held"), frontier: "ready", claimed: true })),
      node(thing({ id: tid("mid"), frontier: "blocked" }), [
        node(thing({ id: tid("deep"), frontier: "ready" })),
      ]),
    ]);
    expect(composeState(plan)).toEqual({ marker: "ready", claimed: true });
  });

  it("reads BLOCKED when nothing in the subtree is actionable", () => {
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("kid"), frontier: "blocked" })),
    ]);
    expect(composeState(plan)).toEqual({ marker: "blocked", claimed: false });
  });

  it("ignores terminal descendants", () => {
    // Closed work is neither waiting on you nor pickable, and a lingering claim on
    // a done row must not light the dot.
    const plan = node(thing({ id: tid("plan"), type: "plan", frontier: "blocked" }), [
      node(thing({ id: tid("done"), status: "done", claimed: true })),
      node(thing({ id: tid("canceled"), status: "canceled", frontier: "reviewable" })),
    ]);
    expect(composeState(plan)).toEqual({ marker: "blocked", claimed: false });
  });
});

describe("isTerminal", () => {
  it("reads terminal from raw status or derived frontier", () => {
    expect(isTerminal(thing({ id: tid("a"), status: "done" }))).toBe(true);
    expect(isTerminal(thing({ id: tid("b"), status: "canceled" }))).toBe(true);
    expect(isTerminal(thing({ id: tid("c"), status: "open", frontier: "done" }))).toBe(true);
    expect(isTerminal(thing({ id: tid("d"), status: "open", frontier: "ready" }))).toBe(false);
  });
});

describe("MARKER_COLOR", () => {
  it("uses no red — a snag is investigation work and belongs elsewhere", () => {
    expect(Object.values(MARKER_COLOR)).not.toContain("--state-snag");
  });
});

describe("terminalMark", () => {
  it("marks the two closed words and nothing else", () => {
    // The glyph and the word travel together: the graph's node chips, the parent chip
    // and the rail's related items all read this one table, so a done thing cannot
    // pick up a different mark on a different surface.
    expect(terminalMark("done")).toEqual({ glyph: "✓", word: "done" });
    expect(terminalMark("canceled")).toEqual({ glyph: "✕", word: "canceled" });
    for (const live of ["open", "ready", "blocked", "reviewable", "claimed", ""]) {
      expect(terminalMark(live), live).toBeNull();
    }
  });
});
