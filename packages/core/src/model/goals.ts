import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { contentDigest } from "../contentDigest.ts";
import { ValidationError } from "../errors.ts";
import type { ThingId } from "../ThingId.ts";
import type { GoalDeclaration, Verdict } from "../tools/inputs.ts";
import type { GoalState, SkippedGoal } from "../tools/outputs.ts";
import { registerContentChange, registerGoalTypeCheck } from "./transaction.ts";
import type { ActorId } from "./actors.ts";

// Goal writes: declaring a new thing's goals, and the goal tools' writes on
// the live ones (add, edit, reorder, remove, stamp).
//
// A goal is numbered within its thing: the next number is one past the highest
// the thing has ever used, deleted goals included, so a number is never reused.
// position is the display order. Writes keep a thing's live positions
// contiguous from 1; reads rank by (position, id), so stored duplicates or gaps
// from elsewhere still read contiguous.
//
// Each runs inside the caller's write transaction and registers the goal-type
// invariant (live goals imply a plan) for the thing it touches. One that adds,
// removes, reorders or rewords a goal also registers the thing's content
// change, since its digest covers the outcomes in order.

interface GoalRank {
  readonly id: number;
  readonly position: number;
}

/** The thing's live goals in display order, with their stored positions. */
const liveGoalsRanked = (thing: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return yield* sql<GoalRank>`
      SELECT id, position FROM goals
      WHERE thing_id = ${thing} AND deleted_at IS NULL
      ORDER BY position, id
    `;
  });

/** The number the thing's next goal takes: one past any it has had. */
const nextGoalId = (thing: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ readonly next: number }>`
      SELECT COALESCE(MAX(id), 0) + 1 AS next FROM goals WHERE thing_id = ${thing}
    `;
    return row!.next;
  });

/** One past the highest live position: where an appended goal lands. */
const nextGoalPosition = (thing: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ readonly next: number }>`
      SELECT COALESCE(MAX(position), 0) + 1 AS next FROM goals
      WHERE thing_id = ${thing} AND deleted_at IS NULL
    `;
    return row!.next;
  });

const insertGoal = (
  thing: ThingId,
  goal: { readonly outcome: string; readonly verification: string },
  position: number,
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    yield* registerContentChange(thing);
    const sql = yield* SqlClient;
    const id = yield* nextGoalId(thing);
    const digest = yield* contentDigest(goal.outcome, goal.verification);
    yield* sql`
      INSERT INTO goals (thing_id, id, outcome, verification, position, content_digest,
                         created_at, created_by, updated_at, updated_by)
      VALUES (${thing}, ${id}, ${goal.outcome}, ${goal.verification}, ${position}, ${digest},
              ${at}, ${actor}, ${at}, ${actor})
    `;
    return id;
  });

const goalField = (index: number, name: string) => `goals[${index}].${name}`;

const isBlank = (text: string) => text.trim() === "";

const validatePosition = (position: number, max: number, field: string) =>
  position >= 1 && position <= max
    ? Effect.void
    : Effect.fail(new ValidationError({ field, reason: `must be between 1 and ${max}` }));

/**
 * The order a create's goals are written in: by position where one is given,
 * else payload order. Each entry sorts on its position, or its 1-based index
 * when it has none, and ties keep payload order, so the written positions come
 * out contiguous from 1 whatever values were supplied.
 */
const declarationOrder = (goals: ReadonlyArray<GoalDeclaration>) =>
  goals
    .map((goal, index) => ({ goal, key: goal.position ?? index + 1, index }))
    .toSorted((a, b) => a.key - b.key || a.index - b.index)
    .map((entry) => entry.goal);

/**
 * Declares a new thing's goals at positions 1..N, in payload order unless
 * positions are given. The input schema admits no id, stamp or remove here:
 * those name a goal that already exists.
 */
export const authorGoals = (
  thing: ThingId,
  goals: ReadonlyArray<GoalDeclaration>,
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    yield* registerGoalTypeCheck(thing);
    for (const [index, goal] of goals.entries()) {
      if (isBlank(goal.outcome) || isBlank(goal.verification)) {
        return yield* new ValidationError({
          field: `${goalField(index, "outcome")},${goalField(index, "verification")}`,
          reason: "a goal needs a non-blank outcome and verification",
        });
      }
    }
    for (const [index, goal] of declarationOrder(goals).entries()) {
      yield* insertGoal(thing, goal, index + 1, at, actor);
    }
  });

/** Refuses a goal number that names no live goal of the thing. */
const requireLiveGoal = (thing: ThingId, id: number, field: string) =>
  Effect.gen(function* () {
    const live = (yield* liveGoalsRanked(thing)).some((goal) => goal.id === id);
    if (!live) {
      return yield* new ValidationError({
        field,
        reason: `#${thing} has no goal ${id}`,
      });
    }
  });

/**
 * Adds a declared goal to a thing, at the end or at the position given,
 * shifting the goals from there down.
 */
export const addGoal = (
  thing: ThingId,
  goal: { readonly outcome: string; readonly verification: string; readonly position?: number },
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    yield* registerGoalTypeCheck(thing);
    if (isBlank(goal.outcome) || isBlank(goal.verification)) {
      return yield* new ValidationError({
        field: "outcome,verification",
        reason: "a goal needs a non-blank outcome and verification",
      });
    }
    let position = yield* nextGoalPosition(thing);
    if (goal.position !== undefined) {
      yield* validatePosition(goal.position, position, "position");
      const sql = yield* SqlClient;
      yield* sql`
        UPDATE goals SET position = position + 1, updated_at = ${at}, updated_by = ${actor}
        WHERE thing_id = ${thing} AND deleted_at IS NULL AND position >= ${goal.position}
      `;
      position = goal.position;
    }
    return yield* insertGoal(thing, goal, position, at, actor);
  });

/**
 * Edits a live goal in place: its outcome, verification or position. A prose
 * edit returns it to declared (its digest no longer matches the latest stamp);
 * a position-only edit keeps its approval. An edit that names nothing to
 * change is refused.
 */
export const editGoal = (
  thing: ThingId,
  id: number,
  edit: { readonly outcome?: string; readonly verification?: string; readonly position?: number },
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    yield* requireLiveGoal(thing, id, "goal");
    const edits = edit.outcome !== undefined || edit.verification !== undefined;
    if (!edits && edit.position === undefined) {
      return yield* new ValidationError({
        reason: "nothing to change: give an outcome, a verification or a position",
      });
    }
    if (edit.outcome !== undefined && isBlank(edit.outcome)) {
      return yield* new ValidationError({ field: "outcome", reason: "must not be blank" });
    }
    if (edit.verification !== undefined && isBlank(edit.verification)) {
      return yield* new ValidationError({ field: "verification", reason: "must not be blank" });
    }
    yield* registerGoalTypeCheck(thing);
    if (edit.position !== undefined) {
      yield* reorderGoal(thing, id, edit.position, "position", at, actor);
    }
    if (edits) {
      yield* editGoalText(thing, id, edit, at, actor);
    }
  });

/** Removes a live goal, closing the gap it leaves in the order. */
export const deleteGoal = (thing: ThingId, id: number, at: number, actor: ActorId) =>
  Effect.gen(function* () {
    yield* requireLiveGoal(thing, id, "goal");
    yield* registerGoalTypeCheck(thing);
    yield* removeGoal(thing, id, at, actor);
  });

/** Records a verdict on one live goal: reject_goal, mark_goal_achieved and mark_goal_unmet. */
export const stampOne = (
  thing: ThingId,
  id: number,
  verdict: Verdict,
  description: string,
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    yield* requireLiveGoal(thing, id, "goal");
    yield* registerGoalTypeCheck(thing);
    yield* stampGoal(thing, id, verdict, description, at, actor);
  });

/**
 * Approves the named goals, each live, named once and not achieved, or, when
 * none are named, every goal awaiting approval: not approved, not achieved,
 * and not rejected since its text last changed. Returns the goals it skipped
 * and why; naming goals skips none. A thing with no goals has nothing to
 * approve, and is refused.
 */
export const approveGoals = (
  thing: ThingId,
  ids: ReadonlyArray<number> | undefined,
  description: string,
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    // rejected: the latest stamp is a rejection bound to the goal's current
    // text. An edit after the rejection changes the digest, so the revised
    // goal awaits approval again.
    const goals = yield* sql<{
      readonly id: number;
      readonly state: GoalState;
      readonly rejected: number | null;
    }>`
      SELECT gc.id, gc.state, (s.verdict = 'rejected' AND s.bound_digest = g.content_digest) AS rejected
      FROM goals_current gc
      JOIN goals g ON g.thing_id = gc.thing_id AND g.id = gc.id
      LEFT JOIN stamps s ON s.id = (
        SELECT latest.id FROM stamps latest
        WHERE latest.thing_id = g.thing_id AND latest.goal_id = g.id AND latest.deleted_at IS NULL
        ORDER BY latest.id DESC
        LIMIT 1
      )
      WHERE gc.thing_id = ${thing}
      ORDER BY gc.position, gc.id
    `;
    if (goals.length === 0) {
      return yield* new ValidationError({
        field: "id",
        reason: `#${thing} has no goals to approve: add one with add_goal`,
      });
    }
    const live = new Map(goals.map((goal) => [goal.id, goal]));
    const seen = new Set<number>();
    for (const [index, id] of (ids ?? []).entries()) {
      if (!live.has(id)) {
        return yield* new ValidationError({
          field: `goals[${index}]`,
          reason: `#${thing} has no goal ${id}`,
        });
      }
      if (live.get(id)!.state === "achieved") {
        return yield* new ValidationError({
          field: `goals[${index}]`,
          reason: `goal ${id} is already achieved: record a failed check with mark_goal_unmet`,
        });
      }
      if (seen.has(id)) {
        return yield* new ValidationError({
          field: `goals[${index}]`,
          reason: `goal ${id} is named more than once`,
        });
      }
      seen.add(id);
    }
    const approving: Array<number> = [];
    const skipped: Array<SkippedGoal> = [];
    for (const goal of ids === undefined ? goals : []) {
      if (goal.state !== "declared") {
        skipped.push({ id: goal.id, reason: goal.state });
      } else if (goal.rejected === 1) {
        skipped.push({ id: goal.id, reason: "rejected" });
      } else {
        approving.push(goal.id);
      }
    }
    yield* registerGoalTypeCheck(thing);
    for (const id of ids ?? approving) {
      yield* stampGoal(thing, id, "approved", description, at, actor);
    }
    return skipped;
  });

/** Rewrites a goal's outcome and/or verification, and its digest over the text as it now stands. */
const editGoalText = (
  thing: ThingId,
  id: number,
  edit: { readonly outcome?: string; readonly verification?: string },
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    yield* registerContentChange(thing);
    const sql = yield* SqlClient;
    const [current] = yield* sql<{ readonly outcome: string; readonly verification: string }>`
      SELECT outcome, verification FROM goals WHERE thing_id = ${thing} AND id = ${id}
    `;
    const outcome = edit.outcome ?? current!.outcome;
    const verification = edit.verification ?? current!.verification;
    const digest = yield* contentDigest(outcome, verification);
    yield* sql`
      UPDATE goals SET outcome = ${outcome}, verification = ${verification}, content_digest = ${digest},
        updated_at = ${at}, updated_by = ${actor}
      WHERE thing_id = ${thing} AND id = ${id}
    `;
  });

/** Removes a goal and closes the gap it leaves in the stored order. */
const removeGoal = (thing: ThingId, id: number, at: number, actor: ActorId) =>
  Effect.gen(function* () {
    yield* registerContentChange(thing);
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ readonly position: number }>`
      UPDATE goals SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE thing_id = ${thing} AND id = ${id} AND deleted_at IS NULL
      RETURNING position
    `;
    yield* sql`
      UPDATE goals SET position = position - 1, updated_at = ${at}, updated_by = ${actor}
      WHERE thing_id = ${thing} AND deleted_at IS NULL AND position > ${row!.position}
    `;
  });

/**
 * Moves a goal to a display position (1..N, the rank a reader sees) and
 * renumbers the thing's live goals 1..N in the new order, writing only the rows
 * whose stored position changes.
 */
const reorderGoal = (
  thing: ThingId,
  id: number,
  position: number,
  field: string,
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    yield* registerContentChange(thing);
    const ranked = yield* liveGoalsRanked(thing);
    yield* validatePosition(position, ranked.length, field);
    const current = ranked.findIndex((goal) => goal.id === id);
    if (current === position - 1) return;
    const order = ranked.filter((goal) => goal.id !== id);
    order.splice(position - 1, 0, ranked[current]!);
    const sql = yield* SqlClient;
    for (const [index, goal] of order.entries()) {
      if (goal.position === index + 1) continue;
      yield* sql`
        UPDATE goals SET position = ${index + 1}, updated_at = ${at}, updated_by = ${actor}
        WHERE thing_id = ${thing} AND id = ${goal.id}
      `;
    }
  });

/**
 * Records a verdict on a live goal, bound to the goal's current digest.
 * approved and achieved bless the goal forward, so they need both halves of it
 * non-blank. An unmet stamp on a done plan reopens it: the plan could only
 * close while every goal read achieved, and a failed check says one no longer
 * does. A canceled plan stays canceled.
 */
const stampGoal = (
  thing: ThingId,
  id: number,
  verdict: Verdict,
  description: string,
  at: number,
  actor: ActorId,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [goal] = yield* sql<{
      readonly outcome: string;
      readonly verification: string;
      readonly content_digest: Uint8Array;
    }>`
      SELECT outcome, verification, content_digest FROM goals
      WHERE thing_id = ${thing} AND id = ${id} AND deleted_at IS NULL
    `;
    if (verdict === "approved" || verdict === "achieved") {
      const blank = [
        ...(isBlank(goal!.outcome) ? ["outcome"] : []),
        ...(isBlank(goal!.verification) ? ["verification"] : []),
      ];
      if (blank.length > 0) {
        return yield* new ValidationError({
          field: "verdict",
          reason: `cannot stamp "${verdict}": goal has a blank ${blank.join(" and a blank ")}`,
        });
      }
    }
    yield* sql`
      INSERT INTO stamps (thing_id, goal_id, verdict, description, bound_digest, created_at, created_by)
      VALUES (${thing}, ${id}, ${verdict}, ${description}, ${goal!.content_digest}, ${at}, ${actor})
    `;
    if (verdict === "unmet") {
      yield* sql`
        UPDATE things SET status = 'open', updated_at = ${at}, updated_by = ${actor}
        WHERE id = ${thing} AND type = 'plan' AND status = 'done'
      `;
    }
  });

/** A goal the done gate reports as not achieved. */
export interface UnachievedGoal {
  readonly id: number;
  readonly outcome: string;
  readonly state: GoalState;
}

/**
 * How many live goals the thing has, and those not achieved, in display order:
 * what the done gate on a plan reads.
 */
export const goalStanding = (thing: ThingId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const goals = yield* sql<UnachievedGoal>`
      SELECT id, outcome, state FROM goals_current WHERE thing_id = ${thing} ORDER BY position, id
    `;
    return {
      count: goals.length,
      unachieved: goals
        .filter((goal) => goal.state !== "achieved")
        .map((goal) => ({ id: goal.id, outcome: goal.outcome, state: goal.state })),
    };
  });
