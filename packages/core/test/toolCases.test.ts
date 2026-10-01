import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  approvedPlan,
  close,
  create,
  ids,
  parent,
  plan,
  readyIds,
  refuse,
  run,
  show,
  stamp,
  task,
  test,
  type Json,
} from "./helpers.ts";

// Tool-level behavior the MCP suite doesn't reach: which tools take the
// effects field, update's null and empty values, and a reviewable plan still
// holding what it blocks. The output schemas against real results are in
// outputs.test.ts.

/** A plan with an approved goal, a task under it, and a note linked to both. */
const fixture = Effect.gen(function* () {
  const root = yield* plan("root", "approved");
  const step = yield* task("step", root.id);
  const note = yield* create("note", { body: "a body" });
  return { root, step, note };
});

describe("the effects field", () => {
  test("is selectable on thing writes and apply, and refused on reads and edge writes", () =>
    Effect.gen(function* () {
      const { root, step, note } = yield* fixture;
      const edge = { source: note.id, target: root.id, type: "relates_to" };

      // A write with no effects leaves the key out, rather than an empty list.
      const created = yield* run("new", { title: "made", fields: "id,effects" });
      assert.deepStrictEqual(created, { id: created.id });
      assert.deepStrictEqual(
        yield* run("update", { id: note.id, title: "renamed", fields: "effects" }),
        {},
      );
      const applied = yield* run("apply", {
        ops: [
          { op: "update", id: note.id, title: "again" },
          { op: "link", ...edge },
        ],
        fields: "id,effects",
      });
      assert.deepStrictEqual(applied.items, [{ id: note.id }, {}]);
      const deleted = yield* run("delete", { id: step.id, fields: "effects" });
      assert.deepStrictEqual(Object.keys(deleted), []);

      for (const [name, args] of [
        ["show", { ids: [root.id] }],
        ["list", {}],
        ["tree", { ids: [root.id] }],
        ["ready", {}],
        ["link", edge],
        ["unlink", edge],
      ] as const) {
        yield* refuse(name, { ...args, fields: "id,effects" });
      }
      yield* refuse("comment", { id: root.id, body: "x", fields: "effects" });
      assert.notProperty(yield* show(root.id), "comments");
    }));

  test("the retired effect field names are refused on every write", () =>
    Effect.gen(function* () {
      const { root, note } = yield* fixture;
      const edge = { source: note.id, target: root.id, type: "relates_to" };
      for (const fields of ["cascaded_descendants", "preserved_boundary_descendants", "cascaded"]) {
        yield* refuse("new", { title: "x", fields });
        yield* refuse("update", { id: note.id, title: "x", fields });
        yield* refuse("link", { ...edge, fields });
        yield* refuse("apply", { ops: [{ op: "new", title: "x" }], fields });
      }
      assert.deepStrictEqual(ids(yield* run("list", {})), [root.id, 2, note.id]);
      assert.strictEqual((yield* show(note.id)).title, "note");
    }));

  test("one write lists moved notes, then canceled work, then work kept for another parent", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root");
      const other = yield* approvedPlan("other");
      const nested = yield* approvedPlan("nested");
      yield* parent(nested.id, root.id);
      const finding = yield* create("finding");
      yield* parent(finding.id, nested.id);
      const owned = yield* task("owned", nested.id);
      const shared = yield* task("shared", nested.id);
      yield* parent(shared.id, other.id);

      const canceled = yield* run("update", {
        id: nested.id,
        status: "canceled",
        message: "not needed",
        reparent_notes_to: root.id,
        fields: "effects",
      });
      assert.deepStrictEqual(
        (canceled.effects as Array<Json>).map((effect) => [effect.relation, effect.record.id]),
        [
          ["reparented_note", finding.id],
          ["cascaded_descendant", owned.id],
          ["preserved_boundary", shared.id],
        ],
      );
      assert.deepInclude(canceled.effects[0].record, {
        removed_parents: [nested.id],
        linked_to: root.id,
      });
    }));
});

describe("update values", () => {
  test("null clears body and subtype; an empty title or status and a null message are refused", () =>
    Effect.gen(function* () {
      const thing = yield* create("nullable", {
        body: "body",
        subtype: "issue",
        properties: { area: "cli" },
      });
      yield* run("update", {
        id: thing.id,
        body: null,
        subtype: null,
        properties: { area: null },
      });
      const cleared = yield* show(thing.id);
      assert.strictEqual(cleared.body, "");
      assert.notProperty(cleared, "subtype");
      assert.notProperty(cleared.properties, "area");

      const before = yield* show(thing.id);
      for (const patch of [
        { title: "" },
        { status: "" },
        { message: null, title: "x" },
        { status: "submitted" },
      ]) {
        yield* refuse("update", { id: thing.id, ...patch });
        yield* refuse("apply", { ops: [{ op: "update", id: thing.id, ...patch }] });
      }
      yield* refuse("apply", { ops: [{ op: "new", title: "" }] });
      for (const status of ["planned", "submitted"]) {
        yield* refuse("apply", { ops: [{ op: "new", title: "x", status }] });
      }
      assert.deepStrictEqual(yield* show(thing.id), before);
      assert.deepStrictEqual(ids(yield* run("list", {})), [thing.id]);
    }));

  test("a reserved property stored before the rule doesn't block other edits, and can only be deleted", () =>
    Effect.gen(function* () {
      const thing = yield* create("legacy", { properties: { area: "cli" } });
      const sql = yield* SqlClient;
      yield* sql`
        INSERT INTO properties (thing_id, key, value, updated_at)
        VALUES (${thing.id}, 'title', '"legacy shadow"', 0)
      `;
      assert.strictEqual((yield* show(thing.id)).properties.title, "legacy shadow");

      yield* run("update", { id: thing.id, subtype: "issue" });
      yield* run("update", { id: thing.id, properties: { title: null } });
      const properties = (yield* show(thing.id)).properties;
      assert.notProperty(properties, "title");
      assert.strictEqual(properties.area, "cli");

      const error = yield* refuse("update", { id: thing.id, properties: { title: "new shadow" } });
      assert.strictEqual((error as unknown as { field: string }).field, "properties.title");
    }));
});

describe("apply refs", () => {
  test("a bare $ is not a ref name", () =>
    Effect.gen(function* () {
      yield* refuse("apply", { ops: [{ op: "new", ref: "$", title: "x" }] });
      assert.deepStrictEqual(ids(yield* run("list", {})), []);
    }));
});

describe("list filters", () => {
  test("every filter key composes in one call", () =>
    Effect.gen(function* () {
      const match = yield* create("find me", {
        subtype: "question",
        tags: ["a"],
        properties: { k: "v" },
      });
      yield* create("find me too", { subtype: "question", tags: ["a"] });
      const filter = {
        status: "open",
        type: ["note"],
        unparented: true,
        stale: false,
        frontier: ["open"],
        subtype: ["question"],
        search: "find",
        tags: ["a"],
        properties: { k: "v" },
      };
      assert.deepStrictEqual(ids(yield* run("list", { filter })), [match.id]);
      assert.deepStrictEqual(ids(yield* run("list", { filter: { ...filter, stale: true } })), []);
    }));
});

describe("a reviewable plan", () => {
  test("still blocks what it blocks until it closes", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const first = yield* plan("first", "approved");
      const second = yield* plan("second", "approved");
      yield* parent(first.id, root.id);
      yield* parent(second.id, root.id);
      yield* run("link", { source: first.id, target: second.id, type: "blocks" });
      yield* stamp(first.id, "achieved");

      assert.strictEqual((yield* show(first.id)).frontier, "reviewable");
      assert.strictEqual((yield* show(second.id)).frontier, "blocked");
      assert.deepStrictEqual(yield* readyIds({ targets: [root.id] }), []);

      yield* close(first.id);
      assert.deepStrictEqual(yield* readyIds({ targets: [root.id] }), [second.id]);
    }));
});
