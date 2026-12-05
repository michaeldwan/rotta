import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  decodeToolInput,
  NotFoundError,
  refusalOf,
  toRefusal,
  tools,
  ValidationError,
  withoutProject,
} from "../src/index.ts";
import { listSets, project, resolveSelector, showSets } from "../src/fields.ts";

// The published shape protocol.test.ts in tests/mcp checks, pinned here so a
// schema change shows up in the core's own tests.
const inputs: Record<string, { properties: Array<string>; required: Array<string> }> = {
  show: { properties: ["ids", "fields", "project"], required: ["ids"] },
  list: { properties: ["filter", "fields", "project"], required: [] },
  tree: { properties: ["ids", "depth", "fields", "project"], required: ["ids"] },
  ready: { properties: ["targets", "include_claimed", "token", "fields", "project"], required: [] },
  create: {
    properties: [
      "title",
      "body",
      "type",
      "subtype",
      "tags",
      "properties",
      "goals",
      "parent",
      "token",
      "project",
    ],
    required: ["title"],
  },
  update: {
    properties: [
      "id",
      "title",
      "body",
      "type",
      "subtype",
      "tags",
      "properties",
      "token",
      "project",
    ],
    required: ["id"],
  },
  close: {
    properties: ["id", "status", "message", "reparent_notes_to", "token", "project"],
    required: ["id", "status", "message"],
  },
  reopen: { properties: ["id", "message", "token", "project"], required: ["id"] },
  move: { properties: ["id", "parent", "token", "project"], required: ["id", "parent"] },
  delete: { properties: ["id", "token", "project"], required: ["id"] },
  link: {
    properties: ["source", "target", "type", "token", "project"],
    required: ["source", "target", "type"],
  },
  unlink: {
    properties: ["source", "target", "type", "token", "project"],
    required: ["source", "target", "type"],
  },
  add_goal: {
    properties: ["id", "outcome", "verification", "position", "token", "project"],
    required: ["id", "outcome", "verification"],
  },
  edit_goal: {
    properties: ["id", "goal", "outcome", "verification", "position", "token", "project"],
    required: ["id", "goal"],
  },
  remove_goal: { properties: ["id", "goal", "token", "project"], required: ["id", "goal"] },
  approve_goals: { properties: ["id", "goals", "reason", "token", "project"], required: ["id"] },
  reject_goal: {
    properties: ["id", "goal", "reason", "token", "project"],
    required: ["id", "goal", "reason"],
  },
  mark_goal_achieved: {
    properties: ["id", "goal", "evidence", "token", "project"],
    required: ["id", "goal", "evidence"],
  },
  mark_goal_unmet: {
    properties: ["id", "goal", "evidence", "token", "project"],
    required: ["id", "goal", "evidence"],
  },
  add_comment: { properties: ["id", "title", "body", "token", "project"], required: ["id"] },
  delete_comment: { properties: ["id", "token", "project"], required: ["id"] },
  apply: { properties: ["ops", "token", "project"], required: ["ops"] },
  claim: { properties: ["ids", "token", "project"], required: ["ids"] },
  release: { properties: ["ids", "token", "project"], required: ["ids"] },
  prime: { properties: ["topic"], required: ["topic"] },
  projects: { properties: [], required: [] },
  create_project: { properties: ["project"], required: ["project"] },
};
/** The tools that can delete or overwrite what's there, as their annotations say. */
const destructive = ["delete", "delete_comment", "remove_goal", "apply"];
const wrapped = new Set(["show", "list", "tree", "ready", "apply", "claim", "release", "projects"]);

describe("tool schemas", () => {
  it("publish object inputs and outputs with the fields and required keys the suite checks", () => {
    assert.deepStrictEqual(Object.keys(tools).toSorted(), Object.keys(inputs).toSorted());
    for (const tool of Object.values(tools)) {
      const input = Schema.toJsonSchemaDocument(tool.input, { onExcessProperty: "error" })
        .schema as {
        type: string;
        properties?: Record<string, unknown>;
        required?: Array<string>;
        additionalProperties: boolean;
      };
      assert.strictEqual(input.type, "object", tool.name);
      assert.strictEqual(input.additionalProperties, false, tool.name);
      assert.deepStrictEqual(
        Object.keys(input.properties ?? {}),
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
            : tool.name.endsWith("_comment")
              ? ["id", "thing_id", "body"]
              : tool.name === "create_project"
                ? ["project", "created"]
                : ["id"];
        for (const key of expected) assert.property(output.properties, key, tool.name);
      }
    }
    assert.sameMembers(
      Object.values(tools)
        .filter((tool) => !tool.readOnly && tool.destructive)
        .map((tool) => tool.name),
      destructive,
    );
  });

  it("type fields as a list of the read's field names, and thing ids as integers", () => {
    type Node = { [key: string]: unknown };
    const strings: Array<string> = [];
    // Every schema node at a thing-id or fields key that admits a string.
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) return node.forEach((item, i) => walk(item, `${path}[${i}]`));
      if (typeof node !== "object" || node === null) return;
      const object = node as Node;
      for (const [key, value] of Object.entries(object)) walk(value, `${path}.${key}`);
      if (
        object.type === "string" &&
        /\.(ids|id|targets|source|target|parent|reparent_notes_to|fields)\b/.test(path)
      ) {
        if (!(typeof object.pattern === "string" && object.pattern.startsWith("^\\$")))
          strings.push(path);
      }
    };
    for (const tool of Object.values(tools)) {
      const document = Schema.toJsonSchemaDocument(tool.input, { onExcessProperty: "error" });
      walk({ schema: document.schema, $defs: document.definitions }, tool.name);
      const fields = (document.schema as { properties?: Record<string, Node> }).properties?.fields;
      if (fields === undefined) continue;
      assert.strictEqual(fields.type, "array", tool.name);
      assert.isArray((fields.items as Node).enum, tool.name);
    }
    // The enum of field names is a list of strings; only those and apply's
    // $name refs may be strings.
    assert.deepStrictEqual(
      strings.filter((path) => !path.endsWith(".fields.items")),
      [],
    );
  });

  it.effect("take an optional project on every tool but prime, projects and create_project", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* decodeToolInput("show", { ids: [1], project: "things" }), {
        ids: [1],
        project: "things",
      });
      // apply takes it beside ops, not in an op.
      assert.deepStrictEqual(
        yield* decodeToolInput("apply", {
          ops: [{ op: "create", title: "x" }],
          token: "t",
          project: "things",
        }),
        { ops: [{ op: "create", title: "x" }], token: "t", project: "things" },
      );
      for (const [name, args] of [
        ["apply", { ops: [{ op: "create", title: "x", project: "things" }] }],
        ["prime", { topic: "planning", project: "things" }],
        ["projects", { project: "things" }],
        ["show", { ids: [1], project: 7 }],
      ] as const) {
        const error = yield* Effect.flip(decodeToolInput(name, args));
        assert.strictEqual(toRefusal(error).code, "validation", `${name} ${JSON.stringify(args)}`);
      }
    }),
  );

  it("drop project from a decoded input before its operation runs", () => {
    assert.deepStrictEqual(withoutProject({ ids: [1], project: "things" }), { ids: [1] });
    const input = { ids: [1] };
    assert.strictEqual(withoutProject(input), input);
  });

  it.effect("decode strictly, refusing as validation", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* decodeToolInput("show", { ids: [1, 2] }), {
        ids: [1, 2],
      });
      assert.deepStrictEqual(yield* decodeToolInput("list", undefined), {});
      for (const [name, args] of [
        ["show", { ids: [] }],
        ["show", { ids: [1, "#2"] }],
        ["show", { ids: [1], extra: true }],
        ["show", { ids: [1], fields: "all" }],
        ["create", { title: "x", status: "open" }],
        ["create", { title: "x", fields: ["id"] }],
        ["close", { id: 1, status: "open", message: "x" }],
        ["close", { id: 1, status: "done" }],
        ["close", { id: 1, status: "done", message: "  " }],
        ["move", { id: 1 }],
        ["reject_goal", { id: 1, goal: 1 }],
        ["mark_goal_achieved", { id: 1, goal: 1, evidence: "" }],
        ["approve_goals", { id: 1, goals: [] }],
        ["delete_comment", { id: "$c" }],
        ["tree", { ids: [1], depth: -1 }],
        ["tree", { ids: [1], depth: 0 }],
        ["list", { filter: { status: "open" } }],
        ["update", { id: 1, status: "done" }],
        ["update", { id: 1, goals: [] }],
        ["apply", { ops: [] }],
        ["apply", { ops: [{ op: "create", ref: "no-dollar", title: "x" }] }],
      ] as const) {
        const error = yield* Effect.flip(decodeToolInput(name, args));
        assert.strictEqual(toRefusal(error).code, "validation", `${name} ${JSON.stringify(args)}`);
      }
    }),
  );
});

describe("input problems", () => {
  const problems = (name: keyof typeof tools, args: unknown) =>
    Effect.map(
      Effect.flip(decodeToolInput(name, args)),
      (error) =>
        toRefusal(error) as unknown as {
          message: string;
          op_index?: number;
          op?: string;
          problems: Array<Record<string, unknown>>;
        },
    );

  it.effect("name each problem by its path, with what was expected", () =>
    Effect.gen(function* () {
      const refusal = yield* problems("show", { ids: ["4", 0] });
      assert.deepStrictEqual(
        refusal.problems.map((problem) => problem.path),
        ["ids[0]", "ids[1]"],
      );
      assert.match(String(refusal.problems[0]!.expected), /^integer/);
      const missing = yield* problems("show", {});
      assert.deepStrictEqual(
        missing.problems.map((problem) => problem.path),
        ["ids"],
      );
    }),
  );

  it.effect("list an enum's allowed values, and the closest to what was sent", () =>
    Effect.gen(function* () {
      const fields = yield* problems("show", { ids: [1], fields: ["id", "titel"] });
      assert.deepStrictEqual(fields.problems[0]!.allowed, showSets.names);
      assert.deepInclude(fields.problems[0], { path: "fields[1]", closest: "title" });
      const status = yield* problems("list", { filter: { status: ["opne"] } });
      assert.deepInclude(status.problems[0], {
        path: "filter.status[0]",
        allowed: ["open", "done", "canceled"],
        closest: "open",
      });
      const far = yield* problems("list", { fields: ["parents"] });
      assert.deepStrictEqual(far.problems[0]!.allowed, listSets.names);
      assert.notProperty(far.problems[0], "closest");
      const short = yield* problems("apply", { ops: [{ op: "nope" }] });
      assert.notProperty(short.problems[0], "closest");
    }),
  );

  it.effect("name the closest known key to an unknown one", () =>
    Effect.gen(function* () {
      const refusal = yield* problems("show", { id: [1] });
      const unknown = refusal.problems.find((problem) => problem.path === "id");
      assert.deepInclude(unknown, { closest: "ids" });
      assert.includeMembers(unknown!.allowed as Array<string>, ["ids", "fields"]);
      const nested = yield* problems("list", { filter: { statuss: ["open"] } });
      assert.deepInclude(nested.problems[0], { path: "filter.statuss", closest: "status" });
    }),
  );

  it.effect("name an apply op's problem by its index, and an unknown op by the ops allowed", () =>
    Effect.gen(function* () {
      // The first bad op is refused, with only its own problems.
      const refusal = yield* problems("apply", {
        ops: [{ op: "link", source: "x", target: 2, type: "blocks" }, { op: "merge" }],
      });
      assert.deepInclude(refusal, { op_index: 0, op: "link" });
      assert.deepStrictEqual(
        refusal.problems.map((problem) => problem.path),
        ["ops[0].source"],
      );
      const unknown = yield* problems("apply", {
        ops: [{ op: "create", title: "fine" }, { op: "merge" }],
      });
      assert.deepInclude(unknown, { op_index: 1 });
      assert.deepInclude(unknown.problems[0], {
        path: "ops[1].op",
        allowed: [
          "create",
          "update",
          "close",
          "reopen",
          "move",
          "delete",
          "link",
          "unlink",
          "add_goal",
          "edit_goal",
          "remove_goal",
          "approve_goals",
          "reject_goal",
          "mark_goal_achieved",
          "mark_goal_unmet",
          "add_comment",
          "delete_comment",
        ],
      });
    }),
  );
});

describe("refusalOf", () => {
  it("renders one object: code, message, the error's own fields, and where it happened", () => {
    const notFound = new NotFoundError({ kind: "thing", id: 7 });
    const { message, ...located } = refusalOf(notFound, { id: 7 });
    assert.isString(message);
    assert.deepStrictEqual<object>(located, { code: "not_found", kind: "thing", id: 7 });
    const { message: _, ...validation } = refusalOf(
      new ValidationError({ field: "title", reason: "required" }),
      { op_index: 2, op: "create" },
    );
    assert.deepStrictEqual<object>(validation, {
      code: "validation",
      path: "title",
      op_index: 2,
      op: "create",
    });
  });
});

describe("fields", () => {
  it("resolves the default view when omitted, else the names given", () => {
    assert.deepStrictEqual(resolveSelector(undefined, showSets), showSets.default);
    assert.deepStrictEqual(resolveSelector(undefined, listSets), listSets.default);
    assert.deepStrictEqual(resolveSelector(["id", "title"], showSets), {
      all: false,
      names: ["id", "title"],
    });
  });

  it("projects in canonical key order, skipping a name the record lacks", () => {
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
      project(record, { all: false, names: ["properties", "missing", "id"] }),
      { id: 1, properties: { a: { c: 3, d: 4 }, b: 2 } },
    );
  });
});
