import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { resolveThingId } from "../src/model/things.ts";
import { parseThingId, ThingId } from "../src/ThingId.ts";
import { create, run, test } from "./helpers.ts";

describe("parseThingId", () => {
  it("reads a number, a numeric string, and #n as an id", () => {
    const id = Option.some(ThingId.make(42));
    for (const input of [42, "42", "#42", " 042 "]) {
      assert.deepStrictEqual(parseThingId(input), id, String(input));
    }
  });

  it("refuses anything that isn't a positive integer", () => {
    for (const input of [0, -1, 1.5, "", "0", "#0", "pj36", "#abc"]) {
      assert.isTrue(Option.isNone(parseThingId(input)), String(input));
    }
  });
});

describe("resolveThingId", () => {
  test("names a live thing by its integer id; anything else is not found", () =>
    Effect.gen(function* () {
      const live = yield* create("live");
      const gone = yield* create("gone");
      yield* run("delete", { id: gone.id });
      assert.strictEqual(yield* resolveThingId(live.id), live.id);
      for (const ref of [gone.id, 0, 99]) {
        const error = yield* Effect.flip(
          resolveThingId(ref).pipe(Effect.catchIf(isSqlError, (e) => Effect.die(e))),
        );
        assert.deepStrictEqual(
          { code: error.code, detail: error.detail },
          { code: "not_found", detail: { kind: "thing", id: ref } },
          String(ref),
        );
      }
    }));
});
