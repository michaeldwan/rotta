import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import {
  create,
  goal,
  ids,
  type Json,
  parents,
  refusal,
  refuse,
  refuseApply,
  run,
  show,
  test,
} from "./helpers.ts";

/** The named keys of each item that has them. */
const pick = (items: ReadonlyArray<Json>, keys: ReadonlyArray<string>) =>
  items.map((item) =>
    Object.fromEntries(keys.filter((key) => key in item).map((key) => [key, item[key]])),
  );

/** Every thing, open or closed, by id. */
const everything = Effect.map(
  run("list", { filter: { status: ["open", "done", "canceled"] }, fields: ["id"] }),
  ids,
);

describe("apply", () => {
  test("runs every write tool as an op, in order, with $refs standing for earlier create ops' ids", () =>
    Effect.gen(function* () {
      const { items } = yield* run("apply", {
        ops: [
          { op: "create", ref: "$plan", title: "plan", goals: [goal("a")] },
          { op: "create", ref: "$a", title: "a", body: "first", parent: "$plan" },
          { op: "create", ref: "$b", title: "b" },
          { op: "update", id: "$a", title: "a edited" },
          { op: "link", source: "$a", target: "$b", type: "relates_to" },
          { op: "unlink", source: "$a", target: "$b", type: "relates_to" },
          { op: "move", id: "$b", parent: "$plan" },
          { op: "add_goal", id: "$plan", ...goal("b") },
          { op: "edit_goal", id: "$plan", goal: 2, outcome: "b revised" },
          { op: "remove_goal", id: "$plan", goal: 2 },
          { op: "approve_goals", id: "$plan" },
          { op: "reject_goal", id: "$plan", goal: 1, reason: "too vague" },
          { op: "mark_goal_unmet", id: "$plan", goal: 1, evidence: "not yet" },
          { op: "mark_goal_achieved", id: "$plan", goal: 1, evidence: "it holds" },
          { op: "add_comment", id: "$a", body: "a remark" },
          { op: "delete_comment", id: 1 },
          { op: "close", id: "$b", status: "done", message: "handled" },
          { op: "reopen", id: "$b" },
          { op: "delete", id: "$b" },
        ],
      });
      assert.deepStrictEqual(
        pick(items, ["id", "thing_id", "title", "status", "source_id", "target_id", "type"]),
        [
          { id: 1, title: "plan", status: "open", type: "plan" },
          { id: 2, title: "a", status: "open", type: "note" },
          { id: 3, title: "b", status: "open", type: "note" },
          { id: 2, title: "a edited", status: "open", type: "note" },
          { source_id: 2, target_id: 3, type: "relates_to" },
          { source_id: 2, target_id: 3, type: "relates_to" },
          { id: 3, title: "b", status: "open", type: "note" },
          ...Array.from({ length: 7 }, () => ({
            id: 1,
            title: "plan",
            status: "open",
            type: "plan",
          })),
          { id: 1, thing_id: 2 },
          { id: 1, thing_id: 2 },
          { id: 3, title: "b", status: "done", type: "note" },
          { id: 3, title: "b", status: "open", type: "note" },
          { id: 3, title: "b", status: "open", type: "note" },
        ],
      );
      // A goal tool's result carries the plan's goals.
      assert.deepStrictEqual(
        (items[7]!.goals as Array<Json>).map((g) => g.outcome),
        ["a shipped", "b shipped"],
      );
      const plan = yield* show(1);
      assert.deepInclude(plan.goals[0], { state: "achieved", description: "it holds" });
      assert.lengthOf(plan.goals, 1);
      assert.strictEqual((yield* show(2)).body, "first");
      assert.notProperty(yield* show(2), "comments");
      assert.deepStrictEqual(yield* parents(2), [1]);
      assert.deepStrictEqual(yield* everything, [1, 2]);
    }));

  test("a new task filed with parent lands; the invariants judge the end state", () =>
    Effect.gen(function* () {
      const { items } = yield* run("apply", {
        ops: [
          { op: "create", ref: "$plan", title: "plan", type: "plan" },
          { op: "create", ref: "$step", title: "step", type: "task", parent: "$plan" },
          { op: "close", id: "$plan", status: "canceled", message: "dropped" },
        ],
      });
      assert.deepStrictEqual(pick([items[2]!], ["id", "type", "effects"])[0], {
        id: 1,
        type: "plan",
        effects: [
          {
            relation: "cascaded_descendant",
            record: { id: 2, title: "step", status: "canceled", type: "task" },
          },
        ],
      });
      // A task linked under its plan by a later op lands too.
      yield* run("apply", {
        ops: [
          { op: "create", ref: "$plan", title: "second plan", type: "plan" },
          { op: "create", ref: "$step", title: "second step", type: "task" },
          { op: "link", source: "$step", target: "$plan", type: "child_of" },
        ],
      });
      const refusal = yield* Effect.flip(
        run("apply", {
          ops: [
            { op: "create", title: "orphan plan", type: "plan" },
            { op: "create", title: "orphan task", type: "task" },
          ],
        }),
      );
      assert.strictEqual("code" in refusal ? refusal.code : "", "task_parent_required");
      assert.deepStrictEqual(yield* everything, [1, 2, 3, 4]);
    }));

  test("a refused op rolls back every op before it and names its position", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      yield* run("link", { source: a.id, target: b.id, type: "relates_to" });
      const before = yield* show(a.id);
      const refused = yield* refuseApply(
        [
          { op: "create", ref: "$n", title: "must not survive" },
          { op: "update", id: a.id, title: "must not survive" },
          { op: "unlink", source: a.id, target: b.id, type: "relates_to" },
          { op: "link", source: "$n", target: a.id, type: "child_of" },
          { op: "close", id: 99, status: "done", message: "gone" },
        ],
        "not_found",
      );
      assert.match(refused.message, /^ops\[4\] \(close\): thing not found: 99$/);
      assert.deepInclude(refused, { kind: "thing", id: 99, op_index: 4, op: "close" });
      assert.deepStrictEqual(yield* show(a.id), before);
      assert.deepStrictEqual(yield* everything, [a.id, b.id]);
    }));

  test("decodes each op by its op name: a bad op's refusal names only its own problems, and its index", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const refused = yield* refuseApply(
        [
          { op: "create", title: "fine" },
          { op: "close", id: a.id, status: "finished", reason: "x" },
        ],
        "validation",
      );
      assert.deepInclude(refused, { op_index: 1, op: "close" });
      assert.match(refused.message, /^ops\[1\] \(close\): invalid input: /);
      assert.deepStrictEqual(
        (refused.problems as Array<Json>).map((problem) => problem.path).toSorted(),
        ["ops[1].message", "ops[1].reason", "ops[1].status"],
      );
      const status = (refused.problems as Array<Json>).find(
        (problem) => problem.path === "ops[1].status",
      )!;
      assert.deepStrictEqual(status.allowed, ["done", "canceled"]);
      const unknown = (refused.problems as Array<Json>).find(
        (problem) => problem.path === "ops[1].reason",
      )!;
      assert.sameMembers(unknown.allowed as Array<string>, [
        "op",
        "id",
        "status",
        "message",
        "reparent_notes_to",
      ]);

      // An op naming no write tool is refused with the names it may take.
      const named = yield* refuseApply(
        [
          { op: "create", title: "fine" },
          { op: "new", title: "x" },
        ],
        "validation",
      );
      assert.deepInclude(named, { op_index: 1 });
      assert.notProperty(named, "op");
      const [problem] = named.problems as Array<Json>;
      assert.strictEqual(problem!.path, "ops[1].op");
      assert.includeMembers(problem!.allowed as Array<string>, ["create", "close", "add_goal"]);
      assert.notInclude(problem!.allowed as Array<string>, "claim");
      assert.notInclude(problem!.allowed as Array<string>, "apply");
      for (const op of [{ op: "claim", ids: [a.id] }, { op: "apply", ops: [] }, "create", null]) {
        const refusal = yield* refuseApply([op as Json], "validation");
        assert.strictEqual(refusal.op_index, 0);
      }
      assert.deepStrictEqual(yield* everything, [a.id]);
    }));

  test("refuses forward, undeclared and duplicate refs", () =>
    Effect.gen(function* () {
      for (const [ops, path] of [
        [
          [
            { op: "update", id: "$later", title: "x" },
            { op: "create", ref: "$later", title: "later" },
          ],
          "ops[0].id",
        ],
        [
          [
            { op: "create", title: "x" },
            { op: "delete", id: "$missing" },
          ],
          "ops[1].id",
        ],
        [
          [
            { op: "create", ref: "$same", title: "one" },
            { op: "create", ref: "$same", title: "two" },
          ],
          "ops[1].ref",
        ],
        [
          [
            { op: "create", ref: "$p", title: "p", type: "plan" },
            { op: "close", id: "$p", status: "done", message: "x", reparent_notes_to: "$q" },
          ],
          "ops[1].reparent_notes_to",
        ],
        [[{ op: "create", title: "x", parent: "$nothing" }], "ops[0].parent"],
      ] as const) {
        const refused = yield* refuseApply(ops, "validation");
        assert.strictEqual(refused.path, path);
      }
      for (const args of [
        { ops: [] },
        { ops: [{ op: "create", ref: "no-dollar", title: "x" }] },
        { ops: [{ op: "update", ref: "$x", id: 1, title: "x" }] },
        { ops: [{ op: "merge", title: "x" }] },
        { ops: [{ op: "create", title: "x" }], fields: ["id"] },
        { ops: [{ op: "delete_comment", id: "$c" }] },
      ]) {
        yield* refuse("apply", args);
      }
      assert.deepStrictEqual(yield* everything, []);
    }));

  test("results match the singular tools", () =>
    Effect.gen(function* () {
      const peer = yield* create("peer", { type: "plan" });
      const single = yield* run("create", { title: "same", properties: { k: 1 } });
      const batch = (yield* run("apply", {
        ops: [
          { op: "create", ref: "$n", title: "same", properties: { k: 1 } },
          { op: "update", id: "$n", body: "edited" },
          { op: "link", source: "$n", target: peer.id, type: "relates_to" },
          { op: "add_comment", id: "$n", body: "said" },
          { op: "add_goal", id: peer.id, ...goal("batch") },
          { op: "close", id: "$n", status: "done", message: "finished" },
          { op: "delete", id: "$n" },
        ],
      })).items as Array<Json>;
      const strip = (thing: Json) => {
        const { id: _id, thing_id: _t, created_at: _c, updated_at: _u, ...rest } = thing;
        return rest;
      };
      assert.deepStrictEqual(strip(batch[0]!), strip(single));
      const updated = yield* run("update", { id: single.id, body: "edited" });
      assert.deepStrictEqual(strip(batch[1]!), strip(updated));
      const edge = yield* run("link", { source: single.id, target: peer.id, type: "relates_to" });
      assert.deepStrictEqual(Object.keys(batch[2]!), Object.keys(edge));
      const comment = yield* run("add_comment", { id: single.id, body: "said" });
      assert.deepStrictEqual(strip(batch[3]!), strip(comment));
      const goals = yield* run("add_goal", { id: peer.id, ...goal("single") });
      assert.deepStrictEqual(Object.keys(batch[4]!), Object.keys(goals));
      const closed = yield* run("close", { id: single.id, status: "done", message: "finished" });
      assert.deepStrictEqual(strip(batch[5]!), strip(closed));
      const deleted = yield* run("delete", { id: single.id });
      assert.deepStrictEqual(strip(batch[6]!), strip(deleted));
    }));

  test("resolves a $ref in parent, move and reparent_notes_to", () =>
    Effect.gen(function* () {
      const member = yield* create("member", {
        goals: [{ outcome: "o", verification: "v" }],
      });
      yield* run("mark_goal_achieved", { id: member.id, goal: 1, evidence: "checked" });
      const note = yield* create("note");
      yield* run("link", { source: note.id, target: member.id, type: "child_of" });
      const { items } = yield* run("apply", {
        ops: [
          { op: "create", ref: "$home", title: "home", type: "plan" },
          { op: "create", ref: "$aside", title: "aside", parent: "$home" },
          { op: "move", id: member.id, parent: "$home" },
          {
            op: "close",
            id: member.id,
            status: "done",
            message: "accepted",
            reparent_notes_to: "$home",
          },
        ],
      });
      const home = (items as Array<Json>)[0]!.id as number;
      assert.deepStrictEqual(yield* parents((items as Array<Json>)[1]!.id as number), [home]);
      assert.deepStrictEqual(yield* parents(member.id), [home]);
      assert.deepStrictEqual(yield* parents(note.id), [home]);
      assert.strictEqual((yield* show(member.id)).status, "done");
    }));

  test("takes an integer id or a $ref wherever it takes a thing id, and nothing else", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      for (const [op, path] of [
        [{ op: "link", source: String(a.id), target: b.id, type: "relates_to" }, "ops[0].source"],
        [{ op: "unlink", source: a.id, target: `#${b.id}`, type: "relates_to" }, "ops[0].target"],
        [{ op: "update", id: 0, title: "x" }, "ops[0].id"],
        [{ op: "move", id: a.id, parent: "aaaa" }, "ops[0].parent"],
        [{ op: "create", title: "x", parent: 1.5 }, "ops[0].parent"],
        [{ op: "delete", id: 1.5 }, "ops[0].id"],
      ] as const) {
        const refused = yield* refusal("apply", { ops: [op] });
        assert.deepStrictEqual(
          (refused.problems as Array<Json>).map((problem) => problem.path),
          [path],
        );
        assert.strictEqual(refused.op_index, 0);
      }
      assert.deepStrictEqual(yield* everything, [a.id, b.id]);
    }));
});
