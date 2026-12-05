import { assert, describe } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { SqlClient } from "effect/sql/SqlClient";
import {
  ProjectActivity,
  projectActivity,
  search,
  searchLimit,
  SearchResponse,
  thingDetail,
  Thing,
  ThingList,
  thingList,
} from "../src/dashboard/index.ts";
import {
  expectedFrontier,
  expectedProjectCounts,
  expectedReasons,
  readListedFrontier,
  seedFrontierFixture,
} from "../src/testing.ts";
import { contentDigest } from "../src/contentDigest.ts";
import {
  approvedPlan,
  author,
  close,
  create,
  createClosed,
  importedIds,
  parent,
  plan,
  run,
  show,
  stamp,
  summarize,
  T0,
  task,
  test,
  tick,
  type Json,
} from "./helpers.ts";

describe("thingList", () => {
  test("lists every live thing as a row: no body, properties or goal text", () =>
    Effect.gen(function* () {
      const work = yield* approvedPlan("work", {
        body: "the plan body",
        properties: { source: "a property" },
      });
      yield* tick;
      const first = yield* task("first", work.id);
      yield* tick;
      const second = yield* task("second", work.id, { tags: ["ui"], subtype: "spike" });
      yield* run("link", { source: second.id, target: first.id, type: "blocks" });
      yield* run("link", { source: first.id, target: second.id, type: "relates_to" });
      const finished = yield* plan("finished", "approved");
      const done = yield* task("done", finished.id);
      yield* close(done.id);
      yield* stamp(finished.id, "achieved");
      const unmet = yield* plan("unmet", "approved", "unmet");
      const note = yield* create("inbox note", { body: "a note body" });
      const gone = yield* create("deleted");
      yield* run("delete", { id: gone.id });
      const held = (yield* run("claim", { ids: [second.id] })).items[0] as Json;
      yield* summarize(work.id);
      yield* summarize(done.id);
      yield* run("add_comment", { id: first.id, body: "a comment" });

      const list = yield* thingList;
      const encoded = (yield* Schema.encodeEffect(ThingList)(list)) as Json;
      const rows = encoded.things as ReadonlyArray<Json>;
      const byId = new Map(rows.map((row) => [row.id, row]));
      // Every live thing, oldest first; a deleted one isn't listed.
      assert.deepStrictEqual(
        rows.map((row) => row.id),
        [work.id, first.id, second.id, finished.id, done.id, unmet.id, note.id],
      );
      const text = JSON.stringify(encoded);
      for (const key of ['"body"', '"properties"', '"outcome"', '"verification"', '"comments"']) {
        assert.notInclude(text, key);
      }
      // Frontier, reasons, claim and parents are show's.
      for (const row of rows) {
        const shown = yield* show(row.id, [
          "frontier",
          "frontier_reasons",
          "claim",
          "parent_ids",
          "updated_at",
          "updated_by",
          "stale",
        ]);
        assert.strictEqual(row.frontier, shown.frontier);
        assert.deepStrictEqual(row.frontier_reasons, shown.frontier_reasons);
        assert.deepStrictEqual(row.claim, shown.claim);
        assert.deepStrictEqual(row.parent_ids, shown.parent_ids);
        assert.strictEqual(row.updated_at, shown.updated_at);
        assert.deepStrictEqual(row.updated_by, shown.updated_by);
        assert.strictEqual(row.stale, shown.stale);
      }
      assert.deepStrictEqual(byId.get(second.id)!.claim, {
        claimed_by: author.actor,
        claimed_at: held.claimed_at,
        expires_at: held.expires_at,
      });
      assert.deepStrictEqual(byId.get(second.id)!, {
        id: second.id,
        title: "second",
        type: "task",
        status: "open",
        subtype: "spike",
        tags: ["ui"],
        frontier: "ready",
        claim: byId.get(second.id)!.claim,
        parent_ids: [work.id],
        updated_at: byId.get(second.id)!.updated_at,
        updated_by: author.actor,
        edges: { outgoing: { blocks: [first.id] }, incoming: { relates_to: [first.id] } },
      });
      assert.deepStrictEqual(byId.get(first.id)!.edges, {
        outgoing: { relates_to: [second.id] },
        incoming: { blocks: [second.id] },
      });
      assert.deepStrictEqual(byId.get(first.id)!.frontier_reasons, [
        { type: "open_blocker", thing_id: second.id },
      ]);
      // Goals are counted by state; an unmet check is counted beside its state.
      assert.deepStrictEqual(byId.get(work.id)!.goals, {
        declared: 0,
        approved: 1,
        achieved: 0,
        unmet: 0,
      });
      assert.deepStrictEqual(byId.get(finished.id)!.goals, {
        declared: 0,
        approved: 0,
        achieved: 1,
        unmet: 0,
      });
      assert.strictEqual(byId.get(finished.id)!.frontier, "reviewable");
      assert.deepStrictEqual(byId.get(unmet.id)!.goals, {
        declared: 0,
        approved: 1,
        achieved: 0,
        unmet: 1,
      });
      assert.notProperty(byId.get(note.id)!, "goals");
      // A summary is sent for open things only.
      assert.strictEqual(byId.get(work.id)!.summary, `summary of #${work.id}`);
      assert.notProperty(byId.get(done.id)!, "summary");
      assert.strictEqual(byId.get(done.id)!.frontier, "done");
      assert.notProperty(byId.get(note.id)!, "summary");
    }));

  test("reads the frontier fixture's every frontier and reason as the views derive them", () =>
    Effect.gen(function* () {
      const ids = yield* seedFrontierFixture;
      const { frontier, reasons } = yield* readListedFrontier(ids);
      // The fixture's deleted thing isn't listed.
      assert.deepStrictEqual(frontier, expectedFrontier);
      assert.deepStrictEqual(reasons, expectedReasons);
    }));
});

describe("projectActivity", () => {
  test("counts what needs a person, the claimed, the ready and the inbox", () =>
    Effect.gen(function* () {
      const empty = yield* projectActivity;
      assert.deepStrictEqual(empty, {
        counts: { needs_you: 0, reviewable: 0, claimed: 0, ready: 0, inbox: 0 },
      });
      yield* seedFrontierFixture;
      const seeded = (yield* Schema.encodeEffect(ProjectActivity)(yield* projectActivity)) as Json;
      assert.deepStrictEqual(seeded.counts, expectedProjectCounts);
      assert.strictEqual(seeded.updated_at, new Date(1_790_000_000_000).toISOString());
      assert.isDefined(seeded.focus);
    }));

  test("a claimed thing counts as claimed, not ready, updates activity time and surfaces in active_claims until the claim expires", () =>
    Effect.gen(function* () {
      const work = yield* approvedPlan("work");
      const step = yield* task("step", work.id);
      yield* task("other", work.id);
      yield* create("loose note");
      const under = yield* create("note under work");
      yield* parent(under.id, work.id);
      const done = yield* createClosed("done note");
      assert.strictEqual(done.status, "done");
      assert.deepStrictEqual((yield* projectActivity).counts, {
        needs_you: 0,
        reviewable: 0,
        claimed: 0,
        ready: 2,
        inbox: 1,
      });
      yield* TestClock.adjust("5 minutes");
      yield* run("claim", { ids: [step.id] });
      const live = yield* projectActivity;
      assert.deepStrictEqual(live.counts, {
        needs_you: 0,
        reviewable: 0,
        claimed: 1,
        ready: 1,
        inbox: 1,
      });
      assert.strictEqual(live.updated_at, new Date(T0 + 5 * 60_000).toISOString());
      assert.strictEqual(live.active_claims?.length, 1);
      assert.strictEqual(live.active_claims?.[0]?.id, step.id);
      assert.strictEqual(live.active_claims?.[0]?.parent_id, work.id);
      assert.strictEqual(live.focus?.id, work.id);
      assert.strictEqual(live.focus?.live, true);
      assert.strictEqual(live.focus?.done, 0);
      assert.strictEqual(live.focus?.total, 2);
      yield* TestClock.adjust("31 minutes");
      const expired = yield* projectActivity;
      assert.deepStrictEqual(expired.counts, {
        needs_you: 0,
        reviewable: 0,
        claimed: 0,
        ready: 2,
        inbox: 1,
      });
      assert.isUndefined(expired.active_claims);
      assert.strictEqual(expired.focus?.live, false);
      assert.strictEqual(expired.updated_at, new Date(T0).toISOString());
    }));

  test("focus.live reflects only the chosen plan subtree, and multi-parent claims match thingList parent order", () =>
    Effect.gen(function* () {
      const older = yield* approvedPlan("older plan");
      yield* tick;
      const newer = yield* approvedPlan("newer plan");
      const step = yield* task("shared step", newer.id);
      // Link to older plan second: attachParents orders by parent created_at, so older comes first.
      yield* parent(step.id, older.id);
      const loose = yield* create("claimed note");
      yield* run("claim", { ids: [loose.id] });
      const withLooseClaim = yield* projectActivity;
      // Claim is on an unrelated note, so the focus plan is not marked live.
      assert.strictEqual(withLooseClaim.counts.claimed, 1);
      assert.strictEqual(withLooseClaim.focus?.live, false);
      // Claiming the multi-parent task matches thingList's first parent (older plan).
      yield* run("claim", { ids: [step.id] });
      const { things } = yield* thingList;
      const listedStep = things.find((thing) => thing.id === step.id);
      const withTaskClaim = yield* projectActivity;
      const claimPreview = withTaskClaim.active_claims?.find((claim) => claim.id === step.id);
      assert.strictEqual(claimPreview?.parent_id, listedStep?.parent_ids?.[0]);
      assert.strictEqual(claimPreview?.parent_id, older.id);
      assert.strictEqual(withTaskClaim.focus?.live, true);
    }));
});

describe("thingDetail", () => {
  test("resolves an id or an imported id, and adds comments, ancestor_ids and the ancestors", () =>
    Effect.gen(function* () {
      const plan = yield* approvedPlan("plan", { body: "the plan body" });
      const one = yield* task("one", plan.id);
      const two = yield* task("two", plan.id);
      yield* run("add_comment", { id: one.id, body: "a comment" });
      yield* run("add_comment", { id: plan.id, body: "a plan comment" });
      yield* importedIds(["pj3633mwv8gj2kq1", one.id]);

      const byAlias = yield* thingDetail("pj3633mwv8gj2kq1");
      assert.strictEqual(byAlias.id, one.id);
      assert.strictEqual((yield* thingDetail("PJ3633MW")).id, one.id);
      const detail = (yield* Schema.encodeEffect(Thing)(
        yield* thingDetail(String(one.id)),
      )) as Json;
      assert.deepStrictEqual(
        detail.comments.map((c: Json) => c.body),
        ["a comment"],
      );
      assert.deepStrictEqual(detail.parent_ids, [plan.id]);
      assert.deepStrictEqual(detail.ancestor_ids, [plan.id]);
      // The ancestors show returns beside its items, here on the thing.
      const shown = yield* run("show", { ids: [one.id] });
      assert.deepStrictEqual(detail.ancestors, shown.ancestors);
      assert.deepStrictEqual(detail.ancestors[0], {
        id: plan.id,
        title: "plan",
        type: "plan",
        status: "open",
        summary: null,
        children: [
          { id: one.id, title: "one", status: "open" },
          { id: two.id, title: "two", status: "open" },
        ],
      });
      // Ancestors carry their current summaries, as show sends them, and the
      // thing carries its own while current, else null.
      assert.isNull(detail.summary);
      yield* summarize(plan.id);
      yield* summarize(one.id);
      const current = (yield* Schema.encodeEffect(Thing)(
        yield* thingDetail(String(one.id)),
      )) as Json;
      assert.strictEqual(current.summary, `summary of #${one.id}`);
      yield* run("update", { id: one.id, body: "a later body" });
      const summarized = (yield* Schema.encodeEffect(Thing)(
        yield* thingDetail(String(one.id)),
      )) as Json;
      assert.deepStrictEqual(
        summarized.ancestors,
        (yield* run("show", { ids: [one.id] })).ancestors,
      );
      assert.strictEqual(summarized.ancestors[0].summary, `summary of #${plan.id}`);
      assert.isNull(summarized.summary);
      const missing = yield* Effect.flip(thingDetail("999"));
      assert.strictEqual(missing.code, "not_found");
    }));

  test("carries a live claim's holder, start and expiry, as the list does", () =>
    Effect.gen(function* () {
      const plan = yield* approvedPlan("plan");
      const step = yield* task("step", plan.id);
      const held = (yield* run("claim", { ids: [step.id] })).items[0] as Json;

      const detail = (yield* Schema.encodeEffect(Thing)(
        yield* thingDetail(String(step.id)),
      )) as Json;
      assert.strictEqual(detail.claimed, true);
      assert.deepStrictEqual(detail.claim, {
        claimed_by: author.actor,
        claimed_at: held.claimed_at,
        expires_at: held.expires_at,
      });
      const listed = (yield* Schema.encodeEffect(ThingList)(yield* thingList)) as Json;
      const row = (id: number) => listed.things.find((thing: Json) => thing.id === id);
      assert.deepStrictEqual(row(step.id).claim, detail.claim);
      // The plan holds no claim of its own.
      assert.notProperty(row(plan.id), "claim");
    }));
});

describe("imported data", () => {
  // Imported goals can have empty text, and status comments can name statuses
  // outside the current set. Reads preserve both.
  const insertImportedGoal = (thing: number, id: number, outcome: string, verification: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const digest = yield* contentDigest(outcome, verification);
      yield* sql`
        INSERT INTO goals (thing_id, id, outcome, verification, position, content_digest, created_at, updated_at)
        VALUES (${thing}, ${id}, ${outcome}, ${verification}, ${id}, ${digest}, ${T0}, ${T0})
      `;
    });

  test("a goal with an empty outcome or verification reads and encodes with the empty fields", () =>
    Effect.gen(function* () {
      const plan = yield* create("imported plan", { type: "plan" });
      yield* insertImportedGoal(plan.id, 1, "shipped", "");
      yield* insertImportedGoal(plan.id, 2, "", "");

      const expected = [
        { outcome: "shipped", verification: "" },
        { outcome: "", verification: "" },
      ];
      const pick = (goals: ReadonlyArray<Json>) =>
        goals.map((g) => ({ outcome: g.outcome, verification: g.verification }));

      const detail = (yield* Schema.encodeEffect(Thing)(
        yield* thingDetail(String(plan.id)),
      )) as Json;
      assert.deepStrictEqual(pick(detail.goals), expected);
      const found = yield* search("imported");
      const encoded = (yield* Schema.encodeEffect(SearchResponse)(found)) as Json;
      assert.deepStrictEqual(pick(encoded.items[0].goals), expected);
      // show preserves empty goal text too.
      assert.deepStrictEqual(pick((yield* show(plan.id, ["goals"])).goals), expected);
    }));

  test("a status comment naming a retired status encodes", () =>
    Effect.gen(function* () {
      const note = yield* create("imported note");
      const sql = yield* SqlClient;
      yield* sql`
        INSERT INTO comments (thing_id, body, from_status, to_status, created_at, updated_at)
        VALUES (${note.id}, 'moved on', 'active', 'planned', ${T0}, ${T0})
      `;
      const detail = (yield* Schema.encodeEffect(Thing)(
        yield* thingDetail(String(note.id)),
      )) as Json;
      assert.deepStrictEqual(
        detail.comments.map((c: Json) => [c.from_status, c.to_status]),
        [["active", "planned"]],
      );
    }));
});

describe("search", () => {
  test("ranks the named thing, then exact title, phrase, and every word; live before closed", () =>
    Effect.gen(function* () {
      const exact = yield* create("dashboard api");
      yield* tick;
      const phrase = yield* create("the dashboard api routes");
      yield* tick;
      const words = yield* create("api for the dashboard");
      yield* tick;
      const closed = yield* createClosed("dashboard api later");
      yield* tick;
      yield* create("dashboard only");
      const result = yield* search("  Dashboard API ");
      assert.deepStrictEqual(
        result.items.map((t) => t.id),
        [exact.id, phrase.id, closed.id, words.id],
      );
      assert.isFalse(result.has_more);

      const named = yield* search(`#${words.id}`);
      assert.deepStrictEqual(
        named.items.map((t) => t.id),
        [words.id],
      );

      // An imported id, or a unique prefix of one, names its thing; a prefix
      // two share names nothing.
      yield* importedIds(["pj3633mwv8gj2kq1", words.id], ["pj36zzzzzzzzzzzz", exact.id]);
      for (const query of ["pj3633mwv8gj2kq1", "PJ3633"]) {
        const byPrefix = yield* search(query);
        assert.deepStrictEqual(
          byPrefix.items.map((t) => t.id),
          [words.id],
          query,
        );
      }
      assert.deepStrictEqual((yield* search("pj36")).items, []);
    }));

  test("a blank query returns the most recently updated things, capped", () =>
    Effect.gen(function* () {
      for (let i = 0; i <= searchLimit; i++) {
        yield* create(`thing ${i}`);
        yield* tick;
      }
      const result = yield* search("");
      assert.strictEqual(result.items.length, searchLimit);
      assert.strictEqual(result.items[0]!.title, `thing ${searchLimit}`);
      assert.isTrue(result.has_more);
    }));
});
