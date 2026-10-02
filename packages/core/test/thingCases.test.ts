// Behavior of things, types and edges that the MCP suite doesn't reach: rows
// written behind the gates' back, the order refusals are reported in, and the
// edge cases of title, search and close rules.
import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  approvedPlan,
  close,
  create,
  createClosed,
  goal,
  ids,
  parent,
  parents,
  plan,
  refuse,
  run,
  show,
  task,
  test,
  type Json,
} from "./helpers.ts";

const listed = (filter: Json) =>
  Effect.map(run("list", { filter }), (result) => new Set(ids(result)));
const set = (...things: Array<Json>) => new Set(things.map((t) => t.id as number));

/** The refusal's detail. */
const detailOf = (error: unknown) => (error as { detail: Json }).detail;

/**
 * A task whose only parent is a note, written with raw SQL so no check ever
 * ran: the shape of a row from before the invariants.
 */
const strandedTask = Effect.gen(function* () {
  const note = yield* create("a note");
  const home = yield* approvedPlan("the plan");
  const step = yield* task("a step", home.id);
  const sql = yield* SqlClient;
  yield* sql`
    UPDATE edges SET target_id = ${note.id}
    WHERE source_id = ${step.id} AND target_id = ${home.id} AND type = 'child_of'
  `;
  return { step, note };
});

/** A note carrying a live goal, demoted with raw SQL so no check ever ran. */
const goalsOnNote = Effect.gen(function* () {
  const thing = yield* plan("was shaped");
  const sql = yield* SqlClient;
  yield* sql`UPDATE things SET type = 'note' WHERE id = ${thing.id}`;
  return thing;
});

const comments = (id: number) =>
  Effect.map(show(id, ["comments"]), (thing) => (thing.comments ?? []) as Array<Json>);

describe("stored rows that already break an invariant", () => {
  test("a write that doesn't touch what a stranded task violates lands", () =>
    Effect.gen(function* () {
      const { step, note } = yield* strandedTask;
      yield* run("update", { id: step.id, body: "fresh notes" });
      assert.strictEqual((yield* show(step.id, ["body"])).body, "fresh notes");
      // Renaming its parent doesn't pull the task into a check either.
      yield* run("update", { id: note.id, title: "renamed parent" });
      assert.strictEqual((yield* show(note.id)).title, "renamed parent");
    }));

  test("a write that moves a stranded task across the rule is still checked", () =>
    Effect.gen(function* () {
      const { step, note } = yield* strandedTask;
      yield* refuse(
        "unlink",
        { source: step.id, target: note.id, type: "child_of" },
        "task_parent_required",
      );
      // Linking it under another non-qualifying parent is checked too.
      const other = yield* create("another note");
      const error = yield* refuse(
        "link",
        { source: step.id, target: other.id, type: "child_of" },
        "task_parent_required",
      );
      assert.deepStrictEqual(detailOf(error), { tasks: [{ id: step.id, title: "a step" }] });
      assert.deepStrictEqual(yield* parents(step.id), [note.id]);
    }));

  test("goals on a note: an unrelated edit lands; a goal write is checked", () =>
    Effect.gen(function* () {
      const thing = yield* goalsOnNote;
      yield* run("update", { id: thing.id, title: "renamed" });
      assert.lengthOf((yield* show(thing.id, ["goals"])).goals, 1);
      yield* refuse(
        "add_goal",
        { id: thing.id, outcome: "more", verification: "check" },
        "goals_require_plan",
      );
      // A close is a status write, which doesn't check the goals either.
      yield* close(thing.id, "canceled");
      assert.strictEqual((yield* show(thing.id)).status, "canceled");
    }));
});

describe("type invariant refusals", () => {
  test("goals on a task are refused until the type is plan", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("home");
      const step = yield* task("step", home.id);
      const error = yield* refuse(
        "add_goal",
        { id: step.id, ...goal("step") },
        "goals_require_plan",
      );
      assert.deepInclude(detailOf(error), { thing_id: step.id, type: "task" });
      assert.notProperty(yield* show(step.id, ["goals"]), "goals");
      yield* refuse("update", { id: step.id, type: "epic" });
      assert.strictEqual((yield* show(step.id)).type, "task");
    }));

  test("a retype that breaks both invariants reports the goals first", () =>
    Effect.gen(function* () {
      const shaped = yield* plan("shaped", "approved");
      yield* task("step", shaped.id);
      yield* refuse("update", { id: shaped.id, type: "note" }, "goals_require_plan");
    }));

  test("two things left with goals off a plan in one batch report the lowest id", () =>
    Effect.gen(function* () {
      const first = yield* create("first");
      const second = yield* create("second");
      const error = yield* refuse(
        "apply",
        {
          ops: [
            { op: "add_goal", id: second.id, ...goal("b") },
            { op: "add_goal", id: first.id, ...goal("a") },
          ],
        },
        "goals_require_plan",
      );
      assert.strictEqual(detailOf(error).thing_id, first.id);
    }));

  test("retyping a plan away names every task child it strands", () =>
    Effect.gen(function* () {
      const home = yield* create("home", { type: "plan" });
      const a = yield* task("a", home.id);
      const b = yield* task("b", home.id);
      const error = yield* refuse("update", { id: home.id, type: "note" }, "task_parent_required");
      assert.deepStrictEqual(detailOf(error), {
        tasks: [
          { id: a.id, title: "a" },
          { id: b.id, title: "b" },
        ],
      });
      assert.strictEqual((yield* show(home.id)).type, "plan");
    }));

  test("a plan retyped to a task keeps its task children, given a parent in the same batch", () =>
    Effect.gen(function* () {
      const outer = yield* create("outer", { type: "plan" });
      const inner = yield* create("inner", { type: "plan" });
      const step = yield* task("step", inner.id);
      yield* refuse("update", { id: inner.id, type: "task" }, "task_parent_required");
      yield* run("apply", {
        ops: [
          { op: "link", source: inner.id, target: outer.id, type: "child_of" },
          { op: "update", id: inner.id, type: "task" },
        ],
      });
      assert.strictEqual((yield* show(inner.id)).type, "task");
      assert.strictEqual((yield* show(step.id)).type, "task");
    }));

  test("a cancel that would leave shared work under only a note is refused", () =>
    Effect.gen(function* () {
      const closing = yield* create("closing", { type: "plan" });
      const note = yield* create("outside note");
      const shared = yield* task("shared step", closing.id);
      yield* parent(shared.id, note.id);
      const error = yield* refuse(
        "close",
        { id: closing.id, status: "canceled", message: "not doing it" },
        "task_parent_required",
      );
      assert.deepStrictEqual(detailOf(error), { tasks: [{ id: shared.id, title: "shared step" }] });
      assert.strictEqual((yield* show(closing.id)).status, "open");
      assert.deepStrictEqual((yield* comments(closing.id)).length, 0);
    }));

  test("a task closed with its parent reopens only with the parent, and stays narratable", () =>
    Effect.gen(function* () {
      const home = yield* create("home", { type: "plan" });
      const step = yield* task("step", home.id);
      yield* close(home.id, "canceled");
      assert.strictEqual((yield* show(step.id)).status, "canceled");
      // A re-asserted close with fresh narration lands on the closed task.
      yield* run("close", {
        id: step.id,
        status: "canceled",
        message: "for the record: superseded",
      });
      yield* refuse("reopen", { id: step.id }, "task_parent_required");
      // Reopened child first, parent second: only the end state is judged.
      yield* run("apply", {
        ops: [
          { op: "reopen", id: step.id },
          { op: "reopen", id: home.id },
        ],
      });
      assert.strictEqual((yield* show(step.id)).status, "open");
    }));
});

describe("the done gate on a plan", () => {
  test("an achieved goal edited afterwards is back to declared and holds the close", () =>
    Effect.gen(function* () {
      const thing = yield* plan("edited after", "approved", "achieved");
      yield* run("edit_goal", { id: thing.id, goal: 1, outcome: "something else" });
      const error = yield* refuse(
        "close",
        { id: thing.id, status: "done", message: "shipped" },
        "unachieved_goals",
      );
      assert.deepStrictEqual(detailOf(error).unachieved_goals, [
        { id: 1, outcome: "something else", state: "declared" },
      ]);
    }));

  test("a goalless plan stored done can re-assert done, but once reopened must earn it", () =>
    Effect.gen(function* () {
      // The gates refuse a goalless plan at done, so the imported row is a
      // note closed done and retyped with raw SQL.
      const legacy = yield* create("legacy");
      yield* close(legacy.id);
      const sql = yield* SqlClient;
      yield* sql`UPDATE things SET type = 'plan' WHERE id = ${legacy.id}`;
      yield* close(legacy.id);
      const narration = yield* comments(legacy.id);
      assert.lengthOf(narration, 2);
      assert.deepInclude(narration[1], {
        body: "work done",
        from_status: "done",
        to_status: "done",
      });
      yield* run("reopen", { id: legacy.id });
      yield* refuse(
        "close",
        { id: legacy.id, status: "done", message: "re-close" },
        "unachieved_goals",
      );
    }));
});

describe("transition comments", () => {
  test("only a status write with a message narrates", () =>
    Effect.gen(function* () {
      const thing = yield* plan("narrated", "achieved");
      yield* close(thing.id);
      assert.lengthOf(yield* comments(thing.id), 1);
      // Reopening without a message writes none.
      yield* run("reopen", { id: thing.id });
      // An update takes no message.
      yield* refuse("update", { id: thing.id, body: "edited", message: "ignored" });
      assert.lengthOf(yield* comments(thing.id), 1);
      // A reopen with a message narrates it.
      yield* run("reopen", { id: thing.id, message: "still open" });
      const narration = yield* comments(thing.id);
      assert.lengthOf(narration, 2);
      assert.deepInclude(narration[1], {
        body: "still open",
        from_status: "open",
        to_status: "open",
      });
    }));
});

describe("titles and subtypes", () => {
  const controls = [
    "hello\u0000world",
    "hello\tworld",
    "hello\nworld",
    "hello\rworld",
    "hello\u001bworld",
    "hello\u007fworld",
    "hello\u0080world",
    "hello\u009fworld",
  ];

  test("a title or subtype with a control character is refused on create and update", () =>
    Effect.gen(function* () {
      for (const bad of controls) {
        yield* refuse("create", { title: bad });
        yield* refuse("create", { title: "x", subtype: bad });
      }
      const thing = yield* create("Valid");
      for (const bad of controls) {
        yield* refuse("update", { id: thing.id, title: bad });
        yield* refuse("update", { id: thing.id, subtype: bad });
      }
      assert.strictEqual((yield* show(thing.id)).title, "Valid");
      assert.deepStrictEqual(ids(yield* run("list", {})), [thing.id]);
    }));

  test("unicode, emoji and punctuation in a title are kept as written", () =>
    Effect.gen(function* () {
      for (const title of [
        "Korjaa virhe",
        "Ship it \u{1F680}",
        "input-hardening: reject control chars!",
        "שלום",
      ]) {
        assert.strictEqual((yield* create(title)).title, title);
      }
    }));
});

describe("list", () => {
  test("search: blank terms add nothing, removed goals don't match, every term must match in some field, and status still narrows", () =>
    Effect.gen(function* () {
      const withGoal = yield* create("opaque goal-bearing", {
        goals: [{ outcome: "the goal-only-needle landed", verification: "v" }],
      });
      const titled = yield* create("title-only-needle");
      const commented = yield* create("opaque commented");
      yield* run("add_comment", { id: commented.id, body: "mentions comment-only-needle" });
      const unrelated = yield* create("unrelated");
      const closed = yield* createClosed("title-only-needle closed");

      for (const search of ["", "   ", "\t\n"]) {
        assert.deepStrictEqual(
          yield* listed({ search }),
          set(withGoal, titled, commented, unrelated),
        );
      }
      assert.deepStrictEqual(
        yield* listed({ search: "goal-only-needle title-only-needle comment-only-needle" }),
        set(),
      );
      yield* run("add_comment", { id: withGoal.id, body: "and the comment-only-needle too" });
      assert.deepStrictEqual(
        yield* listed({ search: "goal-only-needle COMMENT-only-needle" }),
        set(withGoal),
      );
      assert.deepStrictEqual(
        yield* listed({ search: "comment-only-needle" }),
        set(withGoal, commented),
      );
      assert.deepStrictEqual(
        yield* listed({ search: "title-only-needle", status: ["done"] }),
        set(closed),
      );

      yield* run("remove_goal", { id: withGoal.id, goal: 1 });
      assert.deepStrictEqual(yield* listed({ search: "goal-only-needle" }), set());
    }));

  test("type narrows within the status matched", () =>
    Effect.gen(function* () {
      const live = yield* create("live plan", { type: "plan" });
      const closed = yield* create("closed plan", { type: "plan" });
      yield* close(closed.id, "canceled");
      yield* create("note");
      assert.deepStrictEqual(yield* listed({ type: ["plan"] }), set(live));
      assert.deepStrictEqual(
        yield* listed({ type: ["plan"], status: ["open", "canceled"] }),
        set(live, closed),
      );
    }));

  test("unparented counts only live parents: an unlinked child is a root again", () =>
    Effect.gen(function* () {
      const top = yield* create("parent");
      const child = yield* create("child");
      yield* parent(child.id, top.id);
      assert.deepStrictEqual(yield* listed({ unparented: true }), set(top));
      yield* run("unlink", { source: child.id, target: top.id, type: "child_of" });
      assert.deepStrictEqual(yield* listed({ unparented: true }), set(top, child));
    }));
});

describe("edges", () => {
  test("deleting a thing removes its edges from the things it was linked to", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("home");
      const blocker = yield* task("blocker", home.id);
      const blocked = yield* task("blocked", home.id);
      const related = yield* create("related");
      yield* run("link", { source: blocker.id, target: blocked.id, type: "blocks" });
      yield* run("link", { source: related.id, target: blocker.id, type: "relates_to" });
      assert.strictEqual((yield* show(blocked.id)).frontier, "blocked");

      yield* run("delete", { id: blocker.id });
      assert.strictEqual((yield* show(blocked.id)).frontier, "ready");
      // What's left on the blocked task is its own parent edge.
      const left = (yield* show(blocked.id, ["edges"])).edges;
      assert.deepStrictEqual(Object.keys(left), ["outgoing"]);
      assert.deepStrictEqual(Object.keys(left.outgoing), ["child_of"]);
      assert.notProperty(yield* show(related.id, ["edges"]), "edges");
      // The plan's incoming child_of edges are down to the survivor.
      assert.deepStrictEqual(
        (yield* show(home.id, ["edges"])).edges.incoming.child_of.map((e: Json) => e.id),
        [blocked.id],
      );
    }));

  test("tree nodes below the root carry their own edges", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("home");
      const child = yield* task("child", home.id);
      const other = yield* create("other");
      yield* run("link", { source: other.id, target: child.id, type: "relates_to" });
      const root = (yield* run("tree", { ids: [home.id], fields: ["id", "edges"] })).items[0];
      assert.deepStrictEqual(
        root.children[0].edges.incoming.relates_to.map((e: Json) => e.id),
        [other.id],
      );
      assert.deepStrictEqual(
        root.children[0].edges.outgoing.child_of.map((e: Json) => e.id),
        [home.id],
      );
    }));
});
