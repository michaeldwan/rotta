import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import {
  close,
  create,
  createClosed,
  frontierOf,
  goal,
  ids,
  type Json,
  parent,
  parents,
  plan,
  refuse,
  refuseApply,
  run,
  show,
  stamp,
  task,
  test,
  write,
} from "./helpers.ts";

const ALL = ["open", "done", "canceled"];

const refuseDone = (id: number, code: string, extra: Json = {}) =>
  Effect.gen(function* () {
    const error = yield* refuse(
      "close",
      { id, status: "done", message: "attempted", ...extra },
      code,
    );
    assert.strictEqual((yield* show(id)).status, "open");
    return error as unknown as { readonly detail: Json; readonly message: string };
  });

describe("the done gate on open descendants", () => {
  test("refuses a plan, task or note over open work, naming every open descendant", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "achieved");
      const step = yield* task("step", root.id);
      const sub = yield* task("sub", step.id);
      const error = yield* refuseDone(root.id, "open_descendants");
      assert.deepStrictEqual(error.detail, {
        open_descendants: [
          { id: step.id, title: "step", status: "open" },
          { id: sub.id, title: "sub", status: "open" },
        ],
      });
      yield* refuseDone(step.id, "open_descendants");
      const noteParent = yield* create("note parent");
      const noteChild = yield* create("note child");
      yield* parent(noteChild.id, noteParent.id);
      yield* refuseDone(noteParent.id, "open_descendants");
      yield* close(noteChild.id);
      assert.strictEqual((yield* close(noteParent.id)).status, "done");
    }));

  test("a task closes over open notes, which stay for the plan above to review", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const step = yield* task("step", root.id);
      const finding = yield* create("finding");
      yield* parent(finding.id, step.id);
      assert.strictEqual((yield* close(step.id)).status, "done");
      yield* stamp(root.id, "achieved");
      assert.deepStrictEqual(yield* frontierOf(root.id), {
        frontier: "reviewable",
        reasons: [`open_descendant ${finding.id}`],
      });
      yield* refuseDone(root.id, "open_descendants");
    }));

  test("counts a descendant shared with a parent outside, and work behind a closed step", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "achieved");
      const outside = yield* plan("outside", "approved");
      const shared = yield* task("shared", root.id);
      yield* parent(shared.id, outside.id);
      yield* refuseDone(root.id, "open_descendants");
      yield* close(shared.id);
      const closedStep = yield* task("closed step", root.id);
      const later = yield* plan("later", "achieved");
      yield* parent(later.id, closedStep.id);
      yield* close(later.id);
      yield* close(closedStep.id);
      yield* run("reopen", { id: later.id, message: "reopened" });
      yield* refuseDone(root.id, "open_descendants");
    }));
});

describe("the done gate on a plan's goals", () => {
  test("needs at least one goal and every goal achieved; cancel needs neither", () =>
    Effect.gen(function* () {
      const empty = yield* create("goalless", { type: "plan" });
      const refusal = yield* refuseDone(empty.id, "unachieved_goals");
      assert.deepStrictEqual(refusal.detail, { thing_id: empty.id, unachieved_goals: [] });
      assert.strictEqual((yield* close(empty.id, "canceled")).status, "canceled");

      const two = yield* create("two goals", { goals: [goal("a"), goal("b")] });
      yield* stamp(two.id, "achieved", 1);
      yield* stamp(two.id, "approved", 2);
      const partial = yield* refuseDone(two.id, "unachieved_goals");
      assert.deepStrictEqual(partial.detail, {
        thing_id: two.id,
        unachieved_goals: [{ id: 2, outcome: "b shipped", state: "approved" }],
      });
      // A goal achieved earlier in the same apply counts.
      yield* run("apply", {
        ops: [
          { op: "mark_goal_achieved", id: two.id, goal: 2, evidence: "checked" },
          { op: "close", id: two.id, status: "done", message: "shipped" },
        ],
      });
      assert.strictEqual((yield* show(two.id)).status, "done");
    }));

  test("judges the type the write lands on, and lets a done plan re-assert done", () =>
    Effect.gen(function* () {
      const note = yield* create("to promote");
      yield* refuseApply(
        [
          { op: "update", id: note.id, type: "plan" },
          { op: "close", id: note.id, status: "done", message: "x" },
        ],
        "unachieved_goals",
      );
      yield* run("apply", {
        ops: [
          { op: "update", id: note.id, type: "plan" },
          { op: "add_goal", id: note.id, ...goal("x") },
        ],
      });
      yield* stamp(note.id, "achieved");
      yield* close(note.id);
      // Re-asserting done carries narration without a transition.
      const again = yield* close(note.id);
      assert.strictEqual(again.status, "done");
      // A plan demoted to a note earlier in the same apply closes without goals.
      const doomed = yield* plan("demoted", "approved");
      yield* run("apply", {
        ops: [
          { op: "remove_goal", id: doomed.id, goal: 1 },
          { op: "update", id: doomed.id, type: "note" },
          { op: "close", id: doomed.id, status: "done", message: "not a plan after all" },
        ],
      });
      assert.deepInclude(yield* show(doomed.id), { type: "note", status: "done" });
    }));

  test("an unmet stamp in the same apply as done is judged on the reopened plan", () =>
    Effect.gen(function* () {
      const thing = yield* plan("regression", "achieved");
      yield* close(thing.id);
      yield* refuseApply(
        [
          { op: "mark_goal_unmet", id: thing.id, goal: 1, evidence: "regressed" },
          { op: "close", id: thing.id, status: "done", message: "still done?" },
        ],
        "unachieved_goals",
      );
      assert.strictEqual((yield* show(thing.id)).status, "done");
    }));

  test("retyping a done note or task to a plan is gated like closing one", () =>
    Effect.gen(function* () {
      const note = yield* createClosed("handled");
      yield* refuse("update", { id: note.id, type: "plan" }, "unachieved_goals");
      assert.deepInclude(yield* show(note.id), { type: "note", status: "done" });
      const root = yield* plan("root", "approved");
      const step = yield* task("step", root.id);
      yield* close(step.id);
      yield* refuse("update", { id: step.id, type: "plan" }, "unachieved_goals");
      // An open note retypes to a plan freely: it lands open.
      const open = yield* create("idea");
      assert.deepInclude(yield* run("update", { id: open.id, type: "plan" }), {
        type: "plan",
        status: "open",
      });
    }));

  test("a finished plan is filed in one apply: create, approve, achieve, then close", () =>
    Effect.gen(function* () {
      const { items } = yield* run("apply", {
        ops: [
          { op: "create", ref: "$plan", title: "finished", goals: [goal("a"), goal("b")] },
          { op: "approve_goals", id: "$plan" },
          { op: "mark_goal_achieved", id: "$plan", goal: 1, evidence: "checked a" },
          { op: "mark_goal_achieved", id: "$plan", goal: 2, evidence: "checked b" },
          { op: "close", id: "$plan", status: "done", message: "shipped before filing" },
        ],
      });
      const filed = yield* show((items.at(-1) as Json).id);
      assert.strictEqual(filed.status, "done");
      assert.deepStrictEqual(
        (filed.goals as Array<Json>).map((g) => g.state),
        ["achieved", "achieved"],
      );
      // Leaving out a goal's achieved stamp refuses the close and rolls the
      // whole apply back.
      yield* refuseApply(
        [
          { op: "create", ref: "$plan", title: "half done", goals: [goal("a"), goal("b")] },
          { op: "approve_goals", id: "$plan", goals: [1] },
          { op: "mark_goal_achieved", id: "$plan", goal: 1, evidence: "checked a" },
          { op: "close", id: "$plan", status: "done", message: "shipped" },
        ],
        "unachieved_goals",
      );
      assert.deepStrictEqual(ids(yield* run("list", { filter: { status: ALL } })), [filed.id]);
    }));
});

describe("reparent_notes_to", () => {
  test("moves open notes under the closing thing onto an ancestor plan, then closes", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const member = yield* plan("member", "achieved");
      yield* parent(member.id, root.id);
      const outer = yield* create("outer");
      const inner = yield* create("inner");
      const done = yield* createClosed("done note");
      yield* parent(outer.id, member.id);
      yield* parent(inner.id, outer.id);
      yield* parent(done.id, member.id);
      const closed = yield* write("close", {
        id: member.id,
        status: "done",
        message: "accepted",
        reparent_notes_to: root.id,
      });
      assert.strictEqual(closed.status, "done");
      assert.deepStrictEqual(closed.effects, [
        {
          relation: "reparented_note",
          record: {
            id: outer.id,
            title: "outer",
            status: "open",
            type: "note",
            removed_parents: [member.id],
            linked_to: root.id,
          },
        },
      ]);
      assert.deepStrictEqual(yield* parents(outer.id), [root.id]);
      assert.deepStrictEqual(yield* parents(inner.id), [outer.id]);
      assert.deepStrictEqual(yield* parents(done.id), [member.id]);
    }));

  test("keeps a parent under the destination and refuses a foreign one", () =>
    Effect.gen(function* () {
      const target = yield* plan("target", "approved");
      const first = yield* plan("first", "achieved");
      const second = yield* plan("second", "achieved");
      const outside = yield* create("outside", { type: "plan" });
      yield* parent(first.id, target.id);
      yield* parent(second.id, target.id);
      const shared = yield* create("shared");
      const foreign = yield* create("foreign");
      yield* parent(shared.id, first.id);
      yield* parent(shared.id, second.id);
      yield* parent(foreign.id, first.id);
      yield* parent(foreign.id, outside.id);
      const refusal = yield* refuseDone(first.id, "foreign_note_parent", {
        reparent_notes_to: target.id,
      });
      assert.deepStrictEqual(refusal.detail, {
        note_id: foreign.id,
        parent_id: outside.id,
        destination_id: target.id,
      });
      assert.deepStrictEqual(yield* parents(shared.id), [first.id, second.id]);
      yield* run("unlink", { source: foreign.id, target: outside.id, type: "child_of" });
      const moved = yield* run("close", {
        id: first.id,
        status: "done",
        message: "accepted",
        reparent_notes_to: target.id,
      });
      assert.deepStrictEqual(
        (moved.effects as Array<Json>).map((e) => [e.record.id, e.record.linked_to]),
        [
          [shared.id, undefined],
          [foreign.id, target.id],
        ],
      );
      assert.deepStrictEqual(yield* parents(shared.id), [second.id]);
      assert.deepStrictEqual(yield* parents(foreign.id), [target.id]);
    }));

  test("the destination must be an open plan above the closing thing", () =>
    Effect.gen(function* () {
      const target = yield* create("target", { type: "plan" });
      const noteAbove = yield* create("note above");
      const closedAbove = yield* createClosed("closed above", "canceled", { type: "plan" });
      const unrelated = yield* create("unrelated", { type: "plan" });
      const member = yield* plan("member", "achieved");
      for (const above of [target, noteAbove, closedAbove]) yield* parent(member.id, above.id);
      const note = yield* create("note");
      yield* parent(note.id, member.id);
      for (const destination of [noteAbove.id, closedAbove.id, unrelated.id, member.id]) {
        yield* refuseDone(member.id, "validation", { reparent_notes_to: destination });
        assert.deepStrictEqual(yield* parents(note.id), [member.id]);
      }
    }));

  test("a refused close rolls the moves back, and a note carrying open work is not moved", () =>
    Effect.gen(function* () {
      const target = yield* create("target", { type: "plan" });
      const member = yield* plan("member");
      yield* parent(member.id, target.id);
      const note = yield* create("note");
      yield* parent(note.id, member.id);
      yield* refuseDone(member.id, "unachieved_goals", { reparent_notes_to: target.id });
      assert.deepStrictEqual(yield* parents(note.id), [member.id]);
      yield* stamp(member.id, "achieved");
      const work = yield* create("work", { type: "plan" });
      yield* parent(work.id, note.id);
      const refusal = yield* refuseDone(member.id, "validation", {
        reparent_notes_to: target.id,
      });
      assert.include(refusal.message, `#${work.id}`);
      assert.deepStrictEqual(yield* parents(note.id), [member.id]);
    }));
});
