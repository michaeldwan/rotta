import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { digestFields } from "../src/contentDigest.ts";
import { saveSummary, summarySource } from "../src/model/summaries.ts";
import { makeMigrate, migrate } from "../src/schema/migrate.ts";
import type { ThingId } from "../src/ThingId.ts";
import { migrations } from "../src/schema/migrations/index.ts";
import {
  approvedPlan,
  create,
  goal,
  run,
  summarize,
  T0,
  task,
  test,
  type Json,
} from "./helpers.ts";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/** A thing's stored content digest, as hex. */
const digest = (id: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ readonly content_digest: Uint8Array }>`
      SELECT content_digest FROM things WHERE id = ${id}
    `;
    return hex(row!.content_digest);
  });

/** Runs a write and reports whether it changed the thing's content digest. */
const changes = (id: number, write: Effect.Effect<unknown, unknown, any>) =>
  Effect.gen(function* () {
    const before = yield* digest(id);
    yield* write;
    return before !== (yield* digest(id));
  });

/** The ids of the things in the summary queue, sorted. */
const queue = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const rows = yield* sql<{ readonly thing_id: number }>`SELECT thing_id FROM summary_queue`;
  return rows.map((row) => row.thing_id).toSorted((a, b) => a - b);
});

const state = (id: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ readonly text: string; readonly current: number }>`
      SELECT text, current FROM summary_state WHERE thing_id = ${id}
    `;
    return row === undefined ? undefined : { text: row.text, current: row.current === 1 };
  });

describe("content digests", () => {
  test("are digestFields over the title, body and live goal outcomes", () =>
    Effect.gen(function* () {
      const thing = yield* create("shape", {
        type: "plan",
        body: "the body",
        goals: [goal("one"), goal("two")],
      });
      assert.strictEqual(
        yield* digest(thing.id),
        hex(yield* digestFields(["shape", "the body", "one shipped", "two shipped"])),
      );
    }));

  test("change with the title, body and goal outcomes, and with nothing else", () =>
    Effect.gen(function* () {
      const thing = yield* create("shape", { type: "plan", goals: [goal("one"), goal("two")] });
      const id = thing.id as number;
      const update = (args: Json) => run("update", { id, ...args });

      assert.isTrue(yield* changes(id, update({ body: "new body" })));
      assert.isTrue(yield* changes(id, update({ title: "renamed" })));
      assert.isFalse(yield* changes(id, update({ body: "new body" })));
      assert.isFalse(yield* changes(id, update({ tags: ["x"], subtype: "s" })));
      assert.isTrue(yield* changes(id, run("add_goal", { id, ...goal("three") })));
      assert.isTrue(
        yield* changes(id, run("edit_goal", { id, goal: 1, outcome: "one, reworded" })),
      );
      assert.isFalse(
        yield* changes(id, run("edit_goal", { id, goal: 1, verification: "checked again" })),
      );
      assert.isTrue(yield* changes(id, run("edit_goal", { id, goal: 3, position: 1 })));
      assert.isTrue(yield* changes(id, run("remove_goal", { id, goal: 2 })));
      assert.isFalse(yield* changes(id, run("approve_goals", { id })));
    }));

  test("don't change with comments, or the comment a close narrates", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("the plan", { body: "why" });
      const step = yield* task("a step", home.id, { body: "how" });
      const id = step.id as number;
      const added = yield* run("add_comment", { id, body: "a thought" });
      assert.isFalse(yield* changes(id, run("add_comment", { id, body: "another" })));
      assert.isFalse(yield* changes(id, run("delete_comment", { id: added.id })));
      assert.isFalse(
        yield* changes(id, run("close", { id, status: "done", message: "finished it" })),
      );
    }));

  test("change inside apply, for every thing it writes", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      const before = { a: yield* digest(a.id), b: yield* digest(b.id) };
      yield* run("apply", {
        ops: [
          { op: "update", id: a.id, body: "a's body" },
          { op: "update", id: b.id, title: "b, renamed" },
          { op: "create", title: "c", ref: "$c" },
        ],
      });
      assert.notStrictEqual(yield* digest(a.id), before.a);
      assert.notStrictEqual(yield* digest(b.id), before.b);
    }));

  test("are left as they were when the write is refused", () =>
    Effect.gen(function* () {
      const thing = yield* create("kept");
      const before = yield* digest(thing.id);
      // The task's missing parent fails the apply after the body landed.
      yield* Effect.flip(
        run("apply", {
          ops: [
            { op: "update", id: thing.id, body: "rolled back" },
            { op: "create", title: "orphan", type: "task" },
          ],
        }),
      );
      assert.strictEqual(yield* digest(thing.id), before);
    }));
});

describe("the summary queue", () => {
  test("lists every live thing with a body, however short, and not one with only a title", () =>
    Effect.gen(function* () {
      const leaf = yield* create("a leaf note", { body: "what it is about" });
      const short = yield* create("a short one", { body: "x" });
      yield* create("only a title");
      const home = yield* approvedPlan("the plan", { body: "why" });
      const step = yield* task("a step", home.id, { body: "how" });
      yield* task("a bare step", home.id);
      assert.deepStrictEqual(yield* queue, [leaf.id, short.id, home.id, step.id]);
    }));

  test("lists a thing once its body is set, and drops it once the body is cleared", () =>
    Effect.gen(function* () {
      const thing = yield* create("only a title");
      assert.deepStrictEqual(yield* queue, []);
      yield* run("update", { id: thing.id, body: "now a body" });
      assert.deepStrictEqual(yield* queue, [thing.id]);
      yield* run("update", { id: thing.id, body: "" });
      assert.deepStrictEqual(yield* queue, []);
    }));

  test("drops a thing once a summary is saved for its current contents, and lists it again after they change", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("the plan", { body: "why" });

      yield* summarize(home.id);
      assert.deepStrictEqual(yield* queue, []);
      assert.deepStrictEqual(yield* state(home.id), {
        text: `summary of #${home.id}`,
        current: true,
      });

      // A comment isn't an input, so the summary stays current.
      yield* run("add_comment", { id: home.id, body: "context" });
      assert.deepStrictEqual(yield* queue, []);

      yield* run("update", { id: home.id, body: "rewritten" });
      assert.deepStrictEqual(yield* queue, [home.id]);
      assert.deepStrictEqual(yield* state(home.id), {
        text: `summary of #${home.id}`,
        current: false,
      });
    }));

  test("drops a thing that is deleted", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("the plan", { body: "why" });
      const other = yield* create("a note", { body: "about something" });
      assert.deepStrictEqual(yield* queue, [home.id, other.id]);
      yield* run("delete", { id: other.id });
      assert.deepStrictEqual(yield* queue, [home.id]);
    }));

  test("keeps a thing whose contents changed while its summary was being generated", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("the plan", { body: "why" });
      const read = yield* summarySource(home.id);
      // A write lands between the read and the save.
      yield* run("update", { id: home.id, body: "edited mid-run" });
      yield* saveSummary(home.id, "stale", read!.digest, "test", T0);
      assert.deepStrictEqual(yield* queue, [home.id]);
      assert.deepStrictEqual(yield* state(home.id), { text: "stale", current: false });
    }));

  test("doesn't replace a current summary with one generated from older contents", () =>
    Effect.gen(function* () {
      const home = yield* approvedPlan("the plan", { body: "why" });
      const older = yield* summarySource(home.id);
      yield* run("update", { id: home.id, body: "newer" });
      yield* summarize(home.id, "from the newer body");
      yield* saveSummary(home.id, "from the older body", older!.digest, "test", T0);
      assert.deepStrictEqual(yield* state(home.id), {
        text: "from the newer body",
        current: true,
      });
    }));
});

describe("summarySource", () => {
  test("reads the title, body and live goal outcomes", () =>
    Effect.gen(function* () {
      const thing = yield* create("shape", {
        type: "plan",
        body: "the body",
        goals: [goal("one"), goal("two")],
      });
      yield* run("remove_goal", { id: thing.id, goal: 1 });

      const read = yield* summarySource(thing.id);
      assert.deepStrictEqual(read!.source, {
        title: "shape",
        body: "the body",
        goals: ["two shipped"],
      });
      assert.strictEqual(hex(read!.digest), yield* digest(thing.id));
      assert.isUndefined(yield* summarySource(9999 as ThingId));
    }));
});

describe("the summaries migration", () => {
  it.effect("computes the digests of the rows already stored", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* makeMigrate({
        "0001_init": migrations["0001_init"]!,
        "0002_claim_expiry": migrations["0002_claim_expiry"]!,
      });
      yield* sql`INSERT INTO things (id, type, title, body, created_at, updated_at)
        VALUES (1, 'plan', 'old plan', 'old body', 0, 0)`;
      for (const [id, outcome, position, deleted] of [
        [1, "second", 2, null],
        [2, "first", 1, null],
        [3, "removed", 3, 0],
      ] as const) {
        yield* sql`INSERT INTO goals (thing_id, id, outcome, verification, position, content_digest,
            created_at, updated_at, deleted_at)
          VALUES (1, ${id}, ${outcome}, 'v', ${position}, X'00', 0, 0, ${deleted})`;
      }

      yield* migrate;
      assert.strictEqual(
        yield* digest(1),
        hex(yield* digestFields(["old plan", "old body", "first", "second"])),
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
});
