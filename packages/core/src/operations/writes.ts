import { Effect } from "effect";
import { isSqlError } from "effect/sql/SqlError";
import { Caller } from "../Caller.ts";
import { refusalOf, Refused, ValidationError, type ThingsError } from "../errors.ts";
import {
  approveGoalsView,
  commentView,
  edgeView,
  effectsMutationView,
  goalMutationView,
  mutationView,
  project,
  readySets,
  resolveSelector,
  selects,
  type Selector,
} from "../fields.ts";
import { claimThing, releaseThing, renewClaims } from "../model/claims.ts";
import { listReady } from "../model/ready.ts";
import { now, thingJson, thingResultJson, type ThingResult } from "../model/records.ts";
import { attachEdgeSummaries, attachSummaries } from "../model/summaries.ts";
import { resolveThingId } from "../model/things.ts";
import { writeTransaction } from "../model/transaction.ts";
import type { ThingId } from "../ThingId.ts";
import {
  applyOpIdFields,
  type AddCommentInput,
  type AddGoalInput,
  type ApplyIdInput,
  type ApplyInput,
  type ApplyOp,
  type ApplyOpName,
  type ApproveGoalsInput,
  type ClaimInput,
  type CloseInput,
  type CreateInput,
  type DeleteCommentInput,
  type DeleteInput,
  type EditGoalInput,
  type LinkInput,
  type MarkGoalAchievedInput,
  type MarkGoalUnmetInput,
  type MoveInput,
  type ReadyInput,
  type RejectGoalInput,
  type ReleaseInput,
  type RemoveGoalInput,
  type ReopenInput,
  type UnlinkInput,
  type UpdateInput,
} from "../tools/inputs.ts";
import type {
  ApplyOutput,
  ApproveGoalsOutput,
  ClaimsOutput,
  CommentOutput,
  EdgeOutput,
  ReadyOutput,
  ReleasesOutput,
  GoalsResultOutput,
  SkippedGoal,
  ThingEffectsOutput,
  ThingResultOutput,
} from "../tools/outputs.ts";
import {
  addGoalTo,
  approveGoalsOf,
  closeThing,
  commentOn,
  createThing,
  deleteThing,
  editGoalOf,
  linkThings,
  moveThing,
  removeGoalOf,
  reopenThing,
  stampGoalOf,
  uncomment,
  unlinkThings,
  updateThing,
} from "./mutations.ts";
import { eachId } from "./reads.ts";

// The write tools. Each runs its write in one transaction and returns its
// result's default view; apply runs several in one transaction. Each takes an
// optional claim token, as claim, release and ready do: once the input decodes,
// a call carrying one renews every claim it holds before running its write, so
// the renewal stands even when the write is refused or rolled back. Input that
// doesn't decode is refused before this, and renews nothing. The token is only
// for renewal; a write never checks who holds what it writes.

/** A write's result before projection, and the view (of output O) it is projected to. */
interface Written<O> {
  readonly json: object;
  readonly view: Selector;
  /** Never set: carries the projected output's type to `projected`. */
  readonly _output?: O;
}

const thing = (result: ThingResult): Written<ThingResultOutput> => ({
  json: thingResultJson(result),
  view: mutationView,
});
const thingWithEffects = (result: ThingResult): Written<ThingEffectsOutput> => ({
  json: thingResultJson(result),
  view: effectsMutationView,
});
const goals = (result: ThingResult): Written<GoalsResultOutput> => ({
  json: thingResultJson(result),
  view: goalMutationView,
});
const approvedGoals = (
  result: ThingResult & { readonly skipped: ReadonlyArray<SkippedGoal> },
): Written<ApproveGoalsOutput> => ({
  json: {
    ...thingResultJson(result),
    ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}),
  },
  view: approveGoalsView,
});
const edge = (record: object): Written<EdgeOutput> => ({ json: { ...record }, view: edgeView });
const comment = (record: object): Written<CommentOutput> => ({
  json: { ...record },
  view: commentView,
});

/**
 * The write each write tool runs, inside the caller's write transaction, from
 * its input with every thing id resolved. apply runs these too.
 */
const writes = {
  create: (input: CreateInput) => Effect.map(createThing(input), thing),
  update: (input: UpdateInput) => Effect.map(updateThing(input), thing),
  close: (input: CloseInput) => Effect.map(closeThing(input), thingWithEffects),
  reopen: (input: ReopenInput) => Effect.map(reopenThing(input), thing),
  move: (input: MoveInput) => Effect.map(moveThing(input), thingWithEffects),
  delete: (input: DeleteInput) => Effect.map(deleteThing(input.id), thingWithEffects),
  link: (input: LinkInput) => Effect.map(linkThings(input.source, input.target, input.type), edge),
  unlink: (input: UnlinkInput) =>
    Effect.map(unlinkThings(input.source, input.target, input.type), edge),
  add_goal: (input: AddGoalInput) => Effect.map(addGoalTo(input), goals),
  edit_goal: (input: EditGoalInput) => Effect.map(editGoalOf(input), goals),
  remove_goal: (input: RemoveGoalInput) => Effect.map(removeGoalOf(input), goals),
  approve_goals: (input: ApproveGoalsInput) => Effect.map(approveGoalsOf(input), approvedGoals),
  reject_goal: (input: RejectGoalInput) =>
    Effect.map(stampGoalOf(input, "rejected", input.reason), goals),
  mark_goal_achieved: (input: MarkGoalAchievedInput) =>
    Effect.map(stampGoalOf(input, "achieved", input.evidence), goals),
  mark_goal_unmet: (input: MarkGoalUnmetInput) =>
    Effect.map(stampGoalOf(input, "unmet", input.evidence), goals),
  add_comment: (input: AddCommentInput) => Effect.map(commentOn(input), comment),
  delete_comment: (input: DeleteCommentInput) => Effect.map(uncomment(input.id), comment),
};

const projected = <O>(written: Written<O>) => project(written.json, written.view) as O;

/**
 * Renews every claim a presented token holds, refusing a token the server
 * couldn't have issued; nothing without one.
 */
const renewing = (token: string | undefined) =>
  token === undefined ? Effect.void : Effect.flatMap(now, (at) => renewClaims(token, at));

/** A write tool: renewal by its token, then its write in its own transaction, projected to its view. */
const writeTool =
  <I extends { readonly token?: string }, O, E, R>(
    write: (input: I) => Effect.Effect<Written<O>, E, R>,
  ) =>
  ({ token, ...input }: I) =>
    Effect.andThen(renewing(token), Effect.map(writeTransaction(write(input as I)), projected));

/** The write tools apply can run, by name. */
export const writeTools = {
  create: writeTool(writes.create),
  update: writeTool(writes.update),
  close: writeTool(writes.close),
  reopen: writeTool(writes.reopen),
  move: writeTool(writes.move),
  delete: writeTool(writes.delete),
  link: writeTool(writes.link),
  unlink: writeTool(writes.unlink),
  add_goal: writeTool(writes.add_goal),
  edit_goal: writeTool(writes.edit_goal),
  remove_goal: writeTool(writes.remove_goal),
  approve_goals: writeTool(writes.approve_goals),
  reject_goal: writeTool(writes.reject_goal),
  mark_goal_achieved: writeTool(writes.mark_goal_achieved),
  mark_goal_unmet: writeTool(writes.mark_goal_unmet),
  add_comment: writeTool(writes.add_comment),
  delete_comment: writeTool(writes.delete_comment),
} satisfies { readonly [K in ApplyOpName]: unknown };

/**
 * The ready work, globally or under targets, projected with each row's
 * unblocks and claim. With a token it first renews the token's claims, then
 * marks the rows the token holds.
 */
export const ready = (input: ReadyInput) =>
  Effect.gen(function* () {
    yield* renewing(input.token);
    const selector = resolveSelector(input.fields, readySets);
    const targets: Array<ThingId> = [];
    for (const target of input.targets ?? []) {
      targets.push(yield* resolveThingId(target));
    }
    const candidates = yield* listReady({
      targets,
      includeClaimed: input.include_claimed === true,
      ...(input.token === undefined ? {} : { token: input.token }),
    });
    const things = candidates.map((candidate) => candidate.thing);
    if (selects(selector, "summary")) yield* attachSummaries(things);
    if (selects(selector, "edges")) yield* attachEdgeSummaries(things);
    return {
      items: candidates.map((candidate) =>
        project({ ...thingJson(candidate.thing), unblocks: candidate.unblocks }, selector),
      ),
    } satisfies ReadyOutput;
  });

/**
 * Claims each thing, in order, each in its own transaction. With a token it
 * first renews every claim the token holds. With no token the first claim
 * mints one and the rest of the ids use it, so one call returns one token. A
 * refused id doesn't undo the others: it is listed in errors, and the call
 * fails only when every id was refused.
 */
export const claim = (input: ClaimInput) =>
  Effect.gen(function* () {
    yield* renewing(input.token);
    const { actor } = yield* Caller;
    let token = input.token;
    return (yield* eachId(input.ids, (ref) =>
      Effect.gen(function* () {
        const held = yield* writeTransaction(claimThing(ref, token, actor, yield* now));
        token = held.token;
        return held;
      }),
    )) satisfies ClaimsOutput;
  });

/**
 * Releases each thing's claim, in order, each on its own. With a token it
 * first renews every claim the token holds. A refused id doesn't undo the
 * others: it is listed in errors, and the call fails only when every id was
 * refused.
 */
export const release = (input: ReleaseInput) =>
  Effect.gen(function* () {
    yield* renewing(input.token);
    return (yield* eachId(input.ids, (ref) =>
      Effect.flatMap(now, (at) => writeTransaction(releaseThing(ref, input.token, at))),
    )) satisfies ReleasesOutput;
  });

/** Replaces a "$name" with the id an earlier create op in the batch bound it to. */
const resolveRef = (refs: ReadonlyMap<string, ThingId>, value: ApplyIdInput, field: string) => {
  if (typeof value === "number") return Effect.succeed(value);
  const id = refs.get(value);
  return id === undefined
    ? Effect.fail(
        new ValidationError({
          field,
          reason: `unknown ref ${JSON.stringify(value)} — refs are forward-only and must be declared by an earlier create op`,
        }),
      )
    : Effect.succeed(id);
};

/**
 * Runs one apply op as the tool it names would, in the batch's transaction:
 * each thing-id field's "$name" replaced by the id it stands for, and a create
 * op's `ref` bound to the id it creates.
 */
const runOp = (op: ApplyOp, refs: Map<string, ThingId>) =>
  Effect.gen(function* () {
    const { op: name, ...fields } = op;
    const input: Record<string, unknown> = { ...fields };
    let ref: string | undefined;
    if (name === "create" && "ref" in input) {
      ref = input.ref as string;
      delete input.ref;
      if (refs.has(ref)) {
        return yield* new ValidationError({
          field: "ref",
          reason: `ref ${JSON.stringify(ref)} already declared`,
        });
      }
    }
    for (const field of applyOpIdFields[name]) {
      const value = input[field] as ApplyIdInput | null | undefined;
      if (value === undefined || value === null) continue;
      input[field] = yield* resolveRef(refs, value, field);
    }
    const write = writes[name] as (input: unknown) => ReturnType<(typeof writes)[ApplyOpName]>;
    const written: Written<unknown> = yield* write(input);
    if (ref !== undefined) refs.set(ref, (written.json as { readonly id: ThingId }).id);
    return written;
  });

/**
 * Runs a batch of ops, in order, in one transaction: each op lands as the tool
 * it names would land it, and one refusal rolls back every op. A create op may
 * declare a "$name" that later ops use wherever they take a thing id. The
 * result is one entry per op, as the tool it names returns it. A refusal names
 * the op, by index, that failed. The batch's one token, if any, renews its
 * claims first, as a write tool's does.
 */
export const apply = (input: ApplyInput) =>
  Effect.gen(function* () {
    yield* renewing(input.token);
    const refs = new Map<string, ThingId>();
    const results = yield* writeTransaction(
      Effect.gen(function* () {
        const out: Array<Written<unknown>> = [];
        for (const [index, op] of input.ops.entries()) {
          out.push(
            yield* runOp(op, refs).pipe(
              Effect.mapError((error) =>
                isSqlError(error) ? error : opFailure(index, op.op, error),
              ),
            ),
          );
        }
        return out;
      }),
    );
    return { items: results.map(projected) } as ApplyOutput;
  });

/**
 * A refused op: its refusal located at the op, by its index in ops (from 0)
 * and its name, with both in front of the message and a validation refusal's
 * path, and its problems' paths, made paths into the apply's input. A type
 * invariant, checked once every op has run, is reported as it is.
 */
export const opFailure = (index: number, op: string | undefined, error: ThingsError) => {
  const at = `ops[${index}]`;
  const within = (path: string) =>
    path === "" ? at : path.startsWith("[") ? `${at}${path}` : `${at}.${path}`;
  const refusal = refusalOf(error, { op_index: index, ...(op === undefined ? {} : { op }) });
  return new Refused({
    refusal: {
      ...refusal,
      message: `${at}${op === undefined ? "" : ` (${op})`}: ${error.message}`,
      ...("path" in refusal && refusal.path !== undefined ? { path: within(refusal.path) } : {}),
      ...("problems" in refusal && refusal.problems !== undefined
        ? {
            problems: refusal.problems.map((problem) => ({
              ...problem,
              path: within(problem.path),
            })),
          }
        : {}),
    },
  });
};
