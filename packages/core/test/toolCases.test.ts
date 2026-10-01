import { assert, describe } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { tools } from "../src/index.ts";
import type { OperationName } from "../src/operations/index.ts";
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
// effects field, the published output schemas against real results, update's
// null and empty values, and a reviewable plan still holding what it blocks.

/** The tools that return one thing or edge, rather than {items}. */
const single = new Set<OperationName>(["new", "update", "delete", "link", "unlink", "comment"]);

/** A tool's result rows: the items of a wrapped result, or the result itself. */
const rows = (name: OperationName, result: Json): Array<Json> =>
  single.has(name) ? [result] : (result.items as Array<Json>);

type JsonSchema = {
  readonly $ref?: string;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
  readonly properties?: Record<string, JsonSchema>;
  readonly items?: JsonSchema;
};

/** The keys a tool's output schema types on one result row. */
const typedKeys = (name: OperationName): ReadonlySet<string> => {
  const document = Schema.toJsonSchemaDocument(tools[name].output!) as unknown as {
    readonly schema: JsonSchema;
    readonly definitions?: Record<string, JsonSchema>;
  };
  const resolve = (schema: JsonSchema): JsonSchema =>
    schema.$ref === undefined
      ? schema
      : resolve(document.definitions![schema.$ref.split("/").at(-1)!]!);
  let row = resolve(document.schema);
  if (!single.has(name)) row = resolve(row.properties!.items!.items!);
  const shapes = (row.anyOf ?? [row]).map(resolve);
  return new Set(shapes.flatMap((shape) => Object.keys(shape.properties ?? {})));
};

/** Encodes a result with the tool's output schema, as a host does before sending it. */
const encodes = (name: OperationName, result: unknown) =>
  Schema.encodeUnknownEffect(tools[name].output!)(result).pipe(
    Effect.mapError((error) => new Error(`${name}: ${error.message}`)),
  );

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

describe("output schemas", () => {
  test("every tool's result encodes with its output schema, for the default, all and slim fields", () =>
    Effect.gen(function* () {
      const { root, step, note } = yield* fixture;
      const edge = { source: note.id, target: root.id, type: "relates_to" };
      for (const selection of [{}, { fields: "all" }, { fields: "slim" }]) {
        const calls: ReadonlyArray<readonly [OperationName, Json]> = [
          ["new", { title: "made", body: "b" }],
          ["link", edge],
          ["unlink", edge],
          ["comment", { id: step.id, body: "a comment" }],
          ["update", { id: step.id, title: "step, edited" }],
          ["show", { ids: [root.id, step.id] }],
          ["list", { filter: { status: "open" } }],
          ["tree", { ids: [root.id] }],
          ["ready", { targets: [root.id], include_claimed: true }],
          [
            "apply",
            {
              ops: [
                { op: "new", title: "batched", ref: "$b" },
                { op: "link", source: "$b", target: root.id, type: "child_of" },
                { op: "update", id: "$b", title: "batched, edited" },
              ],
            },
          ],
        ];
        for (const [name, args] of calls) {
          yield* encodes(name, yield* run(name, { ...args, ...selection }));
        }
        const doomed = yield* create("doomed");
        yield* encodes("delete", yield* run("delete", { id: doomed.id, ...selection }));
      }

      const claimed = yield* run("claim", { ids: [step.id] });
      yield* encodes("claim", claimed);
      yield* encodes("ready", yield* run("ready", { include_claimed: true, fields: "all" }));
      yield* encodes(
        "claim",
        yield* run("claim", { ids: [step.id], token: claimed.items[0].token }),
      );
      yield* encodes("release", yield* run("release", { ids: [step.id] }));

      const deleted = yield* run("delete", { id: root.id, fields: "all" });
      assert.isNotEmpty(deleted.effects, "the delete cascades, so effects are encoded too");
      yield* encodes("delete", deleted);
    }));

  test("a call without fields returns only fields its output schema types", () =>
    Effect.gen(function* () {
      const { root, step, note } = yield* fixture;
      yield* run("claim", { ids: [step.id] });
      const edge = { source: note.id, target: root.id, type: "relates_to" };
      const calls: ReadonlyArray<readonly [OperationName, Json]> = [
        ["new", { title: "another" }],
        ["comment", { id: step.id, body: "c" }],
        ["link", edge],
        ["update", { id: note.id, title: "note, edited", subtype: "finding" }],
        ["list", {}],
        ["tree", { ids: [root.id] }],
        ["ready", { include_claimed: true }],
        [
          "apply",
          {
            ops: [
              { op: "new", title: "batched" },
              { op: "unlink", ...edge },
            ],
          },
        ],
        ["delete", { id: note.id }],
      ];
      for (const [name, args] of calls) {
        const typed = typedKeys(name);
        const results = rows(name, yield* run(name, args));
        assert.isNotEmpty(results, name);
        for (const row of results) {
          const untyped = Object.keys(row).filter((key) => key !== "children" && !typed.has(key));
          assert.deepStrictEqual(untyped, [], name);
        }
      }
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
