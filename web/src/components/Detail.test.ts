import { describe, expect, it } from "vitest";
import { goalStateMarker, goalStateToken, nameForReasons } from "./Detail";
import type { Thing } from "../types.gen";

// These cover the pure state→glyph/color mapping the goals checklist renders
// with (GoalRow in Detail.tsx). The checklist's actual DOM output (badges,
// stale marker, prose-block removal) isn't covered here — the project has no
// DOM/component test harness (vitest.config.ts runs environment "node", no
// jsdom/testing-library dependency) — so that's verified by the Go API test
// (internal/web/web_test.go TestThingByIDIncludesGoalsWithDerivedState) plus a
// manual `bin/things-dev web` check.
describe("goalStateMarker", () => {
  it("maps declared/approved/achieved to their glyphs", () => {
    expect(goalStateMarker("declared")).toBe("○");
    expect(goalStateMarker("approved")).toBe("◐");
    expect(goalStateMarker("achieved")).toBe("✓");
  });

  it("falls back to ? for an unrecognized state rather than guessing", () => {
    expect(goalStateMarker("rejected")).toBe("?");
    expect(goalStateMarker("")).toBe("?");
  });
});

describe("goalStateToken", () => {
  it("maps each state to its own goal-state badge color token", () => {
    expect(goalStateToken("declared")).toBe("goal-declared");
    expect(goalStateToken("approved")).toBe("goal-approved");
    expect(goalStateToken("achieved")).toBe("goal-achieved");
  });

  it("falls back to fg-dim for an unrecognized state", () => {
    expect(goalStateToken("unmet")).toBe("fg-dim");
  });
});

// nameForReasons resolves a frontier reason's thing_id to a display name from
// the composed detail — edge neighbors' titles and goals' outcomes — without
// branching on the reason type, so a new reason type resolves as data.
describe("nameForReasons", () => {
  const base = { id: "self", title: "Self", body: "", status: "observed", priority: 0, created_at: "", updated_at: "" } as unknown as Thing;

  it("names an edge neighbor (any direction) by its title", () => {
    const thing: Thing = {
      ...base,
      edges: {
        incoming: { child_of: [{ id: "kid", title: "Child work", status: "observed" }] },
        outgoing: { blocks: [{ id: "blk", title: "Blocker", status: "observed" }] },
      },
    };
    const m = nameForReasons(thing);
    expect(m.get("kid")).toBe("Child work");
    expect(m.get("blk")).toBe("Blocker");
  });

  it("names a goal (a goal_unapproved reason's id) by its outcome", () => {
    const thing: Thing = {
      ...base,
      goals: [{ id: "g1", outcome: "The thing works", verification: "", state: "declared", is_stale: false, position: 1, thing_id: "self", created_at: "" }],
    };
    expect(nameForReasons(thing).get("g1")).toBe("The thing works");
  });

  it("has no entry for an unknown id (caller falls back to the short id)", () => {
    expect(nameForReasons(base).get("missing")).toBeUndefined();
  });
});
