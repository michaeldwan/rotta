import { assert, describe } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  Forest,
  forest,
  search,
  searchLimit,
  SearchResponse,
  StatusWriteResponse,
  thingDetail,
  Thing,
  writeStatus,
  type TreeNode,
} from "../src/dashboard/index.ts";
import { contentDigest } from "../src/contentDigest.ts";
import {
  approvedPlan,
  author,
  create,
  createClosed,
  importedIds,
  parent,
  run,
  show,
  summarize,
  T0,
  task,
  test,
  tick,
  type Json,
} from "./helpers.ts";

const outline = (nodes: ReadonlyArray<TreeNode>): Array<unknown> =>
  nodes.map((node) =>
    node.children === undefined ? node.thing.title : [node.thing.title, outline(node.children)],
  );

describe("forest", () => {
  test("nests every root's child_of subtree, in tree's sibling order, and encodes as Forest", () =>
    Effect.gen(function* () {
      const plan = yield* approvedPlan("plan");
      yield* tick;
      const older = yield* task("older task", plan.id);
      yield* tick;
      const newer = yield* task("newer task", plan.id);
      yield* tick;
      const note = yield* create("note under older");
      yield* parent(note.id, older.id);
      yield* tick;
      yield* create("loose note");
      yield* tick;
      const done = yield* createClosed("done note");
      yield* run("link", { source: newer.id, target: older.id, type: "blocks" });

      const roots = yield* forest;
      // Live before closed, plans before notes; under the plan, the open blocker
      // (newer) moves ahead of the task it blocks.
      assert.deepStrictEqual(outline(roots), [
        ["plan", ["newer task", ["older task", ["note under older"]]]],
        "loose note",
        "done note",
      ]);
      const encoded = (yield* Schema.encodeEffect(Forest)(roots)) as ReadonlyArray<Json>;
      assert.strictEqual(encoded[0]!.thing.frontier, "blocked");
      assert.deepStrictEqual(
        encoded[0]!.children[0].thing.edges.outgoing.blocks.map((e: Json) => e.id),
        [older.id],
      );
      assert.strictEqual(encoded[2]!.thing.id, done.id);
      assert.notProperty(encoded[2]!, "children");
    }));

  test("shows a thing under each of its parents", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      const shared = yield* create("shared");
      yield* parent(shared.id, a.id);
      yield* parent(shared.id, b.id);
      const roots = yield* forest;
      assert.deepStrictEqual(outline(roots).toSorted(), [
        ["a", ["shared"]],
        ["b", ["shared"]],
      ]);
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

  test("carries a live claim's holder, start and expiry, as the forest does", () =>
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
      const roots = (yield* Schema.encodeEffect(Forest)(yield* forest)) as ReadonlyArray<Json>;
      assert.deepStrictEqual(roots[0]!.children[0].thing.claim, detail.claim);
      // The plan holds no claim of its own.
      assert.notProperty(roots[0]!.thing, "claim");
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

      const roots = (yield* Schema.encodeEffect(Forest)(yield* forest)) as ReadonlyArray<Json>;
      assert.deepStrictEqual(pick(roots[0]!.thing.goals), expected);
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

describe("writeStatus", () => {
  test("changes the status while the thing still has the one the client saw", () =>
    Effect.gen(function* () {
      const note = yield* create("note");
      const result = yield* writeStatus(String(note.id), {
        from: "open",
        status: "done",
        message: "shipped",
      });
      const encoded = (yield* Schema.encodeEffect(StatusWriteResponse)(result)) as Json;
      assert.strictEqual(encoded.status, "done");
      assert.strictEqual(encoded.title, "note");

      const stale = yield* Effect.flip(
        writeStatus(String(note.id), { from: "open", status: "canceled", message: "no" }),
      );
      assert.strictEqual(stale.code, "conflict");
      assert.deepStrictEqual(stale.detail, { expected: "open", current: "done" });
    }));

  test("refuses what update refuses, and writes nothing", () =>
    Effect.gen(function* () {
      const note = yield* create("note");
      const refused = yield* Effect.flip(
        writeStatus(String(note.id), { from: "open", status: "done" }),
      );
      assert.strictEqual(refused.code, "validation");
      assert.strictEqual((yield* thingDetail(String(note.id))).status, "open");
      const missing = yield* Effect.flip(
        writeStatus("999", { from: "open", status: "canceled", message: "no" }),
      );
      assert.strictEqual(missing.code, "not_found");
    }));
});
