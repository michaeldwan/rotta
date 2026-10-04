import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import type { Actor } from "../src/Actor.ts";
import { Caller } from "../src/Caller.ts";
import { contentDigest } from "../src/contentDigest.ts";
import { toRefusal, type OperationError } from "../src/errors.ts";
import { thingFieldNames } from "../src/fields.ts";
import { actorJson } from "../src/model/actors.ts";
import { CLAIM_LEASE_MS } from "../src/model/claims.ts";
import { saveSummary, summarySource } from "../src/model/summaries.ts";
import { runTool, type OperationName } from "../src/operations/index.ts";
import type { ThingId } from "../src/ThingId.ts";
import { layerMemoryDatabase } from "./layer.ts";

/** Who the tests write as, unless a test says otherwise. */
export const author: { readonly actor: Actor } = {
  actor: { user: "md", agent: "claude-code", session: "test" },
};

/** The TestClock's starting point for every test: a real-looking time, not the epoch. */
export const T0 = 1_790_000_000_000;

/** Moves the TestClock forward, so the next write is strictly later. */
export const tick = TestClock.adjust("1 second");

/**
 * A test on a fresh migrated database, written as `author`, with the TestClock
 * set to T0.
 */
export const test = (name: string, body: () => Effect.Effect<unknown, unknown, any>) =>
  it.effect(
    name,
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* body();
      }).pipe(
        Effect.provide(Layer.merge(layerMemoryDatabase(), Layer.succeed(Caller, author))),
      ) as Effect.Effect<void, unknown, never>,
  );

// oxlint-disable-next-line typescript/no-explicit-any
export type Json = Record<string, any>;

/** Runs a tool with raw arguments, as a host would, and returns its result. */
export const run = (name: OperationName, args: unknown) =>
  runTool(name, args) as Effect.Effect<Json, OperationError, never>;

/**
 * Generates a summary as a generator would: read the source, save with its
 * digest. Returns what it read.
 */
export const summarize = (id: number, text = `summary of #${id}`) =>
  Effect.gen(function* () {
    const read = yield* summarySource(id as ThingId);
    yield* saveSummary(id as ThingId, text, read!.digest, "test", T0);
    return read!;
  });

/** Runs a tool as another caller. */
export const runAs = (caller: { actor: Actor }, name: OperationName, args: unknown) =>
  run(name, args).pipe(Effect.provideService(Caller, caller));

/** Runs a tool expecting a refusal with this code, and returns the error. */
export const refuse = (name: OperationName, args: unknown, code = "validation") =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(run(name, args));
    assert.strictEqual(toRefusal(error).code, code, error.message);
    return error;
  });

/** Runs a tool expecting a refusal with this code, and returns it as a tool reports it. */
export const refusal = (name: OperationName, args: unknown, code = "validation") =>
  Effect.map(refuse(name, args, code), (error): Json => toRefusal(error));

/** Shows one thing. */
export const show = (id: number, fields?: ReadonlyArray<string>) =>
  Effect.map(
    run("show", { ids: [id], ...(fields === undefined ? {} : { fields }) }),
    (result) => result.items[0] as Json,
  );

/**
 * A write's result as the whole thing, read back after the write, with the
 * write's effects when it had any.
 */
export const whole = (result: Json) =>
  Effect.map(show(result.id as number, thingFieldNames), (thing) =>
    result.effects === undefined ? thing : { ...thing, effects: result.effects },
  );

/** Creates a thing, returning the whole thing. */
export const create = (title: string, args: Json = {}) =>
  Effect.flatMap(run("create", { title, ...args }), whole);

/** Updates a thing, returning the whole thing. */
export const update = (args: Json) => Effect.flatMap(run("update", args), whole);

/** Runs a write tool, returning the whole thing it wrote. */
export const write = (name: OperationName, args: Json) => Effect.flatMap(run(name, args), whole);

/** Links child under target. */
export const parent = (child: number, target: number) =>
  run("link", { source: child, target, type: "child_of" });

/** The ids of a thing's child_of parents. */
export const parents = (id: number) =>
  Effect.map(show(id, ["edges"]), (thing) =>
    ((thing.edges?.outgoing?.child_of ?? []) as Array<Json>).map((edge) => edge.id as number),
  );

/** The ids in a list result. */
export const ids = (result: Json) => (result.items as Array<Json>).map((row) => row.id as number);

/**
 * Writes a goal straight to the table, with the given stamps, for tests that
 * only need one to exist.
 */
export const insertGoal = (thing: number, id = 1, verdicts: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const outcome = `outcome ${thing}/${id}`;
    const verification = `verification ${thing}/${id}`;
    const digest = yield* contentDigest(outcome, verification);
    yield* sql`
      INSERT INTO goals (thing_id, id, outcome, verification, position, content_digest, created_at, updated_at)
      VALUES (${thing}, ${id}, ${outcome}, ${verification}, ${id}, ${digest}, ${T0}, ${T0})
    `;
    for (const verdict of verdicts) {
      yield* sql`
        INSERT INTO stamps (thing_id, goal_id, verdict, bound_digest, created_at)
        VALUES (${thing}, ${id}, ${verdict}, ${digest}, ${T0})
      `;
    }
  });

/** Writes a live claim straight to the table, for tests that only need one to exist. */
export const insertClaim = (thing: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO claims (thing_id, token, claimed_at, expires_at)
      VALUES (${thing}, 'token', ${T0}, ${T0 + CLAIM_LEASE_MS})
    `;
  });

/** A live plan with an approved goal, so work under it isn't gated. */
export const approvedPlan = (title: string, args: Json = {}) =>
  Effect.gen(function* () {
    const plan = yield* create(title, { type: "plan", ...args });
    yield* insertGoal(plan.id, 1, ["approved"]);
    return plan;
  });

/** A task under parent. */
export const task = (title: string, under: number, args: Json = {}) =>
  create(title, { type: "task", parent: under, ...args });

/** A goal to declare. */
export const goal = (name: string) => ({
  outcome: `${name} shipped`,
  verification: `${name} checked`,
});

/** A plan with one goal, stamped with each verdict in turn. */
export const plan = (title: string, ...verdicts: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    let thing = yield* create(title, { type: "plan", goals: [goal(title)] });
    for (const verdict of verdicts) thing = yield* stamp(thing.id, verdict);
    return thing;
  });

/** The goal tool that records each verdict, and the field its text goes in. */
const verdictTools: Record<string, readonly [OperationName, string]> = {
  approved: ["approve_goals", "reason"],
  rejected: ["reject_goal", "reason"],
  achieved: ["mark_goal_achieved", "evidence"],
  unmet: ["mark_goal_unmet", "evidence"],
};

/** The arguments of the goal tool that stamps a goal with a verdict. */
export const stampArgs = (thing: number, verdict: string, goalId = 1, description?: string) => {
  const [name, field] = verdictTools[verdict]!;
  const text = description ?? (verdict === "approved" ? undefined : `${verdict} for the test`);
  return {
    name,
    args: {
      id: thing,
      ...(name === "approve_goals" ? { goals: [goalId] } : { goal: goalId }),
      ...(text === undefined ? {} : { [field]: text }),
    },
  };
};

/** Stamps one of a thing's goals with the tool for the verdict, returning the whole thing. */
export const stamp = (thing: number, verdict: string, goalId = 1, description?: string) => {
  const { name, args } = stampArgs(thing, verdict, goalId, description);
  return write(name, args);
};

/** Closes a thing with a message, returning the whole thing. */
export const close = (id: number, status = "done") =>
  write("close", { id, status, message: `work ${status}` });

/** Creates a thing and closes it, returning the whole thing. */
export const createClosed = (title: string, status = "done", args: Json = {}) =>
  Effect.flatMap(create(title, args), (thing) => close(thing.id as number, status));

/** The ids ready returns for these arguments. */
export const readyIds = (args: Json = {}) => Effect.map(run("ready", args), ids);

/** A thing's frontier and its reasons as `type thing_id` strings, sorted. */
export const frontierOf = (id: number) =>
  Effect.map(show(id), (thing) => ({
    frontier: thing.frontier as string,
    reasons: ((thing.frontier_reasons ?? []) as Array<Json>)
      .map((reason) => `${reason.type} ${reason.thing_id}`)
      .toSorted(),
  }));

/** Runs apply expecting a refused op with this code, and returns its refusal. */
export const refuseApply = (ops: ReadonlyArray<Json>, code: string) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(run("apply", { ops }));
    assert.strictEqual(error._tag, "Refused", error.message);
    const refusal: Json = toRefusal(error);
    assert.strictEqual(refusal.code, code, refusal.message);
    return refusal;
  });

/** Gives things imported ids, as the importer does: a `thing_oid` property each. */
export const importedIds = (...pairs: ReadonlyArray<readonly [old: string, id: number]>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    for (const [old, id] of pairs) {
      yield* sql`INSERT INTO properties (thing_id, key, value, updated_at)
        VALUES (${id}, 'thing_oid', ${JSON.stringify(old)}, ${T0})`;
    }
  });

/** SELECT expressions reading each writer column as its actor's JSON, named as the column. */
export const actorSelect = (...columns: ReadonlyArray<string>) =>
  columns.map((column) => `${actorJson(column)} AS ${column}`).join(", ");

/** A row read with actorSelect, each actor parsed; a column with no actor reads null. */
export const parseActors = (row: Json | undefined): Json =>
  Object.fromEntries(
    Object.entries(row ?? {}).map(([key, value]) => [
      key,
      key.endsWith("_by") && typeof value === "string" ? JSON.parse(value) : value,
    ]),
  );
