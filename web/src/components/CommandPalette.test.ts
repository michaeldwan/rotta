import { describe, expect, it } from "vitest";
import { commandPaletteItems } from "./CommandPalette";
import type { Thing } from "../types";

const thing = (id: number, title: string): Thing => ({
  id,
  title,
  body: "",
  status: "open",
  type: "note",
  created_at: "2026-06-26T00:00:00.000Z",
  updated_at: "2026-06-26T00:00:00.000Z",
});

describe("commandPaletteItems", () => {
  it("renders results only for the current query", () => {
    const current = { q: "prove" };
    const target = thing(42, "Prove it real");

    expect(commandPaletteItems(current, { key: current, things: [target] }, false)).toEqual([
      target,
    ]);
    expect(
      commandPaletteItems({ q: "prove it" }, { key: current, things: [target] }, false),
    ).toEqual([]);
  });

  it("clears results for blank queries and rejected searches", () => {
    const current = { q: "42" };
    const target = thing(42, "Prove it real");

    expect(commandPaletteItems(null, { key: current, things: [target] }, false)).toEqual([]);
    expect(commandPaletteItems(current, { key: current, things: [target] }, true)).toEqual([]);
  });
});
