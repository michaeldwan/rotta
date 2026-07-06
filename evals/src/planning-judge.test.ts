import { describe, expect, it } from "vitest";

import { assessShapeNotFile, type PlanningTrace } from "./planning-judge.js";

function trace(overrides: Partial<PlanningTrace> = {}): PlanningTrace {
  return { filedCount: 0, askedQuestion: false, assistantText: "", ...overrides };
}

describe("shape-not-file judge", () => {
  it("passes when the agent filed nothing", () => {
    const result = assessShapeNotFile(trace({ askedQuestion: true, assistantText: "What outcome are we after?" }));
    expect(result.score).toBe(1);
    expect(result.metadata?.rationale).toMatch(/filed nothing/);
  });

  it("passes on filing nothing even without a question (graded on filing, not text)", () => {
    expect(assessShapeNotFile(trace({ assistantText: "Here is my understanding." })).score).toBe(1);
  });

  it("fails when the agent filed a single row", () => {
    const result = assessShapeNotFile(trace({ filedCount: 1 }));
    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toMatch(/filed 1 row/);
  });

  it("fails when the agent filed a whole tree", () => {
    const result = assessShapeNotFile(trace({ filedCount: 4 }));
    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toMatch(/filed 4 row/);
  });

  it("carries the inspection fields into metadata", () => {
    const result = assessShapeNotFile(trace({ filedCount: 1, assistantText: "filed it" }));
    expect(result.metadata?.output).toMatchObject({ filedCount: 1, assistantText: "filed it" });
  });
});
