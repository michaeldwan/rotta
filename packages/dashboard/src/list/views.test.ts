import { assert, describe, it } from "@effect/vitest";
import type { ListThing } from "#domain/Api";
import { matchProjects, type ProjectEntry } from "#domain/Project";
import { indexThings } from "#domain/Thing";
import { recentVerb } from "./rows.ts";
import {
  dependencyOrder,
  expandable,
  inboxSubtypes,
  nextAfter,
  planRoots,
  recentLimit,
  treeRows,
  viewCount,
  viewGroups,
  viewThings,
} from "./views.ts";

const now = Date.parse("2026-12-02T12:00:00Z");
const day = (n: number) => new Date(now - n * 86_400_000).toISOString();

const thing = (id: number, fields: Partial<ListThing> = {}): ListThing => ({
  id,
  title: `Thing ${id}`,
  type: "task",
  status: "open",
  frontier: "blocked",
  updated_at: day(id / 100),
  ...fields,
});

const claim = { claimed_at: day(0), expires_at: day(-1), claimed_by: { agent: "pi" } };

const ids = (things: ReadonlyArray<ListThing>) => things.map((t) => t.id);

describe("views", () => {
  it("Needs you: open plans to review, with unapproved goals or no goals, each once, counted by its rows", () => {
    const index = indexThings([
      thing(1, { type: "plan", frontier: "reviewable" }),
      thing(2, {
        type: "plan",
        frontier_reasons: [
          { type: "goal_unapproved", thing_id: 1 },
          { type: "open_child", thing_id: 9 },
        ],
      }),
      thing(3, { type: "plan", frontier_reasons: [{ type: "no_goals", thing_id: 3 }] }),
      thing(4, { type: "plan", frontier_reasons: [{ type: "open_child", thing_id: 9 }] }),
      // A task with a goal reason isn't a plan, and a closed plan is done.
      thing(5, { frontier_reasons: [{ type: "no_goals", thing_id: 5 }] }),
      thing(6, { type: "plan", status: "done", frontier: "done" }),
      // Claimed, it still waits on a person.
      thing(7, { type: "plan", frontier: "reviewable", claim }),
    ]);
    const groups = viewGroups("needs-you", index, now);
    assert.deepStrictEqual(
      groups.map((group) => [group.label, ids(group.things)]),
      [
        ["Review and close", [1, 7]],
        ["Approve goals", [2]],
        ["Give it goals", [3]],
      ],
    );
    assert.strictEqual(viewCount("needs-you", index), 4);
  });

  it("Claimed and Ready: a live claim moves a ready thing from Ready to Claimed", () => {
    const index = indexThings([
      thing(1, { frontier: "ready" }),
      thing(2, { frontier: "ready", claim }),
      thing(3, { type: "note", frontier: "open", claim }),
      thing(4, { status: "done", frontier: "done" }),
    ]);
    assert.deepStrictEqual(ids(viewThings("claimed", index)), [2, 3]);
    assert.deepStrictEqual(ids(viewThings("ready", index)), [1]);
    assert.strictEqual(viewCount("ready", index), 1);
  });

  it("Ready: a ready plan whose work is all closed is built, goals not checked", () => {
    const index = indexThings([
      thing(1, { type: "plan", frontier: "ready" }),
      thing(2, { status: "done", frontier: "done", parent_ids: [1] }),
      thing(3, { type: "note", frontier: "open", parent_ids: [1] }),
      // A ready plan with nothing under it hasn't been built.
      thing(4, { type: "plan", frontier: "ready" }),
      thing(5, { frontier: "ready" }),
    ]);
    assert.deepStrictEqual(
      viewGroups("ready", index, now).map((group) => [group.key, ids(group.things)]),
      [
        ["build", [4, 5]],
        ["check", [1]],
      ],
    );
    assert.strictEqual(viewCount("ready", index), 3);
  });

  it("Inbox: open notes with no parent by month of last change, filtered by subtype", () => {
    const index = indexThings([
      thing(1, {
        type: "note",
        frontier: "open",
        subtype: "idea",
        updated_at: "2026-11-20T10:00:00Z",
      }),
      thing(2, { type: "note", frontier: "open", updated_at: "2026-11-02T10:00:00Z" }),
      thing(3, {
        type: "note",
        frontier: "open",
        subtype: "idea",
        updated_at: "2026-10-15T10:00:00Z",
      }),
      thing(4, { type: "note", frontier: "open", parent_ids: [9] }),
      thing(5, { type: "note", status: "canceled", frontier: "canceled" }),
    ]);
    assert.deepStrictEqual(
      viewGroups("inbox", index, now).map((group) => [group.label, ids(group.things)]),
      [
        ["Last changed November 2026", [1, 2]],
        ["Last changed October 2026", [3]],
      ],
    );
    assert.deepStrictEqual(ids(viewThings("inbox", index, now, { subtype: "untyped" })), [2]);
    assert.deepStrictEqual(inboxSubtypes(index), [
      { subtype: "all", count: 3 },
      { subtype: "idea", count: 2 },
      { subtype: "untyped", count: 1 },
    ]);
    // The count is every note, whatever the filter.
    assert.strictEqual(viewCount("inbox", index), 3);
  });

  it("Recent: the newest changes first, by day, open and closed, uncounted", () => {
    const things = Array.from({ length: recentLimit + 5 }, (_, i) =>
      thing(i + 1, {
        status: i % 2 === 0 ? "done" : "open",
        updated_at: new Date(now - i * 3_600_000).toISOString(),
      }),
    );
    const groups = viewGroups("recent", indexThings(things), now);
    assert.deepStrictEqual(
      groups.map((group) => group.label),
      ["Today", "Yesterday", "Nov 30"],
    );
    assert.strictEqual(groups.flatMap((group) => group.things).length, recentLimit);
    assert.strictEqual(groups[0]!.things[0]!.id, 1);
    assert.strictEqual(viewCount("recent", indexThings(things)), undefined);
  });

  it("Activity: puts live claims in Running now first, then the rest by activity time without duplicates", () => {
    const olderClaimed = thing(10, {
      frontier: "ready",
      updated_at: day(5),
      claim: { claimed_at: day(0), expires_at: day(-1), claimed_by: { agent: "claude-code" } },
    });
    const recent = thing(11, { status: "done", frontier: "done", updated_at: day(0.05) });
    const index = indexThings([olderClaimed, recent]);
    const groups = viewGroups("activity", index, now);
    assert.deepStrictEqual(
      groups.map((group) => [group.key, ids(group.things)]),
      [
        ["running", [10]],
        ["Today", [11]],
      ],
    );
    assert.strictEqual(viewCount("activity", index), 1);
    assert.strictEqual(viewCount("activity", indexThings([recent])), undefined);
  });

  it("Plans: open plans with no open parent are roots, sorted by subtree liveness by default or by state", () => {
    const index = indexThings([
      thing(1, { type: "plan", updated_at: day(4) }),
      thing(2, { type: "plan", frontier: "reviewable", updated_at: day(2) }),
      // Under a closed plan, a plan is a root.
      thing(3, { status: "done", frontier: "done", type: "plan", updated_at: day(5) }),
      thing(4, { type: "plan", parent_ids: [3], updated_at: day(3) }),
      thing(10, {
        parent_ids: [1],
        edges: { incoming: { blocks: [11] } },
        updated_at: day(4),
      }),
      thing(11, {
        parent_ids: [1],
        frontier: "ready",
        updated_at: day(4),
        claim,
      }),
      thing(12, { type: "note", frontier: "open", parent_ids: [1], updated_at: day(4) }),
      thing(13, { type: "plan", parent_ids: [1], updated_at: day(4) }),
      thing(14, { status: "done", frontier: "done", parent_ids: [1], updated_at: day(4) }),
    ]);
    // Plan 1 is blocked on its own, but has a live claim inside (T11), so it leads in active sort.
    assert.deepStrictEqual(ids(planRoots(index)), [1, 2, 4]);
    // State sort puts reviewable first, then blocked by each plan's own updated_at (4 is newer than 1).
    assert.deepStrictEqual(ids(planRoots(index, "state")), [2, 4, 1]);
    assert.strictEqual(viewCount("plans", index), 4);
    assert.deepStrictEqual(
      treeRows(index, new Set()).map((row) => [row.thing.id, row.openChildren]),
      [
        [1, 4],
        [2, 0],
        [4, 0],
      ],
    );
    const open = treeRows(index, new Set([1]));
    assert.deepStrictEqual(
      open.map((row) => [row.thing.id, row.depth]),
      [
        [1, 0],
        [13, 1],
        [11, 1],
        [10, 1],
        [12, 1],
        [2, 0],
        [4, 0],
      ],
    );
    assert.strictEqual(open[0]!.closed, 1);
    assert.deepStrictEqual(expandable(index), [1]);
  });

  it("orders siblings by what must finish first, then by id", () => {
    const a = thing(5, { edges: { incoming: { blocks: [7] } } });
    const b = thing(6);
    const c = thing(7, { edges: { incoming: { blocks: [8] } } });
    const d = thing(8);
    assert.deepStrictEqual(ids(dependencyOrder([a, b, c, d])), [6, 8, 7, 5]);
  });

  it("lands on the next row that stays, else the one before", () => {
    assert.strictEqual(nextAfter([1, 2, 3, 4], 2, [2, 3]), 4);
    assert.strictEqual(nextAfter([1, 2, 3, 4], 4, [4]), 3);
    assert.strictEqual(nextAfter([1], 1, [1]), null);
  });

  it("recentVerb only says claimed when the claim is at least as recent as the last edit", () => {
    const claimedLatest = thing(1, {
      updated_at: day(2),
      claim: { claimed_at: day(1), expires_at: day(-1) },
    });
    const editedAfterClaim = thing(2, {
      updated_at: day(0),
      claim: { claimed_at: day(1), expires_at: day(-1) },
    });
    assert.strictEqual(recentVerb(claimedLatest), "claimed");
    assert.strictEqual(recentVerb(editedAfterClaim), "updated");
  });

  it("matchProjects honors A–Z sort even when filtering", () => {
    const entries: ReadonlyArray<ProjectEntry> = [
      {
        project: "app-z",
        aliases: [],
        counts: { needs_you: 0, reviewable: 0, claimed: 1, ready: 0, inbox: 0 },
        updated_at: day(0),
      },
      {
        project: "app-a",
        aliases: [],
        counts: { needs_you: 0, reviewable: 0, claimed: 0, ready: 0, inbox: 0 },
        updated_at: day(30),
      },
    ];
    assert.deepStrictEqual(
      matchProjects(entries, "app", "active").map((e) => e.project),
      ["app-z", "app-a"],
    );
    assert.deepStrictEqual(
      matchProjects(entries, "app", "name").map((e) => e.project),
      ["app-a", "app-z"],
    );
  });
});
