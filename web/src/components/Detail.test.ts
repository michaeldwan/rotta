import { describe, expect, it } from "vitest";
import { goalStateMarker, goalStateToken } from "./Detail";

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
