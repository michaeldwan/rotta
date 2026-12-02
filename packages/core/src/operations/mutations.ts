import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { normalizeActor } from "../Actor.ts";
import { Caller } from "../Caller.ts";
import { EmptyUpdateError, OpenDescendantsError, UnachievedGoalsError } from "../errors.ts";
import { IdCounter } from "../IdCounter.ts";
import { type ActorId, recordActor } from "../model/actors.ts";
import { analyzeChildClosure, excludeNotes, thingRefs } from "../model/closure.ts";
import { createEdge, deleteEdge, liveChildOfParents } from "../model/edges.ts";
import {
  addGoal,
  approveGoals,
  authorGoals,
  deleteGoal,
  editGoal,
  goalStanding,
  stampOne,
} from "../model/goals.ts";
import type { EffectRecord, ThingRecord, ThingRef, ThingResult } from "../model/records.ts";
import { formatMs, now } from "../model/records.ts";
import { reparentNotes, type ReparentedNote } from "../model/reparentNotes.ts";
import {
  attachFrontier,
  attachGoals,
  attachProperties,
  getThing,
  loadThingRow,
  resolveThingId,
  toRecord,
} from "../model/things.ts";
import {
  registerChildTaskParentChecks,
  registerContentChange,
  registerGoalTypeCheck,
  registerTaskParentCheck,
} from "../model/transaction.ts";
import {
  isTerminal,
  normalizeTags,
  validateClosingMessage,
  validateProperties,
  validateSubtype,
} from "../model/validate.ts";
import {
  clearClaim,
  createComment,
  deleteComment,
  setProperties,
  tombstoneOwnedRows,
  tombstoneThing,
  touchThing,
} from "../model/writes.ts";
import type { ThingId } from "../ThingId.ts";
import type {
  AddCommentInput,
  AddGoalInput,
  ApproveGoalsInput,
  CloseInput,
  CreateInput,
  EdgeType,
  EditGoalInput,
  MoveInput,
  RemoveGoalInput,
  ReopenInput,
  Status,
  UpdateInput,
  Verdict,
} from "../tools/inputs.ts";

// The writes behind the write tools, each run inside a write transaction
// (they need PendingChecks) so apply can run several in one. Each validates
// what the tool's schema can't, resolves the ids it is given (apply replaces a
// $name with the id it stands for first), and returns the record the tool
// projects.

/**
 * The write's actor row (recorded when it is new), its parts, and its time. Run inside the write transaction.
 */
const writer = Effect.gen(function* () {
  const caller = yield* Caller;
  const parts = normalizeActor(caller.actor);
  return {
    actor: yield* recordActor(caller.actor),
    parts,
    at: yield* now,
  };
});

/**
 * Creates an open thing, filed under `parent` when one is given. A create that
 * names no type is a plan when it declares goals, else a note.
 */
export const createThing = (input: CreateInput) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    yield* validateSubtype(input.subtype ?? "");
    const tags = yield* normalizeTags(input.tags ?? []);
    const properties = input.properties ?? {};
    yield* validateProperties(properties, false);
    const parent = input.parent === undefined ? undefined : yield* resolveThingId(input.parent);

    const type = input.type ?? ((input.goals ?? []).length > 0 ? "plan" : "note");
    const subtype = input.subtype === undefined || input.subtype === "" ? null : input.subtype;

    const sql = yield* SqlClient;
    const id = yield* (yield* IdCounter).nextThingId;
    yield* sql`
      INSERT INTO things (id, type, status, title, body, subtype, tags, created_at, created_by, updated_at, updated_by)
      VALUES (${id}, ${type}, 'open', ${input.title}, ${input.body ?? ""}, ${subtype}, ${JSON.stringify(tags)},
              ${at}, ${actor}, ${at}, ${actor})
    `;
    yield* registerContentChange(id);
    yield* setProperties(id, properties, at, actor);
    yield* authorGoals(id, input.goals ?? [], at, actor);
    if (parent !== undefined) yield* createEdge(id, parent, "child_of", at, actor);
    // A task needs a parent, which a later op in the same apply may link.
    yield* registerTaskParentCheck(id);
    return { thing: yield* getThing(id), effects: [] } satisfies ThingResult;
  });

/** Replaces a thing's own child_of parents with dest, or with none for null. Returns the parents it removed. */
const reparentTo = (id: ThingId, dest: ThingId | null, at: number, actor: ActorId) =>
  Effect.gen(function* () {
    const parents = (yield* liveChildOfParents([id])).get(id) ?? [];
    const toRemove = parents.filter((p) => p !== dest);
    const alreadyParented = dest !== null && parents.includes(dest);
    if (toRemove.length === 0 && (dest === null || alreadyParented)) {
      return [];
    }
    const removed = yield* thingRefs(toRemove);
    for (const parent of toRemove) {
      yield* deleteEdge(id, parent, "child_of", at, actor);
    }
    if (dest !== null && !alreadyParented) {
      yield* createEdge(id, dest, "child_of", at, actor);
    }
    return removed;
  });

const isEmptyPatch = (patch: UpdateInput) =>
  patch.title === undefined &&
  patch.body === undefined &&
  patch.type === undefined &&
  patch.subtype === undefined &&
  patch.tags === undefined &&
  patch.properties === undefined;

/** The done gate on a plan: at least one goal, and every one achieved. */
const requireAchievedGoals = (id: ThingId) =>
  Effect.gen(function* () {
    const standing = yield* goalStanding(id);
    if (standing.count === 0 || standing.unachieved.length > 0) {
      return yield* new UnachievedGoalsError({
        thing_id: id,
        unachieved_goals: standing.unachieved,
      });
    }
  });

/**
 * Updates a thing's content: title, body, type, subtype, tags and properties.
 * Fields left out are left alone; properties merge key by key, and null clears
 * body or subtype or deletes a property. Retyping a done thing to a plan lands
 * a done plan, so it passes the same goal gate a close does.
 */
export const updateThing = (patch: UpdateInput) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    if (typeof patch.subtype === "string") yield* validateSubtype(patch.subtype);
    const tags = patch.tags === undefined ? undefined : yield* normalizeTags(patch.tags);
    yield* validateProperties(patch.properties ?? {}, true);

    const id = yield* resolveThingId(patch.id);
    const before = toRecord(yield* loadThingRow(id));
    if (isEmptyPatch(patch)) {
      return yield* new EmptyUpdateError({});
    }
    if (patch.type === "plan" && before.type !== "plan" && before.status === "done") {
      yield* requireAchievedGoals(id);
    }

    const sql = yield* SqlClient;
    const sets = [
      ...(patch.title === undefined ? [] : [sql`title = ${patch.title}`]),
      ...(patch.body === undefined ? [] : [sql`body = ${patch.body ?? ""}`]),
      ...(patch.type === undefined ? [] : [sql`type = ${patch.type}`]),
      ...(patch.subtype === undefined
        ? []
        : [
            sql`subtype = ${patch.subtype === null || patch.subtype === "" ? null : patch.subtype}`,
          ]),
      ...(tags === undefined ? [] : [sql`tags = ${JSON.stringify(tags)}`]),
      sql`updated_at = ${at}`,
      sql`updated_by = ${actor}`,
    ];
    yield* sql`UPDATE things SET ${sql.csv(sets)} WHERE id = ${id}`;
    if (patch.title !== undefined || patch.body !== undefined) yield* registerContentChange(id);
    yield* setProperties(id, patch.properties ?? {}, at, actor);

    // A retype puts both invariants in play, for the thing and for the tasks
    // it parents.
    if (patch.type !== undefined) {
      yield* registerGoalTypeCheck(id);
      yield* registerTaskParentCheck(id);
      yield* registerChildTaskParentChecks(id);
    }
    return { thing: yield* getThing(id), effects: [] } satisfies ThingResult;
  });

/**
 * Sets a thing's status: what close, reopen and the dashboard's close and reopen
 * do. A change to done or canceled needs a message, which lands as a comment
 * narrating the transition, as any message does, and drops any claim.
 * Canceling cascades: it cancels the open work (not the notes) inside the
 * closing subtree and leaves work held by a parent outside it. Done is refused
 * over open descendants (a task's open notes excepted) and, for a plan, until
 * it has goals and every one is achieved; `reparentNotesTo` moves open notes
 * out of the way first.
 */
export const setStatus = (
  id: ThingId,
  status: Status,
  message: string | undefined,
  reparentNotesTo?: number,
) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    yield* validateClosingMessage(status, message);
    const before = toRecord(yield* loadThingRow(id));

    // The sweep runs before the done gate counts open descendants, so the notes
    // it moves stop counting; a refused close rolls the moves back with it.
    let reparented: ReadonlyArray<ReparentedNote> = [];
    if (reparentNotesTo !== undefined) {
      reparented = yield* reparentNotes(id, reparentNotesTo, at, actor);
    }

    // A close accounts for the open work under the thing before anything moves.
    // Canceling cascades; done is refused over any open descendant, reachable
    // by child_of whatever holds it, except that a task closes over open notes
    // (they stay open for the plan above to review).
    let cascade: ReadonlyArray<ThingRef> = [];
    let preserved: ReadonlyArray<ThingRef> = [];
    if (isTerminal(status)) {
      const closure = yield* analyzeChildClosure(id);
      for (const boundary of closure.preservedBoundary) {
        yield* registerTaskParentCheck(boundary.id);
      }
      if (status === "canceled") {
        cascade = excludeNotes(closure.open);
        preserved = closure.preservedBoundary;
      } else {
        const open = before.type === "task" ? excludeNotes(closure.allOpen) : closure.allOpen;
        if (open.length > 0) {
          return yield* new OpenDescendantsError({
            open_descendants: open.map((d) => ({ id: d.id, title: d.title, status: d.status })),
          });
        }
      }
    }

    // A plan closes done only with at least one goal, every one achieved.
    // Re-asserting done on a done plan isn't a transition.
    if (status === "done" && before.type === "plan" && before.status !== "done") {
      yield* requireAchievedGoals(id);
    }

    const sql = yield* SqlClient;
    yield* sql`
      UPDATE things SET status = ${status}, updated_at = ${at}, updated_by = ${actor} WHERE id = ${id}
    `;
    // A status re-asserted at the value it already holds moves nothing the
    // task-parent invariant can see.
    if (status !== before.status) yield* registerTaskParentCheck(id);

    if ((message ?? "").trim() !== "") {
      yield* createComment(
        id,
        { body: message!, fromStatus: before.status, toStatus: status },
        at,
        actor,
      );
    }
    // A claim never outlives the work.
    if (isTerminal(status)) yield* clearClaim(id);

    const cascaded: Array<ThingRef> = [];
    for (const d of cascade) {
      yield* sql`
        UPDATE things SET status = 'canceled', updated_at = ${at}, updated_by = ${actor} WHERE id = ${d.id}
      `;
      yield* createComment(
        d.id,
        {
          body: `Canceled because ancestor #${id} was canceled.`,
          fromStatus: d.status,
          toStatus: "canceled",
        },
        at,
        actor,
      );
      yield* clearClaim(d.id);
      cascaded.push({ ...d, status: "canceled" });
    }

    const effects: Array<EffectRecord> = [
      ...reparented.map((record) => ({ relation: "reparented_note" as const, record })),
      ...cascaded.map((record) => ({ relation: "cascaded_descendant" as const, record })),
      ...preserved.map((record) => ({ relation: "preserved_boundary" as const, record })),
    ];
    return { thing: yield* getThing(id), effects } satisfies ThingResult;
  });

/** Closes a thing done or canceled, with the message that says why. */
export const closeThing = (input: CloseInput) =>
  Effect.gen(function* () {
    const id = yield* resolveThingId(input.id);
    return yield* setStatus(id, input.status, input.message, input.reparent_notes_to);
  });

/** Reopens a thing; a message lands as a comment narrating the change. */
export const reopenThing = (input: ReopenInput) =>
  Effect.gen(function* () {
    const id = yield* resolveThingId(input.id);
    return yield* setStatus(id, "open", input.message);
  });

/**
 * Makes `parent` the thing's only child_of parent, or, for null, removes every
 * parent. The effects name the parents it removed.
 */
export const moveThing = (input: MoveInput) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const id = yield* resolveThingId(input.id);
    const dest = input.parent === null ? null : yield* resolveThingId(input.parent);
    const removed = yield* reparentTo(id, dest, at, actor);
    yield* touchThing(id, at, actor);
    const effects: Array<EffectRecord> = removed.map((record) => ({
      relation: "removed_parent" as const,
      record,
    }));
    return { thing: yield* getThing(id), effects } satisfies ThingResult;
  });

/**
 * Deletes a thing: tombstones it and everything it owns, and cascades over the
 * child_of subtree it owns outright, terminal rows included. A descendant held
 * by a live parent outside that subtree survives, losing only its edge to the
 * deleted thing. Returns the thing as it was.
 */
export const deleteThing = (ref: number) =>
  Effect.gen(function* () {
    const { actor, parts, at } = yield* writer;
    const id = yield* resolveThingId(ref);
    const closure = yield* analyzeChildClosure(id);
    for (const boundary of closure.preservedBoundary) {
      yield* registerTaskParentCheck(boundary.id);
    }

    // The snapshot is read while the thing and its edges are still live; the
    // deletion is its latest update.
    const { updated_by: _before, ...row } = toRecord(yield* loadThingRow(id));
    const snapshot: ThingRecord = {
      ...row,
      updated_at: formatMs(at),
      ...(parts === undefined ? {} : { updated_by: parts }),
    };
    yield* attachProperties([snapshot]);
    yield* attachGoals([snapshot]);
    yield* attachFrontier([snapshot]);

    const sql = yield* SqlClient;
    yield* sql`
      UPDATE things SET deleted_at = ${at}, deleted_by = ${actor}, updated_at = ${at}, updated_by = ${actor}
      WHERE id = ${id} AND deleted_at IS NULL
    `;
    yield* tombstoneOwnedRows(id, at, actor);
    for (const d of closure.eligible) {
      yield* tombstoneThing(d.id, at, actor);
    }
    const effects: Array<EffectRecord> = [
      ...closure.eligible.map((record) => ({ relation: "cascaded_descendant" as const, record })),
      ...closure.preservedBoundary.map((record) => ({
        relation: "preserved_boundary" as const,
        record,
      })),
    ];
    return { thing: snapshot, effects } satisfies ThingResult;
  });

/** Links two live things. */
export const linkThings = (source: number, target: number, type: EdgeType) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const sourceId = yield* resolveThingId(source);
    const targetId = yield* resolveThingId(target);
    return yield* createEdge(sourceId, targetId, type, at, actor);
  });

/** Removes the live edge between two things. */
export const unlinkThings = (source: number, target: number, type: EdgeType) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const sourceId = yield* resolveThingId(source);
    const targetId = yield* resolveThingId(target);
    return yield* deleteEdge(sourceId, targetId, type, at, actor);
  });

/** Homes a comment on a live thing, and records the write on the thing. */
export const commentOn = (input: AddCommentInput) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const id = yield* resolveThingId(input.id);
    const comment = yield* createComment(
      id,
      { ...(input.title === undefined ? {} : { title: input.title }), body: input.body ?? "" },
      at,
      actor,
    );
    yield* touchThing(id, at, actor);
    return comment;
  });

/** Deletes a live comment, returning it as it was, and records the write on its thing. */
export const uncomment = (id: number) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const comment = yield* deleteComment(id, at, actor);
    yield* touchThing(comment.thing_id, at, actor);
    return comment;
  });

/**
 * Runs a goal write on a live thing and records it as the thing's latest
 * update, returning the thing.
 */
const onGoals = <E, R>(
  ref: number,
  write: (id: ThingId, at: number, actor: ActorId) => Effect.Effect<unknown, E, R>,
) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const id = yield* resolveThingId(ref);
    yield* write(id, at, actor);
    yield* touchThing(id, at, actor);
    return { thing: yield* getThing(id), effects: [] } satisfies ThingResult;
  });

/** Adds a goal to a plan. */
export const addGoalTo = (input: AddGoalInput) =>
  onGoals(input.id, (id, at, actor) =>
    addGoal(
      id,
      {
        outcome: input.outcome,
        verification: input.verification,
        ...(input.position === undefined ? {} : { position: input.position }),
      },
      at,
      actor,
    ),
  );

/** Edits a plan's goal. */
export const editGoalOf = (input: EditGoalInput) =>
  onGoals(input.id, (id, at, actor) => {
    const { id: _id, goal, ...edit } = input;
    return editGoal(id, goal, edit, at, actor);
  });

/** Removes a plan's goal. */
export const removeGoalOf = (input: RemoveGoalInput) =>
  onGoals(input.id, (id, at, actor) => deleteGoal(id, input.goal, at, actor));

/**
 * Approves a plan's named goals, or every one awaiting approval, returning the
 * plan and the goals it skipped.
 */
export const approveGoalsOf = (input: ApproveGoalsInput) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const id = yield* resolveThingId(input.id);
    const skipped = yield* approveGoals(id, input.goals, input.reason ?? "", at, actor);
    yield* touchThing(id, at, actor);
    return { thing: yield* getThing(id), effects: [], skipped };
  });

/**
 * Records a verdict on a plan's goal: rejected with a reason, or achieved or
 * unmet with evidence. An unmet verdict on a done plan reopens it.
 */
export const stampGoalOf = (
  input: { readonly id: number; readonly goal: number },
  verdict: Exclude<Verdict, "approved">,
  description: string,
) =>
  onGoals(input.id, (id, at, actor) => stampOne(id, input.goal, verdict, description, at, actor));
