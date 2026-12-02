import { assert, describe, it } from "@effect/vitest";
import type { ListThing } from "./Api.ts";
import {
  goalsText,
  indexThings,
  insideCue,
  progressOf,
  progressText,
  reasonSentence,
  reasonsOf,
  reasonText,
  stateTone,
  thingState,
  untouched,
} from "./Thing.ts";

const at = "2026-12-01T12:00:00Z";

const thing = (id: number, fields: Partial<ListThing> = {}): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "task",
  status: "open",
  frontier: "blocked",
  updated_at: at,
  ...fields,
});

const claim = {
  claimed_at: at,
  expires_at: "2026-12-01T12:30:00Z",
  claimed_by: { agent: "claude-code" },
};

describe("thingState", () => {
  it("reads closed things by status, then a note, then a claim, then the frontier", () => {
    assert.strictEqual(thingState(thing(1, { status: "done", claim })), "done");
    assert.strictEqual(thingState(thing(1, { status: "canceled" })), "canceled");
    assert.strictEqual(thingState(thing(1, { type: "note", frontier: "open" })), "note");
    assert.strictEqual(thingState(thing(1, { frontier: "ready", claim })), "claimed");
    assert.strictEqual(
      thingState(thing(1, { type: "plan", frontier: "reviewable" })),
      "reviewable",
    );
    assert.strictEqual(thingState(thing(1, { frontier: "ready" })), "ready");
    assert.strictEqual(thingState(thing(1)), "blocked");
  });

  it("gives a colour only to the three states that have one", () => {
    assert.deepStrictEqual(stateTone, { reviewable: "you", claimed: "agent", ready: "ready" });
  });
});

describe("insideCue", () => {
  // 1 plan > 2 plan (reviewable) > 3 task (ready), 4 task (claimed), 5 note, 6 task (done, ready frontier)
  const things = [
    thing(1, { type: "plan" }),
    thing(2, { type: "plan", frontier: "reviewable", parent_ids: [1] }),
    thing(3, { frontier: "ready", parent_ids: [2] }),
    thing(4, { frontier: "ready", claim, parent_ids: [2] }),
    thing(5, { type: "note", frontier: "open", parent_ids: [1] }),
    thing(6, { status: "done", frontier: "done", parent_ids: [1] }),
  ];
  const index = indexThings(things);

  it("counts open tasks and plans at any depth, a claim before its frontier", () => {
    assert.deepStrictEqual(insideCue(index, things[0]!), [
      { tone: "you", text: "1 inside needs review" },
      { tone: "agent", text: "1 inside claimed" },
      { tone: "ready", text: "1 inside ready" },
    ]);
  });

  it("is empty for a closed thing and a note", () => {
    assert.deepStrictEqual(insideCue(index, things[5]!), []);
    assert.deepStrictEqual(insideCue(index, things[4]!), []);
  });

  it("caches one index per list", () => {
    assert.strictEqual(indexThings(things), index);
  });
});

describe("reasonsOf", () => {
  const index = indexThings([
    thing(10, { type: "plan", goals: { declared: 1, approved: 0, achieved: 0, unmet: 0 } }),
    thing(11, { type: "plan" }),
  ]);

  it("tells each type once, in the order people act on them, with references", () => {
    const reasons = reasonsOf(
      thing(1, {
        frontier_reasons: [
          { type: "open_blocker", thing_id: 7 },
          { type: "ancestor_unapproved", thing_id: 10 },
          { type: "ancestor_unapproved", thing_id: 11 },
          { type: "goal_unapproved", thing_id: 1 },
          { type: "goal_unapproved", thing_id: 2 },
          { type: "open_child", thing_id: 3 },
          { type: "open_child", thing_id: 4 },
        ],
      }),
      index,
    );
    assert.deepStrictEqual(reasons.map(reasonText), [
      "2 goals are not approved",
      "T10 above it has unapproved goals",
      "T11 above it has no goals",
      "T3 and T4 under it are open",
      "T7 must finish first",
    ]);
    assert.deepStrictEqual(reasons[1]!.parts[0], { ref: 10 });
  });

  it("names three references, then counts the rest", () => {
    const reasons = reasonsOf(
      thing(1, {
        frontier_reasons: [1, 2, 3, 4, 5].map((id) => ({
          type: "open_blocker" as const,
          thing_id: id,
        })),
      }),
    );
    assert.deepStrictEqual(reasons.map(reasonText), ["T1, T2, T3 and 2 more must finish first"]);
  });

  it("joins reasons into a sentence", () => {
    const sentence = reasonSentence(
      reasonsOf(
        thing(1, {
          frontier_reasons: [
            { type: "no_goals", thing_id: 1 },
            { type: "open_blocker", thing_id: 9 },
          ],
        }),
      ),
    );
    assert.strictEqual(sentence, "It has no goals; T9 must finish first.");
  });

  it("has none for a closed thing or a note", () => {
    const reasons = [{ type: "open_blocker" as const, thing_id: 2 }];
    assert.deepStrictEqual(reasonsOf(thing(1, { status: "done", frontier_reasons: reasons })), []);
    assert.deepStrictEqual(reasonsOf(thing(1, { type: "note", frontier_reasons: reasons })), []);
  });
});

describe("progress", () => {
  it("counts done of the non-canceled work at any depth, and open notes apart", () => {
    const index = indexThings([
      thing(1, { type: "plan" }),
      thing(2, { status: "done", parent_ids: [1] }),
      thing(3, { parent_ids: [1] }),
      thing(4, { status: "canceled", parent_ids: [1] }),
      thing(5, { status: "done", parent_ids: [3] }),
      thing(6, { type: "note", frontier: "open", parent_ids: [3] }),
    ]);
    const progress = progressOf(index, 1);
    assert.deepStrictEqual(progress, { done: 2, total: 3, openNotes: 1 });
    assert.strictEqual(progressText(progress), "2/3 done");
    assert.strictEqual(progressText(progressOf(index, 5)), "");
  });

  it("counts goals achieved of all, by state", () => {
    assert.strictEqual(
      goalsText(thing(1, { goals: { declared: 1, approved: 1, achieved: 1, unmet: 1 } })),
      "1/3 goals",
    );
    assert.strictEqual(goalsText(thing(1)), "");
  });

  it("calls a thing untouched after two weeks", () => {
    const now = Date.parse(at);
    assert.isFalse(untouched(thing(1), now + 13 * 86_400_000));
    assert.isTrue(untouched(thing(1), now + 15 * 86_400_000));
  });
});
