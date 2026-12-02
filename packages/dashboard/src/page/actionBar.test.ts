import { assert, describe, it } from "@effect/vitest";
import { indexThings } from "#domain/Thing";
import type { Goal } from "@things/core/dashboard/schema";
import { actionBarFor, confirmText, reviewText } from "./actionBar.ts";
import { at, row } from "./fixtures.ts";

const goal = (id: number, state: Goal["state"]): Goal => ({
  id,
  thing_id: 1,
  outcome: "It works",
  verification: "Try it",
  position: id,
  created_at: at,
  state,
});

const plan = (fields: Parameters<typeof row>[1]) => row(1, { type: "plan", ...fields });

describe("action bar", () => {
  it("offers Reopen on a closed thing", () => {
    const bar = actionBarFor(
      row(1, { status: "canceled", frontier: "canceled" }),
      [],
      undefined,
      false,
    );
    assert.strictEqual(bar._tag, "Closed");
  });

  it("counts a reviewable plan's goals, work and open notes, and asks before closing", () => {
    const thing = plan({ frontier: "reviewable" });
    const index = indexThings([
      thing,
      row(2, { parent_ids: [1], status: "done", frontier: "done" }),
      row(3, { parent_ids: [1], status: "canceled", frontier: "canceled" }),
      row(4, { parent_ids: [1], type: "note", frontier: "open" }),
    ]);
    const bar = actionBarFor(thing, [goal(1, "achieved"), goal(2, "achieved")], index, false);
    assert.deepStrictEqual(bar, {
      _tag: "Review",
      goalsAchieved: 2,
      goals: 2,
      done: 1,
      work: 1,
      openNotes: 1,
    });
    if (bar._tag === "Review")
      assert.strictEqual(
        reviewText(bar),
        "2 of 2 goals achieved, 1 of 1 tasks done. Read each result below, then close the plan. 1 note filed during the work is still open.",
      );
    assert.deepStrictEqual(actionBarFor(thing, [], index, true), {
      _tag: "ConfirmClose",
      openNotes: 1,
    });
    assert.strictEqual(confirmText(1), "Its 1 open note moves to the inbox.");
  });

  it("shows who holds a claim before anything else an open thing has", () => {
    const claim = { claimed_at: at, expires_at: at, claimed_by: { agent: "pi" } };
    const bar = actionBarFor(plan({ frontier: "reviewable", claim }), [], undefined, false);
    assert.deepStrictEqual(bar, { _tag: "Claimed", claim });
  });

  it("asks to approve a plan's goals, keeping its other reasons", () => {
    const thing = plan({
      frontier: "blocked",
      frontier_reasons: [
        { type: "open_child", thing_id: 2 },
        { type: "goal_unapproved", thing_id: 1 },
        { type: "goal_unapproved", thing_id: 2 },
      ],
    });
    const bar = actionBarFor(thing, [goal(1, "declared"), goal(2, "declared")], undefined, false);
    assert.strictEqual(bar._tag, "Approve");
    if (bar._tag === "Approve") {
      assert.strictEqual(bar.count, 2);
      assert.deepStrictEqual(
        bar.reasons.map((r) => r.type),
        ["goal_unapproved", "open_child"],
      );
    }
  });

  it("gives a plan with no goals the plan command", () => {
    const thing = plan({
      frontier: "blocked",
      frontier_reasons: [{ type: "no_goals", thing_id: 1 }],
    });
    assert.strictEqual(actionBarFor(thing, [], undefined, false)._tag, "NoGoals");
  });

  it("tells a ready plan whose work is all closed from one with work left", () => {
    const thing = plan({ frontier: "ready" });
    const built = indexThings([
      thing,
      row(2, { parent_ids: [1], status: "done", frontier: "done" }),
    ]);
    const unbuilt = indexThings([thing, row(2, { parent_ids: [1] })]);
    assert.deepStrictEqual(actionBarFor(thing, [goal(1, "approved")], built, false), {
      _tag: "Ready",
      built: true,
      goals: 1,
    });
    assert.deepStrictEqual(actionBarFor(thing, [], unbuilt, false), {
      _tag: "Ready",
      built: false,
      goals: 0,
    });
  });

  it("offers a note its triage actions", () => {
    const bar = actionBarFor(
      row(5, { type: "note", frontier: "open", parent_ids: [1] }),
      [],
      undefined,
      false,
    );
    assert.deepStrictEqual(bar, { _tag: "Note", parent: 1, changedAt: at, stale: false });
  });

  it("says why a task is blocked", () => {
    const thing = row(2, {
      frontier: "blocked",
      frontier_reasons: [{ type: "open_blocker", thing_id: 3 }],
    });
    const bar = actionBarFor(thing, [], undefined, false);
    assert.strictEqual(bar._tag, "Blocked");
    if (bar._tag === "Blocked")
      assert.deepStrictEqual(bar.reasons[0]!.parts, [{ ref: 3 }, " must finish first"]);
  });
});
