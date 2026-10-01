import { Data, Schema } from "effect";
import { EdgeType, Status, ThingRefInput, ThingType } from "./tools/inputs.ts";
import { GoalState } from "./tools/outputs.ts";

// The refusals an operation can return. Each is a tagged Effect error with the
// `code` and `detail` a caller reports: the MCP host renders one as the JSON
// envelope `errorEnvelope` builds, the same `{error, code, detail}` shape the
// Go server returned, and `Refusal` types each code's envelope. Codes and
// detail keys follow Go's thingserr package.

const Id = Schema.Int;
const Ref = Schema.Struct({ id: Id, title: Schema.String });

/** A validation refusal's detail: the reason, and the input field it's about when there is one. */
export const ValidationDetail = Schema.Struct({
  message: Schema.String,
  field: Schema.optionalKey(Schema.String),
});

const notFoundFields = { kind: Schema.Literals(["thing", "goal", "comment"]), id: Schema.String };
const edgeFields = { source_id: Id, target_id: Id, edge_type: EdgeType };
const ambiguousPrefixFields = {
  prefix: Schema.String,
  matches: Schema.Array(Schema.Struct({ id: Id, alias: Schema.String, title: Schema.String })),
  count: Schema.Int,
};
const claimHeldFields = { thing_id: Id, claimed_by: Schema.optionalKey(Schema.String) };
const openDescendantsFields = {
  open_descendants: Schema.Array(Schema.Struct({ id: Id, title: Schema.String, status: Status })),
};
const unachievedGoalsFields = {
  // Absent when new refused the plan: the id it would have had was rolled back.
  thing_id: Schema.optionalKey(Id),
  unachieved_goals: Schema.Array(
    Schema.Struct({ id: Id, outcome: Schema.String, state: GoalState }),
  ),
};
const goalsRequirePlanFields = { thing_id: Id, type: ThingType, goal_ids: Schema.Array(Id) };
const taskParentFields = { tasks: Schema.Array(Ref) };
const foreignNoteParentFields = { note_id: Id, parent_id: Id, destination_id: Id };

/** Input that fails validation: a bad value, a missing field, a rule a schema can't state. */
export class ValidationError extends Schema.TaggedError<ValidationError>()("ValidationError", {
  field: Schema.optionalKey(Schema.String),
  reason: Schema.String,
}) {
  get code() {
    return "validation" as const;
  }
  override get message() {
    return this.field === undefined ? this.reason : `${this.field}: ${this.reason}`;
  }
  get detail(): typeof ValidationDetail.Type {
    return this.field === undefined
      ? { message: this.reason }
      : { message: this.reason, field: this.field };
  }
}

/** A thing, goal or comment that doesn't exist, or no longer does. `id` is what the caller wrote. */
export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  "NotFoundError",
  notFoundFields,
) {
  get code() {
    return "not_found" as const;
  }
  override get message() {
    return `${this.kind} not found: ${this.id}`;
  }
  get detail(): NotFoundDetail {
    return { kind: this.kind, id: this.id };
  }
}

/** The most candidates an ambiguous prefix refusal lists. */
export const ambiguousMatchLimit = 10;

/**
 * A prefix of an old id that several live things' imported ids start with.
 * `matches` lists the first `ambiguousMatchLimit` of them by old id; `count`
 * is how many there are.
 */
export class AmbiguousPrefixError extends Schema.TaggedError<AmbiguousPrefixError>()(
  "AmbiguousPrefixError",
  ambiguousPrefixFields,
) {
  get code() {
    return "ambiguous_prefix" as const;
  }
  override get message() {
    const refs = this.matches.map((m) => `#${m.id} ${m.alias} (${m.title})`).join(", ");
    const more =
      this.count > this.matches.length ? `, and ${this.count - this.matches.length} more` : "";
    return `ambiguous prefix "${this.prefix}": matches ${this.count} things: ${refs}${more}`;
  }
  get detail(): AmbiguousPrefixDetail {
    return { prefix: this.prefix, matches: this.matches, count: this.count };
  }
}

/** No live edge of this type between the two things. */
export class EdgeNotFoundError extends Schema.TaggedError<EdgeNotFoundError>()(
  "EdgeNotFoundError",
  edgeFields,
) {
  get code() {
    return "not_found" as const;
  }
  override get message() {
    return `edge not found: #${this.source_id} -[${this.edge_type}]-> #${this.target_id}`;
  }
  get detail(): EdgeNotFoundDetail {
    return {
      kind: "edge",
      source_id: this.source_id,
      target_id: this.target_id,
      edge_type: this.edge_type,
    };
  }
}

/** A child_of or blocks edge that would close a cycle. */
export class CycleError extends Schema.TaggedError<CycleError>()("CycleError", edgeFields) {
  get code() {
    return "cycle" as const;
  }
  override get message() {
    return `edge would create a cycle in ${this.edge_type} graph`;
  }
  get detail(): EdgeDetail {
    return { edge_type: this.edge_type, source_id: this.source_id, target_id: this.target_id };
  }
}

/** The edge already exists. */
export class DuplicateEdgeError extends Schema.TaggedError<DuplicateEdgeError>()(
  "DuplicateEdgeError",
  edgeFields,
) {
  get code() {
    return "duplicate_edge" as const;
  }
  override get message() {
    return `edge already exists: #${this.source_id} -[${this.edge_type}]-> #${this.target_id}`;
  }
  get detail(): EdgeDetail {
    return { source_id: this.source_id, target_id: this.target_id, edge_type: this.edge_type };
  }
}

/** An update that names no field to change. */
export class EmptyUpdateError extends Schema.TaggedError<EmptyUpdateError>()(
  "EmptyUpdateError",
  {},
) {
  get code() {
    return "empty_update" as const;
  }
  override get message() {
    return "empty update: no fields to change";
  }
  get detail(): Record<string, never> {
    return {};
  }
}

/** A claim held by someone else. Names the claimant, never the token. */
export class ClaimHeldError extends Schema.TaggedError<ClaimHeldError>()(
  "ClaimHeldError",
  claimHeldFields,
) {
  get code() {
    return "claim_held" as const;
  }
  override get message() {
    return this.claimed_by === undefined
      ? `#${this.thing_id} is already claimed`
      : `#${this.thing_id} is already claimed by ${this.claimed_by}`;
  }
  get detail(): ClaimHeldDetail {
    return this.claimed_by === undefined
      ? { thing_id: this.thing_id }
      : { thing_id: this.thing_id, claimed_by: this.claimed_by };
  }
}

/** Marking a thing done while open child_of descendants remain. */
export class OpenDescendantsError extends Schema.TaggedError<OpenDescendantsError>()(
  "OpenDescendantsError",
  openDescendantsFields,
) {
  get code() {
    return "open_descendants" as const;
  }
  override get message() {
    const refs = this.open_descendants.map((d) => `#${d.id} (${d.title})`).join(", ");
    return `cannot mark done: ${this.open_descendants.length} open descendant(s) must be closed first: ${refs}`;
  }
  get detail(): OpenDescendantsDetail {
    return { open_descendants: this.open_descendants };
  }
}

/** Marking a plan done with no goals, or with a goal not achieved. */
export class UnachievedGoalsError extends Schema.TaggedError<UnachievedGoalsError>()(
  "UnachievedGoalsError",
  unachievedGoalsFields,
) {
  get code() {
    return "unachieved_goals" as const;
  }
  override get message() {
    if (this.thing_id === undefined) {
      return "cannot create a plan done: a plan closes done only once it has goals and every one is achieved — create it open, or file a finished plan in one apply: new with its goals, update stamping each approved then achieved, then update to done";
    }
    if (this.unachieved_goals.length === 0) {
      return `cannot mark #${this.thing_id} done: it has no goals, so there is nothing to consider done — plan it (give it a goal and achieve it) or cancel it`;
    }
    const refs = this.unachieved_goals.map((g) => `${g.id} (${g.state})`).join(", ");
    return `cannot mark #${this.thing_id} done: ${this.unachieved_goals.length} goal(s) not achieved: ${refs} — plan it (finish and stamp them achieved) or cancel it`;
  }
  get detail(): UnachievedGoalsDetail {
    return {
      ...(this.thing_id === undefined ? {} : { thing_id: this.thing_id }),
      unachieved_goals: this.unachieved_goals,
    };
  }
}

/** A write that would leave live goals on a thing that isn't a plan. */
export class GoalsRequirePlanError extends Schema.TaggedError<GoalsRequirePlanError>()(
  "GoalsRequirePlanError",
  goalsRequirePlanFields,
) {
  get code() {
    return "goals_require_plan" as const;
  }
  override get message() {
    return `#${this.thing_id} would be left at type "${this.type}" with ${this.goal_ids.length} live goal(s) (${this.goal_ids.join(", ")}): goals require type "plan" — set type in the same payload, or remove the goals in it`;
  }
  get detail(): GoalsRequirePlanDetail {
    return { thing_id: this.thing_id, type: this.type, goal_ids: this.goal_ids };
  }
}

/** A write that would leave a live task with no live plan or task parent. */
export class TaskParentError extends Schema.TaggedError<TaskParentError>()(
  "TaskParentError",
  taskParentFields,
) {
  get code() {
    return "task_parent_required" as const;
  }
  override get message() {
    const refs = this.tasks.map((t) => `#${t.id} (${t.title})`).join(", ");
    return `${this.tasks.length} task(s) left with no live plan or task parent: ${refs} — in the same call, give each one a live plan or task parent (link one, or keep the one this write takes away), or take it out of the rule: retype it "note", or close it too. A new task's link needs the id the create returns, so use apply.`;
  }
  get detail(): TaskParentDetail {
    return { tasks: this.tasks };
  }
}

/** A reparent_notes_to sweep that finds a note held by a parent outside the destination. */
export class ForeignNoteParentError extends Schema.TaggedError<ForeignNoteParentError>()(
  "ForeignNoteParentError",
  foreignNoteParentFields,
) {
  get code() {
    return "foreign_note_parent" as const;
  }
  override get message() {
    return `cannot reparent note #${this.note_id} to #${this.destination_id}: it is also a child of #${this.parent_id}, which is outside #${this.destination_id}'s subtree — unlink that parent, or name a destination that contains it`;
  }
  get detail(): ForeignNoteParentDetail {
    return {
      note_id: this.note_id,
      parent_id: this.parent_id,
      destination_id: this.destination_id,
    };
  }
}

/** Every refusal an operation can return. */
export const ThingsError = Schema.Union([
  ValidationError,
  NotFoundError,
  AmbiguousPrefixError,
  EdgeNotFoundError,
  CycleError,
  DuplicateEdgeError,
  EmptyUpdateError,
  ClaimHeldError,
  OpenDescendantsError,
  UnachievedGoalsError,
  GoalsRequirePlanError,
  TaskParentError,
  ForeignNoteParentError,
]);
export type ThingsError = typeof ThingsError.Type;

/** The machine-readable code of a refusal: `validation`, `not_found`, `cycle`, … */
export type ErrorCode = ThingsError["code"];

const NotFoundDetail = Schema.Struct(notFoundFields);
type NotFoundDetail = typeof NotFoundDetail.Type;
const EdgeDetail = Schema.Struct(edgeFields);
type EdgeDetail = typeof EdgeDetail.Type;
const EdgeNotFoundDetail = Schema.Struct({ kind: Schema.Literal("edge"), ...edgeFields });
type EdgeNotFoundDetail = typeof EdgeNotFoundDetail.Type;
const AmbiguousPrefixDetail = Schema.Struct(ambiguousPrefixFields);
type AmbiguousPrefixDetail = typeof AmbiguousPrefixDetail.Type;
const ClaimHeldDetail = Schema.Struct(claimHeldFields);
type ClaimHeldDetail = typeof ClaimHeldDetail.Type;
const OpenDescendantsDetail = Schema.Struct(openDescendantsFields);
type OpenDescendantsDetail = typeof OpenDescendantsDetail.Type;
const UnachievedGoalsDetail = Schema.Struct(unachievedGoalsFields);
type UnachievedGoalsDetail = typeof UnachievedGoalsDetail.Type;
const GoalsRequirePlanDetail = Schema.Struct(goalsRequirePlanFields);
type GoalsRequirePlanDetail = typeof GoalsRequirePlanDetail.Type;
const TaskParentDetail = Schema.Struct(taskParentFields);
type TaskParentDetail = typeof TaskParentDetail.Type;
const ForeignNoteParentDetail = Schema.Struct(foreignNoteParentFields);
type ForeignNoteParentDetail = typeof ForeignNoteParentDetail.Type;

/**
 * The envelope of one refusal code: the message, the code, the code's detail
 * (left out for a code whose detail is empty), and, when the refusal is about
 * one item of a call over several ids, the id the caller named as `input`.
 */
const envelope = <C extends string, D extends Schema.Top>(code: C, detail: D) =>
  Schema.Struct({
    error: Schema.String,
    code: Schema.Literal(code),
    detail,
    input: Schema.optionalKey(ThingRefInput),
  });

/** Every refusal as the wire reports it, keyed by `code`, each with its error's detail. */
export const Refusal = Schema.Union([
  envelope("validation", ValidationDetail),
  envelope("not_found", Schema.Union([NotFoundDetail, EdgeNotFoundDetail])),
  envelope("ambiguous_prefix", AmbiguousPrefixDetail),
  envelope("cycle", EdgeDetail),
  envelope("duplicate_edge", EdgeDetail),
  Schema.Struct({
    error: Schema.String,
    code: Schema.Literal("empty_update"),
    input: Schema.optionalKey(ThingRefInput),
  }),
  envelope("claim_held", ClaimHeldDetail),
  envelope("open_descendants", OpenDescendantsDetail),
  envelope("unachieved_goals", UnachievedGoalsDetail),
  envelope("goals_require_plan", GoalsRequirePlanDetail),
  envelope("task_parent_required", TaskParentDetail),
  envelope("foreign_note_parent", ForeignNoteParentDetail),
]);
export type Refusal = typeof Refusal.Type;

/** One refusal as the wire reports it. */
export type ErrorEnvelope = Refusal;

/**
 * The JSON a caller reports for a refusal: `{error, code, detail, input}`,
 * detail left out when empty and input only when given.
 */
export const errorEnvelope = (error: ThingsError, input?: ThingRefInput): Refusal => {
  const detail: object = error.detail;
  return {
    error: error.message,
    code: error.code,
    ...(Object.keys(detail).length > 0 ? { detail } : {}),
    ...(input === undefined ? {} : { input }),
  } as Refusal;
};

/**
 * A refusal an operation reports as lines. For a call over several ids
 * (`show`, `tree`, `claim`, `release`) where at least one id was refused,
 * `lines` holds one entry per id in the order given: the result for an id that
 * succeeded, the `errorEnvelope` (with `input`) for one that didn't. For
 * `apply`, it is the one refused op's envelope, its message naming the op. The
 * MCP host returns them as a tool error whose text is one JSON line per entry.
 */
export class PartialFailure extends Data.TaggedError("PartialFailure")<{
  readonly lines: ReadonlyArray<unknown>;
}> {
  override get message() {
    return this.lines.map((line) => JSON.stringify(line)).join("\n");
  }
}

/** How an operation fails: one refusal, or per-id results with at least one refused. */
export type OperationError = ThingsError | PartialFailure;
