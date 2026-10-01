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
      yield* refuse("new", { title: "x", type: "note", goals: [goal("x")] }, "goals_require_plan");
      assert.deepStrictEqual((yield* run("list", {})).items, []);
    }));
});

describe("merging goals", () => {
  test("edits by id, appends without one, and leaves the rest alone", () =>
    Effect.gen(function* () {
      const thing = yield* plan("merge");
      yield* run("update", { id: thing.id, goals: [goal("second")] });
      yield* stamp(thing.id, "approved", 2);
      yield* tick;
      yield* run("update", {
        id: thing.id,
        goals: [
          { id: 1, outcome: "revised" },
          { id: "#2", verification: "rechecked" },
        ],
      });
      const goals = yield* goalsOf(thing.id);
      assert.deepStrictEqual(summary(goals), [
        "1@1 revised declared",
        "2@2 second shipped declared",
      ]);
      assert.deepInclude(goals[1], { verification: "rechecked", verdict: "approved" });
      assert.strictEqual(goals[0]!.updated_at, new Date(T0 + 1000).toISOString());
      // An empty merge changes no goal.
      yield* run("update", { id: thing.id, goals: [] });
      assert.deepStrictEqual(yield* goalsOf(thing.id), goals);
    }));

  test("an append can take a position, and a removal closes its gap; numbers are never reused", () =>
    Effect.gen(function* () {
      const thing = yield* create("ordering", { goals: [goal("a"), goal("b"), goal("c")] });
      yield* run("update", {
        id: thing.id,
        goals: [
          { ...goal("inserted"), position: 2 },
          { id: 1, remove: true },
        ],
      });
      assert.deepStrictEqual(summary(yield* goalsOf(thing.id)), [
        "4@1 inserted shipped declared",
        "2@2 b shipped declared",
        "3@3 c shipped declared",
      ]);
      yield* run("update", { id: thing.id, goals: [{ id: 4, remove: true }] });
      yield* run("update", { id: thing.id, goals: [goal("d")] });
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
      yield* run("update", { id: thing.id, goals: [{ id: 3, position: 1 }] });
      assert.deepStrictEqual(summary(yield* goalsOf(thing.id)), [
        "3@1 c shipped achieved",
        "1@2 a shipped declared",
        "2@3 b shipped declared",
      ]);
      yield* run("update", { id: thing.id, goals: [{ id: 3, position: 3 }] });
      assert.deepStrictEqual(summary(yield* goalsOf(thing.id)), [
        "1@1 a shipped declared",
        "2@2 b shipped declared",
        "3@3 c shipped achieved",
      ]);
      yield* run("update", { id: thing.id, goals: [{ id: 3, outcome: "c moved" }] });
      assert.strictEqual((yield* goalsOf(thing.id))[2]!.state, "declared");
    }));

  test("an edit and a stamp in one entry binds the stamp to the edited text", () =>
    Effect.gen(function* () {
      const thing = yield* plan("revise", "approved");
      yield* run("update", {
        id: thing.id,
        goals: [
          {
            id: 1,
            verification: "new check",
            stamp: { verdict: "approved", description: "approved the revision" },
          },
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

  test("an invalid entry refuses the whole update, preceding entries included", () =>
    Effect.gen(function* () {
      const thing = yield* create("refusals", { goals: [goal("a"), goal("b")] });
      const other = yield* create("other", { goals: [goal("x"), goal("y"), goal("z")] });
      const before = yield* show(thing.id);
      for (const goals of [
        [{ id: 1 }],
        [
          { id: 1, outcome: "first edit" },
          { id: 1, verification: "again" },
        ],
        [{ id: 1, remove: true, outcome: "contradiction" }],
        [{ id: 1, position: 3 }],
        [{ id: 1, position: 0 }],
        [{ ...goal("appended"), position: 4 }],
        [{ id: 1, verification: " " }],
        [{ id: 1, outcome: "edit" }, { id: 3 }],
        [{ id: "x", outcome: "not a number" }],
        [{ ...goal("appended"), stamp: { verdict: "approved" } }],
        [{ ...goal("appended"), remove: true }],
        [{ outcome: "half an append" }],
        [{ id: 1, stamp: { verdict: "declared" } }],
      ]) {
        yield* refuse("update", { id: thing.id, title: "must roll back", goals });
        assert.deepStrictEqual(yield* show(thing.id), before);
      }
      // Goal 3 exists, but on another thing.
      assert.strictEqual((yield* goalsOf(other.id)).length, 3);
      yield* run("update", { id: thing.id, goals: [{ id: 2, remove: true }] });
      yield* refuse("update", { id: thing.id, goals: [{ id: 2, outcome: "removed" }] });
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
      yield* run("update", {
        id: thing.id,
        goals: [{ id: 1, stamp: { verdict: "approved" } }],
      });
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
          yield* run("update", { id: thing.id, goals: [{ id: 1, outcome: "moved target" }] });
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
      yield* runAs({ actor: "pi/reviewer" }, "update", {
        id: thing.id,
        goals: [{ id: 1, stamp: { verdict: "approved" } }],
      });
      assert.strictEqual((yield* goalsOf(thing.id))[0]!.stamp_actor, "pi/reviewer");
    }));
});

describe("promotion and demotion", () => {
  test("goals need the type plan in the same write; demotion removes every goal with it", () =>
    Effect.gen(function* () {
      const note = yield* create("promote me");
      yield* refuse("update", { id: note.id, goals: [goal("x")] }, "goals_require_plan");
      assert.strictEqual((yield* show(note.id)).type, "note");
      const promoted = yield* run("update", {
        id: note.id,
        type: "plan",
        goals: [goal("x")],
        fields: "all",
      });
      assert.strictEqual(promoted.type, "plan");
      yield* refuse("update", { id: note.id, type: "note" }, "goals_require_plan");
      yield* run("update", { id: note.id, type: "note", goals: [{ id: 1, remove: true }] });
      const demoted = yield* show(note.id);
      assert.strictEqual(demoted.type, "note");
      assert.notProperty(demoted, "goals");
    }));
});
