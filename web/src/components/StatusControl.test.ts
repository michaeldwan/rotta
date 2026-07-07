import { describe, expect, it } from "vitest";
import { effectLabel } from "./StatusControl";
import type { Effect } from "../status";

describe("effectLabel", () => {
  it("renders a titled record as title (id)", () => {
    const effect: Effect = {
      record: { id: "c1", title: "open child", status: "canceled" },
      relation: "cascaded_descendant",
    };
    expect(effectLabel(effect)).toBe("open child (c1)");
  });

  it("falls back to the bare id for a titleless record (resolved_evidence)", () => {
    const effect: Effect = {
      record: { id: "e1", status: "done" },
      relation: "resolved_evidence",
      reason: "addressed by x",
    };
    expect(effectLabel(effect)).toBe("e1");
  });
});
