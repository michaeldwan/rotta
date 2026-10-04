// Goal, stamp, claim and provenance behavior the MCP suite can't reach: stamps
// written at the same instant, goal rows as an import can leave them (a blank
// half, duplicate stored positions), and columns no read returns (deleted_by,
// a deleted thing's claim row).
import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { contentDigest } from "../src/contentDigest.ts";
import {
  approvedPlan,
  actorSelect,
  author,
  close,
  create,
  frontierOf,
  goal,
  type Json,
  parent,
  parseActors,
  plan,
  refuse,
  run,
  runAs,
  show,
  stamp,
  stampArgs,
  T0,
  task,
  test,
  tick,
} from "./helpers.ts";

const goalsOf = (id: number) => Effect.map(show(id), (thing) => (thing.goals ?? []) as Array<Json>);

const stampOp = (id: number, verdict: string, goalId = 1) => {
  const { name, args } = stampArgs(id, verdict, goalId);
  return { op: name, ...args };
};

/** The stored stamps on a thing's goal, in id order. */
const storedStamps = (thing: number, goalId = 1) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql<{
      readonly id: number;
      readonly verdict: string;
      readonly created_at: number;
    }>`
      SELECT id, verdict, created_at FROM stamps WHERE thing_id = ${thing} AND goal_id = ${goalId} ORDER BY id
    `;
  });

describe("stamps written at the same instant", () => {
  // Stamps written in the same millisecond share created_at, so the latest is
  // decided by the stamp's id, which only increases.
  test("in one apply, the stamp written last is the current one", () =>
    Effect.gen(function* () {
      const thing = yield* plan("one instant");
      yield* run("apply", { ops: [stampOp(thing.id, "approved"), stampOp(thing.id, "rejected")] });
      assert.deepInclude((yield* goalsOf(thing.id))[0], { verdict: "rejected", state: "declared" });
      yield* run("apply", { ops: [stampOp(thing.id, "approved"), stampOp(thing.id, "achieved")] });
      assert.deepInclude((yield* goalsOf(thing.id))[0], { verdict: "achieved", state: "achieved" });
      assert.strictEqual((yield* show(thing.id)).frontier, "reviewable");
      const stamps = yield* storedStamps(thing.id);
      assert.deepStrictEqual(
        stamps.map((s) => [s.verdict, s.created_at]),
        [
          ["approved", T0],
          ["rejected", T0],
          ["approved", T0],
          ["achieved", T0],
        ],
      );
    }));

  test("unmet falls back to the latest earlier stamp in write order, not an older approval", () =>
    Effect.gen(function* () {
      const rejected = yield* plan("rejected before unmet", "approved", "rejected", "unmet");
      assert.deepInclude(rejected.goals[0], { verdict: "unmet", state: "declared" });
      assert.strictEqual(rejected.frontier, "blocked");

      // Repeated failed checks all skip back to the same approval.
      const retried = yield* plan("unmet twice", "approved", "achieved", "unmet", "unmet");
      assert.deepInclude(retried.goals[0], { verdict: "unmet", state: "approved" });
      assert.strictEqual(retried.frontier, "ready");
    }));
});

describe("goal text and approval", () => {
  test("reverting a goal's text to what was approved reads approved again; edits write no stamp", () =>
    Effect.gen(function* () {
      const thing = yield* plan("revert", "approved");
      const state = () => Effect.map(goalsOf(thing.id), (goals) => goals[0]!.state as string);
      yield* run("edit_goal", { id: thing.id, goal: 1, position: 1 });
      assert.strictEqual(yield* state(), "approved");
      yield* run("edit_goal", { id: thing.id, goal: 1, verification: "another check" });
      assert.strictEqual(yield* state(), "declared");
      yield* run("edit_goal", {
        id: thing.id,
        goal: 1,
        verification: goal("revert").verification,
      });
      assert.strictEqual(yield* state(), "approved");
      assert.lengthOf(yield* storedStamps(thing.id), 1);
    }));

  test("editing a goal after an unmet stamp voids the approval the unmet stamp kept", () =>
    Effect.gen(function* () {
      const thing = yield* plan("unmet then edited", "approved", "unmet");
      assert.strictEqual(thing.goals[0].state, "approved");
      yield* run("edit_goal", { id: thing.id, goal: 1, outcome: "a different target" });
      assert.deepInclude((yield* goalsOf(thing.id))[0], { verdict: "unmet", state: "declared" });
    }));

  test("unmet on a done nested plan reopens it, keeps its stamps, and its parent is held by it again", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const nested = yield* plan("nested", "approved", "achieved");
      yield* parent(nested.id, root.id);
      yield* close(nested.id);
      yield* stamp(root.id, "achieved");
      assert.strictEqual((yield* show(root.id)).frontier, "reviewable");

      const reopened = yield* stamp(nested.id, "unmet", 1, "the final check failed");
      assert.deepInclude(reopened, { status: "open", frontier: "ready" });
      assert.deepStrictEqual(
        (yield* storedStamps(nested.id)).map((s) => s.verdict),
        ["approved", "achieved", "unmet"],
      );
      assert.deepStrictEqual(yield* frontierOf(root.id), {
        frontier: "blocked",
        reasons: [`open_child ${nested.id}`],
      });
    }));
});

/** A goal written straight to the table with this text, as an import can leave one. */
const importedGoal = (thing: number, id: number, outcome: string, verification: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const digest = yield* contentDigest(outcome, verification);
    yield* sql`
      INSERT INTO goals (thing_id, id, outcome, verification, position, content_digest, created_at, updated_at)
      VALUES (${thing}, ${id}, ${outcome}, ${verification}, ${id}, ${digest}, ${T0}, ${T0})
    `;
  });

describe("a goal with a blank half", () => {
  test("refuses approved and achieved, naming the blank half, and takes rejected and unmet", () =>
    Effect.gen(function* () {
      const thing = yield* create("imported", { type: "plan" });
      const cases: Array<[outcome: string, verification: string, blank: string]> = [
        ["", "how you check", "a blank outcome"],
        ["value delivered", "", "a blank verification"],
        ["", "", "a blank outcome and a blank verification"],
        ["   ", "how you check", "a blank outcome"],
        ["value delivered", "\t\n ", "a blank verification"],
      ];
      for (const [index, [outcome, verification, blank]] of cases.entries()) {
        const id = index + 1;
        yield* importedGoal(thing.id, id, outcome, verification);
        for (const verdict of ["approved", "achieved"]) {
          const { name, args } = stampArgs(thing.id, verdict, id);
          const error = yield* refuse(name, args);
          assert.include(error.message, `goal has ${blank}`);
        }
        assert.lengthOf(yield* storedStamps(thing.id, id), 0);
        for (const verdict of ["rejected", "unmet"]) {
          yield* stamp(thing.id, verdict, id);
        }
        assert.lengthOf(yield* storedStamps(thing.id, id), 2);
      }
    }));

  test("a refused stamp rolls back the status change written with it", () =>
    Effect.gen(function* () {
      const thing = yield* create("imported", { type: "plan" });
      yield* importedGoal(thing.id, 1, "value delivered", "");
      yield* refuse("apply", {
        ops: [
          { op: "approve_goals", id: thing.id },
          { op: "close", id: thing.id, status: "done", message: "shipping it" },
        ],
      });
      const shown = yield* show(thing.id);
      assert.strictEqual(shown.status, "open");
      assert.strictEqual(shown.goals[0].state, "declared");
      assert.notProperty(shown, "comments");
    }));
});

describe("reordering goals", () => {
  test("ranks duplicate stored positions by number and writes them back contiguous", () =>
    Effect.gen(function* () {
      const thing = yield* create("duplicates", { goals: [goal("a"), goal("b")] });
      const sql = yield* SqlClient;
      yield* sql`UPDATE goals SET position = 1 WHERE thing_id = ${thing.id}`;
      assert.deepStrictEqual(
        (yield* goalsOf(thing.id)).map((g) => [g.id, g.position]),
        [
          [1, 1],
          [2, 2],
        ],
      );
      yield* run("edit_goal", { id: thing.id, goal: 2, position: 1 });
      const stored = yield* sql<{ readonly id: number; readonly position: number }>`
        SELECT id, position FROM goals WHERE thing_id = ${thing.id} ORDER BY position
      `;
      assert.deepStrictEqual(
        stored.map((row) => [row.id, row.position]),
        [
          [2, 1],
          [1, 2],
        ],
      );
    }));

  test("writes only the goals whose position changes", () =>
    Effect.gen(function* () {
      const thing = yield* create("four", {
        goals: [goal("a"), goal("b"), goal("c"), goal("d")],
      });
      yield* tick;
      yield* run("edit_goal", { id: thing.id, goal: 3, position: 2 });
      const later = new Date(T0 + 1000).toISOString();
      const original = new Date(T0).toISOString();
      assert.deepStrictEqual(
        (yield* goalsOf(thing.id)).map((g) => [g.id, g.updated_at]),
        [
          [1, original],
          [3, later],
          [2, later],
          [4, original],
        ],
      );
    }));
});

describe("claims", () => {
  test("a claim leaves the frontier alone: blocked stays blocked, reviewable stays reviewable", () =>
    Effect.gen(function* () {
      const blocked = yield* plan("declared");
      const review = yield* plan("achieved", "achieved");
      yield* run("claim", { ids: [blocked.id, review.id] });
      assert.deepInclude(yield* show(blocked.id), { frontier: "blocked", claimed: true });
      assert.deepInclude(yield* show(review.id), { frontier: "reviewable", claimed: true });
    }));

  test("delete drops the claim on the thing and on each descendant it removes", () =>
    Effect.gen(function* () {
      const root = yield* approvedPlan("root");
      const child = yield* task("child", root.id);
      const kept = yield* approvedPlan("kept");
      yield* run("claim", { ids: [root.id, child.id, kept.id] });
      yield* run("delete", { id: root.id });
      const sql = yield* SqlClient;
      const claims = yield* sql<{ readonly thing_id: number }>`SELECT thing_id FROM claims`;
      assert.deepStrictEqual(
        claims.map((row) => row.thing_id),
        [kept.id],
      );
    }));
});

describe("provenance", () => {
  test("every removal records the caller who made it, and relinking clears it", () =>
    Effect.gen(function* () {
      const deleter = { actor: { agent: "pi", session: "deleter" } };
      const home = yield* create("home", { properties: { k: 1 } });
      const target = yield* create("target");
      yield* parent(home.id, target.id);
      const comment = yield* run("add_comment", { id: home.id, body: "remove me" });
      yield* tick;
      yield* runAs(deleter, "update", { id: home.id, properties: { k: null } });
      yield* runAs(deleter, "delete_comment", { id: comment.id });
      yield* runAs(deleter, "unlink", { source: home.id, target: target.id, type: "child_of" });

      const sql = yield* SqlClient;
      const removed = T0 + 1000;
      const [property] = yield* sql<Json>`
        SELECT ${sql.literal(actorSelect("updated_by", "deleted_by"))}, deleted_at
        FROM properties WHERE thing_id = ${home.id} AND key = 'k'
      `;
      assert.deepStrictEqual(parseActors(property), {
        updated_by: deleter.actor,
        deleted_by: deleter.actor,
        deleted_at: removed,
      });
      const [commentRow] = yield* sql<Json>`
        SELECT ${sql.literal(actorSelect("updated_by", "deleted_by"))} FROM comments WHERE id = ${comment.id}
      `;
      assert.deepStrictEqual(parseActors(commentRow), {
        updated_by: deleter.actor,
        deleted_by: deleter.actor,
      });
      const edge = () =>
        Effect.map(
          sql<Json>`
            SELECT ${sql.literal(actorSelect("created_by", "updated_by", "deleted_by"))} FROM edges
            WHERE source_id = ${home.id} AND target_id = ${target.id} AND type = 'child_of'
          `,
          (rows) => parseActors(rows[0]),
        );
      assert.deepStrictEqual(yield* edge(), {
        created_by: author.actor,
        updated_by: deleter.actor,
        deleted_by: deleter.actor,
      });

      yield* runAs({ actor: { agent: "pi", session: "relinker" } }, "link", {
        source: home.id,
        target: target.id,
        type: "child_of",
      });
      assert.deepStrictEqual(yield* edge(), {
        created_by: { agent: "pi", session: "relinker" },
        updated_by: { agent: "pi", session: "relinker" },
        deleted_by: null,
      });

      yield* runAs(deleter, "delete", { id: home.id });
      const [thing] = yield* sql<Json>`
        SELECT ${sql.literal(actorSelect("updated_by", "deleted_by"))} FROM things WHERE id = ${home.id}
      `;
      assert.deepStrictEqual(parseActors(thing), {
        updated_by: deleter.actor,
        deleted_by: deleter.actor,
      });
      assert.deepStrictEqual(yield* edge(), {
        created_by: { agent: "pi", session: "relinker" },
        updated_by: deleter.actor,
        deleted_by: deleter.actor,
      });
    }));
});
