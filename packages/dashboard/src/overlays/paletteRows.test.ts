import { assert, describe, it } from "@effect/vitest";
import type { ListThing } from "#domain/Thing";
import {
  type FoundThing,
  markWords,
  paletteActions,
  paletteList,
  paletteScope,
  recentCount,
  rowKey,
  searchText,
} from "./paletteRows.ts";

const at = "2026-12-01T12:00:00Z";

const found = (id: number, title: string): FoundThing => ({
  id,
  title,
  body: "",
  type: "task",
  status: "open",
  created_at: at,
  updated_at: at,
});

const listed = (id: number, parent?: number): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: parent === undefined ? "plan" : "task",
  status: "open",
  frontier: "blocked",
  updated_at: at,
  ...(parent === undefined ? {} : { parent_ids: [parent] }),
});

describe("paletteList", () => {
  it("lists recent things and every action before anything is typed", () => {
    const items = Array.from({ length: 20 }, (_, i) => found(i + 1, `Thing ${i + 1}`));
    const list = paletteList({ query: "  ", found: { items, has_more: true }, scope: null });
    assert.deepStrictEqual(
      list.groups.map((group) => [group.heading, group.rows.length]),
      [
        ["Recent", recentCount],
        ["Actions", paletteActions.length],
      ],
    );
    // A blank search is recent activity, not a cut-off match list.
    assert.isFalse(list.cutOff);
  });

  it("puts what is under the plan being viewed first, keeping the server's order in each part", () => {
    const items = [found(9, "ship it"), found(2, "ship the shell"), found(3, "ship more")];
    const list = paletteList({
      query: "ship",
      found: { items, has_more: false },
      scope: { id: 1, ids: new Set([1, 2, 3]) },
    });
    assert.deepStrictEqual(
      list.groups.map((group) => [group.heading, group.rows.map(rowKey)]),
      [
        ["Under R1", ["t2", "t3"]],
        ["Everywhere else", ["t9"]],
      ],
    );
    assert.deepStrictEqual(list.rows.map(rowKey), ["t2", "t3", "t9"]);
  });

  it("says when the server cut the matches off, and lists the actions whose names hold every word", () => {
    const list = paletteList({
      query: "go inbox",
      found: { items: [found(4, "Go through the inbox")], has_more: true },
      scope: null,
    });
    assert.isTrue(list.cutOff);
    assert.deepStrictEqual(list.rows.map(rowKey), ["t4", "a:view:inbox"]);
  });

  it("shows only the actions while the search hasn't answered", () => {
    const list = paletteList({ query: "theme", found: undefined, scope: null });
    assert.deepStrictEqual(list.rows.map(rowKey), ["a:theme"]);
  });
});

describe("paletteScope", () => {
  const things = [listed(1), listed(2, 1), listed(3, 2), listed(4)];

  it("is the root of the open thing's tree with everything under it", () => {
    const scope = paletteScope(things, 3);
    assert.strictEqual(scope?.id, 1);
    assert.deepStrictEqual([...(scope?.ids ?? [])].toSorted(), [1, 2, 3]);
  });

  it("is null with nothing open, or a tree of one", () => {
    assert.isNull(paletteScope(things, null));
    assert.isNull(paletteScope(things, 4));
    assert.isNull(paletteScope(undefined, 3));
  });
});

describe("searchText", () => {
  it("sends an id written R12 as 12, and anything else as typed", () => {
    assert.strictEqual(searchText(" R12 "), "12");
    assert.strictEqual(searchText("r7"), "7");
    assert.strictEqual(searchText("T7"), "T7");
    assert.strictEqual(searchText("Tests"), "Tests");
  });
});

describe("markWords", () => {
  it("splits a title where the words occur, case-insensitively", () => {
    assert.deepStrictEqual(markWords("Ship the Shell", ["sh"]), [
      { text: "Sh", marked: true },
      { text: "ip the ", marked: false },
      { text: "Sh", marked: true },
      { text: "ell", marked: false },
    ]);
    assert.deepStrictEqual(markWords("plain", []), [{ text: "plain", marked: false }]);
  });
});
