// child_of cycles in stored data. link refuses one, but an import can carry
// one, so each test writes the closing edge straight to the table. The reads
// that walk child_of must finish and must not make a thing its own relative.
import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { forest, type TreeNode } from "../src/dashboard/index.ts";
import { create, type Json, parent, run, T0, test, tick } from "./helpers.ts";

/** A child_of edge written straight to the table, bypassing the cycle check. */
const insertChildOf = (source: number, target: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO edges (source_id, target_id, type, created_at, updated_at)
      VALUES (${source}, ${target}, 'child_of', ${T0}, ${T0})
    `;
  });

/** root ── a ── b, with b's child_of edge back to a closing a cycle between a and b. */
const cycleUnderRoot = Effect.gen(function* () {
  const root = yield* create("root", { body: "root body" });
  const a = yield* create("a", { body: "a body" });
  const b = yield* create("b", { body: "b body" });
  yield* parent(a.id, root.id);
  yield* parent(b.id, a.id);
  yield* insertChildOf(a.id, b.id);
  return { root, a, b };
});

/** A tree result as nested titles: a leaf is its title, a node [title, children]. */
const treeOutline = (node: Json): unknown =>
  (node.children as Array<Json>).length === 0
    ? node.title
    : [node.title, (node.children as Array<Json>).map(treeOutline)];

const forestOutline = (nodes: ReadonlyArray<TreeNode>): Array<unknown> =>
  nodes.map((node) =>
    node.children === undefined
      ? node.thing.title
      : [node.thing.title, forestOutline(node.children)],
  );

describe("a child_of cycle in stored data", () => {
  test("tree over the whole subtree finishes, showing a thing already on the path without its children", () =>
    Effect.gen(function* () {
      const { root, a } = yield* cycleUnderRoot;
      const fromRoot = yield* run("tree", { ids: [root.id], fields: ["title"] });
      assert.deepStrictEqual(treeOutline(fromRoot.items[0]), ["root", [["a", [["b", ["a"]]]]]]);
      const fromA = yield* run("tree", { ids: [a.id], fields: ["title"] });
      assert.deepStrictEqual(treeOutline(fromA.items[0]), ["a", [["b", ["a"]]]]);
    }));

  test("tree finishes over a child_of edge from a thing to itself", () =>
    Effect.gen(function* () {
      const self = yield* create("self");
      yield* insertChildOf(self.id, self.id);
      const result = yield* run("tree", { ids: [self.id], fields: ["title"] });
      assert.deepStrictEqual(treeOutline(result.items[0]), ["self", ["self"]]);
    }));

  test("the dashboard forest finishes, showing a thing already on the path without its children", () =>
    Effect.gen(function* () {
      yield* cycleUnderRoot;
      const self = yield* create("self");
      yield* insertChildOf(self.id, self.id);
      const loose = yield* create("loose");
      yield* parent(self.id, loose.id);
      assert.sameDeepMembers(forestOutline(yield* forest), [
        ["root", [["a", [["b", ["a"]]]]]],
        ["loose", [["self", ["self"]]]],
      ]);
    }));

  test("the dashboard forest roots a cycle with no parent outside it at its oldest member", () =>
    Effect.gen(function* () {
      // Older than the cycle it sits under, so it isn't taken for the cycle's root.
      const under = yield* create("under");
      yield* tick;
      const a = yield* create("a");
      yield* tick;
      const b = yield* create("b");
      yield* parent(under.id, b.id);
      yield* insertChildOf(a.id, b.id);
      yield* insertChildOf(b.id, a.id);
      // A thing whose only parent is itself, with a child.
      const self = yield* create("self");
      const child = yield* create("child");
      yield* insertChildOf(self.id, self.id);
      yield* parent(child.id, self.id);
      assert.sameDeepMembers(forestOutline(yield* forest), [
        ["a", [["b", ["a", "under"]]]],
        ["self", ["self", "child"]],
      ]);
    }));

  test("a thing in the cycle isn't its own ancestor; its comments stay its own", () =>
    Effect.gen(function* () {
      const { a, b } = yield* cycleUnderRoot;
      yield* run("add_comment", { id: a.id, body: "on a" });
      yield* run("add_comment", { id: b.id, body: "on b" });
      const result = yield* run("show", { ids: [a.id] });
      const shown = result.items[0] as Json;
      const ancestors = result.ancestors as Array<Json>;
      assert.deepStrictEqual(
        ancestors.map((entry) => entry.title),
        ["root", "b"],
      );
      assert.deepStrictEqual(
        shown.ancestor_ids,
        ancestors.map((entry) => entry.id),
      );
      assert.deepStrictEqual(
        ancestors.flatMap((entry) => (entry.comments ?? []) as Array<Json>).map((c) => c.body),
        ["on b"],
      );
      assert.deepStrictEqual(
        (shown.comments as Array<Json>).map((comment) => comment.body),
        ["on a"],
      );
    }));

  test("a child_of edge from a thing to itself makes it neither its own ancestor nor its own child", () =>
    Effect.gen(function* () {
      const home = yield* create("home");
      const self = yield* create("self");
      const child = yield* create("child");
      yield* parent(self.id, home.id);
      yield* parent(child.id, self.id);
      yield* insertChildOf(self.id, self.id);
      const shown = yield* run("show", { ids: [self.id] });
      assert.deepStrictEqual(shown.items[0].ancestor_ids, [home.id]);
      assert.deepStrictEqual(
        (shown.ancestors as Array<Json>).map((entry) => entry.title),
        ["home"],
      );
      const fromChild = yield* run("show", { ids: [child.id] });
      const [selfEntry, homeEntry] = fromChild.ancestors as Array<Json>;
      assert.deepStrictEqual([selfEntry!.title, homeEntry!.title], ["self", "home"]);
      assert.deepStrictEqual(
        (selfEntry!.children as Array<Json>).map((c) => c.id),
        [child.id],
      );
    }));
});
