import { assert, describe, it } from "@effect/vitest";
import { indexThings } from "#domain/Thing";
import { row } from "./fixtures.ts";
import {
  dependencyOrder,
  filterOutline,
  highlight,
  linkGroups,
  outlineLevel,
  parseQuery,
} from "./outline.ts";

const ids = (things: ReadonlyArray<{ readonly id: number }>) => things.map((t) => t.id);

// Plan 1 holds: 4 must finish before 3, which must finish before 2; a note 5
// and an older note 6; a done task 7 and a nested plan 8 holding 9.
const index = indexThings([
  row(1, { type: "plan", frontier: "blocked" }),
  row(2, { parent_ids: [1], frontier: "blocked", edges: { incoming: { blocks: [3] } } }),
  row(3, {
    parent_ids: [1],
    frontier: "blocked",
    title: "Build the outline filter",
    edges: { incoming: { blocks: [4] }, outgoing: { blocks: [2] } },
  }),
  row(4, { parent_ids: [1], edges: { outgoing: { blocks: [3] } } }),
  row(5, { parent_ids: [1], type: "note", frontier: "open", updated_at: "2026-12-02T00:00:00Z" }),
  row(6, { parent_ids: [1], type: "note", frontier: "open" }),
  row(7, { parent_ids: [1], status: "done", frontier: "done" }),
  row(8, { parent_ids: [1], type: "plan", title: "Nested plan" }),
  row(9, {
    parent_ids: [8],
    title: "Filter the outline by words",
    status: "done",
    frontier: "done",
  }),
  row(10, {
    edges: {
      outgoing: { relates_to: [1], supersedes: [4] },
      incoming: { relates_to: [2], blocks: [3] },
    },
  }),
]);

describe("outline", () => {
  it("puts work in dependency order, then notes newest first, then closed things", () => {
    const level = outlineLevel(index, 1);
    assert.deepStrictEqual(ids(level.work), [4, 8, 3, 2]);
    assert.deepStrictEqual(ids(level.notes), [5, 6]);
    assert.deepStrictEqual(ids(level.closed), [7]);
  });

  it("orders siblings by id when no blocks edge joins them, and survives a cycle", () => {
    const a = row(1, { edges: { incoming: { blocks: [2] } } });
    const b = row(2, { edges: { incoming: { blocks: [1] } } });
    assert.deepStrictEqual(ids(dependencyOrder([row(3), b, a])).length, 3);
    assert.deepStrictEqual(ids(dependencyOrder([row(5), row(4)])), [4, 5]);
  });

  it("finds things at any depth by words or id, open first, with the path to each", () => {
    const words = filterOutline(index, 1, parseQuery("outline FILTER")!);
    assert.deepStrictEqual(ids(words.map((m) => m.thing)), [3, 9]);
    assert.deepStrictEqual(ids(words[1]!.path), [8]);
    assert.deepStrictEqual(words[0]!.path, []);
    assert.deepStrictEqual(
      ids(filterOutline(index, 1, parseQuery("R9")!).map((m) => m.thing)),
      [9],
    );
    assert.deepStrictEqual(filterOutline(index, 1, parseQuery("nothing like it")!), []);
    assert.strictEqual(parseQuery("  "), undefined);
    assert.deepStrictEqual(parseQuery("r9"), { _tag: "Id", prefix: "9" });
    assert.deepStrictEqual(parseQuery("T9"), { _tag: "Words", words: ["t9"] });
  });

  it("marks the words a query matches in a title", () => {
    assert.deepStrictEqual(highlight("Build the outline filter", parseQuery("FILTER")), [
      { text: "Build the outline ", hit: false },
      { text: "filter", hit: true },
    ]);
  });
});

describe("links", () => {
  it("groups a thing's links in the page's order, Related from both directions", () => {
    const groups = linkGroups(index, index.byId.get(10)!);
    assert.deepStrictEqual(
      groups.map((g) => [g.label, ids(g.things)]),
      [
        ["Blocked by", [3]],
        ["Related", [1, 2]],
        ["Supersedes", [4]],
      ],
    );
  });

  it("has no groups for a thing with no links", () => {
    assert.deepStrictEqual(linkGroups(index, index.byId.get(6)!), []);
  });
});
