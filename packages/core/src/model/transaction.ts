import { Context, Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { GoalsRequirePlanError, TaskParentError } from "../errors.ts";
import type { ThingId } from "../ThingId.ts";
import type { ThingType } from "../tools/inputs.ts";
import { refreshDigests } from "./summaries.ts";

// The two type invariants, checked against the final state of a write
// transaction rather than op by op, so a compound call lands even when a step
// on its own wouldn't: `update` a note into a task and `move` it under a plan in one apply.
//
//  1. Live goals imply type "plan".
//  2. A live task has a live child_of parent that is a plan or a task.
//
// A write registers the rows whose standing it could have changed; the checks
// run when the outermost `writeTransaction` finishes. Stored history is never
// revalidated: a write that registers nothing (a body edit) lands on a row that
// already breaks an invariant.
//
// A write also registers the things whose title, body or goal outcomes it
// changed, and their content digests (./summaries.ts) are brought up to date
// before the transaction commits.
//
// Once the outermost write transaction commits, it tells the host's
// `CommitListener`, when the host provides one: the Worker's Project object
// learns this way that a project's summaries may need generating.

/** The rows the current write transaction owes a final-state check. */
export class PendingChecks extends Context.Service<
  PendingChecks,
  {
    /** Rows whose type or goals the write touched (invariant 1). */
    readonly goalType: Set<ThingId>;
    /** Rows whose type, status or child_of parentage the write touched (invariant 2). */
    readonly taskParent: Set<ThingId>;
    /** Rows whose title, body or goal outcomes the write touched (their digests). */
    readonly content: Set<ThingId>;
  }
>()("@things/core/PendingChecks") {}

/**
 * What a host runs after each outermost write transaction commits, when it
 * provides one with the database. `committed` must not fail: the write it
 * follows has landed, and its caller gets the write's result regardless.
 */
export class CommitListener extends Context.Service<
  CommitListener,
  { readonly committed: Effect.Effect<void> }
>()("@things/core/CommitListener") {}

/** Queue invariant 1 for a thing whose type or goals this write touched. */
export const registerGoalTypeCheck = (id: ThingId) =>
  Effect.gen(function* () {
    (yield* PendingChecks).goalType.add(id);
  });

/** Queue invariant 2 for a thing whose type, status or parentage this write touched. */
export const registerTaskParentCheck = (id: ThingId) =>
  Effect.gen(function* () {
    (yield* PendingChecks).taskParent.add(id);
  });

/** Queue a digest refresh for a thing whose title, body or goal outcomes this write touched. */
export const registerContentChange = (id: ThingId) =>
  Effect.gen(function* () {
    (yield* PendingChecks).content.add(id);
  });

/**
 * Queue invariant 2 for the live task children of a retyped parent: retyping it
 * changes whether it still qualifies as their parent.
 */
export const registerChildTaskParentChecks = (parent: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<{ readonly id: ThingId }>`
      SELECT c.id FROM edges_live e
      JOIN things_live c ON c.id = e.source_id
      WHERE e.target_id = ${parent} AND e.type = 'child_of'
        AND c.type = 'task' AND c.status NOT IN ('done', 'canceled')
    `;
    for (const row of rows) {
      yield* registerTaskParentCheck(row.id);
    }
  });

const byId = (a: ThingId, b: ThingId) => a - b;

const checkInvariants = (checks: PendingChecks["Service"]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    // Invariant 1 reports the first offending row: its fix is one row's payload.
    for (const id of [...checks.goalType].toSorted(byId)) {
      const [row] = yield* sql<{ readonly type: ThingType }>`
        SELECT type FROM things_live WHERE id = ${id}
      `;
      if (row === undefined || row.type === "plan") {
        continue;
      }
      const goals = yield* sql<{ readonly id: number }>`
        SELECT id FROM goals WHERE thing_id = ${id} AND deleted_at IS NULL ORDER BY position, id
      `;
      if (goals.length > 0) {
        return yield* new GoalsRequirePlanError({
          thing_id: id,
          type: row.type,
          goal_ids: goals.map((goal) => goal.id),
        });
      }
    }
    // Invariant 2 collects: one retype can strand every task child at once.
    const stranded: Array<{ id: number; title: string }> = [];
    for (const id of [...checks.taskParent].toSorted(byId)) {
      const [row] = yield* sql<{
        readonly title: string;
        readonly type: string;
        readonly status: string;
      }>`
        SELECT title, type, status FROM things_live WHERE id = ${id}
      `;
      if (row === undefined || row.type !== "task" || row.status !== "open") {
        continue;
      }
      const [parents] = yield* sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM edges_live e
        JOIN things_live p ON p.id = e.target_id
        WHERE e.source_id = ${id} AND e.type = 'child_of'
          AND p.status NOT IN ('done', 'canceled') AND p.type IN ('plan', 'task')
      `;
      if ((parents?.n ?? 0) === 0) {
        stranded.push({ id, title: row.title });
      }
    }
    if (stranded.length > 0) {
      return yield* new TaskParentError({ tasks: stranded });
    }
  });

/**
 * Runs a write in one transaction and checks the type invariants against its
 * final state before committing; a failed check rolls the whole write back.
 * The things whose contents it changed get their digests refreshed with it.
 * Inside another write transaction it joins that one, and the checks run when
 * the outermost finishes. Every mutation runs inside one, which is what lets
 * `apply` batch several. After the outermost commits, it runs the
 * `CommitListener`, if there is one. A caller that wraps it in its own
 * `sql.withTransaction` runs the listener before that outer commit, so the
 * outermost transaction of a write should be this one.
 */
export const writeTransaction = <A, E, R>(
  program: Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  E | GoalsRequirePlanError | TaskParentError | SqlError,
  Exclude<R, PendingChecks> | SqlClient
> =>
  Effect.gen(function* () {
    const current = yield* Effect.serviceOption(PendingChecks);
    if (Option.isSome(current)) {
      return yield* Effect.provideService(program, PendingChecks, current.value);
    }
    const sql = yield* SqlClient;
    const checks = {
      goalType: new Set<ThingId>(),
      taskParent: new Set<ThingId>(),
      content: new Set<ThingId>(),
    };
    const result = yield* sql.withTransaction(
      Effect.gen(function* () {
        const result = yield* Effect.provideService(program, PendingChecks, checks);
        yield* checkInvariants(checks);
        yield* refreshDigests(checks.content);
        return result;
      }),
    );
    const listener = yield* Effect.serviceOption(CommitListener);
    if (Option.isSome(listener)) yield* listener.value.committed;
    return result;
  });
