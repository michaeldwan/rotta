import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import {
  close,
  create,
  frontierOf,
  type Json,
  parent,
  plan,
  readyIds,
  run,
  stamp,
  task,
  test,
  summarize,
} from "./helpers.ts";

const blocks = (source: number, target: number) => run("link", { source, target, type: "blocks" });

describe("frontier through the operations", () => {
  test("reasons name what holds a thing: blockers, ancestors, children, goals", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const middle = yield* task("middle", root.id);
      const leaf = yield* task("leaf", middle.id);
      const blocker = yield* plan("blocker", "approved");
      yield* blocks(blocker.id, root.id);
      assert.deepStrictEqual(yield* frontierOf(leaf.id), {
        frontier: "blocked",
        reasons: [`ancestor_blocker ${blocker.id}`],
      });
      assert.deepStrictEqual(yield* frontierOf(root.id), {
        frontier: "blocked",
        reasons: [`open_blocker ${blocker.id}`, `open_child ${middle.id}`],
      });
      const unplanned = yield* create("unplanned", { type: "plan" });
      yield* parent(unplanned.id, leaf.id);
      assert.deepStrictEqual((yield* frontierOf(leaf.id)).reasons, [
        `ancestor_blocker ${blocker.id}`,
        `unplanned_child ${unplanned.id}`,
      ]);
      const underUnplanned = yield* task("under unplanned", unplanned.id);
      assert.deepStrictEqual((yield* frontierOf(underUnplanned.id)).reasons, [
        `ancestor_blocker ${blocker.id}`,
        `ancestor_unapproved ${unplanned.id}`,
      ]);
      assert.deepStrictEqual((yield* frontierOf(unplanned.id)).reasons, [
        `ancestor_blocker ${blocker.id}`,
        `no_goals ${unplanned.id}`,
        `open_child ${underUnplanned.id}`,
      ]);
      const declared = yield* plan("declared");
      assert.deepStrictEqual((yield* frontierOf(declared.id)).reasons, ["goal_unapproved 1"]);
    }));

  test("notes are transparent to the child walk; reviewable lists every open descendant", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "achieved");
      const bridge = yield* create("bridge");
      yield* parent(bridge.id, root.id);
      const hidden = yield* plan("behind the note", "approved");
      yield* parent(hidden.id, bridge.id);
      assert.deepStrictEqual(yield* frontierOf(root.id), {
        frontier: "blocked",
        reasons: [`open_child ${hidden.id}`],
      });
      yield* stamp(hidden.id, "achieved");
      yield* close(hidden.id);
      assert.deepStrictEqual(yield* frontierOf(root.id), {
        frontier: "reviewable",
        reasons: [`open_descendant ${bridge.id}`],
      });
      assert.deepStrictEqual(yield* frontierOf(bridge.id), { frontier: "open", reasons: [] });
    }));
});

describe("ready", () => {
  test("lists the leaves, not their parents, and a parent once its work lands", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const middle = yield* task("middle", root.id);
      const a = yield* task("a", middle.id);
      const b = yield* task("b", middle.id);
      const closedNote = yield* create("closed note");
      yield* parent(closedNote.id, root.id);
      yield* close(closedNote.id);
      const underClosed = yield* plan("under closed", "approved");
      yield* parent(underClosed.id, closedNote.id);
      yield* parent((yield* create("observation")).id, root.id);
      assert.deepStrictEqual(yield* readyIds(), [a.id, b.id, underClosed.id]);
      assert.deepStrictEqual(yield* readyIds({ targets: [root.id] }), [a.id, b.id, underClosed.id]);
      for (const id of [a.id, b.id, middle.id]) yield* close(id);
      yield* stamp(underClosed.id, "achieved");
      yield* close(underClosed.id);
      assert.deepStrictEqual(yield* readyIds({ targets: [root.id] }), [root.id]);
      // Reviewable isn't ready.
      yield* stamp(root.id, "achieved");
      assert.deepStrictEqual(yield* readyIds(), []);
    }));

  test("orders by lowest parent, unparented last, then by creation", () =>
    Effect.gen(function* () {
      const loose = yield* plan("loose", "approved");
      const first = yield* plan("first parent", "approved");
      const second = yield* plan("second parent", "approved");
      const underSecond = yield* task("under second", second.id);
      const underFirst = yield* task("under first", first.id);
      const underBoth = yield* task("under both", second.id);
      yield* parent(underBoth.id, first.id);
      assert.deepStrictEqual(yield* readyIds(), [
        underFirst.id,
        underBoth.id,
        underSecond.id,
        loose.id,
      ]);
    }));

  test("targets pull in open blockers and their decomposition, alternating edge types", () =>
    Effect.gen(function* () {
      const target = yield* plan("target", "approved");
      const a = yield* plan("a", "approved");
      const b = yield* plan("b", "approved");
      const child = yield* task("b child", b.id);
      const c = yield* plan("c", "approved");
      const unrelated = yield* plan("unrelated", "approved");
      yield* blocks(a.id, target.id);
      yield* blocks(b.id, a.id);
      yield* blocks(c.id, child.id);
      yield* run("link", { source: unrelated.id, target: target.id, type: "relates_to" });
      assert.deepStrictEqual(yield* readyIds({ targets: [target.id] }), [c.id]);
      yield* stamp(c.id, "achieved");
      yield* close(c.id);
      assert.deepStrictEqual(yield* readyIds({ targets: [target.id] }), [child.id]);
    }));

  test("a targeted chain stops at a finished blocker; the global one follows it", () =>
    Effect.gen(function* () {
      const target = yield* plan("target", "approved");
      const finished = yield* plan("finished", "achieved");
      yield* close(finished.id);
      const upstream = yield* plan("upstream", "approved");
      yield* blocks(finished.id, target.id);
      yield* blocks(upstream.id, finished.id);
      assert.strictEqual((yield* frontierOf(target.id)).frontier, "ready");
      assert.deepStrictEqual(yield* readyIds({ targets: [target.id] }), [target.id]);
      assert.deepStrictEqual(yield* readyIds(), [upstream.id]);
    }));

  test("several targets union their closures and count what each result unblocks", () =>
    Effect.gen(function* () {
      const one = yield* plan("one", "approved");
      const two = yield* plan("two", "approved");
      const shared = yield* plan("shared", "approved");
      const onlyOne = yield* plan("only one", "approved");
      yield* blocks(shared.id, one.id);
      yield* blocks(shared.id, two.id);
      yield* blocks(onlyOne.id, one.id);
      const rows = (yield* run("ready", { targets: [one.id, two.id], fields: ["id", "unblocks"] }))
        .items as Array<Json>;
      assert.deepStrictEqual(rows, [
        { id: shared.id, unblocks: 2 },
        { id: onlyOne.id, unblocks: 1 },
      ]);
      yield* close(one.id, "canceled");
      assert.deepStrictEqual(
        (yield* run("ready", { targets: [two.id], fields: ["id", "unblocks"] })).items,
        [{ id: shared.id, unblocks: 1 }],
      );
    }));

  test("rows carry each thing's current summary, else null", () =>
    Effect.gen(function* () {
      const one = yield* plan("one", "approved");
      const two = yield* plan("two", "approved");
      yield* summarize(one.id, "One in brief");
      const rows = (yield* run("ready", { targets: [one.id, two.id], fields: ["id", "summary"] }))
        .items as Array<Json>;
      assert.sameDeepMembers(rows, [
        { id: one.id, summary: "One in brief" },
        { id: two.id, summary: null },
      ]);
    }));

  test("claims leave plain ready; include_claimed brings back only otherwise-ready ones", () =>
    Effect.gen(function* () {
      const root = yield* plan("root", "approved");
      const claimed = yield* task("claimed", root.id);
      const free = yield* task("free", root.id);
      const blocked = yield* plan("blocked");
      yield* parent(blocked.id, root.id);
      const held = (yield* run("claim", { ids: [claimed.id, blocked.id] })).items as Array<Json>;
      assert.deepStrictEqual(yield* readyIds({ targets: [root.id] }), [free.id]);
      const included = (yield* run("ready", { targets: [root.id], include_claimed: true }))
        .items as Array<Json>;
      assert.deepStrictEqual(included, [
        {
          id: claimed.id,
          title: "claimed",
          status: "open",
          frontier: "ready",
          claimed: true,
          type: "task",
          summary: null,
          unblocks: 0,
          claim: {
            claimed_by: held[0]!.claimed_by,
            claimed_at: held[0]!.claimed_at,
            expires_at: held[0]!.expires_at,
          },
        },
        {
          id: free.id,
          title: "free",
          status: "open",
          frontier: "ready",
          type: "task",
          summary: null,
          unblocks: 0,
        },
      ]);
    }));

  test("refuses an unknown target or field", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(run("ready", { targets: [99] }));
      assert.strictEqual("code" in error ? error.code : error._tag, "not_found");
      for (const args of [
        { fields: "compact" },
        { fields: ["compact"] },
        { fields: [] },
        { targets: [`#${(yield* plan("x", "approved")).id}`] },
      ]) {
        const bad = yield* Effect.flip(run("ready", args));
        assert.strictEqual("code" in bad ? bad.code : bad._tag, "validation");
      }
    }));
});
