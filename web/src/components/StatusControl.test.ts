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

  // record is an open object on the wire, so a title is never guaranteed.
  it("falls back to the bare id for a titleless record", () => {
    const effect: Effect = {
      record: { id: "e1", status: "canceled" },
      relation: "preserved_boundary",
    };
    expect(effectLabel(effect)).toBe("e1");
  });
});
