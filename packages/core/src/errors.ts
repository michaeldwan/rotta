import { Data, Schema } from "effect";

// The refusals an operation can return. Each is a tagged Effect error with the
// `code` and `detail` a caller reports: the MCP host renders one as the JSON
// envelope `errorEnvelope` builds, the same `{error, code, detail}` shape the
// Go server returned. Codes and detail keys follow Go's thingserr package.

const Ref = Schema.Struct({ id: Schema.Number, title: Schema.String });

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
  get detail(): Record<string, unknown> {
    return this.field === undefined
      ? { message: this.reason }
      : { message: this.reason, field: this.field };
  }
}

/** A thing, goal or comment that doesn't exist, or no longer does. `id` is what the caller wrote. */
export class NotFoundError extends Schema.TaggedError<NotFoundError>()("NotFoundError", {
  kind: Schema.Literals(["thing", "goal", "comment"]),
  id: Schema.String,
}) {
  get code() {
    return "not_found" as const;
  }
  override get message() {
    return `${this.kind} not found: ${this.id}`;
  }
  get detail(): Record<string, unknown> {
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
  {
    prefix: Schema.String,
    matches: Schema.Array(
      Schema.Struct({ id: Schema.Number, alias: Schema.String, title: Schema.String }),
    ),
    count: Schema.Number,
  },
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
  get detail(): Record<string, unknown> {
    return { prefix: this.prefix, matches: this.matches, count: this.count };
  }
}

/** No live edge of this type between the two things. */
export class EdgeNotFoundError extends Schema.TaggedError<EdgeNotFoundError>()(
  "EdgeNotFoundError",
  { source_id: Schema.Number, target_id: Schema.Number, edge_type: Schema.String },
) {
  get code() {
    return "not_found" as const;
  }
  override get message() {
    return `edge not found: #${this.source_id} -[${this.edge_type}]-> #${this.target_id}`;
  }
  get detail(): Record<string, unknown> {
    return {
      kind: "edge",
      source_id: this.source_id,
      target_id: this.target_id,
      edge_type: this.edge_type,
    };
  }
}

/** A child_of or blocks edge that would close a cycle. */
export class CycleError extends Schema.TaggedError<CycleError>()("CycleError", {
  edge_type: Schema.String,
  source_id: Schema.Number,
  target_id: Schema.Number,
}) {
  get code() {
    return "cycle" as const;
  }
  override get message() {
    return `edge would create a cycle in ${this.edge_type} graph`;
  }
  get detail(): Record<string, unknown> {
    return { edge_type: this.edge_type, source_id: this.source_id, target_id: this.target_id };
  }
}

/** The edge already exists. */
export class DuplicateEdgeError extends Schema.TaggedError<DuplicateEdgeError>()(
  "DuplicateEdgeError",
  { source_id: Schema.Number, target_id: Schema.Number, edge_type: Schema.String },
) {
  get code() {
    return "duplicate_edge" as const;
  }
  override get message() {
    return `edge already exists: #${this.source_id} -[${this.edge_type}]-> #${this.target_id}`;
  }
  get detail(): Record<string, unknown> {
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
  get detail(): Record<string, unknown> {
    return {};
  }
}

/** A claim held by someone else. Names the claimant, never the token. */
export class ClaimHeldError extends Schema.TaggedError<ClaimHeldError>()("ClaimHeldError", {
  thing_id: Schema.Number,
  claimed_by: Schema.optionalKey(Schema.String),
}) {
  get code() {
    return "claim_held" as const;
  }
  override get message() {
    return this.claimed_by === undefined
      ? `#${this.thing_id} is already claimed`
      : `#${this.thing_id} is already claimed by ${this.claimed_by}`;
  }
  get detail(): Record<string, unknown> {
    return this.claimed_by === undefined
      ? { thing_id: this.thing_id }
      : { thing_id: this.thing_id, claimed_by: this.claimed_by };
  }
}

/** Marking a thing done while open child_of descendants remain. */
export class OpenDescendantsError extends Schema.TaggedError<OpenDescendantsError>()(
  "OpenDescendantsError",
  {
    open_descendants: Schema.Array(
      Schema.Struct({ id: Schema.Number, title: Schema.String, status: Schema.String }),
    ),
  },
) {
  get code() {
    return "open_descendants" as const;
  }
  override get message() {
    const refs = this.open_descendants.map((d) => `#${d.id} (${d.title})`).join(", ");
    return `cannot mark done: ${this.open_descendants.length} open descendant(s) must be closed first: ${refs}`;
  }
  get detail(): Record<string, unknown> {
    return { open_descendants: this.open_descendants };
  }
}

/** Marking a plan done with no goals, or with a goal not achieved. */
export class UnachievedGoalsError extends Schema.TaggedError<UnachievedGoalsError>()(
  "UnachievedGoalsError",
  {
    thing_id: Schema.Number,
    unachieved_goals: Schema.Array(
      Schema.Struct({ id: Schema.Number, outcome: Schema.String, state: Schema.String }),
    ),
  },
) {
  get code() {
    return "unachieved_goals" as const;
  }
  override get message() {
    if (this.unachieved_goals.length === 0) {
      return `cannot mark #${this.thing_id} done: it has no goals, so there is nothing to consider done — plan it (give it a goal and achieve it) or cancel it`;
    }
    const refs = this.unachieved_goals.map((g) => `${g.id} (${g.state})`).join(", ");
    return `cannot mark #${this.thing_id} done: ${this.unachieved_goals.length} goal(s) not achieved: ${refs} — plan it (finish and stamp them achieved) or cancel it`;
  }
  get detail(): Record<string, unknown> {
    return { thing_id: this.thing_id, unachieved_goals: this.unachieved_goals };
  }
}

/** A write that would leave live goals on a thing that isn't a plan. */
export class GoalsRequirePlanError extends Schema.TaggedError<GoalsRequirePlanError>()(
  "GoalsRequirePlanError",
  { thing_id: Schema.Number, type: Schema.String, goal_ids: Schema.Array(Schema.Number) },
) {
  get code() {
    return "goals_require_plan" as const;
  }
  override get message() {
    return `#${this.thing_id} would be left at type "${this.type}" with ${this.goal_ids.length} live goal(s) (${this.goal_ids.join(", ")}): goals require type "plan" — set type in the same payload, or remove the goals in it`;
  }
  get detail(): Record<string, unknown> {
    return { thing_id: this.thing_id, type: this.type, goal_ids: this.goal_ids };
  }
}

/** A write that would leave a live task with no live plan or task parent. */
export class TaskParentError extends Schema.TaggedError<TaskParentError>()("TaskParentError", {
  tasks: Schema.Array(Ref),
}) {
  get code() {
    return "task_parent_required" as const;
  }
  override get message() {
    const refs = this.tasks.map((t) => `#${t.id} (${t.title})`).join(", ");
    return `${this.tasks.length} task(s) left with no live plan or task parent: ${refs} — in the same call, give each one a live plan or task parent (link one, or keep the one this write takes away), or take it out of the rule: retype it "note", or close it too. A new task's link needs the id the create returns, so use apply.`;
  }
  get detail(): Record<string, unknown> {
    return { tasks: this.tasks };
  }
}

/** A reparent_notes_to sweep that finds a note held by a parent outside the destination. */
export class ForeignNoteParentError extends Schema.TaggedError<ForeignNoteParentError>()(
  "ForeignNoteParentError",
  { note_id: Schema.Number, parent_id: Schema.Number, destination_id: Schema.Number },
) {
  get code() {
    return "foreign_note_parent" as const;
  }
  override get message() {
    return `cannot reparent note #${this.note_id} to #${this.destination_id}: it is also a child of #${this.parent_id}, which is outside #${this.destination_id}'s subtree — unlink that parent, or name a destination that contains it`;
  }
  get detail(): Record<string, unknown> {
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

/** One refusal as the wire reports it. `input` is what the caller named, when the refusal is about one item. */
export interface ErrorEnvelope {
  readonly error: string;
  readonly code: ErrorCode;
  readonly detail?: Record<string, unknown>;
  readonly input?: unknown;
}

/**
 * The JSON a caller reports for a refusal: `{error, code, detail, input}`,
 * detail left out when empty and input only when given.
 */
export const errorEnvelope = (error: ThingsError, input?: unknown): ErrorEnvelope => {
  const detail = error.detail;
  return {
    error: error.message,
    code: error.code,
    ...(Object.keys(detail).length > 0 ? { detail } : {}),
    ...(input === undefined ? {} : { input }),
  };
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
