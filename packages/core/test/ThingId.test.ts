import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { resolveThingId } from "../src/model/things.ts";
import { lookupAlias, parseThingRef, ThingId, type ThingRef } from "../src/ThingId.ts";
import { create, importedIds, run, test } from "./helpers.ts";

describe("parseThingRef", () => {
  it("reads a number, a numeric string, and #n as an id", () => {
    const id = Option.some<ThingRef>({ _tag: "Id", id: ThingId.make(42) });
    assert.deepStrictEqual(parseThingRef(42), id);
    assert.deepStrictEqual(parseThingRef("42"), id);
    assert.deepStrictEqual(parseThingRef("#42"), id);
    assert.deepStrictEqual(parseThingRef(" 042 "), id);
  });

  it("reads any other string as a lowercased prefix of an old id", () => {
    for (const [input, prefix] of [
      ["pj3633mwv8gj2kq1", "pj3633mwv8gj2kq1"],
      ["PJ3633MW", "pj3633mw"],
      [" pj36 ", "pj36"],
      ["1abc", "1abc"],
      ["#abc", "#abc"],
    ] as const) {
      assert.deepStrictEqual(
        parseThingRef(input),
        Option.some<ThingRef>({ _tag: "Alias", prefix }),
      );
    }
  });

  it("refuses a blank string and a number that isn't a positive integer", () => {
    for (const input of [0, -1, 1.5, "", "  ", "0", "#0"]) {
      assert.isTrue(Option.isNone(parseThingRef(input)), String(input));
    }
  });
});

/** Gives a thing an imported id, as the importer does. */
const alias = (old: string, id: number) => importedIds([old, id]);

describe("lookupAlias", () => {
  test("finds the live things whose old id starts with a prefix, the exact match first", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      const gone = yield* create("gone");
      yield* alias("pj3633mwv8gj2kq1", a.id);
      yield* alias("pj3633mwv8gj2kq0", b.id);
      yield* alias("pj3633mwv8gj2kq2", gone.id);
      yield* run("delete", { id: gone.id });

      const ids = (prefix: string) =>
        Effect.map(lookupAlias(prefix), (matches) => matches.map((m) => m.id));
      assert.deepStrictEqual(yield* ids("pj3633"), [b.id, a.id]);
      assert.deepStrictEqual(yield* ids("pj3633mwv8gj2kq1"), [a.id]);
      assert.deepStrictEqual(yield* ids("pj3633mwv8gj2kq2"), []);
      assert.deepStrictEqual(yield* ids("d5yv"), []);
      // LIKE's wildcards are matched literally.
      assert.deepStrictEqual(yield* ids("pj%"), []);
      assert.deepStrictEqual(yield* ids("pj3633mwv8gj2kq_"), []);
    }));

  test("reads only live thing_oid properties holding a string", () =>
    Effect.gen(function* () {
      const set = yield* create("set by update");
      const removed = yield* create("removed");
      const number = yield* create("number");
      const other = yield* create("other key");
      yield* run("update", { id: set.id, properties: { thing_oid: "pj3633mwv8gj2kq1" } });
      yield* alias("pj3633mwv8gj2kq2", removed.id);
      yield* run("update", { id: removed.id, properties: { thing_oid: null } });
      yield* run("update", { id: number.id, properties: { thing_oid: 1234567 } });
      yield* run("update", { id: other.id, properties: { old_id: "pj3633mwv8gj2kq3" } });

      const ids = (prefix: string) =>
        Effect.map(lookupAlias(prefix), (matches) => matches.map((m) => m.id));
      assert.deepStrictEqual(yield* ids("pj3633"), [set.id]);
      assert.deepStrictEqual(yield* ids("123"), []);
    }));
});

/** The refusal resolving ref fails with. */
const refusal = (ref: string | number) =>
  Effect.flip(resolveThingId(ref).pipe(Effect.catchIf(isSqlError, (error) => Effect.die(error))));

describe("resolveThingId", () => {
  test("an old id, exactly or by a unique prefix in any case, names its thing", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      yield* alias("pj3633mwv8gj2kq1", a.id);
      yield* alias("d5yv1mna58ew178n", b.id);

      for (const ref of ["pj3633mwv8gj2kq1", "pj3633mw", "PJ3633MW", " pj3 ", "p"]) {
        assert.strictEqual(yield* resolveThingId(ref), a.id, ref);
      }
      assert.strictEqual(yield* resolveThingId("D5YV1MNA"), b.id);
    }));

  test("a string of digits is an integer id, even when it begins an old id", () =>
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      yield* alias("2345abcdefghjkmn", a.id);

      assert.strictEqual(yield* resolveThingId(`${b.id}`), b.id);
      assert.strictEqual(yield* resolveThingId(`#${b.id}`), b.id);
      assert.strictEqual(yield* resolveThingId("2345abcd"), a.id);
      const missing = yield* refusal("2345");
      assert.deepStrictEqual(
        { code: missing.code, detail: missing.detail },
        { code: "not_found", detail: { kind: "thing", id: "2345" } },
      );
    }));

  test("a prefix several live things share is refused, naming them", () =>
    Effect.gen(function* () {
      const a = yield* create("first");
      const b = yield* create("second");
      const gone = yield* create("gone");
      yield* alias("pj3633mwv8gj2kq1", a.id);
      yield* alias("pj3633mwv8gj2kq0", b.id);
      yield* alias("pj3633mwv8gj2kqz", gone.id);
      yield* run("delete", { id: gone.id });

      const error = yield* refusal("PJ3633");
      assert.strictEqual(error.code, "ambiguous_prefix");
      assert.deepStrictEqual(error.detail, {
        prefix: "pj3633",
        matches: [
          { id: b.id, alias: "pj3633mwv8gj2kq0", title: "second" },
          { id: a.id, alias: "pj3633mwv8gj2kq1", title: "first" },
        ],
        count: 2,
      });
      assert.strictEqual(
        error.message,
        `ambiguous prefix "pj3633": matches 2 things: #${b.id} pj3633mwv8gj2kq0 (second), #${a.id} pj3633mwv8gj2kq1 (first)`,
      );
      // A whole old id resolves though other old ids share its start.
      assert.strictEqual(yield* resolveThingId("pj3633mwv8gj2kq1"), a.id);
    }));

  test("an old id two live things hold is refused, naming them", () =>
    Effect.gen(function* () {
      const a = yield* create("first");
      const b = yield* create("second");
      const c = yield* create("third");
      yield* alias("pj3633mwv8gj2kq1", a.id);
      yield* alias("pj3633mwv8gj2kq1", b.id);
      yield* alias("pj3633mwv8gj2kq2", c.id);

      for (const ref of ["pj3633mwv8gj2kq1", "PJ3633MWV8GJ2KQ1"]) {
        const error = yield* refusal(ref);
        assert.strictEqual(error.code, "ambiguous_prefix");
        assert.deepStrictEqual(error.detail, {
          prefix: "pj3633mwv8gj2kq1",
          matches: [
            { id: a.id, alias: "pj3633mwv8gj2kq1", title: "first" },
            { id: b.id, alias: "pj3633mwv8gj2kq1", title: "second" },
          ],
          count: 2,
        });
      }
      // Deleting one leaves the other the only holder.
      yield* run("delete", { id: b.id });
      assert.strictEqual(yield* resolveThingId("pj3633mwv8gj2kq1"), a.id);
      assert.strictEqual(yield* resolveThingId("pj3633mwv8gj2kq2"), c.id);
    }));

  test("an ambiguous refusal lists the first ten candidates and counts the rest", () =>
    Effect.gen(function* () {
      for (const [i, digit] of [..."0123456789ab"].entries()) {
        const thing = yield* create(`t${i}`);
        yield* alias(`zz00000000000${digit}00`, thing.id);
      }
      const error = yield* refusal("zz");
      assert.strictEqual(error.code, "ambiguous_prefix");
      const detail = error.detail as { matches: Array<unknown>; count: number };
      assert.strictEqual(detail.matches.length, 10);
      assert.strictEqual(detail.count, 12);
      assert.match(error.message, /, and 2 more$/u);
    }));

  test("no live match is not found, naming what the caller wrote", () =>
    Effect.gen(function* () {
      const gone = yield* create("gone");
      yield* alias("pj3633mwv8gj2kq1", gone.id);
      yield* run("delete", { id: gone.id });

      for (const ref of ["pj3633mwv8gj2kq1", "PJ36", "d5yv", "nope", "#0", 0, 99]) {
        const error = yield* refusal(ref);
        assert.deepStrictEqual(
          { code: error.code, detail: error.detail },
          { code: "not_found", detail: { kind: "thing", id: String(ref) } },
          String(ref),
        );
      }
    }));
});
