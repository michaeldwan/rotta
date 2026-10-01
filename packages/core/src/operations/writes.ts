import { Effect } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { Caller } from "../Caller.ts";
import { errorEnvelope, PartialFailure, ValidationError, type ThingsError } from "../errors.ts";
import {
  commentSets,
  edgeSets,
  mutationSets,
  project,
  readySets,
  resolveApplySelectors,
  resolveSelector,
} from "../fields.ts";
import { claimThing, releaseThing } from "../model/claims.ts";
import { listReady } from "../model/ready.ts";
import { now, thingJson, thingResultJson } from "../model/records.ts";
import { resolveThingId } from "../model/things.ts";
import { writeTransaction } from "../model/transaction.ts";
import type { ThingId } from "../ThingId.ts";
import type {
  ApplyInput,
  ApplyOp,
  ClaimInput,
  CommentInput,
  DeleteInput,
  LinkInput,
  NewInput,
  ReadyInput,
  ReleaseInput,
  ThingRefInput,
  UnlinkInput,
  UpdateInput,
} from "../tools/inputs.ts";
import type {
  ApplyOutput,
  ClaimsOutput,
  CommentOutput,
  DeleteOutput,
  LinkOutput,
  NewOutput,
  ReadyOutput,
  ReleasesOutput,
  UnlinkOutput,
  UpdateOutput,
} from "../tools/outputs.ts";
import {
  commentOn,
  createThing,
  deleteThing,
  linkThings,
  unlinkThings,
  updateThing,
  type UpdateFields,
} from "./mutations.ts";
import { eachId } from "./reads.ts";

// The singular write tools. Each resolves its `fields` first, so a bad
// selector refuses the call before anything is written, runs its write in one
// transaction, and projects the result.

const withoutFields = <T extends { readonly fields?: string }>(input: T): Omit<T, "fields"> => {
  const { fields: _fields, ...rest } = input;
  return rest;
};

/** Creates a thing. */
export const create = (input: NewInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, mutationSets);
    const result = yield* writeTransaction(createThing(withoutFields(input)));
    return project(thingResultJson(result), selector) as NewOutput;
  });

/** Updates a thing. */
export const update = (input: UpdateInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, mutationSets);
    const result = yield* writeTransaction(updateThing(withoutFields(input)));
    return project(thingResultJson(result), selector) as UpdateOutput;
  });

/** Deletes a thing and the subtree it owns, returning the thing as it was. */
export const remove = (input: DeleteInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, mutationSets);
    const result = yield* writeTransaction(deleteThing(input.id));
    return project(thingResultJson(result), selector) as DeleteOutput;
  });

/** Links two things. */
export const link = (input: LinkInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, edgeSets);
    const edge = yield* writeTransaction(linkThings(input.source, input.target, input.type));
    return project({ ...edge }, selector) as LinkOutput;
  });

/** Removes the edge between two things. */
export const unlink = (input: UnlinkInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, edgeSets);
    const edge = yield* writeTransaction(unlinkThings(input.source, input.target, input.type));
    return project({ ...edge }, selector) as UnlinkOutput;
  });

/** Homes a comment on a thing. */
export const comment = (input: CommentInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, commentSets);
    const created = yield* writeTransaction(commentOn(withoutFields(input)));
    return project({ ...created }, selector) as CommentOutput;
  });

/** The ready work, globally or under targets, projected with each row's unblocks and claimed_at. */
export const ready = (input: ReadyInput) =>
  Effect.gen(function* () {
    const selector = yield* resolveSelector(input.fields, readySets);
    const targets: Array<ThingId> = [];
    for (const target of input.targets ?? []) {
      targets.push(yield* resolveThingId(target, "targets"));
    }
    const candidates = yield* listReady({
      targets,
      includeClaimed: input.include_claimed === true,
    });
    return {
      items: candidates.map((candidate) =>
        project(
          {
            ...thingJson(candidate.thing),
            unblocks: candidate.unblocks,
            ...(candidate.claimedAt === undefined ? {} : { claimed_at: candidate.claimedAt }),
          },
          selector,
        ),
      ),
    } satisfies ReadyOutput;
  });

/**
 * Claims each thing, in order, each in its own transaction. With no token the
 * first claim mints one and the rest of the ids use it, so one call returns one
 * token. A refused id doesn't undo the others: the call fails with every id's
 * result or refusal.
 */
export const claim = (input: ClaimInput) =>
  Effect.gen(function* () {
    const { actor } = yield* Caller;
    let token = input.token;
    const items = yield* eachId(input.ids, (ref) =>
      Effect.gen(function* () {
        const held = yield* writeTransaction(claimThing(ref, token, actor, yield* now));
        token = held.token;
        return held;
      }),
    );
    return { items } satisfies ClaimsOutput;
  });

/** Releases each thing's claim, in order, each on its own; a refused id doesn't undo the others. */
export const release = (input: ReleaseInput) =>
  Effect.gen(function* () {
    const items = yield* eachId(input.ids, (ref) =>
      writeTransaction(releaseThing(ref, input.token)),
    );
    return { items } satisfies ReleasesOutput;
  });

/** Replaces a "$name" with the id an earlier new op in the batch bound it to. */
const resolveRef = (refs: ReadonlyMap<string, ThingId>, value: ThingRefInput) => {
  if (typeof value !== "string" || !value.startsWith("$")) return Effect.succeed(value);
  const id = refs.get(value);
  return id === undefined
    ? Effect.fail(
        new ValidationError({
          field: "ref",
          reason: `unknown ref ${JSON.stringify(value)} — refs are forward-only and must be declared by an earlier new op`,
        }),
      )
    : Effect.succeed(id);
};

/** Runs one apply op, returning its result before projection. */
const runOp = (op: ApplyOp, refs: Map<string, ThingId>) =>
  Effect.gen(function* () {
    switch (op.op) {
      case "new": {
        const { op: _op, ref, ...fields } = op;
        if (ref !== undefined && refs.has(ref)) {
          return yield* new ValidationError({
            field: "ref",
            reason: `ref ${JSON.stringify(ref)} already declared`,
          });
        }
        const result = yield* createThing(fields);
        if (ref !== undefined) refs.set(ref, result.thing.id);
        return { kind: "thing" as const, json: thingResultJson(result) };
      }
      case "update": {
        const { op: _op, ...patch } = op;
        const resolved: UpdateFields = {
          ...patch,
          id: yield* resolveRef(refs, patch.id),
          ...(patch.reparent_to === undefined || patch.reparent_to === null
            ? {}
            : { reparent_to: yield* resolveRef(refs, patch.reparent_to) }),
          ...(patch.reparent_notes_to === undefined
            ? {}
            : { reparent_notes_to: yield* resolveRef(refs, patch.reparent_notes_to) }),
        };
        return { kind: "thing" as const, json: thingResultJson(yield* updateThing(resolved)) };
      }
      case "link":
      case "unlink": {
        const source = yield* resolveRef(refs, op.source);
        const target = yield* resolveRef(refs, op.target);
        const edge =
          op.op === "link"
            ? yield* linkThings(source, target, op.type)
            : yield* unlinkThings(source, target, op.type);
        return { kind: "edge" as const, json: { ...edge } };
      }
      case "delete": {
        const result = yield* deleteThing(yield* resolveRef(refs, op.id));
        return { kind: "thing" as const, json: thingResultJson(result) };
      }
    }
  });

/**
 * Runs a batch of ops, in order, in one transaction: each op lands as the tool
 * it names would land it, and one refusal rolls back every op. A new op may
 * declare a "$name" that later ops use wherever they take a thing id. The
 * result is one entry per op, projected by its own type (a thing for new,
 * update and delete, an edge for link and unlink). A refusal names the op, by
 * position, that failed.
 */
export const apply = (input: ApplyInput) =>
  Effect.gen(function* () {
    const selectors = yield* resolveApplySelectors(input.fields);
    const refs = new Map<string, ThingId>();
    const results = yield* writeTransaction(
      Effect.gen(function* () {
        const out: Array<{
          readonly kind: "thing" | "edge";
          readonly json: Record<string, unknown>;
        }> = [];
        for (const [index, op] of input.ops.entries()) {
          out.push(
            yield* runOp(op, refs).pipe(
              Effect.mapError((error) => (isSqlError(error) ? error : opFailure(index, op, error))),
            ),
          );
        }
        return out;
      }),
    );
    return {
      items: results.map((result) =>
        project(result.json, result.kind === "thing" ? selectors.thing : selectors.edge),
      ),
    } satisfies ApplyOutput;
  });

/**
 * A refused op: its refusal, with the op's position (1-based) and kind in
 * front of the message. A type invariant, checked once every op has run, is
 * reported as it is.
 */
const opFailure = (index: number, op: ApplyOp, error: ThingsError) =>
  new PartialFailure({
    lines: [
      {
        ...errorEnvelope(error),
        error: `op ${index + 1} (${JSON.stringify(op.op)}): ${error.message}`,
      },
    ],
  });
