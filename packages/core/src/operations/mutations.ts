import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { Caller } from "../Caller.ts";
import { EmptyUpdateError, OpenDescendantsError, UnachievedGoalsError } from "../errors.ts";
import { IdCounter } from "../IdCounter.ts";
import { analyzeChildClosure, excludeNotes, thingRefs } from "../model/closure.ts";
import { createEdge, deleteEdge, liveChildOfParents } from "../model/edges.ts";
import { authorGoals, goalStanding, reconcileGoals } from "../model/goals.ts";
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
  removeComments,
  setProperties,
  tombstoneOwnedRows,
  tombstoneThing,
} from "../model/writes.ts";
import type { ThingId } from "../ThingId.ts";
import type {
  CommentInput,
  EdgeType,
  NewInput,
  ThingRefInput,
  UpdateInput,
} from "../tools/inputs.ts";

// The writes behind new, update, delete, link, unlink and comment, each run
// inside a write transaction (they need PendingChecks) so apply can run several
// in one. Each validates what the tool's schema can't, resolves the ids it is
// given (apply replaces a $name with the id it stands for first), and returns
// the record the tool projects.

/** What `new` takes, less `fields`. */
export type NewFields = Omit<NewInput, "fields">;
/** What `update` takes, less `fields`. */
export type UpdateFields = Omit<UpdateInput, "fields">;

const writer = Effect.gen(function* () {
  const caller = yield* Caller;
  return { actor: caller.actor, agent: caller.agent, at: yield* now };
});

/** Creates a thing. */
export const createThing = (input: NewFields) =>
  Effect.gen(function* () {
    const { actor, agent, at } = yield* writer;
    yield* validateSubtype(input.subtype ?? "");
    const tags = yield* normalizeTags(input.tags ?? []);
    const properties = input.properties ?? {};
    yield* validateProperties(properties, false);
    yield* validateClosingMessage(input.status, input.message);

    const status = input.status ?? "open";
    // A create that names no type is a plan when it declares goals, else a
    // note: the one place the tool picks a type.
    const type = input.type ?? ((input.goals ?? []).length > 0 ? "plan" : "note");
    const subtype = input.subtype === undefined || input.subtype === "" ? null : input.subtype;

    const sql = yield* SqlClient;
    const id = yield* (yield* IdCounter).nextThingId;
    yield* sql`
      INSERT INTO things (id, type, status, title, body, subtype, tags, created_at, created_by, updated_at, updated_by)
      VALUES (${id}, ${type}, ${status}, ${input.title}, ${input.body ?? ""}, ${subtype}, ${JSON.stringify(tags)},
              ${at}, ${actor}, ${at}, ${actor})
    `;
    yield* setProperties(
      id,
      agent === undefined || "agent" in properties ? properties : { ...properties, agent },
      at,
      actor,
    );
    yield* authorGoals(id, input.goals ?? [], at, actor);
    // A plan lands done only as update lets one close: with at least one goal,
    // every one achieved. new can't stamp goals, so filing a finished plan is an
    // apply that creates it open, stamps its goals and then closes it.
    if (status === "done" && type === "plan") {
      const standing = yield* goalStanding(id);
      if (standing.count === 0 || standing.unachieved.length > 0) {
        // No thing_id: the refusal rolls the create back, so the id names nothing.
        return yield* new UnachievedGoalsError({ unachieved_goals: standing.unachieved });
      }
    }
    // A create that lands closed narrates it like an update does. A message on
    // an open create narrates no transition, so it is dropped.
    if (isTerminal(status) && (input.message ?? "").trim() !== "") {
      yield* createComment(id, { body: input.message!, toStatus: status }, at, actor);
    }
    // A task needs a parent, which a later op in the same apply may link.
    yield* registerTaskParentCheck(id);
    return { thing: yield* getThing(id), effects: [] } satisfies ThingResult;
  });

/** Replaces a thing's own child_of parents with dest, or with none for null. Returns the parents it removed. */
const reparentTo = (id: ThingId, dest: ThingId | null, at: number, actor: string) =>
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

const isEmptyPatch = (patch: UpdateFields) =>
  patch.title === undefined &&
  patch.body === undefined &&
  patch.status === undefined &&
  patch.type === undefined &&
  patch.subtype === undefined &&
  patch.tags === undefined &&
  patch.properties === undefined &&
  patch.goals === undefined &&
  patch.comments === undefined &&
  patch.reparent_notes_to === undefined &&
  patch.reparent_to === undefined;

/**
 * Updates a thing. Fields left out are left alone; properties merge key by key.
 * A change to done or canceled needs a message, which lands as a comment
 * narrating the transition, and drops any claim. Canceling cascades: it cancels
 * the open work (not the notes) inside the closing subtree and leaves work held
 * by a parent outside it. Done is refused over open descendants (a task's open
 * notes excepted) and, for a plan, until it has goals and every one is
 * achieved; reparent_notes_to moves open notes out of the way first.
 */
export const updateThing = (patch: UpdateFields) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    if (typeof patch.subtype === "string") yield* validateSubtype(patch.subtype);
    const tags = patch.tags === undefined ? undefined : yield* normalizeTags(patch.tags);
    yield* validateProperties(patch.properties ?? {}, true);
    yield* validateClosingMessage(patch.status, patch.message);

    const id = yield* resolveThingId(patch.id);
    const before = toRecord(yield* loadThingRow(id));
    if (isEmptyPatch(patch)) {
      return yield* new EmptyUpdateError({});
    }
    const status = patch.status ?? before.status;
    // The type the write lands on: the gates below judge where it ends up.
    const type = patch.type ?? before.type;

    if (patch.goals !== undefined) yield* reconcileGoals(id, patch.goals, at, actor);
    if (patch.comments !== undefined) yield* removeComments(id, patch.comments, at, actor);
    // The sweep runs before the done gate counts open descendants, so the notes
    // it moves stop counting; a refused close rolls the moves back with it.
    let reparented: ReadonlyArray<ReparentedNote> = [];
    if (patch.reparent_notes_to !== undefined) {
      reparented = yield* reparentNotes(id, patch.reparent_notes_to, at, actor);
    }
    let removedParents: ReadonlyArray<ThingRef> = [];
    if (patch.reparent_to !== undefined) {
      const dest =
        patch.reparent_to === null ? null : yield* resolveThingId(patch.reparent_to, "reparent_to");
      removedParents = yield* reparentTo(id, dest, at, actor);
    }

    // A close accounts for the open work under the thing before anything moves.
    // Canceling cascades; done is refused over any open descendant, reachable
    // by child_of whatever holds it, except that a task closes over open notes
    // (they stay open for the plan above to review).
    let cascade: ReadonlyArray<ThingRef> = [];
    let preserved: ReadonlyArray<ThingRef> = [];
    if (patch.status !== undefined && isTerminal(status)) {
      const closure = yield* analyzeChildClosure(id);
      for (const boundary of closure.preservedBoundary) {
        yield* registerTaskParentCheck(boundary.id);
      }
      if (status === "canceled") {
        cascade = excludeNotes(closure.open);
        preserved = closure.preservedBoundary;
      } else {
        const open = type === "task" ? excludeNotes(closure.allOpen) : closure.allOpen;
        if (open.length > 0) {
          return yield* new OpenDescendantsError({
            open_descendants: open.map((d) => ({ id: d.id, title: d.title, status: d.status })),
          });
        }
      }
    }

    const sql = yield* SqlClient;

    // A plan closes done only with at least one goal, every one achieved, read
    // after this write's goal merge. A write that lands a done plan is gated
    // unless the thing already was one: re-asserting done on a done plan isn't
    // a transition, unless this write's goals reopened it (an unmet stamp), and
    // retyping a done note or task to a plan is one.
    const [stored] = yield* sql<{ readonly status: string; readonly type: string }>`
      SELECT status, type FROM things_live WHERE id = ${id}
    `;
    const landsDonePlan = (patch.status ?? stored!.status) === "done" && type === "plan";
    if (landsDonePlan && !(stored!.status === "done" && stored!.type === "plan")) {
      const standing = yield* goalStanding(id);
      if (standing.count === 0 || standing.unachieved.length > 0) {
        return yield* new UnachievedGoalsError({
          thing_id: id,
          unachieved_goals: standing.unachieved,
        });
      }
    }

    const sets = [
      ...(patch.title === undefined ? [] : [sql`title = ${patch.title}`]),
      ...(patch.body === undefined ? [] : [sql`body = ${patch.body ?? ""}`]),
      ...(patch.status === undefined ? [] : [sql`status = ${patch.status}`]),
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
    yield* setProperties(id, patch.properties ?? {}, at, actor);

    // Register the invariants this patch put in play. A status re-asserted at
    // the value it already holds moves nothing invariant 2 can see.
    if (patch.type !== undefined) yield* registerGoalTypeCheck(id);
    if (
      patch.type !== undefined ||
      (patch.status !== undefined && patch.status !== before.status)
    ) {
      yield* registerTaskParentCheck(id);
    }
    if (patch.type !== undefined) yield* registerChildTaskParentChecks(id);

    if (patch.status !== undefined && (patch.message ?? "").trim() !== "") {
      yield* createComment(
        id,
        { body: patch.message!, fromStatus: before.status, toStatus: status },
        at,
        actor,
      );
    }
    // A claim never outlives the work.
    if (patch.status !== undefined && isTerminal(status)) yield* clearClaim(id);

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
      ...removedParents.map((record) => ({ relation: "removed_parent" as const, record })),
      ...cascaded.map((record) => ({ relation: "cascaded_descendant" as const, record })),
      ...preserved.map((record) => ({ relation: "preserved_boundary" as const, record })),
    ];
    return { thing: yield* getThing(id), effects } satisfies ThingResult;
  });

/**
 * Deletes a thing: tombstones it and everything it owns, and cascades over the
 * child_of subtree it owns outright, terminal rows included. A descendant held
 * by a live parent outside that subtree survives, losing only its edge to the
 * deleted thing. Returns the thing as it was.
 */
export const deleteThing = (ref: ThingRefInput) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const id = yield* resolveThingId(ref);
    const closure = yield* analyzeChildClosure(id);
    for (const boundary of closure.preservedBoundary) {
      yield* registerTaskParentCheck(boundary.id);
    }

    // The snapshot is read while the thing and its edges are still live; the
    // deletion is its latest update.
    const snapshot: ThingRecord = {
      ...toRecord(yield* loadThingRow(id)),
      updated_at: formatMs(at),
      updated_by: actor,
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
export const linkThings = (source: ThingRefInput, target: ThingRefInput, type: EdgeType) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const sourceId = yield* resolveThingId(source, "source");
    const targetId = yield* resolveThingId(target, "target");
    return yield* createEdge(sourceId, targetId, type, at, actor);
  });

/** Removes the live edge between two things. */
export const unlinkThings = (source: ThingRefInput, target: ThingRefInput, type: EdgeType) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const sourceId = yield* resolveThingId(source, "source");
    const targetId = yield* resolveThingId(target, "target");
    return yield* deleteEdge(sourceId, targetId, type, at, actor);
  });

/** Homes a comment on a live thing. */
export const commentOn = (input: Omit<CommentInput, "fields">) =>
  Effect.gen(function* () {
    const { actor, at } = yield* writer;
    const id = yield* resolveThingId(input.id);
    return yield* createComment(
      id,
      { ...(input.title === undefined ? {} : { title: input.title }), body: input.body ?? "" },
      at,
      actor,
    );
  });
