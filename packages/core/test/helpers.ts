import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Caller } from "../src/Caller.ts";
import { contentDigest } from "../src/contentDigest.ts";
import type { OperationError } from "../src/errors.ts";
import { runTool, type OperationName } from "../src/operations/index.ts";
import { layerMemoryDatabase } from "./layer.ts";

/** Who the tests write as, unless a test says otherwise. */
export const author = { actor: "claude-code/test", agent: "claude-code" };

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

/** Runs a tool as another caller. */
export const runAs = (
  caller: { actor: string; agent?: string },
  name: OperationName,
  args: unknown,
) => run(name, args).pipe(Effect.provideService(Caller, caller));

/** Runs a tool expecting a refusal with this code (a PartialFailure's tag for one), and returns it. */
export const refuse = (name: OperationName, args: unknown, code = "validation") =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(run(name, args));
    assert.strictEqual("code" in error ? error.code : error._tag, code, error.message);
    return error;
  });

/** Creates a thing with fields all. */
export const create = (title: string, args: Json = {}) =>
  run("new", { title, ...args, fields: "all" });

/** Shows one thing. */
export const show = (id: number, fields?: string) =>
  Effect.map(
    run("show", { ids: [id], ...(fields === undefined ? {} : { fields }) }),
    (result) => result.items[0] as Json,
  );

/** Links child under target. */
export const parent = (child: number, target: number) =>
  run("link", { source: child, target, type: "child_of" });

/** The ids of a thing's child_of parents. */
export const parents = (id: number) =>
  Effect.map(show(id, "edges"), (thing) =>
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

/** Writes a claim straight to the table, for tests that only need one to exist. */
export const insertClaim = (thing: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* sql`INSERT INTO claims (thing_id, token, claimed_at, claimed_by) VALUES (${thing}, 'token', ${T0}, 'x')`;
  });

/** A live plan with an approved goal, so work under it isn't gated. */
export const approvedPlan = (title: string, args: Json = {}) =>
  Effect.gen(function* () {
    const plan = yield* create(title, { type: "plan", ...args });
    yield* insertGoal(plan.id, 1, ["approved"]);
    return plan;
  });

/** A task under parent, made with one apply-free sequence: a note, linked, then retyped. */
export const task = (title: string, under: number, args: Json = {}) =>
  Effect.gen(function* () {
    const note = yield* create(title, args);
    yield* parent(note.id, under);
    return yield* run("update", { id: note.id, type: "task", fields: "all" });
  });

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

/** Stamps one of a thing's goals, returning the thing with fields all. */
export const stamp = (thing: number, verdict: string, goalId = 1, description?: string) =>
  run("update", {
    id: thing,
    goals: [
      {
        id: goalId,
        stamp: { verdict, ...(description === undefined ? {} : { description }) },
      },
    ],
    fields: "all",
  });

/** Closes a thing with a message. */
export const close = (id: number, status = "done") =>
  run("update", { id, status, message: `work ${status}`, fields: "all" });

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

/** Runs apply expecting a refused op with this code, and returns its line. */
export const refuseApply = (ops: ReadonlyArray<Json>, code: string) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(run("apply", { ops }));
    assert.strictEqual(error._tag, "PartialFailure", error.message);
    const lines = (error as unknown as { lines: Array<Json> }).lines;
    assert.lengthOf(lines, 1);
    assert.strictEqual(lines[0]!.code, code, lines[0]!.error);
    return lines[0]!;
  });

/** Gives things imported ids, as the importer does: a `thing_oid` property each. */
export const importedIds = (...pairs: ReadonlyArray<readonly [old: string, id: number]>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    for (const [old, id] of pairs) {
      yield* sql`INSERT INTO properties (thing_id, key, value, updated_at, updated_by)
        VALUES (${id}, 'thing_oid', ${JSON.stringify(old)}, ${T0}, ${author.actor})`;
    }
  });
