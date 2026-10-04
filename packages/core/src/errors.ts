import { Data, Schema, SchemaAST, SchemaIssue } from "effect";
import { Actor, describeActor } from "./Actor.ts";
import { EdgeType, GoalState, Status, ThingType } from "./tools/inputs.ts";

// The refusals an operation can return. Each is a tagged Effect error with the
// `code` and `detail` a caller reports. A tool reports one as a `Refusal`
// (`refusalOf`): one JSON object with `code`, `message`, and the fields that
// locate and explain it. The dashboard API keeps its own `{error, code,
// detail}` envelope, built from `code`, `message` and `detail`.

const Id = Schema.Int;
const Ref = Schema.Struct({ id: Id, title: Schema.String });

/** A validation refusal's detail: the reason, and the input field it's about when there is one. */
export const ValidationDetail = Schema.Struct({
  message: Schema.String,
  field: Schema.optionalKey(Schema.String),
});

/**
 * One problem a tool's input schema found: where it is in the input (`path`,
 * like `ops[1].id`), what's wrong, and what was expected. An enum or a union
 * of literals lists its `allowed` values, and an unknown key the keys allowed
 * there; `closest` is the allowed value or key nearest to what was sent, when
 * one is near.
 */
export const InputProblem = Schema.Struct({
  path: Schema.String,
  message: Schema.String,
  expected: Schema.optionalKey(Schema.String),
  allowed: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  closest: Schema.optionalKey(Schema.String),
});
export type InputProblem = typeof InputProblem.Type;

const notFoundFields = {
  kind: Schema.Literals(["thing", "goal", "comment"]),
  id: Schema.Union([Schema.Int, Schema.String]),
};
const edgeFields = { source_id: Id, target_id: Id, edge_type: EdgeType };
const claimHeldFields = { thing_id: Id, claimed_by: Schema.optionalKey(Actor) };
const openDescendantsFields = {
  open_descendants: Schema.Array(Schema.Struct({ id: Id, title: Schema.String, status: Status })),
};
const unachievedGoalsFields = {
  thing_id: Id,
  unachieved_goals: Schema.Array(
    Schema.Struct({ id: Id, outcome: Schema.String, state: GoalState }),
  ),
};
const goalsRequirePlanFields = { thing_id: Id, type: ThingType, goal_ids: Schema.Array(Id) };
const taskParentFields = { tasks: Schema.Array(Ref) };
const foreignNoteParentFields = { note_id: Id, parent_id: Id, destination_id: Id };

/**
 * Input that fails validation: a bad value, a missing field, a rule a schema
 * can't state. `field` is the input path it's about; `problems` lists what a
 * tool's input schema refused, one entry per problem.
 */
export class ValidationError extends Schema.TaggedError<ValidationError>()("ValidationError", {
  field: Schema.optionalKey(Schema.String),
  reason: Schema.String,
  problems: Schema.optionalKey(Schema.Array(InputProblem)),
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

/** A thing, goal or comment that doesn't exist, or no longer does. `id` is the one the caller named. */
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
    return "empty update: no fields to change — update edits title, body, type, subtype, tags and properties";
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
      : `#${this.thing_id} is already claimed by ${describeActor(this.claimed_by)}`;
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
    if (this.unachieved_goals.length === 0) {
      return `cannot mark #${this.thing_id} done: it has no goals, so there is nothing to consider done — give it one with add_goal, approve it with approve_goals and mark it achieved with mark_goal_achieved, or close it canceled`;
    }
    const refs = this.unachieved_goals.map((g) => `${g.id} (${g.state})`).join(", ");
    return `cannot mark #${this.thing_id} done: ${this.unachieved_goals.length} goal(s) not achieved: ${refs} — finish the work and mark each achieved with mark_goal_achieved, or close it canceled`;
  }
  get detail(): UnachievedGoalsDetail {
    return { thing_id: this.thing_id, unachieved_goals: this.unachieved_goals };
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
    return `#${this.thing_id} would be left at type "${this.type}" with ${this.goal_ids.length} live goal(s) (${this.goal_ids.join(", ")}): goals require type "plan" — in the same apply, update its type to plan or remove the goals with remove_goal`;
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
    return `${this.tasks.length} task(s) left with no live plan or task parent: ${refs} — give each one a live plan or task parent (create with parent, link, or move, in the same apply as this write), or take it out of the rule: update its type to note, or close it too`;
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

/** Where a refusal happened: the id of a call over several ids, or the op of an apply. */
const locatorFields = {
  id: Schema.optionalKey(Id),
  op_index: Schema.optionalKey(Schema.Int),
  op: Schema.optionalKey(Schema.String),
};
export interface RefusalLocator {
  readonly id?: number;
  readonly op_index?: number;
  readonly op?: string;
}

const refusal = <C extends string, F extends Schema.Struct.Fields>(code: C, fields: F) =>
  Schema.Struct({
    code: Schema.Literal(code),
    message: Schema.String,
    ...locatorFields,
    ...fields,
  });

const validationFields = {
  path: Schema.optionalKey(Schema.String),
  problems: Schema.optionalKey(Schema.Array(InputProblem)),
};

/** Every refusal an operation's error renders as, keyed by `code`. */
export const ErrorRefusal = Schema.Union([
  refusal("validation", validationFields),
  refusal("not_found", notFoundFields),
  refusal("not_found", { kind: Schema.Literal("edge"), ...edgeFields }),
  refusal("cycle", edgeFields),
  refusal("duplicate_edge", edgeFields),
  refusal("empty_update", {}),
  refusal("claim_held", claimHeldFields),
  refusal("open_descendants", openDescendantsFields),
  refusal("unachieved_goals", unachievedGoalsFields),
  refusal("goals_require_plan", goalsRequirePlanFields),
  refusal("task_parent_required", taskParentFields),
  refusal("foreign_note_parent", foreignNoteParentFields),
]);
export type ErrorRefusal = typeof ErrorRefusal.Type;

/**
 * Every refusal as a tool reports it: one JSON object with `code`, `message`,
 * the code's own fields, and, where it applies, the `id` or the apply op
 * (`op_index`, from 0, and `op`) it happened at. A call over several ids where
 * every id failed reports `ids_failed`, with one refusal per id in `errors`.
 */
export const Refusal = Schema.Union([
  ...ErrorRefusal.members,
  refusal("ids_failed", { errors: Schema.Array(ErrorRefusal) }),
]);
export type Refusal = typeof Refusal.Type;

/**
 * A refusal in the `errors` of a call over several ids that partly succeeded:
 * the id it is about, its code and message, and the code's own fields.
 */
export const IdRefusal = Schema.StructWithRest(
  Schema.Struct({ id: Id, code: Schema.String, message: Schema.String }),
  [Schema.Record(Schema.String, Schema.Unknown)],
).annotate({
  description: "A refusal for one id: the id, its code and message, and the code's own fields.",
});
export type IdRefusal = typeof IdRefusal.Type;

/** A refusal's own fields: a validation refusal's path and problems, any other's detail. */
const ownFields = (error: ThingsError): object => {
  if (error._tag !== "ValidationError") return error.detail;
  return {
    ...(error.field === undefined ? {} : { path: error.field }),
    ...(error.problems === undefined ? {} : { problems: error.problems }),
  };
};

/** One refusal as a tool reports it, located at `at` when given. */
export const refusalOf = (error: ThingsError, at: RefusalLocator = {}): ErrorRefusal =>
  ({ code: error.code, message: error.message, ...ownFields(error), ...at }) as ErrorRefusal;

/**
 * A refusal already rendered with where it happened: the op of an apply that
 * refused one, or the ids of a call over several ids that all failed.
 */
export class Refused extends Data.TaggedError("Refused")<{ readonly refusal: Refusal }> {
  override get message() {
    return this.refusal.message;
  }
}

/** How an operation fails: one refusal, or one already located. */
export type OperationError = ThingsError | Refused;

/** An operation's failure as a tool reports it. */
export const toRefusal = (error: OperationError): Refusal =>
  error._tag === "Refused" ? error.refusal : refusalOf(error);

// ---------------------------------------------------------------------------
// input problems

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A path into the input as it's written in a refusal: `ops[1].id`, `filter.status[0]`. */
export const formatPath = (path: ReadonlyArray<PropertyKey>): string =>
  path
    .map((segment, index) =>
      typeof segment === "number"
        ? `[${segment}]`
        : index === 0
          ? String(segment)
          : `.${String(segment)}`,
    )
    .join("");

const valueAt = (input: unknown, path: ReadonlyArray<PropertyKey>): unknown => {
  let value = input;
  for (const segment of path) {
    if (Array.isArray(value) && typeof segment === "number") value = value[segment];
    else if (isObject(value)) value = value[String(segment)];
    else return undefined;
  }
  return value;
};

const show = (value: unknown) => (value === undefined ? "nothing" : JSON.stringify(value));

/** Edits between two strings, counting a swap of adjacent letters as one. */
const distance = (a: string, b: string) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const row = d[i]!;
      row[j] = Math.min(
        d[i - 1]![j]! + 1,
        row[j - 1]! + 1,
        d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[a.length]![b.length]!;
};

/** The candidate nearest to `value`, when one is near enough to be a likely slip. */
const closestTo = (value: unknown, candidates: ReadonlyArray<unknown>): string | undefined => {
  if (typeof value !== "string" || value === "") return undefined;
  const sent = value.toLowerCase();
  let best: { readonly name: string; readonly score: number } | undefined;
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const name = candidate.toLowerCase();
    const score = name.startsWith(sent) || sent.startsWith(name) ? 0.5 : distance(sent, name);
    if (best === undefined || score < best.score) best = { name: candidate, score };
  }
  if (best === undefined) return undefined;
  return best.score <= Math.max(1, Math.floor(sent.length / 3)) ? best.name : undefined;
};

const checkExpectations = (ast: SchemaAST.AST): Array<string> =>
  (ast.checks ?? []).flatMap((check) => {
    const expected = check.annotations?.expected;
    return typeof expected === "string" && expected !== "an integer" ? [expected] : [];
  });

const isInteger = (ast: SchemaAST.AST) =>
  (ast.checks ?? []).some((check) => check.annotations?.expected === "an integer");

/** What a schema accepts, in words: `integer (a value greater than or equal to 1)`. */
const describe = (ast: SchemaAST.AST): string => {
  const expected = ast.annotations?.expected;
  if (typeof expected === "string") return expected;
  const base = (() => {
    switch (ast._tag) {
      case "Number":
        return isInteger(ast) ? "integer" : "number";
      case "String":
        return "string";
      case "Boolean":
        return "boolean";
      case "Null":
        return "null";
      case "Arrays":
        return "array";
      case "Objects":
        return "object";
      case "Literal":
        return JSON.stringify(ast.literal);
      case "Union":
        return ast.types.map(describe).join(" or ");
      default:
        return "a valid value";
    }
  })();
  const checks = checkExpectations(ast);
  return checks.length === 0 ? base : `${base} (${checks.join(", ")})`;
};

const literalsOf = (ast: SchemaAST.Union): Array<unknown> | undefined =>
  ast.types.every((member) => member._tag === "Literal")
    ? ast.types.map((member) => (member as SchemaAST.Literal).literal)
    : undefined;

/**
 * For a union of structs, a key every member gives a literal value (`op` on an
 * apply op), with the values it takes.
 */
const discriminatorOf = (
  ast: SchemaAST.Union,
): { readonly key: string; readonly values: Array<unknown> } | undefined => {
  const members = ast.types;
  if (members.length === 0 || !members.every((member) => member._tag === "Objects")) {
    return undefined;
  }
  const first = members[0] as SchemaAST.Objects;
  for (const signature of first.propertySignatures) {
    const values: Array<unknown> = [];
    for (const member of members as ReadonlyArray<SchemaAST.Objects>) {
      const match = member.propertySignatures.find((p) => p.name === signature.name);
      if (match === undefined || match.type._tag !== "Literal") break;
      values.push(match.type.literal);
    }
    if (values.length === members.length) return { key: String(signature.name), values };
  }
  return undefined;
};

const problem = (
  path: ReadonlyArray<PropertyKey>,
  message: string,
  extra: Omit<InputProblem, "path" | "message"> = {},
): InputProblem => ({ path: formatPath(path), message, ...extra });

const notAllowed = (path: ReadonlyArray<PropertyKey>, value: unknown, allowed: Array<unknown>) => {
  const closest = closestTo(value, allowed);
  return problem(
    path,
    `${show(value)} is not one of the allowed values${closest === undefined ? "" : `; did you mean ${JSON.stringify(closest)}?`}`,
    { allowed, ...(closest === undefined ? {} : { closest }) },
  );
};

const problemsAt = (
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey>,
  input: unknown,
): Array<InputProblem> => {
  switch (issue._tag) {
    case "Pointer":
      return problemsAt(issue.issue, [...path, ...issue.path], input);
    case "Composite":
      return issue.issues.flatMap((inner) => problemsAt(inner, path, input));
    case "Encoding":
      return problemsAt(issue.issue, path, input);
    case "Filter": {
      if (issue.issue._tag !== "InvalidValue") return problemsAt(issue.issue, path, input);
      const expected = issue.filter.annotations?.expected;
      const text = typeof expected === "string" ? expected : "a valid value";
      return [
        problem(path, `Expected ${text}, got ${show(valueAt(input, path))}`, { expected: text }),
      ];
    }
    case "AnyOf": {
      const value = valueAt(input, path);
      const expected = issue.ast.annotations?.expected;
      if (typeof expected === "string") {
        return [problem(path, `Expected ${expected}, got ${show(value)}`, { expected })];
      }
      const literals = literalsOf(issue.ast);
      if (literals !== undefined) return [notAllowed(path, value, literals)];
      if (issue.issues.length > 0) {
        return issue.issues.flatMap((inner) => problemsAt(inner, path, input));
      }
      const discriminator = discriminatorOf(issue.ast);
      if (discriminator !== undefined && isObject(value)) {
        return [
          notAllowed([...path, discriminator.key], value[discriminator.key], discriminator.values),
        ];
      }
      const text = describe(issue.ast);
      return [problem(path, `Expected ${text}, got ${show(value)}`, { expected: text })];
    }
    case "InvalidType": {
      const text = describe(issue.ast);
      return [
        problem(path, `Expected ${text}, got ${show(valueAt(input, path))}`, { expected: text }),
      ];
    }
    case "InvalidValue": {
      const message = issue.annotations?.message;
      return [problem(path, typeof message === "string" ? message : "Invalid value")];
    }
    case "MissingKey":
      return [problem(path, "Missing required key")];
    case "UnexpectedKey": {
      const key = path.at(-1);
      const known =
        issue.ast._tag === "Objects"
          ? issue.ast.propertySignatures.map((signature) => String(signature.name))
          : [];
      const closest = closestTo(key, known);
      return [
        problem(
          path,
          `Unknown key ${JSON.stringify(key)}${closest === undefined ? "" : `; did you mean ${JSON.stringify(closest)}?`}`,
          {
            ...(known.length === 0 ? {} : { allowed: known }),
            ...(closest === undefined ? {} : { closest }),
          },
        ),
      ];
    }
    case "Forbidden":
      return [problem(path, "Forbidden")];
    case "OneOf":
      return [problem(path, "Matches more than one allowed shape")];
  }
};

/**
 * The refusal for input a tool's schema rejected: one problem per thing
 * wrong, each with its path, and a message that lists them all.
 */
export const inputRefusal = (issue: SchemaIssue.Issue, input: unknown): ValidationError => {
  const problems = problemsAt(issue, [], input);
  const listed = problems
    .map((entry) => (entry.path === "" ? entry.message : `${entry.path}: ${entry.message}`))
    .join("; ");
  return new ValidationError({
    reason: `invalid input: ${listed}`,
    problems,
  });
};
