import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  author,
  close,
  create,
  frontierOf,
  goal,
  type Json,
  plan,
  refuse,
  refusal,
  run,
  runAs,
  show,
  stamp,
  T0,
  test,
  tick,
} from "./helpers.ts";

const goalsOf = (id: number) => Effect.map(show(id), (thing) => (thing.goals ?? []) as Array<Json>);

const summary = (goals: Array<Json>) =>
  goals.map((g) => `${g.id}@${g.position} ${g.outcome} ${g.state}`);

describe("declaring goals", () => {
  test("a create with goals is a plan, its goals numbered from 1 and declared", () =>
    Effect.gen(function* () {
      const thing = yield* create("planned", { goals: [goal("a"), goal("b")] });
      assert.strictEqual(thing.type, "plan");
      assert.deepStrictEqual(summary(thing.goals), [
        "1@1 a shipped declared",
        "2@2 b shipped declared",
      ]);
      assert.deepInclude(thing.goals[0], {
        thing_id: thing.id,
        verification: "a checked",
        created_by: author.actor,
      });
      assert.notProperty(thing.goals[0], "verdict");
      assert.strictEqual(thing.frontier, "blocked");
    }));

  test("positions order the declarations and are written contiguous from 1", () =>
    Effect.gen(function* () {
      const thing = yield* create("ordered", {
        goals: [
          { ...goal("third"), position: 9 },
          { ...goal("first"), position: 1 },
          goal("second"),
        ],
      });
      // An unpositioned entry sorts on its payload index (the third entry, 3),
      // and goals are numbered in the order they are written.
      assert.deepStrictEqual(summary(thing.goals), [
        "1@1 first shipped declared",
        "2@2 second shipped declared",
        "3@3 third shipped declared",
      ]);
    }));

  test("goals on an explicit note or task are refused", () =>
    Effect.gen(function* () {
      yield* refuse(
        "create",
        { title: "x", type: "note", goals: [goal("x")] },
        "goals_require_plan",
      );
      assert.deepStrictEqual((yield* run("list", {})).items, []);
    }));
});

describe("add_goal, edit_goal and remove_goal", () => {
  test("add_goal appends a declared goal, numbered on, and returns the plan's goals", () =>
    Effect.gen(function* () {
      const thing = yield* plan("adding");
      yield* tick;
      const added = yield* runAs({ actor: { agent: "pi", session: "planner" } }, "add_goal", {
        id: thing.id,
        ...goal("second"),
      });
      assert.deepStrictEqual(summary(added.goals), [
        "1@1 adding shipped declared",
        "2@2 second shipped declared",
      ]);
      assert.deepInclude(added.goals[1], { created_by: { agent: "pi", session: "planner" } });
      const shown = yield* show(thing.id);
      assert.deepStrictEqual(shown.updated_by, { agent: "pi", session: "planner" });
      assert.strictEqual(shown.updated_at, new Date(T0 + 1000).toISOString());
    }));

  test("edit_goal edits the named goal and leaves the rest alone", () =>
    Effect.gen(function* () {
      const thing = yield* plan("edit");
      yield* run("add_goal", { id: thing.id, ...goal("second") });
      yield* stamp(thing.id, "approved", 2);
      yield* tick;
      yield* run("edit_goal", { id: thing.id, goal: 1, outcome: "revised" });
      yield* run("edit_goal", { id: thing.id, goal: 2, verification: "rechecked" });
      const goals = yield* goalsOf(thing.id);
      assert.deepStrictEqual(summary(goals), [
        "1@1 revised declared",
        "2@2 second shipped declared",
      ]);
      assert.deepInclude(goals[1], { verification: "rechecked", verdict: "approved" });
      assert.strictEqual(goals[0]!.updated_at, new Date(T0 + 1000).toISOString());
    }));

  test("an add can take a position, and a removal closes its gap; numbers are never reused", () =>
    Effect.gen(function* () {
      const thing = yield* create("ordering", { goals: [goal("a"), goal("b"), goal("c")] });
      yield* run("apply", {
        ops: [
          { op: "add_goal", id: thing.id, ...goal("inserted"), position: 2 },
          { op: "remove_goal", id: thing.id, goal: 1 },
        ],
      });
      assert.deepStrictEqual(summary(yield* goalsOf(thing.id)), [
        "4@1 inserted shipped declared",
        "2@2 b shipped declared",
        "3@3 c shipped declared",
      ]);
      yield* run("remove_goal", { id: thing.id, goal: 4 });
      yield* run("add_goal", { id: thing.id, ...goal("d") });
      assert.deepStrictEqual(summary(yield* goalsOf(thing.id)), [
        "2@1 b shipped declared",
        "3@2 c shipped declared",
        "5@3 d shipped declared",
      ]);
      // Stored positions stay contiguous, not just the positions reads rank.
      const sql = yield* SqlClient;
      const stored = yield* sql<{ readonly id: number; readonly position: number }>`
        SELECT id, position FROM goals WHERE thing_id = ${thing.id} AND deleted_at IS NULL ORDER BY id
      `;
      assert.deepStrictEqual(
        stored.map((row) => [row.id, row.position]),
        [
          [2, 1],
          [3, 2],
          [5, 3],
        ],
      );
    }));

  test("a reorder keeps approval, while a prose edit returns the goal to declared", () =>
    Effect.gen(function* () {
      const thing = yield* create("reorder", { goals: [goal("a"), goal("b"), goal("c")] });
      yield* stamp(thing.id, "achieved", 3);
      yield* run("edit_goal", { id: thing.id, goal: 3, position: 1 });
      assert.deepStrictEqual(summary(yield* goalsOf(thing.id)), [
        "3@1 c shipped achieved",
        "1@2 a shipped declared",
        "2@3 b shipped declared",
      ]);
      yield* run("edit_goal", { id: thing.id, goal: 3, position: 3 });
      assert.deepStrictEqual(summary(yield* goalsOf(thing.id)), [
        "1@1 a shipped declared",
        "2@2 b shipped declared",
        "3@3 c shipped achieved",
      ]);
      yield* run("edit_goal", { id: thing.id, goal: 3, outcome: "c moved" });
      assert.strictEqual((yield* goalsOf(thing.id))[2]!.state, "declared");
    }));

  test("an edit and an approval in one apply binds the approval to the edited text", () =>
    Effect.gen(function* () {
      const thing = yield* plan("revise", "approved");
      yield* run("apply", {
        ops: [
          { op: "edit_goal", id: thing.id, goal: 1, verification: "new check" },
          { op: "approve_goals", id: thing.id, goals: [1], reason: "approved the revision" },
        ],
      });
      const [only] = yield* goalsOf(thing.id);
      assert.deepInclude(only, {
        verification: "new check",
        state: "approved",
        description: "approved the revision",
        stamp_actor: author.actor,
      });
      assert.strictEqual((yield* show(thing.id)).frontier, "ready");
    }));

  test("a goal tool refuses a goal the plan doesn't have, and bad input, changing nothing", () =>
    Effect.gen(function* () {
      const thing = yield* create("refusals", { goals: [goal("a"), goal("b")] });
      const other = yield* create("other", { goals: [goal("x"), goal("y"), goal("z")] });
      const before = yield* show(thing.id);
      for (const [name, args] of [
        ["edit_goal", { goal: 1 }],
        ["edit_goal", { goal: 1, position: 3 }],
        ["edit_goal", { goal: 1, position: 0 }],
        ["edit_goal", { goal: 1, verification: " " }],
        ["edit_goal", { goal: 3, outcome: "goal 3 is another plan's" }],
        ["edit_goal", { goal: "1", outcome: "not a number" }],
        ["edit_goal", { goal: 1, stamp: { verdict: "approved" } }],
        ["edit_goal", { goal: 1, remove: true }],
        ["add_goal", { ...goal("appended"), position: 4 }],
        ["add_goal", { outcome: "half an add" }],
        ["add_goal", { ...goal("appended"), goal: 1 }],
        ["remove_goal", { goal: 3 }],
        ["remove_goal", {}],
        ["approve_goals", { goals: [1, 1] }],
        ["approve_goals", { goals: [3] }],
        ["approve_goals", { goals: [] }],
        ["reject_goal", { goal: 1 }],
        ["reject_goal", { goal: 1, reason: " " }],
        ["mark_goal_achieved", { goal: 1 }],
        ["mark_goal_achieved", { goal: 3, evidence: "another plan's" }],
        ["mark_goal_unmet", { goal: 1, evidence: "" }],
      ] as const) {
        yield* refuse(name, { id: thing.id, ...args });
        assert.deepStrictEqual(yield* show(thing.id), before, `${name} ${JSON.stringify(args)}`);
      }
      // Goal 3 exists, but on another thing.
      assert.strictEqual((yield* goalsOf(other.id)).length, 3);
      yield* refuse("add_goal", { id: 999, ...goal("lost") }, "not_found");
      yield* run("remove_goal", { id: thing.id, goal: 2 });
      yield* refuse("edit_goal", { id: thing.id, goal: 2, outcome: "removed" });
      yield* refuse("remove_goal", { id: thing.id, goal: 2 });
    }));
});

describe("approve_goals", () => {
  test("with no goals named, approves the goals awaiting approval and lists the ones it skipped", () =>
    Effect.gen(function* () {
      const thing = yield* create("approve all", {
        goals: [goal("a"), goal("b"), goal("c"), goal("d")],
      });
      yield* stamp(thing.id, "approved", 2);
      yield* stamp(thing.id, "achieved", 3);
      yield* stamp(thing.id, "rejected", 4);
      yield* tick;
      const approved = yield* run("approve_goals", { id: thing.id, reason: "reviewed" });
      assert.deepStrictEqual(summary(approved.goals), [
        "1@1 a shipped approved",
        "2@2 b shipped approved",
        "3@3 c shipped achieved",
        "4@4 d shipped declared",
      ]);
      assert.deepStrictEqual(approved.skipped, [
        { id: 2, reason: "approved" },
        { id: 3, reason: "achieved" },
        { id: 4, reason: "rejected" },
      ]);
      const goals = yield* goalsOf(thing.id);
      assert.strictEqual(goals[0]!.description, "reviewed");
      // Goal 2 kept its earlier approval rather than getting another stamp,
      // and goal 4 kept the rejection the reviewer wrote.
      assert.notStrictEqual(goals[1]!.stamped_at, goals[0]!.stamped_at);
      assert.deepInclude(goals[3], { verdict: "rejected", description: "rejected for the test" });
    }));

  test("with no goals named, approves a rejected goal edited since its rejection", () =>
    Effect.gen(function* () {
      const thing = yield* create("revised", { goals: [goal("a"), goal("b")] });
      yield* stamp(thing.id, "rejected", 1);
      yield* stamp(thing.id, "rejected", 2);
      yield* run("edit_goal", { id: thing.id, goal: 1, verification: "a checked properly" });
      // A reorder leaves the text, and so the rejection, as it was.
      yield* run("edit_goal", { id: thing.id, goal: 2, position: 1 });
      const approved = yield* run("approve_goals", { id: thing.id });
      assert.deepStrictEqual(summary(approved.goals), [
        "2@1 b shipped declared",
        "1@2 a shipped approved",
      ]);
      assert.deepStrictEqual(approved.skipped, [{ id: 2, reason: "rejected" }]);
    }));

  test("named goals are approved whatever their state unless achieved, and none are skipped", () =>
    Effect.gen(function* () {
      const thing = yield* create("approve some", { goals: [goal("a"), goal("b"), goal("c")] });
      yield* stamp(thing.id, "rejected", 3);
      yield* stamp(thing.id, "approved", 2);
      const approved = yield* run("approve_goals", { id: thing.id, goals: [2, 3] });
      assert.deepStrictEqual(
        (approved.goals as Array<Json>).map((g) => g.state),
        ["declared", "approved", "approved"],
      );
      assert.notProperty(approved, "skipped");
      // Approving an achieved goal would drop it back to approved without
      // reopening a done plan; mark_goal_unmet records a failed check.
      yield* stamp(thing.id, "achieved", 2);
      const refused = yield* refusal("approve_goals", { id: thing.id, goals: [1, 2] });
      assert.deepInclude(refused, { code: "validation", path: "goals[1]" });
      assert.strictEqual((yield* goalsOf(thing.id))[1]!.state, "achieved");
      const empty = yield* create("goalless", { type: "plan" });
      yield* refuse("approve_goals", { id: empty.id });
    }));

  test("with no goals named and nothing skipped, the result has no skipped list", () =>
    Effect.gen(function* () {
      const thing = yield* create("fresh", { goals: [goal("a"), goal("b")] });
      const approved = yield* run("approve_goals", { id: thing.id });
      assert.notProperty(approved, "skipped");
      assert.strictEqual((yield* show(thing.id)).frontier, "ready");
    }));
});

describe("stamps", () => {
  test("walk a goal through each verdict, the frontier following", () =>
    Effect.gen(function* () {
      const thing = yield* plan("progression");
      const steps: Array<[string, string, string]> = [
        ["approved", "approved", "ready"],
        ["rejected", "declared", "blocked"],
        ["approved", "approved", "ready"],
        ["achieved", "achieved", "reviewable"],
        ["unmet", "approved", "ready"],
      ];
      for (const [verdict, state, frontier] of steps) {
        yield* tick;
        yield* stamp(thing.id, verdict, 1, `checked: ${verdict}`);
        const [current] = yield* goalsOf(thing.id);
        assert.deepInclude(current, { verdict, state, description: `checked: ${verdict}` });
        assert.strictEqual((yield* show(thing.id)).frontier, frontier, verdict);
      }
    }));

  test("the latest stamp is the last written, even at the same instant", () =>
    Effect.gen(function* () {
      const thing = yield* plan("same instant");
      yield* run("approve_goals", { id: thing.id });
      yield* stamp(thing.id, "rejected");
      yield* stamp(thing.id, "achieved");
      assert.strictEqual((yield* goalsOf(thing.id))[0]!.state, "achieved");
    }));

  test("unmet never grants approval to an unstamped, rejected or edited goal", () =>
    Effect.gen(function* () {
      for (const prior of ["none", "rejected", "edited"]) {
        const thing = yield* plan(`unmet after ${prior}`);
        if (prior === "rejected") yield* stamp(thing.id, "rejected");
        if (prior === "edited") {
          yield* stamp(thing.id, "approved");
          yield* run("edit_goal", { id: thing.id, goal: 1, outcome: "moved target" });
        }
        yield* stamp(thing.id, "unmet");
        assert.deepInclude((yield* goalsOf(thing.id))[0], { state: "declared", verdict: "unmet" });
        assert.deepStrictEqual(yield* frontierOf(thing.id), {
          frontier: "blocked",
          reasons: ["goal_unapproved 1"],
        });
      }
    }));

  test("unmet reopens a done plan and leaves a canceled one canceled", () =>
    Effect.gen(function* () {
      for (const status of ["done", "canceled"]) {
        const thing = yield* plan(`reopen ${status}`, "achieved");
        yield* close(thing.id, status);
        yield* tick;
        const stamped = yield* stamp(thing.id, "unmet", 1, "regressed");
        assert.strictEqual(stamped.status, status === "done" ? "open" : "canceled");
        assert.strictEqual(stamped.frontier, status === "done" ? "ready" : "canceled");
      }
    }));

  test("records the stamping caller", () =>
    Effect.gen(function* () {
      const thing = yield* plan("reviewer");
      yield* runAs({ actor: { agent: "pi", session: "reviewer" } }, "approve_goals", {
        id: thing.id,
      });
      assert.deepStrictEqual((yield* goalsOf(thing.id))[0]!.stamp_actor, {
        agent: "pi",
        session: "reviewer",
      });
    }));
});

describe("promotion and demotion", () => {
  test("goals need the type plan in the same apply; demotion removes every goal with it", () =>
    Effect.gen(function* () {
      const note = yield* create("promote me");
      yield* refuse("add_goal", { id: note.id, ...goal("x") }, "goals_require_plan");
      assert.strictEqual((yield* show(note.id)).type, "note");
      yield* run("apply", {
        ops: [
          { op: "update", id: note.id, type: "plan" },
          { op: "add_goal", id: note.id, ...goal("x") },
        ],
      });
      assert.strictEqual((yield* show(note.id)).type, "plan");
      yield* refuse("update", { id: note.id, type: "note" }, "goals_require_plan");
      yield* run("apply", {
        ops: [
          { op: "update", id: note.id, type: "note" },
          { op: "remove_goal", id: note.id, goal: 1 },
        ],
      });
      const demoted = yield* show(note.id);
      assert.strictEqual(demoted.type, "note");
      assert.notProperty(demoted, "goals");
    }));
});
