import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { STALE_AFTER_MS } from "../src/model/things.ts";
import { T0, create, ids, run, show, test } from "./helpers.ts";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

/** Sets a thing's updated_at to `age` milliseconds before T0, as if it was last written then. */
const lastWritten = (id: number, age: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`UPDATE things SET updated_at = ${T0 - age} WHERE id = ${id}`;
  });

const staleIds = (filter: Record<string, unknown> = {}) =>
  Effect.map(run("list", { filter: { stale: true, ...filter } }), ids);

describe("stale", () => {
  test("the cutoff is 14 days: exactly 14 days old is not stale, a millisecond more is", () =>
    Effect.gen(function* () {
      assert.strictEqual(STALE_AFTER_MS, 14 * day);
      const fifteenDays = yield* create("fifteen days");
      const thirteenDays = yield* create("thirteen days");
      const oneHour = yield* create("one hour");
      const exactly = yield* create("exactly fourteen days");
      const justOver = yield* create("fourteen days and a millisecond");
      yield* lastWritten(fifteenDays.id, 15 * day);
      yield* lastWritten(thirteenDays.id, 13 * day);
      yield* lastWritten(oneHour.id, hour);
      yield* lastWritten(exactly.id, 14 * day);
      yield* lastWritten(justOver.id, 14 * day + 1);

      assert.deepStrictEqual(yield* staleIds(), [fifteenDays.id, justOver.id]);
      for (const thing of [fifteenDays, justOver]) {
        assert.isTrue((yield* show(thing.id)).stale, thing.title);
      }
      for (const thing of [thirteenDays, oneHour, exactly]) {
        assert.notProperty(yield* show(thing.id), "stale", thing.title);
      }

      // stale:false constrains nothing.
      const all = ids(yield* run("list", { filter: { stale: false } }));
      assert.sameMembers(
        all,
        [fifteenDays, thirteenDays, oneHour, exactly, justOver].map((t) => t.id),
      );
    }));

  test("only open things go stale, whatever the status filter asks for", () =>
    Effect.gen(function* () {
      const done = yield* create("done", { status: "done", message: "x" });
      const canceled = yield* create("canceled", { status: "canceled", message: "x" });
      yield* lastWritten(done.id, 15 * day);
      yield* lastWritten(canceled.id, 15 * day);
      assert.deepStrictEqual(yield* staleIds({ status: ["open", "done", "canceled"] }), []);
      assert.notProperty(yield* show(done.id), "stale");
    }));

  test("an update makes a stale thing fresh again", () =>
    Effect.gen(function* () {
      const thing = yield* create("revived");
      yield* lastWritten(thing.id, 15 * day);
      assert.deepStrictEqual(yield* staleIds(), [thing.id]);
      yield* run("update", { id: thing.id, body: "touched" });
      assert.deepStrictEqual(yield* staleIds(), []);
    }));
});
