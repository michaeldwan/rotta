import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { contentDigest } from "../contentDigest.ts";
import { ValidationError } from "../errors.ts";
import type { ThingId } from "../ThingId.ts";
import type { GoalDeclaration, GoalMerge, Verdict } from "../tools/inputs.ts";
import type { GoalState } from "../tools/outputs.ts";
import { registerGoalTypeCheck } from "./transaction.ts";

// Goal writes: declaring a new thing's goals, and merging an update's goal
// entries into the live ones (edit, append, reorder, remove, stamp). Ported
// from Go's internal/db/goal.go and stamp.go.
//
// A goal is numbered within its thing: the next number is one past the highest
// the thing has ever used, deleted goals included, so a number is never reused.
// position is the display order. Writes keep a thing's live positions
// contiguous from 1; reads rank by (position, id), so stored duplicates or gaps
// from elsewhere still read contiguous.
//
// Both entries run inside the caller's write transaction and register the
// goal-type invariant (live goals imply a plan) for the thing they touch.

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
  actor: string,
) =>
  Effect.gen(function* () {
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

const goalField = (index: number, name: string) => `goals.${index}.${name}`;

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
  actor: string,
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

/** Reads the goal number an entry names: 3, "3" or "#3". */
const parseGoalId = (ref: string | number) => {
  if (typeof ref === "number") return Number.isInteger(ref) && ref > 0 ? ref : undefined;
  const text = ref.trim();
  const digits = text.startsWith("#") ? text.slice(1) : text;
  return /^[0-9]+$/.test(digits) && Number(digits) > 0 ? Number(digits) : undefined;
};

/**
 * Merges an update's goal entries into the thing's live goals, in order:
 *
 * - no id: append a declared goal (outcome and verification required), at the
 *   end or at the position given, shifting the goals from there down;
 * - id and remove: remove that goal, closing the gap it leaves;
 * - id with outcome, verification or position: edit it in place. A prose edit
 *   returns it to declared (its digest no longer matches the latest stamp); a
 *   position-only edit keeps its approval;
 * - id with stamp: record a verdict, after any edit in the same entry, so it
 *   binds the edited text.
 *
 * An id that names no live goal of this thing, a goal named twice, a bare id,
 * and remove with anything else are refused. An empty list changes nothing and
 * registers nothing.
 */
export const reconcileGoals = (
  thing: ThingId,
  entries: ReadonlyArray<GoalMerge>,
  at: number,
  actor: string,
) =>
  Effect.gen(function* () {
    if (entries.length === 0) return;
    yield* registerGoalTypeCheck(thing);
    const live = new Set((yield* liveGoalsRanked(thing)).map((goal) => goal.id));
    const seen = new Set<number>();
    for (const [index, entry] of entries.entries()) {
      if (entry.id === undefined) {
        yield* appendGoal(thing, entry, index, at, actor);
        continue;
      }
      const field = goalField(index, "id");
      const id = parseGoalId(entry.id);
      if (id === undefined || !live.has(id)) {
        return yield* new ValidationError({
          field,
          reason: `unknown goal id ${JSON.stringify(entry.id)} on this thing`,
        });
      }
      if (seen.has(id)) {
        return yield* new ValidationError({
          field,
          reason: `goal id ${id} named more than once in one payload`,
        });
      }
      seen.add(id);
      yield* applyToGoal(thing, id, entry, index, at, actor);
    }
  });

const appendGoal = (thing: ThingId, entry: GoalMerge, index: number, at: number, actor: string) =>
  Effect.gen(function* () {
    if (entry.remove === true) {
      return yield* new ValidationError({
        field: goalField(index, "remove"),
        reason: "requires an id (there is no goal to remove without one)",
      });
    }
    if (entry.stamp !== undefined) {
      return yield* new ValidationError({
        field: goalField(index, "stamp"),
        reason: "requires an id (stamp an existing goal, not a fresh append)",
      });
    }
    if (
      entry.outcome === undefined ||
      entry.verification === undefined ||
      isBlank(entry.outcome) ||
      isBlank(entry.verification)
    ) {
      return yield* new ValidationError({
        field: `${goalField(index, "outcome")},${goalField(index, "verification")}`,
        reason: "an appended goal needs a non-blank outcome and verification",
      });
    }
    let position = yield* nextGoalPosition(thing);
    if (entry.position !== undefined) {
      yield* validatePosition(entry.position, position, goalField(index, "position"));
      const sql = yield* SqlClient;
      yield* sql`
        UPDATE goals SET position = position + 1, updated_at = ${at}, updated_by = ${actor}
        WHERE thing_id = ${thing} AND deleted_at IS NULL AND position >= ${entry.position}
      `;
      position = entry.position;
    }
    yield* insertGoal(
      thing,
      { outcome: entry.outcome, verification: entry.verification },
      position,
      at,
      actor,
    );
  });

const applyToGoal = (
  thing: ThingId,
  id: number,
  entry: GoalMerge,
  index: number,
  at: number,
  actor: string,
) =>
  Effect.gen(function* () {
    const edits = entry.outcome !== undefined || entry.verification !== undefined;
    const moves = entry.position !== undefined;
    if (entry.remove === true) {
      if (edits || moves || entry.stamp !== undefined) {
        return yield* new ValidationError({
          field: goalField(index, "remove"),
          reason: "remove is exclusive; drop the other fields on this entry",
        });
      }
      return yield* removeGoal(thing, id, at, actor);
    }
    if (!edits && !moves && entry.stamp === undefined) {
      return yield* new ValidationError({
        field: goalField(index, "id"),
        reason:
          "an id-only entry mutates nothing; add outcome/verification, position, stamp, or remove",
      });
    }
    if (entry.outcome !== undefined && isBlank(entry.outcome)) {
      return yield* new ValidationError({
        field: goalField(index, "outcome"),
        reason: "outcome must not be blank",
      });
    }
    if (entry.verification !== undefined && isBlank(entry.verification)) {
      return yield* new ValidationError({
        field: goalField(index, "verification"),
        reason: "verification must not be blank",
      });
    }
    if (entry.position !== undefined) {
      yield* reorderGoal(thing, id, entry.position, goalField(index, "position"), at, actor);
    }
    if (edits) {
      yield* editGoalText(thing, id, entry, at, actor);
    }
    if (entry.stamp !== undefined) {
      yield* stampGoal(thing, id, entry.stamp.verdict, entry.stamp.description ?? "", at, actor);
    }
  });

/** Rewrites a goal's outcome and/or verification, and its digest over the text as it now stands. */
const editGoalText = (thing: ThingId, id: number, entry: GoalMerge, at: number, actor: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const [current] = yield* sql<{ readonly outcome: string; readonly verification: string }>`
      SELECT outcome, verification FROM goals WHERE thing_id = ${thing} AND id = ${id}
    `;
    const outcome = entry.outcome ?? current!.outcome;
    const verification = entry.verification ?? current!.verification;
    const digest = yield* contentDigest(outcome, verification);
    yield* sql`
      UPDATE goals SET outcome = ${outcome}, verification = ${verification}, content_digest = ${digest},
        updated_at = ${at}, updated_by = ${actor}
      WHERE thing_id = ${thing} AND id = ${id}
    `;
  });

/** Removes a goal and closes the gap it leaves in the stored order. */
const removeGoal = (thing: ThingId, id: number, at: number, actor: string) =>
  Effect.gen(function* () {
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
  actor: string,
) =>
  Effect.gen(function* () {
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
  actor: string,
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
