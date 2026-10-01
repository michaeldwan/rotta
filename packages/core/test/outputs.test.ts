import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import {
  AmbiguousPrefixError,
  ClaimHeldError,
  CycleError,
  DuplicateEdgeError,
  EdgeNotFoundError,
  EmptyUpdateError,
  errorEnvelope,
  ForeignNoteParentError,
  GoalsRequirePlanError,
  NotFoundError,
  OpenDescendantsError,
  Refusal,
  TaskParentError,
  ThingsError,
  UnachievedGoalsError,
  ValidationError,
} from "../src/errors.ts";
import {
  commentSets,
  edgeSets,
  listSets,
  mutationSets,
  readySets,
  showSets,
  treeSets,
  type ProjectionSets,
} from "../src/fields.ts";
import { tools, type OperationName } from "../src/operations/index.ts";
import { close, create, goal, parent, plan, run, stamp, task, test, type Json } from "./helpers.ts";

// The tool output schemas and the refusal schema against what the tools
// return: every field a result can carry is typed, closed sets are enums, no
// schema admits a key it doesn't name, and every real result decodes strictly,
// so a field added without a type fails here.

const strict = { onExcessProperty: "error", errors: "all" } as const;

type JsonSchema = {
  readonly $ref?: string;
  readonly type?: string;
  readonly enum?: ReadonlyArray<string>;
  readonly anyOf?: ReadonlyArray<JsonSchema>;
  readonly properties?: Record<string, JsonSchema>;
  readonly additionalProperties?: boolean | JsonSchema;
  readonly items?: JsonSchema;
};

/** A tool's published output schema, closed as the MCP server publishes it, with a resolver for its $refs. */
const outputDocument = (name: OperationName) => {
  const document = Schema.toJsonSchemaDocument(tools[name].output!, strict) as unknown as {
    readonly schema: JsonSchema;
    readonly definitions?: Record<string, JsonSchema>;
  };
  const resolve = (schema: JsonSchema): JsonSchema =>
    schema.$ref === undefined
      ? schema
      : resolve(document.definitions![schema.$ref.split("/").at(-1)!]!);
  return { schema: resolve(document.schema), resolve };
};

/** The tools that return one thing, edge or comment, rather than {items}. */
const single = new Set<OperationName>(["new", "update", "delete", "link", "unlink", "comment"]);

/** The fields each tool's result rows can carry. claim and release take no fields. */
const fieldSets: Record<OperationName, ReadonlyArray<ProjectionSets>> = {
  show: [showSets],
  list: [listSets],
  tree: [treeSets],
  ready: [readySets],
  new: [mutationSets],
  update: [mutationSets],
  delete: [mutationSets],
  apply: [mutationSets, edgeSets],
  link: [edgeSets],
  unlink: [edgeSets],
  comment: [commentSets],
  claim: [],
  release: [],
};
const operationNames = Object.keys(fieldSets) as ReadonlyArray<OperationName>;

describe("output schemas", () => {
  it("type every field a result can carry, and admit no other key", () => {
    for (const name of operationNames) {
      const { schema, resolve } = outputDocument(name);
      const row = single.has(name) ? schema : resolve(schema.properties!.items!.items!);
      const shapes = (row.anyOf ?? [row]).map(resolve);
      for (const sets of fieldSets[name]) {
        const allowed = [...sets.allowed.top];
        assert.isTrue(
          shapes.some((shape) => allowed.every((field) => field in (shape.properties ?? {}))),
          `${name}: a row shape types every field of ${allowed.join(", ")}`,
        );
      }

      // Every object is closed, except a thing's free-form properties; nothing
      // is typed as unknown, except a property's value.
      const visited = new Set<JsonSchema>();
      const walk = (node: JsonSchema, path: string) => {
        const resolved = resolve(node);
        if (visited.has(resolved)) return;
        visited.add(resolved);
        assert.isNotEmpty(Object.keys(resolved), `${name}: ${path} is typed`);
        if (path.endsWith(".properties") && resolved.type === "object") {
          assert.isUndefined(resolved.properties, `${name}: ${path} is free-form`);
          return;
        }
        if (resolved.type === "object") {
          assert.strictEqual(resolved.additionalProperties, false, `${name}: ${path} is closed`);
        }
        for (const [key, child] of Object.entries(resolved.properties ?? {})) {
          walk(child, `${path}.${key}`);
        }
        for (const member of resolved.anyOf ?? []) walk(member, path);
        if (resolved.items !== undefined) walk(resolved.items, `${path}[]`);
      };
      walk(schema, name);

      for (const shape of shapes) {
        const properties = shape.properties ?? {};
        for (const field of ["status", "frontier", "type"]) {
          if (field in properties) {
            assert.isNotEmpty(resolve(properties[field]!).enum, `${name}: ${field} is an enum`);
          }
        }
      }
    }
  });
});

/**
 * A project whose things carry every field a result can: a stamped, commented
 * plan with an inherited comment, tasks with tags, properties, a subtype,
 * blocks edges and a claim, a closed task with its status-change comment, and,
 * after 15 days, stale work.
 */
const fixture = Effect.gen(function* () {
  const root = yield* plan("root", "approved");
  yield* stamp(root.id, "approved", 1, "the target is right");
  yield* run("comment", { id: root.id, title: "context", body: "read this first" });
  const step = yield* task("step", root.id, {
    subtype: "issue",
    tags: ["schema"],
    properties: { area: "core", nested: { depth: 2 } },
  });
  const sibling = yield* task("sibling", root.id);
  yield* run("link", { source: sibling.id, target: step.id, type: "blocks" });
  const finished = yield* task("finished", root.id);
  yield* close(finished.id);
  yield* run("claim", { ids: [sibling.id] });
  const note = yield* create("note", { body: "a body" });
  yield* TestClock.adjust("15 days");
  return { root, step, sibling, finished, note };
});

/** A plan under root holding a note and a task, to cancel with reparent_notes_to. */
const nestedPlan = (root: number) =>
  Effect.gen(function* () {
    const nested = yield* plan("nested", "approved");
    yield* parent(nested.id, root);
    const finding = yield* create("finding");
    yield* parent(finding.id, nested.id);
    yield* task("owned", nested.id);
    return nested;
  });

const decodes = (name: OperationName, result: unknown) =>
  Schema.decodeUnknownEffect(tools[name].output!)(result, strict).pipe(
    Effect.mapError((error) => new Error(`${name}: ${error.message}`)),
  );

/** A tool's result rows: the items of a wrapped result, or the result itself. */
const rows = (name: OperationName, result: Json): Array<Json> =>
  single.has(name) ? [result] : (result.items as Array<Json>);

describe("tool results", () => {
  test("decode strictly with their tool's output schema, for every projection", () =>
    Effect.gen(function* () {
      const { root, step, sibling, finished, note } = yield* fixture;
      const relates = { source: note.id, target: root.id, type: "relates_to" };
      const seen = new Map<OperationName, Set<string>>();
      const call = (name: OperationName, args: Json, fields?: string) =>
        Effect.gen(function* () {
          const result = yield* run(name, { ...args, ...(fields === undefined ? {} : { fields }) });
          yield* decodes(name, result);
          if (fields === "all") {
            const keys = seen.get(name) ?? new Set();
            for (const row of rows(name, result)) for (const key of Object.keys(row)) keys.add(key);
            seen.set(name, keys);
          }
          return result;
        });

      const thingSelections = [
        "properties.area",
        "edges.outgoing",
        "edges.incoming.blocks",
        "goals",
      ];
      for (const fields of [undefined, "all", "slim", ...thingSelections]) {
        const thingsOnly = thingSelections.includes(fields!);
        yield* call(
          "new",
          {
            title: "made",
            body: "b",
            type: "plan",
            goals: [goal("made")],
            tags: ["x"],
            properties: { area: "new" },
          },
          fields,
        );
        yield* call("update", { id: step.id, title: "step, edited" }, fields);
        yield* call("show", { ids: [root.id, step.id, sibling.id, finished.id] }, fields);
        yield* call("list", { filter: { status: ["open", "done"] } }, fields);
        yield* call("tree", { ids: [root.id] }, fields);
        yield* call("ready", { targets: [root.id], include_claimed: true }, fields);
        yield* call(
          "apply",
          {
            ops: [
              { op: "new", title: "batched", ref: "$b" },
              { op: "link", source: "$b", target: root.id, type: "child_of" },
              { op: "update", id: "$b", title: "batched, edited" },
              { op: "unlink", source: "$b", target: root.id, type: "child_of" },
              { op: "delete", id: "$b" },
            ],
          },
          fields,
        );
        const nested = yield* nestedPlan(root.id);
        yield* call(
          "update",
          {
            id: nested.id,
            status: "canceled",
            message: "not needed",
            reparent_notes_to: root.id,
          },
          fields,
        );
        if (!thingsOnly) {
          yield* call("link", relates, fields);
          yield* call("unlink", relates, fields);
          yield* call("comment", { id: step.id, title: "a title", body: "a comment" }, fields);
        }
      }

      const claimed = yield* run("claim", { ids: [step.id] });
      yield* decodes("claim", claimed);
      yield* decodes(
        "claim",
        yield* run("claim", { ids: [step.id], token: claimed.items[0].token }),
      );
      yield* decodes("release", yield* run("release", { ids: [step.id] }));

      // The fixture reached every field, so the decodes above checked each one.
      const covers = (name: OperationName, fields: Iterable<string>) => {
        const missing = [...fields].filter((field) => !seen.get(name)?.has(field));
        assert.deepStrictEqual(missing, [], `${name} returned every field`);
      };
      covers("show", showSets.allowed.top);
      covers("update", ["effects"]);
      covers("ready", ["unblocks", "claimed_at"]);
      covers("link", edgeSets.allowed.top);
      // The comment tool never narrates a status change; show's comments carry those.
      covers(
        "comment",
        [...commentSets.allowed.top].filter((field) => !field.endsWith("_status")),
      );

      const [shownRoot, shownStep, , shownFinished] = (yield* run("show", {
        ids: [root.id, step.id, sibling.id, finished.id],
      })).items as Array<Json>;
      assert.include(Object.keys(shownRoot!.goals[0]), "description");
      assert.include(Object.keys(shownRoot!.goals[0]), "stamped_at");
      assert.isTrue(shownRoot!.stale);
      assert.deepInclude(shownStep!.inherited_context, {
        comment_id: shownRoot!.comments[0].id,
        thing_id: root.id,
        title: "context",
        body: "read this first",
        kind: "comment",
        created_at: shownRoot!.comments[0].created_at,
        created_by: shownRoot!.comments[0].created_by,
      });
      assert.deepInclude(shownFinished!.comments[0], { from_status: "open", to_status: "done" });
    }));
});

/** One refusal of each kind, and of each detail shape a kind has. */
const refusals: ReadonlyArray<ThingsError> = [
  new ValidationError({ reason: "a rule" }),
  new ValidationError({ field: "title", reason: "required" }),
  new NotFoundError({ kind: "goal", id: "3" }),
  new AmbiguousPrefixError({
    prefix: "zz",
    matches: [{ id: 1, alias: "zz000000000000a0", title: "one" }],
    count: 12,
  }),
  new EdgeNotFoundError({ source_id: 1, target_id: 2, edge_type: "blocks" }),
  new CycleError({ source_id: 1, target_id: 2, edge_type: "child_of" }),
  new DuplicateEdgeError({ source_id: 1, target_id: 2, edge_type: "relates_to" }),
  new EmptyUpdateError({}),
  new ClaimHeldError({ thing_id: 1 }),
  new ClaimHeldError({ thing_id: 1, claimed_by: "pi/1" }),
  new OpenDescendantsError({ open_descendants: [{ id: 2, title: "child", status: "open" }] }),
  new UnachievedGoalsError({
    thing_id: 1,
    unachieved_goals: [{ id: 1, outcome: "shipped", state: "approved" }],
  }),
  new UnachievedGoalsError({ unachieved_goals: [] }),
  new GoalsRequirePlanError({ thing_id: 1, type: "task", goal_ids: [1, 2] }),
  new TaskParentError({ tasks: [{ id: 2, title: "stranded" }] }),
  new ForeignNoteParentError({ note_id: 3, parent_id: 4, destination_id: 1 }),
];

describe("the refusal schema", () => {
  it("decodes every refusal's envelope as the member its code names", () => {
    const covered = new Set(refusals.map((error) => error.constructor));
    assert.isTrue(
      ThingsError.members.every((member) => covered.has(member)),
      "every refusal kind has a sample",
    );
    const decode = Schema.decodeUnknownSync(Refusal);
    for (const error of refusals) {
      for (const input of [undefined, 7, "#7"]) {
        const envelope = errorEnvelope(error, input);
        const decoded = decode(envelope, strict);
        assert.deepStrictEqual(decoded, envelope, error._tag);
        assert.strictEqual(decoded.code, error.code);
      }
    }
  });

  it("refuses a detail its code doesn't have", () => {
    const decode = Schema.decodeUnknownSync(Refusal);
    const envelope = errorEnvelope(new ClaimHeldError({ thing_id: 1 }));
    assert.throws(() => decode({ ...envelope, detail: { thing_id: 1, extra: true } }, strict));
    assert.throws(() => decode({ ...envelope, code: "cycle" }, strict));
  });
});
