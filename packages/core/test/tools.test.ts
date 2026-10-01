import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  decodeToolInput,
  errorEnvelope,
  NotFoundError,
  tools,
  ValidationError,
} from "../src/index.ts";
import { project, resolveApplySelectors, resolveSelector, showSets } from "../src/fields.ts";

// The published shape protocol.test.ts in tests/mcp checks, pinned here so a
// schema change shows up in the core's own tests.
const inputs: Record<string, { properties: Array<string>; required: Array<string> }> = {
  new: {
    properties: [
      "title",
      "body",
      "type",
      "status",
      "subtype",
      "tags",
      "properties",
      "goals",
      "message",
      "fields",
    ],
    required: ["title"],
  },
  comment: { properties: ["id", "title", "body", "fields"], required: ["id"] },
  show: { properties: ["ids", "fields"], required: ["ids"] },
  list: { properties: ["filter", "fields"], required: [] },
  tree: { properties: ["ids", "depth", "fields"], required: ["ids"] },
  ready: { properties: ["targets", "include_claimed", "fields"], required: [] },
  update: {
    properties: [
      "id",
      "title",
      "body",
      "type",
      "status",
      "subtype",
      "tags",
      "properties",
      "goals",
      "comments",
      "message",
      "reparent_to",
      "reparent_notes_to",
      "fields",
    ],
    required: ["id"],
  },
  link: {
    properties: ["source", "target", "type", "fields"],
    required: ["source", "target", "type"],
  },
  unlink: {
    properties: ["source", "target", "type", "fields"],
    required: ["source", "target", "type"],
  },
  delete: { properties: ["id", "fields"], required: ["id"] },
  apply: { properties: ["ops", "fields"], required: ["ops"] },
  claim: { properties: ["ids", "token"], required: ["ids"] },
  release: { properties: ["ids", "token"], required: ["ids"] },
  prime: { properties: ["topic"], required: ["topic"] },
};
const wrapped = new Set(["show", "list", "tree", "ready", "apply", "claim", "release"]);

describe("tool schemas", () => {
  it("publish object inputs and outputs with the fields and required keys the suite checks", () => {
    assert.deepStrictEqual(Object.keys(tools).toSorted(), Object.keys(inputs).toSorted());
    for (const tool of Object.values(tools)) {
      const input = Schema.toJsonSchemaDocument(tool.input, { onExcessProperty: "error" })
        .schema as {
        type: string;
        properties: Record<string, unknown>;
        required?: Array<string>;
        additionalProperties: boolean;
      };
      assert.strictEqual(input.type, "object", tool.name);
      assert.strictEqual(input.additionalProperties, false, tool.name);
      assert.deepStrictEqual(
        Object.keys(input.properties),
        inputs[tool.name]!.properties,
        tool.name,
      );
      assert.deepStrictEqual(
        (input.required ?? []).toSorted(),
        inputs[tool.name]!.required.toSorted(),
        tool.name,
      );
      if (tool.output === undefined) {
        assert.strictEqual(tool.name, "prime");
        continue;
      }
      const output = Schema.toJsonSchemaDocument(tool.output).schema as {
        type: string;
        properties: Record<string, { type?: string }>;
        required?: Array<string>;
      };
      assert.strictEqual(output.type, "object", tool.name);
      if (wrapped.has(tool.name)) {
        assert.include(output.required ?? [], "items", tool.name);
        assert.strictEqual(output.properties.items?.type, "array", tool.name);
      } else {
        assert.notProperty(output.properties, "items", tool.name);
        const expected =
          tool.name === "link" || tool.name === "unlink"
            ? ["source_id", "target_id", "type"]
            : ["id"];
        for (const key of expected) assert.property(output.properties, key, tool.name);
      }
    }
  });

  it.effect("decode strictly, refusing as validation", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* decodeToolInput("show", { ids: [1, "#2"] }), {
        ids: [1, "#2"],
      });
      assert.deepStrictEqual(yield* decodeToolInput("list", undefined), {});
      for (const [name, args] of [
        ["show", { ids: [] }],
        ["show", { ids: [1], extra: true }],
        ["new", { title: "x", status: null }],
        ["tree", { ids: [1], depth: -1 }],
        ["update", { id: 1, comments: [{ id: 1, remove: false }] }],
        ["apply", { ops: [] }],
        ["apply", { ops: [{ op: "new", ref: "no-dollar", title: "x" }] }],
      ] as const) {
        const error = yield* Effect.flip(decodeToolInput(name, args));
        assert.instanceOf(error, ValidationError);
        assert.strictEqual(error.code, "validation");
      }
    }),
  );
});

describe("errorEnvelope", () => {
  it("renders the wire shape, with input only when given and detail only when set", () => {
    const notFound = new NotFoundError({ kind: "thing", id: "7" });
    assert.deepStrictEqual(errorEnvelope(notFound, 7), {
      error: "thing not found: 7",
      code: "not_found",
      detail: { kind: "thing", id: "7" },
      input: 7,
    });
    assert.deepStrictEqual(
      errorEnvelope(new ValidationError({ field: "title", reason: "required" })),
      {
        error: "title: required",
        code: "validation",
        detail: { message: "required", field: "title" },
      },
    );
  });
});

describe("fields", () => {
  it.effect("resolves defaults, named sets and explicit lists", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* resolveSelector(undefined, showSets), { all: true });
      assert.deepStrictEqual(yield* resolveSelector(" all ", showSets), { all: true });
      assert.deepStrictEqual(yield* resolveSelector("id, properties.a.b", showSets), {
        all: false,
        paths: [["id"], ["properties", "a", "b"]],
      });
      for (const bad of ["bogus", "slim,title", "id,,title", "id.", "comments.body"]) {
        const error = yield* Effect.flip(resolveSelector(bad, showSets));
        assert.strictEqual(error.field, "fields", bad);
      }
      const apply = yield* resolveApplySelectors("id,source_id");
      assert.deepStrictEqual(apply.thing, apply.edge);
      yield* Effect.flip(resolveApplySelectors("children"));
      const slim = yield* resolveApplySelectors("slim");
      assert.notDeepEqual(slim.thing, slim.edge);
    }),
  );

  it("projects in canonical key order, keeping the shape of dotted paths", () => {
    const record: Record<string, unknown> = {
      updated_by: "x",
      title: "t",
      id: 1,
      properties: { b: 2, a: { c: 3, d: 4 } },
    };
    const all = project(record, { all: true });
    assert.deepStrictEqual(Object.keys(all), ["id", "title", "properties", "updated_by"]);
    assert.deepStrictEqual(Object.keys(all.properties as object), ["a", "b"]);
    assert.deepStrictEqual(
      project(record, { all: false, paths: [["properties", "a", "d"], ["missing"], ["id"]] }),
      { id: 1, properties: { a: { d: 4 } } },
    );
  });
});
