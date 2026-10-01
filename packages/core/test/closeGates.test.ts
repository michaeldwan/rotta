import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import {
  close,
  create,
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
} from "./helpers.ts";

const ALL = ["open", "done", "canceled"];

const refuseDone = (id: number, code: string, extra: Json = {}) =>
  Effect.gen(function* () {
    const error = yield* refuse(
      "update",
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
      yield* run("update", { id: later.id, status: "open", message: "reopened" });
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
      // A goal achieved in the same update counts.
      const closed = yield* run("update", {
        id: two.id,
        status: "done",
        message: "shipped",
        goals: [{ id: 2, stamp: { verdict: "achieved" } }],
        fields: "all",
      });
      assert.strictEqual(closed.status, "done");
    }));

  test("judges the type the write lands on, and lets a done plan re-assert done", () =>
    Effect.gen(function* () {
      const note = yield* create("to promote");
      yield* refuse(
        "update",
        { id: note.id, type: "plan", status: "done", message: "x" },
        "unachieved_goals",
      );
      const promoted = yield* run("update", {
        id: note.id,
        type: "plan",
        goals: [goal("x")],
        fields: "all",
      });
      yield* stamp(promoted.id, "achieved");
      yield* close(promoted.id);
      // Re-asserting done carries narration without a transition.
      const again = yield* close(promoted.id);
      assert.strictEqual(again.status, "done");
      // A plan demoted to a note in the same write closes without goals.
      const doomed = yield* plan("demoted", "approved");
      const demoted = yield* run("update", {
        id: doomed.id,
        type: "note",
        goals: [{ id: 1, remove: true }],
        status: "done",
        message: "not a plan after all",
        fields: "all",
      });
      assert.deepInclude(demoted, { type: "note", status: "done" });
    }));

  test("an unmet stamp in the same write as done is judged on the reopened plan", () =>
    Effect.gen(function* () {
      const thing = yield* plan("regression", "achieved");
      yield* close(thing.id);
      yield* refuse(
        "update",
        {
          id: thing.id,
          status: "done",
          message: "still done?",
          goals: [{ id: 1, stamp: { verdict: "unmet" } }],
        },
        "unachieved_goals",
      );
      assert.strictEqual((yield* show(thing.id)).status, "done");
    }));

  test("new refuses a plan created done: goalless, or with goals it can't have stamped", () =>
    Effect.gen(function* () {
      const goalless = yield* refuse(
        "new",
        { title: "goalless", type: "plan", status: "done", message: "finished" },
        "unachieved_goals",
      );
      // The refusal rolls the create back, so it names no thing id.
      const refused = goalless as unknown as { detail: Json; message: string };
      assert.deepStrictEqual(refused.detail, { unachieved_goals: [] });
      assert.notInclude(refused.message, "#");
      // A create with goals and no type is a plan, so it is gated too.
      const declared = yield* refuse(
        "new",
        { title: "declared", goals: [goal("a"), goal("b")], status: "done", message: "finished" },
        "unachieved_goals",
      );
      assert.deepStrictEqual((declared as unknown as { detail: Json }).detail.unachieved_goals, [
        { id: 1, outcome: "a shipped", state: "declared" },
        { id: 2, outcome: "b shipped", state: "declared" },
      ]);
      // Nothing lands from a refused create.
      assert.lengthOf(ids(yield* run("list", { filter: { status: ALL } })), 0);
      // A note, and a plan created canceled, land closed without goals.
      const note = yield* create("a note", { status: "done", message: "handled" });
      assert.deepInclude(note, { type: "note", status: "done" });
      const dropped = yield* create("dropped", {
        type: "plan",
        status: "canceled",
        message: "not doing it",
      });
      assert.deepInclude(dropped, { type: "plan", status: "canceled" });
    }));

  test("retyping a done note or task to a plan is gated like closing one", () =>
    Effect.gen(function* () {
      const note = yield* create("handled", { status: "done", message: "handled" });
      yield* refuse("update", { id: note.id, type: "plan" }, "unachieved_goals");
      assert.deepInclude(yield* show(note.id), { type: "note", status: "done" });
      const root = yield* plan("root", "approved");
      const step = yield* task("step", root.id);
      yield* close(step.id);
      yield* refuse("update", { id: step.id, type: "plan" }, "unachieved_goals");
      // An open note retypes to a plan freely: it lands open.
      const open = yield* create("idea");
      assert.deepInclude(yield* run("update", { id: open.id, type: "plan", fields: "all" }), {
        type: "plan",
        status: "open",
      });
    }));

  test("a finished plan is filed in one apply: new, approve, achieve, then done", () =>
    Effect.gen(function* () {
      const { items } = yield* run("apply", {
        fields: "id,status,goals",
        ops: [
          { op: "new", ref: "$plan", title: "finished", goals: [goal("a"), goal("b")] },
          { op: "update", id: "$plan", goals: [{ id: 1, stamp: { verdict: "approved" } }] },
          { op: "update", id: "$plan", goals: [{ id: 2, stamp: { verdict: "approved" } }] },
          { op: "update", id: "$plan", goals: [{ id: 1, stamp: { verdict: "achieved" } }] },
          { op: "update", id: "$plan", goals: [{ id: 2, stamp: { verdict: "achieved" } }] },
          { op: "update", id: "$plan", status: "done", message: "shipped before filing" },
        ],
      });
      const filed = items.at(-1) as Json;
      assert.strictEqual(filed.status, "done");
      assert.deepStrictEqual(
        (filed.goals as Array<Json>).map((g) => g.state),
        ["achieved", "achieved"],
      );
      // Leaving out a goal's achieved stamp refuses the close and rolls the
      // whole apply back.
      yield* refuseApply(
        [
          { op: "new", ref: "$plan", title: "half done", goals: [goal("a"), goal("b")] },
          { op: "update", id: "$plan", goals: [{ id: 1, stamp: { verdict: "approved" } }] },
          { op: "update", id: "$plan", goals: [{ id: 1, stamp: { verdict: "achieved" } }] },
          { op: "update", id: "$plan", status: "done", message: "shipped" },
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
      const done = yield* create("done note", { status: "done", message: "handled" });
      yield* parent(outer.id, member.id);
      yield* parent(inner.id, outer.id);
      yield* parent(done.id, member.id);
      const closed = yield* run("update", {
        id: member.id,
        status: "done",
        message: "accepted",
        reparent_notes_to: `#${root.id}`,
        fields: "all",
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
      const moved = yield* run("update", {
        id: first.id,
        status: "done",
        message: "accepted",
        reparent_notes_to: target.id,
        fields: "effects",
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
      const closedAbove = yield* create("closed above", {
        type: "plan",
        status: "canceled",
        message: "dropped",
      });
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
