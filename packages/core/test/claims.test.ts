import { assert, describe } from "@effect/vitest";
import { Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { toRefusal } from "../src/errors.ts";
import { CLAIM_LEASE_MS, mintClaimToken } from "../src/model/claims.ts";
import type { OperationName } from "../src/operations/index.ts";
import {
  author,
  close,
  create,
  type Json,
  plan,
  readyIds,
  refusal as refusal_,
  refuse,
  run,
  runAs,
  show,
  T0,
  test,
  tick,
} from "./helpers.ts";

const other: typeof author = { actor: { agent: "pi", session: "other" } };

const iso = (ms: number) => new Date(ms).toISOString();

/** The current TestClock time. */
const nowMs = Effect.clockWith((clock) => clock.currentTimeMillis);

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
        claimed_at: iso(T0 + 1000),
        expires_at: iso(T0 + 1000 + CLAIM_LEASE_MS),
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
      // Re-claiming keeps when the claim was first taken and renews its lease.
      const [again] = yield* claim([thing.id], held!.token, other);
      assert.deepInclude(again, {
        token: held!.token,
        claimed_by: other.actor,
        claimed_at: iso(T0 + 1000),
        expires_at: iso(T0 + 2000 + CLAIM_LEASE_MS),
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

describe("claim leases", () => {
  /** Moves the clock to just past when a claim taken or renewed at `from` expires. */
  const expire = (from: number) =>
    Effect.flatMap(nowMs, (at) => TestClock.adjust(from + CLAIM_LEASE_MS - at));

  test("a claim lasts 30 minutes from its last renewal, then counts for nothing", () =>
    Effect.gen(function* () {
      const thing = yield* plan("leased", "approved");
      const [held] = yield* claim([thing.id]);
      yield* TestClock.adjust(CLAIM_LEASE_MS - 1);
      assert.deepInclude(yield* show(thing.id), {
        claimed: true,
        claim: {
          claimed_by: author.actor,
          claimed_at: iso(T0),
          expires_at: iso(T0 + CLAIM_LEASE_MS),
        },
      });
      assert.deepStrictEqual(yield* readyIds(), []);

      yield* TestClock.adjust(1);
      const shown = yield* show(thing.id);
      assert.notProperty(shown, "claimed");
      assert.notProperty(shown, "claim");
      assert.deepStrictEqual(yield* readyIds(), [thing.id]);
      const listed = yield* run("list", { fields: ["id", "claimed", "claim"] });
      assert.deepStrictEqual(listed.items, [{ id: thing.id }]);

      // Another caller takes it over with a fresh claim and token.
      const [taken] = yield* claim([thing.id], undefined, other);
      assert.notStrictEqual(taken!.token, held!.token);
      assert.deepInclude(taken, {
        claimed_by: other.actor,
        claimed_at: iso(T0 + CLAIM_LEASE_MS),
      });
      // Now the old token gets claim_held, on claim and on release.
      for (const name of ["claim", "release"] as const) {
        const refusal = yield* refused(name, { ids: [thing.id], token: held!.token }, author);
        assert.deepInclude(refusal, { code: "claim_held", claimed_by: other.actor });
      }
      assert.isTrue((yield* show(thing.id)).claimed);
    }));

  test("a call carrying a token renews every claim it holds and keeps claimed_at", () =>
    Effect.gen(function* () {
      const a = yield* plan("a", "approved");
      const b = yield* plan("b", "approved");
      const elsewhere = yield* create("elsewhere");
      const free = yield* plan("free", "approved");
      const [held] = yield* claim([a.id, b.id]);
      const token = held!.token as string;
      const calls: ReadonlyArray<readonly [OperationName, Json]> = [
        ["ready", {}],
        ["claim", { ids: [free.id] }],
        ["release", { ids: [free.id] }],
        ["add_comment", { id: elsewhere.id, body: "progress" }],
        ["update", { id: elsewhere.id, title: "elsewhere, edited" }],
        ["create", { title: "a finding" }],
        ["link", { source: elsewhere.id, target: free.id, type: "relates_to" }],
        ["apply", { ops: [{ op: "add_comment", id: elsewhere.id, body: "batched" }] }],
      ];
      for (const [name, args] of calls) {
        yield* TestClock.adjust(CLAIM_LEASE_MS - 1000);
        yield* run(name, { ...args, token });
        const at = yield* nowMs;
        for (const id of [a.id, b.id]) {
          assert.deepStrictEqual(
            (yield* show(id)).claim,
            {
              claimed_by: author.actor,
              claimed_at: iso(T0),
              expires_at: iso(at + CLAIM_LEASE_MS),
            },
            name,
          );
        }
      }
    }));

  test("a token renews its expired claim until someone else takes it", () =>
    Effect.gen(function* () {
      const thing = yield* plan("slow", "approved");
      const note = yield* create("note");
      const [held] = yield* claim([thing.id]);
      yield* expire(T0);
      assert.notProperty(yield* show(thing.id), "claimed");
      yield* run("add_comment", { id: note.id, body: "still here", token: held!.token });
      const at = yield* nowMs;
      assert.deepStrictEqual((yield* show(thing.id)).claim, {
        claimed_by: author.actor,
        claimed_at: iso(T0),
        expires_at: iso(at + CLAIM_LEASE_MS),
      });
      assert.deepStrictEqual(yield* readyIds(), []);
      // Re-claiming an expired claim nobody took keeps it too.
      yield* expire(at);
      const [again] = yield* claim([thing.id], held!.token);
      assert.strictEqual(again!.claimed_at, iso(T0));
    }));

  test("a write with another token, or none, leaves the holder's claim alone", () =>
    Effect.gen(function* () {
      const thing = yield* plan("held", "approved");
      const mine = yield* plan("mine", "approved");
      const [held] = yield* claim([thing.id]);
      const [theirs] = yield* claim([mine.id], undefined, other);
      const before = (yield* show(thing.id)).claim;
      yield* TestClock.adjust(60_000);
      for (const token of [theirs!.token, undefined]) {
        yield* runAs(other, "add_comment", {
          id: thing.id,
          body: "a note on held work",
          ...(token === undefined ? {} : { token }),
        });
        yield* runAs(other, "create", {
          title: "found while looking",
          parent: thing.id,
          ...(token === undefined ? {} : { token }),
        });
      }
      assert.deepStrictEqual((yield* show(thing.id)).claim, before);
      // The other token's own claim was renewed by its call.
      assert.strictEqual(
        (yield* show(mine.id)).claim.expires_at,
        iso((yield* nowMs) + CLAIM_LEASE_MS),
      );
      yield* release([thing.id], held!.token);
    }));

  test("a refused write or rolled-back apply still renews its token's claims", () =>
    Effect.gen(function* () {
      const thing = yield* plan("held", "approved");
      const target = yield* create("target");
      const [held] = yield* claim([thing.id]);
      const token = held!.token as string;
      for (const [name, args] of [
        ["update", { id: 999_999, title: "nowhere" }],
        [
          "apply",
          {
            ops: [
              { op: "update", id: target.id, title: "rolled back" },
              { op: "update", id: 999_999, title: "nowhere" },
            ],
          },
        ],
      ] as const) {
        yield* TestClock.adjust(CLAIM_LEASE_MS - 1000);
        yield* refuse(name, { ...args, token }, "not_found");
        assert.strictEqual(
          (yield* show(thing.id)).claim.expires_at,
          iso((yield* nowMs) + CLAIM_LEASE_MS),
          name,
        );
      }
      assert.strictEqual((yield* show(target.id)).title, "target");
    }));

  test("a token the server couldn't have issued is refused, and the write doesn't land", () =>
    Effect.gen(function* () {
      const thing = yield* create("target");
      for (const [name, args] of [
        ["add_comment", { id: thing.id, body: "lost" }],
        ["update", { id: thing.id, title: "lost" }],
        ["apply", { ops: [{ op: "update", id: thing.id, title: "lost" }] }],
        ["ready", {}],
      ] as const) {
        const refusal = yield* refusal_(name, { ...args, token: "none" });
        assert.deepInclude(refusal, { code: "validation", path: "token" }, name);
      }
      const shown = yield* show(thing.id);
      assert.strictEqual(shown.title, "target");
      assert.notProperty(shown, "comments");
    }));

  test("an apply op can't carry its own token", () =>
    Effect.gen(function* () {
      const thing = yield* create("target");
      const [held] = yield* claim([(yield* plan("p", "approved")).id]);
      yield* refuse("apply", {
        ops: [{ op: "update", id: thing.id, title: "x", token: held!.token }],
      });
    }));

  test("ready with a token marks the rows it holds as yours", () =>
    Effect.gen(function* () {
      const a = yield* plan("a", "approved");
      const b = yield* plan("b", "approved");
      const [mine] = yield* claim([a.id]);
      yield* claim([b.id], undefined, other);
      const rows = (yield* run("ready", {
        include_claimed: true,
        token: mine!.token,
        fields: ["id", "claim"],
      })).items as Array<Json>;
      assert.deepStrictEqual(rows, [
        {
          id: a.id,
          claim: {
            claimed_by: author.actor,
            claimed_at: iso(T0),
            expires_at: iso(T0 + CLAIM_LEASE_MS),
            yours: true,
          },
        },
        {
          id: b.id,
          claim: {
            claimed_by: other.actor,
            claimed_at: iso(T0),
            expires_at: iso(T0 + CLAIM_LEASE_MS),
          },
        },
      ]);
      // Plain ready still hides the token's own claims.
      assert.deepStrictEqual(yield* readyIds({ token: mine!.token }), []);
    }));

  test("release with a token leaves another token's expired claim to its holder", () =>
    Effect.gen(function* () {
      const thing = yield* plan("lapsed", "approved");
      const [held] = yield* claim([thing.id]);
      const [mine] = yield* claim([(yield* plan("other", "approved")).id], undefined, other);
      yield* expire(T0);
      yield* runAs(other, "release", { ids: [thing.id], token: mine!.token });
      // The holder's token still renews it.
      yield* claim([thing.id], held!.token);
      assert.isTrue((yield* show(thing.id)).claimed);
    }));
});
