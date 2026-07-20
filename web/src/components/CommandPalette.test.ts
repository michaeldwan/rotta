import { describe, expect, it } from "vitest";
import { commandPaletteItems } from "./CommandPalette";
import type { Thing } from "../types.gen";

const thing = (id: string, title: string): Thing => ({
  id,
  title,
  body: "",
  status: "open",
  type: "observation",
  priority: 0,
  created_at: "2026-06-26T00:00:00.000Z",
  updated_at: "2026-06-26T00:00:00.000Z",
});

describe("commandPaletteItems", () => {
  it("renders results only for the current query and scope", () => {
    const current = { q: "2w", scope: "git:github.com/michaeldwan/things" };
    const target = thing("2wb5t0tnpyp5da20", "Prove it real");

    expect(commandPaletteItems(current, { key: current, things: [target] }, false)).toEqual([target]);
    expect(commandPaletteItems({ ...current, q: "prove" }, { key: current, things: [target] }, false)).toEqual([]);
    expect(commandPaletteItems({ ...current, scope: "project:other" }, { key: current, things: [target] }, false)).toEqual([]);
  });

  it("clears results for blank queries and rejected searches", () => {
    const current = { q: "2w", scope: "git:github.com/michaeldwan/things" };
    const target = thing("2wb5t0tnpyp5da20", "Prove it real");

    expect(commandPaletteItems(null, { key: current, things: [target] }, false)).toEqual([]);
    expect(commandPaletteItems(current, { key: current, things: [target] }, true)).toEqual([]);
  });
});
