import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { describeActor } from "../Actor.ts";
import { Caller } from "../Caller.ts";
import { ValidationError, type ThingsError } from "../errors.ts";
import { allFields, project } from "../fields.ts";
import type { IdCounter } from "../IdCounter.ts";
import { recordActor, type ActorId } from "../model/actors.ts";
import { childOfDescendants } from "../model/closure.ts";
import { releaseThing } from "../model/claims.ts";
import { deleteEdge, liveChildOfParents } from "../model/edges.ts";
import { now, thingResultJson, type ThingRecord, type ThingResult } from "../model/records.ts";
import type { ReparentedNote } from "../model/reparentNotes.ts";
import { getThing, loadThingRow, resolveThingId } from "../model/things.ts";
import { touchThing } from "../model/writes.ts";
import { writeTransaction } from "../model/transaction.ts";
import { isTerminal } from "../model/validate.ts";
import {
  approveGoalsOf,
  commentOn,
  createThing,
  moveThing,
  setStatus,
  updateThing,
} from "../operations/mutations.ts";
import type { ThingId } from "../ThingId.ts";
import { Status } from "../tools/inputs.ts";
import { orDie } from "./reads.ts";
import type {
  ApproveRequest,
  ApproveResponse,
  BatchWriteResponse,
  CloseRequest,
  Comment,
  CommentRequest,
  CreateRequest,
  MakeTaskRequest,
  MoveRequest,
  ReleaseResponse,
  ReopenRequest,
  SeenThing,
  StatusWriteRequest,
  WriteResult,
} from "./schema.ts";
import { resolveThingRef, type AmbiguousPrefixError } from "./thingRef.ts";

// The dashboard's writes, over a project's database. Each runs the core
// operation its MCP tool runs, so it lands and refuses as the tool does, in
// one write transaction: a batch is all or nothing. A write that names things
// the client has seen sends the status it saw for each (`from`), and is
// refused with a `conflict`, writing nothing, when one no longer has it. The
// server's /<project>/-/api routes run these with the caller's actor and
// encode the results with the schemas in schema.ts.

/** A write that lost the race: the thing no longer has the status the client saw. */
export class StatusConflictError extends Schema.TaggedError<StatusConflictError>()(
  "StatusConflictError",
  { expected: Status, current: Status, thing_id: Schema.optionalKey(Schema.Int) },
) {
  get code() {
    return "conflict" as const;
  }
  override get message() {
    const which = this.thing_id === undefined ? "" : ` on #${this.thing_id}`;
    return `status conflict${which}: expected ${this.expected}, but it is ${this.current}`;
  }
  get detail(): Record<string, unknown> {
    return {
      expected: this.expected,
      current: this.current,
      ...(this.thing_id === undefined ? {} : { thing_id: this.thing_id }),
    };
  }
}

/** How a dashboard write fails: a core refusal, an ambiguous id prefix, or a lost race. */
export type WriteError = ThingsError | AmbiguousPrefixError | StatusConflictError;

/** What a dashboard write runs on. */
export type WriteServices = SqlClient | IdCounter | Caller;

/** A write in its own transaction, a SQL failure a defect. */
const transact = <A, E, R>(program: Effect.Effect<A, E, R>) => orDie(writeTransaction(program));

const asResult = (result: ThingResult): WriteResult =>
  project(thingResultJson(result), allFields) as WriteResult;

/** Refuses with a conflict unless the thing still has the status the client saw. */
const checkSeen = (id: ThingId, from: Status) =>
  Effect.gen(function* () {
    const row = yield* loadThingRow(id);
    if (row.status !== from) {
      return yield* new StatusConflictError({ expected: from, current: row.status, thing_id: id });
    }
  });

/**
 * Resolves each thing a batch names and checks it still has the status the
 * client saw, before anything is written, so a write earlier in the batch
 * (a cancel's cascade) can't hide a change the client never saw.
 */
const checkAllSeen = (things: ReadonlyArray<SeenThing>) =>
  Effect.gen(function* () {
    const ids: Array<ThingId> = [];
    for (const [index, seen] of things.entries()) {
      const id = yield* resolveThingId(seen.id);
      if (ids.includes(id)) {
        return yield* new ValidationError({
          field: `things[${index}].id`,
          reason: `#${id} is named twice`,
        });
      }
      yield* checkSeen(id, seen.from);
      ids.push(id);
    }
    return ids;
  });

/** The write's actor row and time, as the core's mutations record them. */
const writer = Effect.gen(function* () {
  const caller = yield* Caller;
  return { actor: yield* recordActor(caller.actor), at: yield* now };
});

/** The open things under a thing that aren't notes, by id. */
const openWorkUnder = (id: ThingId) =>
  Effect.map(
    childOfDescendants(id),
    (descendants) =>
      new Map(
        descendants
          .filter((d) => d.type !== "note" && !isTerminal(d.status))
          .map((d) => [d.id, d] as const),
      ),
  );

/**
 * Takes every open note under a plan, at any depth, out of it: unlinks each
 * one's child_of parents inside the plan (the plan included), so a note with
 * no parent elsewhere goes to the inbox. Refuses when that would carry open
 * work under a note out of the plan with it. Each moved note records the
 * write as a move does (`touchThing`). Runs inside the close's transaction, so
 * a refused close leaves the notes where they were.
 */
const releaseNotes = (plan: ThingId, at: number, actor: ActorId) =>
  Effect.gen(function* () {
    const descendants = yield* childOfDescendants(plan);
    const notes = descendants.filter((d) => d.type === "note" && !isTerminal(d.status));
    if (notes.length === 0) return [] as Array<ReparentedNote>;
    const inside = new Set<ThingId>([plan, ...descendants.map((d) => d.id)]);
    const work = yield* openWorkUnder(plan);
    const parents = yield* liveChildOfParents(notes.map((note) => note.id));
    const moved: Array<ReparentedNote> = [];
    for (const note of notes) {
      const removed = (parents.get(note.id) ?? []).filter((parent) => inside.has(parent));
      for (const parent of removed) yield* deleteEdge(note.id, parent, "child_of", at, actor);
      // Recorded on the note as a move is, so it reads as just changed in the inbox.
      if (removed.length > 0) yield* touchThing(note.id, at, actor);
      moved.push({
        id: note.id,
        title: note.title,
        status: note.status,
        type: note.type,
        removed_parents: removed,
      });
    }
    const still = yield* openWorkUnder(plan);
    const lost = [...work.values()].find((thing) => !still.has(thing.id));
    if (lost !== undefined) {
      return yield* new ValidationError({
        field: "things",
        reason: `#${lost.id} (${lost.title}), a ${lost.type}, is open under a note in #${plan}: closing #${plan} would carry it out of the plan with the note — close or move it first`,
      });
    }
    return moved;
  });

/**
 * Closes a thing as `close` does, first taking a plan's open notes out of it
 * (`releaseNotes`); the moves lead the effects as `reparented_note`.
 */
const closeOne = (id: ThingId, status: "done" | "canceled", message: string) =>
  Effect.gen(function* () {
    const row = yield* loadThingRow(id);
    let moved: ReadonlyArray<ReparentedNote> = [];
    if (row.type === "plan") {
      const { actor, at } = yield* writer;
      moved = yield* releaseNotes(id, at, actor);
    }
    const result = yield* setStatus(id, status, message);
    return {
      thing: result.thing,
      effects: [
        ...moved.map((record) => ({ relation: "reparented_note" as const, record })),
        ...result.effects,
      ],
    } satisfies ThingResult;
  });

/**
 * Changes a thing's status if it still has the status the client saw
 * (`from`), as `close` or `reopen` would change it: a done or canceled needs
 * a message, a close is refused while its gates hold, a cancel cascades, and
 * closing a plan takes its open notes out of it first, as `closeThings` does.
 * The check and the write are one transaction.
 */
export const writeStatus = (
  ref: string,
  request: StatusWriteRequest,
): Effect.Effect<WriteResult, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const id = yield* resolveThingRef(ref);
      const before = yield* loadThingRow(id);
      if (before.status !== request.from) {
        return yield* new StatusConflictError({
          expected: request.from,
          current: before.status,
        });
      }
      if (request.status === "open") return asResult(yield* setStatus(id, "open", request.message));
      if (request.message === undefined) {
        // setStatus refuses a close without a message, as close's schema does.
        return asResult(yield* setStatus(id, request.status, undefined));
      }
      return asResult(yield* closeOne(id, request.status, request.message));
    }),
  );

/** Moves each thing under `parent`, or to no parent, as `move` does. All or nothing. */
export const moveThings = (
  request: MoveRequest,
): Effect.Effect<BatchWriteResponse, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const ids = yield* checkAllSeen(request.things);
      const items: Array<WriteResult> = [];
      for (const id of ids) items.push(asResult(yield* moveThing({ id, parent: request.parent })));
      return { items };
    }),
  );

/**
 * Makes each thing a task, as `update` does, after moving it under `parent`
 * as `move` does when one is given. All or nothing.
 */
export const makeTasks = (
  request: MakeTaskRequest,
): Effect.Effect<BatchWriteResponse, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const ids = yield* checkAllSeen(request.things);
      const items: Array<WriteResult> = [];
      for (const id of ids) {
        const moved =
          request.parent === undefined
            ? undefined
            : yield* moveThing({ id, parent: request.parent });
        const updated = yield* updateThing({ id, type: "task" });
        items.push(asResult({ thing: updated.thing, effects: moved?.effects ?? [] }));
      }
      return { items };
    }),
  );

/**
 * Closes each thing done or canceled with the message, as `close` does,
 * taking a plan's open notes out of it first. All or nothing.
 */
export const closeThings = (
  request: CloseRequest,
): Effect.Effect<BatchWriteResponse, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const ids = yield* checkAllSeen(request.things);
      const items: Array<WriteResult> = [];
      for (const id of ids) {
        items.push(asResult(yield* closeOne(id, request.status, request.message)));
      }
      return { items };
    }),
  );

/** Reopens a thing, as `reopen` does. */
export const reopenThing = (
  ref: string,
  request: ReopenRequest,
): Effect.Effect<WriteResult, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const id = yield* resolveThingRef(ref);
      yield* checkSeen(id, request.from);
      return asResult(yield* setStatus(id, "open", request.message));
    }),
  );

/** Approves a plan's named goals, or every one awaiting approval, as `approve_goals` does. */
export const approveGoals = (
  ref: string,
  request: ApproveRequest,
): Effect.Effect<ApproveResponse, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const id = yield* resolveThingRef(ref);
      yield* checkSeen(id, request.from);
      const result = yield* approveGoalsOf({
        id,
        ...(request.goals === undefined ? {} : { goals: request.goals }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
      });
      return {
        ...asResult(result),
        ...(result.skipped.length === 0 ? {} : { skipped: result.skipped }),
      };
    }),
  );

/** Adds a comment to a thing, as `add_comment` does; returns the comment. */
export const addComment = (
  ref: string,
  request: CommentRequest,
): Effect.Effect<Comment, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const id = yield* resolveThingRef(ref);
      const {
        thing_id: _thing,
        updated_at: _at,
        updated_by: _by,
        ...comment
      } = yield* commentOn({
        id,
        ...request,
      });
      return comment;
    }),
  );

/** Creates an open thing, as `create` does. */
export const createFromDashboard = (
  request: CreateRequest,
): Effect.Effect<WriteResult, WriteError, WriteServices> =>
  transact(Effect.map(createThing(request), asResult));

/**
 * Drops the live claim on a thing, whoever holds it, as `release` without a
 * token does, and records the release as a comment from the caller naming
 * the holder, which also makes the caller the thing's last updater. A thing
 * with no live claim is left as it is, and the result has no `released`.
 */
export const releaseClaim = (
  ref: string,
): Effect.Effect<ReleaseResponse, WriteError, WriteServices> =>
  transact(
    Effect.gen(function* () {
      const id = yield* resolveThingRef(ref);
      const before: ThingRecord = yield* getThing(id);
      const claim = before.claim;
      if (claim === undefined) return asResult({ thing: before, effects: [] });
      yield* releaseThing(id, undefined, yield* now);
      const holder =
        claim.claimed_by === undefined ? "" : ` held by ${describeActor(claim.claimed_by)}`;
      yield* commentOn({
        id,
        body: `Released the claim${holder}, taken ${claim.claimed_at}.`,
      });
      return {
        ...asResult({ thing: yield* getThing(id), effects: [] }),
        released: claim,
      };
    }),
  );
