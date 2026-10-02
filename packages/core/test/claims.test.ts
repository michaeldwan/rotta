import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import { toRefusal } from "../src/errors.ts";
import { mintClaimToken } from "../src/model/claims.ts";
import {
  author,
  close,
  type Json,
  plan,
  readyIds,
  refuse,
  run,
  runAs,
  show,
  T0,
  test,
  tick,
} from "./helpers.ts";

const other = { actor: "pi/other", agent: "pi" };

const claim = (ids: ReadonlyArray<number>, token?: string, as = author) =>
  Effect.map(
    runAs(as, "claim", { ids, ...(token === undefined ? {} : { token }) }),
    (result) => result.items as Array<Json>,
  );

const release = (ids: ReadonlyArray<number>, token?: string) =>
  run("release", { ids, ...(token === undefined ? {} : { token }) });

/** The refusal of a multi-id call where every id was refused. */
const refused = (name: "claim" | "release", args: Json, as = other) =>
  Effect.map(Effect.flip(runAs(as, name, args)), (error) => toRefusal(error) as Json);

describe("claim tokens", () => {
  test("a token is claim_ and 26 lowercase Crockford base32 characters, fresh each time", () =>
    Effect.sync(() => {
      const tokens = new Set(Array.from({ length: 50 }, mintClaimToken));
      assert.strictEqual(tokens.size, 50);
      for (const token of tokens) assert.match(token, /^claim_[0-9a-hjkmnp-tv-z]{26}$/);
    }));

  test("a token the server couldn't have issued is refused", () =>
    Effect.gen(function* () {
      const thing = yield* plan("x", "approved");
      for (const token of ["none", "claim_", `claim_${"u".repeat(26)}`, String(thing.id)]) {
        yield* refuse("claim", { ids: [thing.id], token });
        yield* refuse("release", { ids: [thing.id], token });
      }
      assert.notProperty(yield* show(thing.id), "claimed");
    }));
});

describe("claim and release", () => {
  test("a claim marks the thing without editing it, and the token re-claims and releases it", () =>
    Effect.gen(function* () {
      const thing = yield* plan("work", "approved");
      yield* tick;
      const [held] = yield* claim([thing.id]);
      assert.deepStrictEqual(held, {
        thing_id: thing.id,
        token: held!.token,
        claimed_at: new Date(T0 + 1000).toISOString(),
        claimed_by: author.actor,
      });
      const shown = yield* show(thing.id);
      assert.deepInclude(shown, { claimed: true, frontier: "ready", updated_at: thing.updated_at });
      assert.notInclude(JSON.stringify(shown), held!.token);
      assert.deepStrictEqual(yield* readyIds(), []);

      // Anyone else, or the same caller without the token, is refused.
      for (const as of [other, author]) {
        const refusal = yield* refused("claim", { ids: [thing.id] }, as);
        assert.deepInclude(refusal, {
          code: "claim_held",
          id: thing.id,
          thing_id: thing.id,
          claimed_by: author.actor,
        });
      }
      yield* tick;
      const [again] = yield* claim([thing.id], held!.token, other);
      assert.deepInclude(again, {
        token: held!.token,
        claimed_by: other.actor,
        claimed_at: new Date(T0 + 2000).toISOString(),
      });
      yield* release([thing.id], held!.token);
      assert.notProperty(yield* show(thing.id), "claimed");
      assert.deepStrictEqual(yield* readyIds(), [thing.id]);
      // Releasing an unclaimed thing is not an error.
      yield* release([thing.id], held!.token);
      yield* release([thing.id]);
    }));

  test("one call shares one token across its ids", () =>
    Effect.gen(function* () {
      const a = yield* plan("a", "approved");
      const b = yield* plan("b", "approved");
      const claims = yield* claim([a.id, b.id]);
      assert.strictEqual(claims[0]!.token, claims[1]!.token);
      const [c] = yield* claim([(yield* plan("c", "approved")).id], claims[0]!.token);
      assert.strictEqual(c!.token, claims[0]!.token);
    }));

  test("a refused id leaves the others claimed or released", () =>
    Effect.gen(function* () {
      const held = yield* plan("held", "approved");
      const free = yield* plan("free", "approved");
      const [owner] = yield* claim([held.id]);
      const claims = yield* runAs(other, "claim", { ids: [held.id, free.id] });
      assert.lengthOf(claims.items, 1);
      assert.deepInclude(claims.items[0], { thing_id: free.id, claimed_by: other.actor });
      assert.deepStrictEqual(
        claims.errors.map((error: Json) => [error.id, error.code]),
        [[held.id, "claim_held"]],
      );
      assert.isTrue((yield* show(free.id)).claimed);
      const releases = yield* runAs(other, "release", {
        ids: [held.id, free.id],
        token: claims.items[0].token,
      });
      assert.deepStrictEqual(releases.items, [{ thing_id: free.id }]);
      assert.deepStrictEqual(
        releases.errors.map((error: Json) => [error.id, error.code]),
        [[held.id, "claim_held"]],
      );
      assert.isTrue((yield* show(held.id)).claimed);
      assert.notProperty(yield* show(free.id), "claimed");
      // Without a token, release drops the claim whoever holds it.
      yield* release([held.id]);
      assert.notProperty(yield* show(held.id), "claimed");
      assert.isString(owner!.token);
    }));

  test("a blocked thing can be claimed; a closed or missing one can't", () =>
    Effect.gen(function* () {
      const blocked = yield* plan("declared");
      yield* claim([blocked.id]);
      assert.isTrue((yield* show(blocked.id)).claimed);
      const finished = yield* plan("finished", "achieved");
      yield* close(finished.id);
      assert.strictEqual((yield* refused("claim", { ids: [finished.id] })).code, "validation");
      assert.strictEqual((yield* refused("claim", { ids: [999] })).code, "not_found");
      const both = yield* refused("claim", { ids: [finished.id, 999] });
      assert.strictEqual(both.code, "ids_failed");
      assert.deepStrictEqual(
        both.errors.map((error: Json) => [error.id, error.code]),
        [
          [finished.id, "validation"],
          [999, "not_found"],
        ],
      );
    }));

  test("closing drops the claim, and reopening doesn't bring it back", () =>
    Effect.gen(function* () {
      for (const status of ["done", "canceled"]) {
        const thing = yield* plan(`closed ${status}`, "achieved");
        yield* claim([thing.id]);
        yield* close(thing.id, status);
        yield* run("reopen", { id: thing.id, message: "again" });
        assert.notProperty(yield* show(thing.id), "claimed");
        yield* claim([thing.id], undefined, other);
      }
    }));
});
