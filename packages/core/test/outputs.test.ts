import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import {
  ClaimHeldError,
  CycleError,
  DuplicateEdgeError,
  EdgeNotFoundError,
  EmptyUpdateError,
  ForeignNoteParentError,
  GoalsRequirePlanError,
  NotFoundError,
  OpenDescendantsError,
  Refusal,
  refusalOf,
  TaskParentError,
  ThingsError,
  UnachievedGoalsError,
  ValidationError,
} from "../src/errors.ts";
import {
  approveGoalsView,
  commentView,
  edgeView,
  effectsMutationView,
  goalMutationView,
  listSets,
  mutationView,
  readySets,
  showSets,
  treeSets,
  type Selector,
} from "../src/fields.ts";
import { tools, type OperationName } from "../src/operations/index.ts";
import {
  close,
  create,
  goal,
  parent,
  plan,
  run,
  stamp,
  summarize,
  task,
  test,
  type Json,
} from "./helpers.ts";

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
  readonly required?: ReadonlyArray<string>;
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
const single = new Set<OperationName>([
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
]);

const names = (view: Selector) => (view.all ? [] : view.names);

/**
 * The fields each tool's result rows can carry: a read's `fields` names, a
 * write's default view. claim and release return a fixed shape.
 */
const fieldSets: Record<OperationName, ReadonlyArray<ReadonlyArray<string>>> = {
  show: [showSets.names],
  list: [listSets.names],
  tree: [treeSets.names],
  ready: [readySets.names],
  create: [names(mutationView)],
  update: [names(mutationView)],
  close: [names(effectsMutationView)],
  reopen: [names(mutationView)],
  move: [names(effectsMutationView)],
  delete: [names(effectsMutationView)],
  add_goal: [names(goalMutationView)],
  edit_goal: [names(goalMutationView)],
  remove_goal: [names(goalMutationView)],
  approve_goals: [names(approveGoalsView)],
  reject_goal: [names(goalMutationView)],
  mark_goal_achieved: [names(goalMutationView)],
  mark_goal_unmet: [names(goalMutationView)],
  apply: [
    names(effectsMutationView),
    names(goalMutationView),
    names(approveGoalsView),
    names(edgeView),
    names(commentView),
  ],
  link: [names(edgeView)],
  unlink: [names(edgeView)],
  add_comment: [names(commentView)],
  delete_comment: [names(commentView)],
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
      for (const allowed of fieldSets[name]) {
        assert.isTrue(
          shapes.some((shape) => allowed.every((field) => field in (shape.properties ?? {}))),
          `${name}: a row shape types every field of ${allowed.join(", ")}`,
        );
      }
      // And no field the tool never returns. A tree node's children are structure.
      if (fieldSets[name].length > 0) {
        const returned = new Set([
          ...fieldSets[name].flat(),
          ...(name === "tree" ? ["children"] : []),
        ]);
        for (const shape of shapes) {
          const extra = Object.keys(shape.properties ?? {}).filter((field) => !returned.has(field));
          assert.deepStrictEqual(extra, [], `${name}: a row shape types only fields it returns`);
        }
      }

      // Every object is closed, except a thing's free-form properties and a
      // refusal in errors, which carries its code's own fields; nothing is
      // typed as unknown, except a property's value.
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
        if (path === `${name}.errors[]`) {
          assert.deepStrictEqual(resolved.required, ["id", "code", "message"]);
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
 * blocks edges, summaries and a claim, a closed task with its status-change
 * comment, and, after 15 days, stale work.
 */
const fixture = Effect.gen(function* () {
  const root = yield* plan("root", "approved");
  yield* stamp(root.id, "approved", 1, "the target is right");
  yield* run("add_comment", { id: root.id, title: "context", body: "read this first" });
  const step = yield* task("step", root.id, {
    subtype: "issue",
    tags: ["schema"],
    properties: { area: "core", nested: { depth: 2 } },
  });
  const sibling = yield* task("sibling", root.id);
  yield* run("link", { source: sibling.id, target: step.id, type: "blocks" });
  yield* summarize(sibling.id);
  const finished = yield* task("finished", root.id);
  yield* close(finished.id);
  const note = yield* create("note", { body: "a body" });
  yield* TestClock.adjust("15 days");
  // Claimed after the clock moves, so the claim is still live.
  yield* run("claim", { ids: [sibling.id] });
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
  test("decode strictly with their tool's output schema, for every projection and the default views", () =>
    Effect.gen(function* () {
      const { root, step, sibling, finished, note } = yield* fixture;
      const relates = { source: note.id, target: root.id, type: "relates_to" };
      const seen = new Map<OperationName, Set<string>>();
      const reads = new Set<OperationName>(["show", "list", "tree", "ready"]);
      const every: Partial<Record<OperationName, ReadonlyArray<string>>> = {
        show: showSets.names,
        list: listSets.names,
        tree: treeSets.names,
        ready: readySets.names,
      };
      const call = (name: OperationName, args: Json, selection?: string) =>
        Effect.gen(function* () {
          const fields =
            !reads.has(name) || selection === undefined
              ? undefined
              : selection === "all"
                ? every[name]
                : [selection];
          const result = yield* run(name, { ...args, ...(fields === undefined ? {} : { fields }) });
          yield* decodes(name, result);
          if (selection === "all" || !reads.has(name)) {
            const keys = seen.get(name) ?? new Set();
            for (const row of rows(name, result)) for (const key of Object.keys(row)) keys.add(key);
            seen.set(name, keys);
          }
          return result;
        });

      const thingSelections = ["properties", "edges", "goals"];
      for (const fields of [undefined, "all", ...thingSelections]) {
        const thingsOnly = thingSelections.includes(fields!);
        yield* call(
          "create",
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
              { op: "create", title: "batched", ref: "$b" },
              { op: "link", source: "$b", target: root.id, type: "child_of" },
              { op: "update", id: "$b", title: "batched, edited" },
              { op: "add_comment", id: "$b", body: "batched comment" },
              { op: "unlink", source: "$b", target: root.id, type: "child_of" },
              { op: "delete", id: "$b" },
            ],
          },
          fields,
        );
        const nested = yield* nestedPlan(root.id);
        yield* call(
          "close",
          {
            id: nested.id,
            status: "canceled",
            message: "not needed",
            reparent_notes_to: root.id,
          },
          fields,
        );
        yield* call("reopen", { id: nested.id, message: "needed after all" }, fields);
        yield* call("move", { id: note.id, parent: root.id }, fields);
        yield* call("move", { id: note.id, parent: null }, fields);
        const goals = yield* plan("goal tools");
        yield* call("add_goal", { id: goals.id, ...goal("second") }, fields);
        yield* call("edit_goal", { id: goals.id, goal: 2, outcome: "second, edited" }, fields);
        yield* call("approve_goals", { id: goals.id }, fields);
        yield* call("reject_goal", { id: goals.id, goal: 1, reason: "too vague" }, fields);
        yield* call("approve_goals", { id: goals.id }, fields);
        yield* call("apply", { ops: [{ op: "approve_goals", id: goals.id }] }, fields);
        yield* call("mark_goal_achieved", { id: goals.id, goal: 2, evidence: "ran" }, fields);
        yield* call("mark_goal_unmet", { id: goals.id, goal: 2, evidence: "failed" }, fields);
        yield* call("remove_goal", { id: goals.id, goal: 2 }, fields);
        if (!thingsOnly) {
          yield* call("link", relates, fields);
          yield* call("unlink", relates, fields);
          const comment = yield* call(
            "add_comment",
            { id: step.id, title: "a title", body: "a comment" },
            fields,
          );
          yield* call("delete_comment", { id: comment.id }, fields);
        }
      }

      const claimed = yield* run("claim", { ids: [step.id] });
      yield* decodes("claim", claimed);
      yield* decodes(
        "claim",
        yield* run("claim", { ids: [step.id], token: claimed.items[0].token }),
      );
      yield* decodes("release", yield* run("release", { ids: [step.id] }));
      // A call over several ids where some failed lists them in errors.
      for (const [name, args] of [
        ["show", { ids: [step.id, 999] }],
        ["tree", { ids: [999, step.id] }],
        ["claim", { ids: [step.id, 999] }],
        ["release", { ids: [999, step.id] }],
      ] as const) {
        const partial = yield* run(name, args);
        assert.lengthOf(partial.errors, 1, name);
        yield* decodes(name, partial);
      }

      // The fixture reached every field, so the decodes above checked each one.
      const covers = (name: OperationName, fields: Iterable<string>) => {
        const missing = [...fields].filter((field) => !seen.get(name)?.has(field));
        assert.deepStrictEqual(missing, [], `${name} returned every field`);
      };
      covers("show", showSets.names);
      // A write touches the thing, so it is never stale; the fixture writes no
      // claimed thing.
      covers(
        "update",
        names(mutationView).filter((field) => field !== "stale" && field !== "claimed"),
      );
      covers("ready", ["unblocks", "claim"]);
      covers("close", ["effects"]);
      covers("move", ["effects"]);
      covers("add_goal", ["goals"]);
      covers("approve_goals", ["goals", "skipped"]);
      covers("link", names(edgeView));
      covers("add_comment", names(commentView));
      covers("delete_comment", names(commentView));

      const shown = yield* run("show", { ids: [root.id, step.id, sibling.id, finished.id] });
      const [shownRoot, shownStep, , shownFinished] = shown.items as Array<Json>;
      assert.include(Object.keys(shownRoot!.goals[0]), "description");
      assert.include(Object.keys(shownRoot!.goals[0]), "stamped_at");
      assert.isTrue(shownRoot!.stale);
      assert.deepStrictEqual(shownStep!.ancestor_ids, [root.id]);
      const [ancestor] = shown.ancestors as Array<Json>;
      assert.deepStrictEqual(Object.keys(ancestor!), [
        "id",
        "title",
        "status",
        "type",
        "summary",
        "children",
      ]);
      assert.isNull(ancestor!.summary);
      assert.deepInclude(shownFinished!.comments[0], { from_status: "open", to_status: "done" });

      // An ancestor with a current summary carries it.
      yield* summarize(root.id);
      const summarized = yield* run("show", { ids: [step.id] });
      yield* decodes("show", summarized);
      assert.strictEqual(summarized.ancestors[0].summary, `summary of #${root.id}`);
    }));
});

/** One refusal of each kind, and of each detail shape a kind has. */
const refusals: ReadonlyArray<ThingsError> = [
  new ValidationError({ reason: "a rule" }),
  new ValidationError({ field: "title", reason: "required" }),
  new NotFoundError({ kind: "goal", id: 3 }),
  new NotFoundError({ kind: "thing", id: "pj36" }),
  new EdgeNotFoundError({ source_id: 1, target_id: 2, edge_type: "blocks" }),
  new CycleError({ source_id: 1, target_id: 2, edge_type: "child_of" }),
  new DuplicateEdgeError({ source_id: 1, target_id: 2, edge_type: "relates_to" }),
  new EmptyUpdateError({}),
  new ClaimHeldError({ thing_id: 1 }),
  new ClaimHeldError({ thing_id: 1, claimed_by: { agent: "pi", session: "1" } }),
  new OpenDescendantsError({ open_descendants: [{ id: 2, title: "child", status: "open" }] }),
  new UnachievedGoalsError({
    thing_id: 1,
    unachieved_goals: [{ id: 1, outcome: "shipped", state: "approved" }],
  }),
  new UnachievedGoalsError({ thing_id: 2, unachieved_goals: [] }),
  new GoalsRequirePlanError({ thing_id: 1, type: "task", goal_ids: [1, 2] }),
  new TaskParentError({ tasks: [{ id: 2, title: "stranded" }] }),
  new ForeignNoteParentError({ note_id: 3, parent_id: 4, destination_id: 1 }),
];

describe("the refusal schema", () => {
  it("decodes every refusal as the member its code names, wherever it happened", () => {
    const covered = new Set(refusals.map((error) => error.constructor));
    assert.isTrue(
      ThingsError.members.every((member) => covered.has(member)),
      "every refusal kind has a sample",
    );
    const decode = Schema.decodeUnknownSync(Refusal);
    for (const error of refusals) {
      for (const at of [{}, { id: 7 }, { op_index: 2, op: "update" }]) {
        const refusal = refusalOf(error, at);
        const decoded = decode(refusal, strict);
        assert.deepStrictEqual(decoded, refusal, error._tag);
        assert.strictEqual(decoded.code, error.code);
      }
    }
    const idsFailed = {
      code: "ids_failed" as const,
      message: "every id failed",
      errors: refusals.slice(0, 3).map((error, index) => refusalOf(error, { id: index + 1 })),
    };
    assert.deepStrictEqual(decode(idsFailed, strict), idsFailed);
  });

  it("refuses a field its code doesn't have", () => {
    const decode = Schema.decodeUnknownSync(Refusal);
    const refusal = refusalOf(new ClaimHeldError({ thing_id: 1 }));
    assert.throws(() => decode({ ...refusal, extra: true }, strict));
    assert.throws(() => decode({ ...refusal, code: "cycle" }, strict));
  });
});
