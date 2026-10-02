// Frontier, ready and child-closure behavior the MCP suite doesn't pin: reason
// order, gates reaching through closed rows and shared parents, rows only a
// direct table write can produce (a note with goals, a child_of cycle), and the
// child closure a close or delete acts on.
import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { analyzeChildClosure } from "../src/model/closure.ts";
import { STALE_AFTER_MS } from "../src/model/things.ts";
import type { ThingId } from "../src/ThingId.ts";
import {
  close,
  create,
  frontierOf,
  goal,
  insertGoal,
  type Json,
  parent,
  plan,
  readyIds,
  refuse,
  run,
  show,
  stamp,
  T0,
  task,
  test,
} from "./helpers.ts";

const link = (source: number, target: number, type: string) =>
  run("link", { source, target, type });

const blocks = (source: number, target: number) => link(source, target, "blocks");

/** A thing's frontier reasons as `type thing_id` strings, in the order a read returns them. */
const reasonsOf = (id: number) =>
  Effect.map(show(id, ["frontier_reasons"]), (thing) =>
    ((thing.frontier_reasons ?? []) as Array<Json>).map(
      (reason) => `${reason.type} ${reason.thing_id}`,
    ),
  );

/** Closes a plan done, achieving its goal first. */
const land = (id: number) =>
  Effect.gen(function* () {
    yield* stamp(id, "achieved");
    return yield* close(id);
  });

/** A child_of or other edge written straight to the table, bypassing the cycle check. */
const insertEdge = (source: number, target: number, type = "child_of") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO edges (source_id, target_id, type, created_at, updated_at)
      VALUES (${source}, ${target}, ${type}, ${T0}, ${T0})
    `;
  });

const sorted = (values: ReadonlyArray<number>) => values.toSorted((a, b) => a - b);

describe("what holds a thing", () => {
  test("relates_to, duplicate_of and supersedes edges hold nothing", () =>
    Effect.gen(function* () {
      const a = yield* plan("a", "approved");
      const b = yield* plan("b", "approved");
      yield* link(b.id, a.id, "relates_to");
      yield* link(a.id, b.id, "duplicate_of");
      yield* link(b.id, a.id, "supersedes");
      for (const id of [a.id, b.id]) {
        assert.deepStrictEqual(yield* frontierOf(id), { frontier: "ready", reasons: [] });
      }
      assert.deepStrictEqual(sorted(yield* readyIds()), [a.id, b.id]);
    }));

  test("a stale thing keeps its frontier and stays ready", () =>
    Effect.gen(function* () {
      const thing = yield* plan("neglected", "approved");
      yield* TestClock.adjust(STALE_AFTER_MS + 1000);
      const shown = yield* show(thing.id);
      assert.isTrue(shown.stale);
      assert.strictEqual(shown.frontier, "ready");
      assert.deepStrictEqual(yield* readyIds(), [thing.id]);
    }));

  test("a child plan is open_child whatever its goals' state; a goalless one is unplanned_child", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const declared = yield* plan("declared");
      const approved = yield* plan("approved", "approved");
      const achieved = yield* plan("achieved", "achieved");
      const goalless = yield* create("goalless", { type: "plan" });
      for (const child of [goalless, achieved, approved, declared])
        yield* parent(child.id, root.id);
      assert.deepStrictEqual(yield* reasonsOf(root.id), [
        `open_child ${declared.id}`,
        `open_child ${approved.id}`,
        `open_child ${achieved.id}`,
        `unplanned_child ${goalless.id}`,
      ]);
    }));

  test("a note with open children stays open and names no reason", () =>
    Effect.gen(function* () {
      const note = yield* create("note");
      yield* parent((yield* create("child note")).id, note.id);
      yield* parent((yield* plan("child plan", "approved")).id, note.id);
      assert.deepStrictEqual(yield* frontierOf(note.id), { frontier: "open", reasons: [] });
    }));

  test("a note with goals written to the table still reads open", () =>
    Effect.gen(function* () {
      const note = yield* create("note");
      yield* insertGoal(note.id, 1, ["approved"]);
      assert.deepStrictEqual(yield* frontierOf(note.id), { frontier: "open", reasons: [] });
      yield* insertGoal(note.id, 2);
      assert.deepStrictEqual(yield* frontierOf(note.id), { frontier: "open", reasons: [] });
      assert.deepStrictEqual(yield* readyIds(), []);
    }));

  test("a closed task or plan ends the child walk, so open work under it doesn't hold the grandparent", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const step = yield* task("step", root.id);
      yield* close(step.id);
      const underStep = yield* plan("under the closed task", "approved");
      yield* parent(underStep.id, step.id);
      const sub = yield* plan("sub", "approved");
      yield* parent(sub.id, root.id);
      yield* land(sub.id);
      const underSub = yield* plan("under the closed plan", "approved");
      yield* parent(underSub.id, sub.id);
      assert.deepStrictEqual(yield* frontierOf(root.id), { frontier: "ready", reasons: [] });
      // The review agenda still walks through them.
      yield* stamp(root.id, "achieved");
      assert.deepStrictEqual(yield* reasonsOf(root.id), [
        `open_descendant ${underStep.id}`,
        `open_descendant ${underSub.id}`,
      ]);
    }));

  test("reviewable needs every goal achieved", () =>
    Effect.gen(function* () {
      const thing = yield* create("two goals", { goals: [goal("a"), goal("b")] });
      yield* stamp(thing.id, "achieved", 1);
      yield* stamp(thing.id, "approved", 2);
      assert.strictEqual((yield* show(thing.id)).frontier, "ready");
      assert.deepStrictEqual(yield* readyIds(), [thing.id]);
      yield* stamp(thing.id, "achieved", 2);
      assert.strictEqual((yield* show(thing.id)).frontier, "reviewable");
      assert.deepStrictEqual(yield* readyIds(), []);
    }));

  test("a plan's achievement survives changes to the work under it; only editing its own goal voids it", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "achieved");
      const goalState = () => Effect.map(show(root.id), (thing) => thing.goals[0].state);
      const step = yield* task("step", root.id);
      const nested = yield* plan("nested", "approved");
      yield* parent(nested.id, step.id);
      yield* land(nested.id);
      yield* close(step.id);
      assert.deepStrictEqual(yield* frontierOf(root.id), { frontier: "reviewable", reasons: [] });
      assert.strictEqual(yield* goalState(), "achieved");

      yield* run("add_goal", { id: nested.id, ...goal("more nested work") });
      assert.strictEqual(yield* goalState(), "achieved");
      yield* run("unlink", { source: step.id, target: root.id, type: "child_of" });
      assert.strictEqual(yield* goalState(), "achieved");
      yield* parent(step.id, root.id);
      assert.strictEqual(yield* goalState(), "achieved");

      yield* run("edit_goal", { id: root.id, goal: 1, outcome: "a different outcome" });
      assert.strictEqual(yield* goalState(), "declared");
      assert.deepStrictEqual(yield* frontierOf(root.id), {
        frontier: "blocked",
        reasons: ["goal_unapproved 1"],
      });
    }));
});

describe("reason order", () => {
  test("reasons sort by kind, then by id, the same in show and list", () =>
    Effect.gen(function* () {
      const unapproved = yield* plan("unapproved parent");
      const approved = yield* plan("approved parent", "approved");
      const ancestorBlocker = yield* plan("ancestor blocker", "approved");
      const target = yield* plan("target");
      const blockerA = yield* plan("blocker a", "approved");
      const blockerB = yield* plan("blocker b", "approved");
      const unplanned = yield* create("unplanned", { type: "plan" });
      yield* parent(target.id, approved.id);
      yield* parent(target.id, unapproved.id);
      yield* blocks(ancestorBlocker.id, approved.id);
      // Linked in the opposite order to their ids.
      yield* blocks(blockerB.id, target.id);
      yield* blocks(blockerA.id, target.id);
      yield* parent(unplanned.id, target.id);
      const step = yield* task("step", target.id);
      const underUnplanned = yield* task("under unplanned", unplanned.id);

      // open_child ranks before unplanned_child, and a kind's ids sort ascending.
      const expectedTarget = [
        `open_blocker ${blockerA.id}`,
        `open_blocker ${blockerB.id}`,
        `ancestor_blocker ${ancestorBlocker.id}`,
        `ancestor_unapproved ${unapproved.id}`,
        `open_child ${step.id}`,
        `unplanned_child ${unplanned.id}`,
        "goal_unapproved 1",
      ];
      assert.deepStrictEqual(yield* reasonsOf(target.id), expectedTarget);
      // The target's own blockers are handed down to it too.
      const expectedUnplanned = [
        `ancestor_blocker ${ancestorBlocker.id}`,
        `ancestor_blocker ${blockerA.id}`,
        `ancestor_blocker ${blockerB.id}`,
        `ancestor_unapproved ${unapproved.id}`,
        `ancestor_unapproved ${target.id}`,
        `open_child ${underUnplanned.id}`,
        `no_goals ${unplanned.id}`,
      ];
      assert.deepStrictEqual(yield* reasonsOf(unplanned.id), expectedUnplanned);

      const listed = (yield* run("list", { fields: ["id", "frontier_reasons"] }))
        .items as Array<Json>;
      const listedReasons = (id: number) =>
        (listed.find((row) => row.id === id)!.frontier_reasons as Array<Json>).map(
          (reason) => `${reason.type} ${reason.thing_id}`,
        );
      assert.deepStrictEqual(listedReasons(target.id), expectedTarget);
      assert.deepStrictEqual(listedReasons(unplanned.id), expectedUnplanned);
    }));
});

describe("the review agenda", () => {
  test("a list of several reviewable plans names each plan's own open descendants", () =>
    Effect.gen(function* () {
      const a = yield* plan("a", "achieved");
      const b = yield* plan("b", "achieved");
      const underA = yield* create("under a");
      const underB = yield* create("under b");
      yield* parent(underA.id, a.id);
      yield* parent(underB.id, b.id);
      const listed = (yield* run("list", { fields: ["id", "frontier", "frontier_reasons"] }))
        .items as Array<Json>;
      for (const [thing, note] of [
        [a, underA],
        [b, underB],
      ] as const) {
        assert.deepStrictEqual(
          listed.find((row) => row.id === thing.id),
          {
            id: thing.id,
            frontier: "reviewable",
            frontier_reasons: [{ type: "open_descendant", thing_id: note.id }],
          },
        );
      }
    }));

  test("names every open row under the plan, through closed rows, which is what the done gate refuses over", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const step = yield* task("step", root.id);
      yield* close(step.id);
      const underStep = yield* create("under the closed task");
      yield* parent(underStep.id, step.id);
      const deep = yield* create("under that note");
      yield* parent(deep.id, underStep.id);
      const direct = yield* create("direct");
      yield* parent(direct.id, root.id);
      const closedNote = yield* create("closed note");
      yield* parent(closedNote.id, root.id);
      yield* close(closedNote.id);
      const late = yield* create("under the closed note");
      yield* parent(late.id, closedNote.id);
      const dropped = yield* task("dropped", root.id);
      yield* close(dropped.id, "canceled");
      const underDropped = yield* create("under the canceled task");
      yield* parent(underDropped.id, dropped.id);
      const sub = yield* plan("open plan under the closed task");
      yield* parent(sub.id, step.id);
      const underSub = yield* create("under the open plan");
      yield* parent(underSub.id, sub.id);
      const elsewhere = yield* plan("elsewhere", "approved");
      const shared = yield* task("open task under the closed task", elsewhere.id);
      yield* parent(shared.id, step.id);
      const underShared = yield* create("under the open task");
      yield* parent(underShared.id, shared.id);
      yield* stamp(root.id, "achieved");

      const agenda = [
        underStep,
        deep,
        direct,
        late,
        underDropped,
        sub,
        underSub,
        shared,
        underShared,
      ].map((thing) => thing.id as number);
      const shown = yield* show(root.id);
      assert.strictEqual(shown.frontier, "reviewable");
      assert.deepStrictEqual(
        (shown.frontier_reasons as Array<Json>).map((reason) => [reason.type, reason.thing_id]),
        sorted(agenda).map((id) => ["open_descendant", id]),
      );
      const refusal = yield* refuse(
        "close",
        { id: root.id, status: "done", message: "land it" },
        "open_descendants",
      );
      const refused = (refusal as unknown as { detail: { open_descendants: Array<Json> } }).detail
        .open_descendants;
      assert.deepStrictEqual(sorted(refused.map((row) => row.id as number)), sorted(agenda));

      // Working the agenda is enough to close.
      for (const id of [deep.id, underStep.id, direct.id, late.id, underDropped.id, underSub.id]) {
        yield* close(id);
      }
      yield* close(underShared.id);
      yield* close(shared.id);
      yield* close(sub.id, "canceled");
      assert.deepStrictEqual(yield* frontierOf(root.id), { frontier: "reviewable", reasons: [] });
      assert.strictEqual((yield* close(root.id)).status, "done");
    }));
});

describe("notes on the child walk", () => {
  test("work reached by two note paths is named once, and targeted ready hands it out instead of the target", () =>
    Effect.gen(function* () {
      for (const verdict of ["approved", "achieved"]) {
        const target = yield* plan(`target ${verdict}`, verdict);
        const top = yield* create("top");
        const inner = yield* create("inner");
        const alternate = yield* create("alternate");
        const nested = yield* plan("nested", "approved");
        yield* parent(top.id, target.id);
        yield* parent(inner.id, top.id);
        yield* parent(alternate.id, target.id);
        yield* parent(nested.id, inner.id);
        yield* parent(nested.id, alternate.id);
        assert.deepStrictEqual(yield* frontierOf(target.id), {
          frontier: "blocked",
          reasons: [`open_child ${nested.id}`],
        });
        assert.deepStrictEqual(yield* readyIds({ targets: [target.id] }), [nested.id]);
      }
    }));

  test("a note path a hundred and twenty-eight deep still reaches the work under it", () =>
    Effect.gen(function* () {
      const target = yield* plan("target", "approved");
      let under = target.id as number;
      for (let depth = 0; depth < 128; depth++) {
        const note = yield* create(`note ${depth}`);
        yield* parent(note.id, under);
        under = note.id;
      }
      const endpoint = yield* plan("endpoint", "approved");
      yield* parent(endpoint.id, under);
      assert.deepStrictEqual(yield* frontierOf(target.id), {
        frontier: "blocked",
        reasons: [`open_child ${endpoint.id}`],
      });
      const unrelated = yield* plan("unrelated", "approved");
      assert.deepStrictEqual(yield* frontierOf(unrelated.id), { frontier: "ready", reasons: [] });
    }));

  test("a child_of cycle written to the table ends the child walk, the review agenda and show's inherited context", () =>
    Effect.gen(function* () {
      const target = yield* plan("target", "approved");
      const first = yield* create("first");
      const second = yield* create("second");
      const nested = yield* plan("nested", "approved");
      yield* parent(first.id, target.id);
      yield* parent(second.id, first.id);
      yield* parent(nested.id, second.id);
      yield* insertEdge(first.id, second.id);
      yield* insertEdge(target.id, second.id);
      assert.deepStrictEqual(yield* frontierOf(target.id), {
        frontier: "blocked",
        reasons: [`open_child ${nested.id}`],
      });
      assert.deepStrictEqual(yield* readyIds({ targets: [target.id] }), [nested.id]);

      const reviewed = yield* plan("reviewed", "approved");
      const a = yield* create("a");
      const b = yield* create("b");
      yield* parent(a.id, reviewed.id);
      yield* parent(b.id, a.id);
      yield* insertEdge(a.id, b.id);
      yield* insertEdge(reviewed.id, b.id);
      yield* stamp(reviewed.id, "achieved");
      assert.deepStrictEqual(yield* frontierOf(reviewed.id), {
        frontier: "reviewable",
        reasons: [`open_descendant ${a.id}`, `open_descendant ${b.id}`],
      });
    }));
});

/**
 * An unapproved plan with work under it:
 *
 *   plan (declared) ── t1 (task) ── t1a (task)
 *                   ├─ t2 (task, done)
 *                   ├─ capture (note)
 *                   └─ sub (plan, approved) ── t3 (task)
 *   proto (plan, no goals) ── t4 (task)
 */
const unapprovedFixture = Effect.gen(function* () {
  const root = yield* plan("plan");
  const t1 = yield* task("t1", root.id);
  const t1a = yield* task("t1a", t1.id);
  const t2 = yield* task("t2", root.id);
  yield* close(t2.id);
  const capture = yield* create("capture");
  yield* parent(capture.id, root.id);
  const sub = yield* plan("sub", "approved");
  yield* parent(sub.id, root.id);
  const t3 = yield* task("t3", sub.id);
  const proto = yield* create("proto", { type: "plan" });
  const t4 = yield* task("t4", proto.id);
  return { root, t1, t1a, capture, sub, t3, proto, t4 };
});

describe("an unapproved plan", () => {
  test("gates everything under it, an approved nested plan included; approval frees exactly the leaf tasks", () =>
    Effect.gen(function* () {
      const f = yield* unapprovedFixture;
      const gate = `ancestor_unapproved ${f.root.id}`;
      for (const thing of [f.t1, f.t1a, f.sub, f.t3]) {
        const { frontier, reasons } = yield* frontierOf(thing.id);
        assert.strictEqual(frontier, "blocked", thing.title);
        assert.include(reasons, gate, thing.title);
      }
      const own = yield* frontierOf(f.root.id);
      assert.include(own.reasons, "goal_unapproved 1");
      assert.notInclude(own.reasons, gate);
      assert.deepStrictEqual(yield* readyIds({ targets: [f.root.id] }), []);

      yield* stamp(f.root.id, "approved");
      assert.deepStrictEqual(sorted(yield* readyIds()), [f.t1a.id, f.t3.id]);
      for (const [thing, child] of [
        [f.root, f.sub],
        [f.t1, f.t1a],
        [f.sub, f.t3],
      ] as const) {
        const { frontier, reasons } = yield* frontierOf(thing.id);
        assert.strictEqual(frontier, "blocked", thing.title);
        assert.include(reasons, `open_child ${child.id}`, thing.title);
        assert.notInclude(reasons, gate, thing.title);
      }
      assert.deepStrictEqual(yield* frontierOf(f.capture.id), { frontier: "open", reasons: [] });

      // A goalless plan blocks itself and gates its tasks, and declaring a goal
      // only changes its own reason.
      assert.deepStrictEqual(yield* reasonsOf(f.proto.id), [
        `open_child ${f.t4.id}`,
        `no_goals ${f.proto.id}`,
      ]);
      assert.deepStrictEqual(yield* reasonsOf(f.t4.id), [`ancestor_unapproved ${f.proto.id}`]);
      yield* run("add_goal", { id: f.proto.id, ...goal("proto") });
      assert.deepStrictEqual(yield* reasonsOf(f.proto.id), [
        `open_child ${f.t4.id}`,
        "goal_unapproved 1",
      ]);
      assert.deepStrictEqual(yield* reasonsOf(f.t4.id), [`ancestor_unapproved ${f.proto.id}`]);
    }));

  test("once approved, a task stays ready rather than reviewable, and the plan reaches reviewable over an open note", () =>
    Effect.gen(function* () {
      const f = yield* unapprovedFixture;
      yield* stamp(f.root.id, "approved");
      assert.strictEqual((yield* show(f.t3.id)).frontier, "ready");
      yield* close(f.t1a.id);
      assert.strictEqual((yield* show(f.t1.id)).frontier, "ready");
      yield* close(f.t1.id);
      yield* close(f.t3.id);
      assert.strictEqual((yield* show(f.sub.id)).frontier, "ready");
      assert.include(yield* readyIds(), f.sub.id);
      yield* land(f.sub.id);
      assert.deepStrictEqual(yield* frontierOf(f.root.id), { frontier: "ready", reasons: [] });
      assert.include(yield* readyIds(), f.root.id);
      yield* stamp(f.root.id, "achieved");
      assert.deepStrictEqual(yield* frontierOf(f.root.id), {
        frontier: "reviewable",
        reasons: [`open_descendant ${f.capture.id}`],
      });
    }));
});

describe("ancestor gates", () => {
  test("a blocker or an unapproved plan above gates work under a closed intermediate", () =>
    Effect.gen(function* () {
      const blocked = yield* plan("blocked", "approved");
      const mid = yield* task("mid", blocked.id);
      yield* close(mid.id);
      const grand = yield* plan("grand", "approved");
      yield* parent(grand.id, mid.id);
      const blocker = yield* plan("blocker", "approved");
      yield* blocks(blocker.id, blocked.id);
      assert.deepStrictEqual(yield* frontierOf(grand.id), {
        frontier: "blocked",
        reasons: [`ancestor_blocker ${blocker.id}`],
      });
      assert.notInclude(yield* readyIds(), grand.id);
      yield* land(blocker.id);
      assert.deepStrictEqual(yield* frontierOf(grand.id), { frontier: "ready", reasons: [] });

      const unapproved = yield* plan("unapproved");
      const mid2 = yield* task("mid 2", unapproved.id);
      yield* close(mid2.id);
      const grand2 = yield* plan("grand 2", "approved");
      yield* parent(grand2.id, mid2.id);
      assert.deepStrictEqual(yield* frontierOf(grand2.id), {
        frontier: "blocked",
        reasons: [`ancestor_unapproved ${unapproved.id}`],
      });
      assert.notInclude(yield* readyIds(), grand2.id);
      yield* stamp(unapproved.id, "approved");
      assert.deepStrictEqual(yield* frontierOf(grand2.id), { frontier: "ready", reasons: [] });
      assert.include(yield* readyIds(), grand2.id);
    }));

  test("a shared child is gated by any blocked or unapproved parent, even with another parent clear", () =>
    Effect.gen(function* () {
      const blocked = yield* plan("blocked", "approved");
      const clean = yield* plan("clean", "approved");
      const shared = yield* task("shared", blocked.id);
      yield* parent(shared.id, clean.id);
      const blocker = yield* plan("blocker", "approved");
      yield* blocks(blocker.id, blocked.id);
      assert.deepStrictEqual(yield* frontierOf(shared.id), {
        frontier: "blocked",
        reasons: [`ancestor_blocker ${blocker.id}`],
      });
      assert.notInclude(yield* readyIds(), shared.id);
      assert.notInclude(yield* readyIds({ targets: [clean.id] }), shared.id);

      const unapproved = yield* plan("unapproved");
      const other = yield* task("other", clean.id);
      yield* parent(other.id, unapproved.id);
      assert.deepStrictEqual(yield* frontierOf(other.id), {
        frontier: "blocked",
        reasons: [`ancestor_unapproved ${unapproved.id}`],
      });
      yield* stamp(unapproved.id, "approved");
      assert.deepStrictEqual(yield* frontierOf(other.id), { frontier: "ready", reasons: [] });
    }));

  test("a blocker on a canceled ancestor gates nothing", () =>
    Effect.gen(function* () {
      const blocked = yield* plan("blocked", "approved");
      const keeper = yield* plan("keeper", "approved");
      const shared = yield* task("shared", blocked.id);
      yield* parent(shared.id, keeper.id);
      const blocker = yield* plan("blocker", "approved");
      yield* blocks(blocker.id, blocked.id);
      assert.notInclude(yield* readyIds(), shared.id);
      yield* close(blocked.id, "canceled");
      assert.deepStrictEqual(yield* frontierOf(shared.id), { frontier: "ready", reasons: [] });
      assert.include(yield* readyIds(), shared.id);
    }));

  test("a plan held only through a finished blocker doesn't gate its children", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const child = yield* task("child", root.id);
      const finished = yield* plan("finished", "approved");
      const upstream = yield* plan("upstream", "approved");
      yield* blocks(finished.id, root.id);
      yield* blocks(upstream.id, finished.id);
      yield* land(finished.id);
      assert.deepStrictEqual(yield* frontierOf(child.id), { frontier: "ready", reasons: [] });
      assert.deepStrictEqual(sorted(yield* readyIds()), sorted([child.id, upstream.id]));
    }));

  test("a hundred things behind one blocker all read blocked in one list", () =>
    Effect.gen(function* () {
      const blocker = yield* plan("blocker", "approved");
      for (let n = 0; n < 100; n++) {
        yield* blocks(blocker.id, (yield* plan(`blocked ${n}`, "approved")).id);
      }
      const listed = (yield* run("list", { fields: ["id", "frontier"] })).items as Array<Json>;
      assert.lengthOf(listed, 101);
      assert.strictEqual(listed.filter((row) => row.frontier === "blocked").length, 100);
      assert.deepStrictEqual(yield* readyIds(), [blocker.id]);
    }));
});

describe("frontier queries", () => {
  test("probe edges through the target index, with each note walk correlated to its thing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      for (const query of [
        "SELECT id, frontier FROM things_frontier WHERE id IN (1, 2)",
        "SELECT thing_id, type, source_id FROM frontier_reasons WHERE thing_id IN (1, 2)",
      ]) {
        const lines = (
          (yield* sql.unsafe(`EXPLAIN QUERY PLAN ${query}`)) as unknown as Array<{
            readonly detail: string;
          }>
        ).map((row) => row.detail);
        const plan = lines.join("\n");
        assert.include(plan, "idx_edges_target", query);
        assert.notMatch(plan, /SCAN (edges|e)\b(?! USING)/, query);
        assert.notInclude(plan, "AUTOMATIC PARTIAL COVERING INDEX", query);
        let walks = 0;
        lines.forEach((line, index) => {
          if (!line.includes("MATERIALIZE candidates")) return;
          walks++;
          assert.isAbove(index, 0, query);
          assert.include(lines[index - 1], "CORRELATED", query);
        });
        assert.isAbove(walks, 0, query);
      }
    }));
});

/** A row written straight to the table, with its creation time in ms after T0. */
const insertThing = (id: number, status = "open", createdAfter = 0, type = "note") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO things (id, type, status, title, created_at, updated_at)
      VALUES (${id}, ${type}, ${status}, ${`title ${id}`}, ${T0 + createdAfter}, ${T0})
    `;
  });

const closureIds = (root: number) =>
  Effect.map(analyzeChildClosure(root as ThingId), (closure) => ({
    eligible: closure.eligible.map((d) => d.id as number),
    open: closure.open.map((d) => d.id as number),
    preservedBoundary: closure.preservedBoundary.map((d) => d.id as number),
    allOpen: sorted(closure.allOpen.map((d) => d.id as number)),
  }));

describe("the child closure a close or delete acts on", () => {
  test("lists every live descendant oldest first, with the terminal ones eligible but not open", () =>
    Effect.gen(function* () {
      // 1 root; 2, 3 under it; 4, 5 under 2; 6 done and 7 canceled under 1.
      yield* insertThing(1);
      for (const [id, after] of [
        [2, 20],
        [3, 30],
        [4, 40],
        [5, 50],
      ] as const) {
        yield* insertThing(id, "open", after);
      }
      yield* insertThing(6, "done", 60);
      yield* insertThing(7, "canceled", 70);
      for (const [child, under] of [
        [2, 1],
        [3, 1],
        [4, 2],
        [5, 2],
        [6, 1],
        [7, 1],
      ] as const) {
        yield* insertEdge(child, under);
      }
      assert.deepStrictEqual(yield* closureIds(1), {
        eligible: [2, 3, 4, 5, 6, 7],
        open: [2, 3, 4, 5],
        preservedBoundary: [],
        allOpen: [2, 3, 4, 5],
      });
      assert.deepStrictEqual(yield* closureIds(5), {
        eligible: [],
        open: [],
        preservedBoundary: [],
        allOpen: [],
      });
    }));

  test("a descendant with a parent outside is a preserved boundary, not walked past, though allOpen counts past it", () =>
    Effect.gen(function* () {
      // 1 root; 2 outside; 3 under 1 and 2; 4 under 3; 5 under 1; 6 done under 1.
      for (const id of [1, 2, 3, 4, 5]) yield* insertThing(id, "open", id);
      yield* insertThing(6, "done", 6);
      for (const [child, under] of [
        [3, 1],
        [3, 2],
        [4, 3],
        [5, 1],
        [6, 1],
      ] as const) {
        yield* insertEdge(child, under);
      }
      assert.deepStrictEqual(yield* closureIds(1), {
        eligible: [5, 6],
        open: [5],
        preservedBoundary: [3],
        allOpen: [3, 4, 5],
      });
    }));

  test("ignores deleted things and removed edges, lists a diamond's shared child once, and reaches a child created before its parent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      // Deleted and removed: 2 live, 3 deleted, 4 unlinked, all under 1.
      for (const id of [1, 2, 3, 4]) yield* insertThing(id, "open", id);
      for (const id of [2, 3, 4]) yield* insertEdge(id, 1);
      yield* sql`UPDATE things SET deleted_at = ${T0} WHERE id = 3`;
      yield* sql`UPDATE edges SET deleted_at = ${T0} WHERE source_id = 4`;
      assert.deepStrictEqual((yield* closureIds(1)).eligible, [2]);

      // Diamond: 11 root; 12, 13 under it; 14 under both.
      for (const id of [11, 12, 13, 14]) yield* insertThing(id, "open", id);
      for (const [child, under] of [
        [12, 11],
        [13, 11],
        [14, 12],
        [14, 13],
      ] as const) {
        yield* insertEdge(child, under);
      }
      assert.deepStrictEqual(yield* closureIds(11), {
        eligible: [12, 13, 14],
        open: [12, 13, 14],
        preservedBoundary: [],
        allOpen: [12, 13, 14],
      });

      // 22 is created before its parent 23, which is under 21.
      yield* insertThing(21, "open", 21);
      yield* insertThing(22, "open", 22);
      yield* insertThing(23, "open", 23);
      yield* sql`UPDATE things SET created_at = ${T0 + 5} WHERE id = 22`;
      yield* insertEdge(23, 21);
      yield* insertEdge(22, 23);
      assert.deepStrictEqual((yield* closureIds(21)).eligible, [22, 23]);
    }));

  test("carries each descendant's title, status and type", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const step = yield* task("step", root.id);
      const note = yield* create("note");
      yield* parent(note.id, root.id);
      const closure = yield* analyzeChildClosure(root.id as ThingId);
      assert.deepStrictEqual(
        closure.eligible.map((d) => ({ ...d })),
        [
          { id: step.id, title: "step", status: "open", type: "task" },
          { id: note.id, title: "note", status: "open", type: "note" },
        ],
      );
    }));
});
