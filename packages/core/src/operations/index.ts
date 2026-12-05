import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import type { Caller } from "../Caller.ts";
import {
  inputRefusal,
  type OperationError,
  type Refused,
  type ValidationError,
} from "../errors.ts";
import type { IdCounter } from "../IdCounter.ts";
import * as Inputs from "../tools/inputs.ts";
import * as Outputs from "../tools/outputs.ts";
import { list, show, tree } from "./reads.ts";
import { apply, claim, opFailure, ready, release, writeTools } from "./writes.ts";

// The caller-facing API: one Effect program per agent tool, its input and
// output schemas, and a helper that decodes raw tool arguments and runs the
// tool. A host provides the services (SqlClient and IdCounter for the project's
// database, and a Caller per request) and renders the result or the refusal.

/** What every operation runs on. Clock comes from the Effect runtime. */
export type OperationServices = SqlClient | IdCounter | Caller;

/**
 * A SQL failure is a defect, not a refusal: it becomes an internal error the
 * host reports without detail.
 */
const operation =
  <I, O, E, R>(run: (input: I) => Effect.Effect<O, E | SqlError, R>) =>
  (input: I): Effect.Effect<O, Exclude<E, SqlError>, R> =>
    run(input).pipe(Effect.catchIf(isSqlError, (error) => Effect.die(error))) as Effect.Effect<
      O,
      Exclude<E, SqlError>,
      R
    >;

/**
 * One program per tool, keyed by tool name. Each fails with a RottaError, or
 * a Refused: for show, tree, claim and release when every id was refused, and
 * for apply when an op was. Show, tree, claim and release succeed when some ids
 * worked, listing the rest in `errors`. `prime` is the host's: it renders
 * procedure text.
 */
export const operations = {
  show: operation(show),
  list: operation(list),
  tree: operation(tree),
  ready: operation(ready),
  create: operation(writeTools.create),
  update: operation(writeTools.update),
  close: operation(writeTools.close),
  reopen: operation(writeTools.reopen),
  move: operation(writeTools.move),
  delete: operation(writeTools.delete),
  link: operation(writeTools.link),
  unlink: operation(writeTools.unlink),
  add_goal: operation(writeTools.add_goal),
  edit_goal: operation(writeTools.edit_goal),
  remove_goal: operation(writeTools.remove_goal),
  approve_goals: operation(writeTools.approve_goals),
  reject_goal: operation(writeTools.reject_goal),
  mark_goal_achieved: operation(writeTools.mark_goal_achieved),
  mark_goal_unmet: operation(writeTools.mark_goal_unmet),
  add_comment: operation(writeTools.add_comment),
  delete_comment: operation(writeTools.delete_comment),
  apply: operation(apply),
  claim: operation(claim),
  release: operation(release),
} satisfies {
  readonly [name: string]: (
    input: never,
  ) => Effect.Effect<unknown, OperationError, OperationServices>;
};

export type OperationName = keyof typeof operations;

/** A tool as a host publishes it. */
export interface ToolDefinition<I = unknown, O = unknown> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** Changes nothing. */
  readonly readOnly: boolean;
  /**
   * Its only writes renew claims, so a host can run it where it runs reads: a
   * project with no database holds no claims, and the call shouldn't create one.
   */
  readonly writesOnlyRenewals?: boolean;
  /** Can delete or overwrite what's there, not only add to it. Meaningful only when not readOnly. */
  readonly destructive: boolean;
  readonly input: Schema.Codec<I>;
  /** Absent for prime, whose result is text. */
  readonly output?: Schema.Codec<O>;
}

const define = <I, O>(tool: ToolDefinition<I, O>) => tool;

/** The agent tools: names, titles, descriptions, annotations and schemas. */
export const tools = {
  show: define({
    name: "show",
    title: "Show things",
    description:
      "Read things by id: each one's body, goals, comments, edges and frontier, with the plans and tasks above it sent once per call: title, type, status, summary and children.",
    readOnly: true,
    destructive: false,
    input: Inputs.withProject(Inputs.ShowInput),
    output: Outputs.ShowOutput,
  }),
  list: define({
    name: "list",
    title: "List things",
    description:
      "Search the project's things by status, type, frontier, tags, properties or the words in them. Without a status filter it lists open things.",
    readOnly: true,
    destructive: false,
    input: Inputs.withProject(Inputs.ListInput),
    output: Outputs.ListOutput,
  }),
  tree: define({
    name: "tree",
    title: "Show a subtree",
    description:
      "Show the plans, tasks and notes filed under a thing: its child_of subtree, to a depth.",
    readOnly: true,
    destructive: false,
    input: Inputs.withProject(Inputs.TreeInput),
    output: Outputs.TreeOutput,
  }),
  ready: define({
    name: "ready",
    title: "List ready work",
    description:
      "List the work that can start now and nobody has claimed, across the project or under given plans and tasks.",
    readOnly: false,
    writesOnlyRenewals: true,
    destructive: false,
    input: Inputs.withProject(Inputs.ReadyInput),
    output: Outputs.ReadyOutput,
  }),
  create: define({
    name: "create",
    title: "Create a thing",
    description:
      "Create a note, task or plan, filed under a parent plan or task in the same write. A plan's goals can be declared with it.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.CreateInput),
    output: Outputs.ThingResultOutput,
  }),
  update: define({
    name: "update",
    title: "Edit a thing",
    description:
      "Edit a thing's title, body, type, subtype, tags or properties. Closing, moving, goals and comments have their own tools.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.UpdateInput),
    output: Outputs.ThingResultOutput,
  }),
  close: define({
    name: "close",
    title: "Close a thing",
    description:
      "Close a task, plan or note as done or canceled, with a message saying why. Canceling also cancels the open work under it.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.CloseInput),
    output: Outputs.ThingEffectsOutput,
  }),
  reopen: define({
    name: "reopen",
    title: "Reopen a thing",
    description: "Reopen a done or canceled thing, optionally saying why.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.ReopenInput),
    output: Outputs.ThingResultOutput,
  }),
  move: define({
    name: "move",
    title: "Move a thing",
    description:
      "Move a thing under another plan or task, replacing its child_of parents, or detach it from every parent.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.MoveInput),
    output: Outputs.ThingEffectsOutput,
  }),
  delete: define({
    name: "delete",
    title: "Delete a thing",
    description:
      "Delete a thing with its goals, comments and edges, and the part of its child_of subtree no other parent holds. It can't be undone.",
    readOnly: false,
    destructive: true,
    input: Inputs.withProject(Inputs.DeleteInput),
    output: Outputs.ThingEffectsOutput,
  }),
  link: define({
    name: "link",
    title: "Link two things",
    description:
      "Link two things with a typed edge: child_of to file one under the other, blocks to order work, or duplicate_of, supersedes or relates_to.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.LinkInput),
    output: Outputs.EdgeOutput,
  }),
  unlink: define({
    name: "unlink",
    title: "Unlink two things",
    description: "Remove a typed edge between two things.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.UnlinkInput),
    output: Outputs.EdgeOutput,
  }),
  add_goal: define({
    name: "add_goal",
    title: "Add a goal",
    description: "Add a goal to a plan: an outcome and how to verify it.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.AddGoalInput),
    output: Outputs.GoalsResultOutput,
  }),
  edit_goal: define({
    name: "edit_goal",
    title: "Edit a goal",
    description:
      "Edit a plan's goal: its outcome, verification or position. Changing its text returns it to declared, so it needs approving again.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.EditGoalInput),
    output: Outputs.GoalsResultOutput,
  }),
  remove_goal: define({
    name: "remove_goal",
    title: "Remove a goal",
    description: "Remove a goal from a plan.",
    readOnly: false,
    destructive: true,
    input: Inputs.withProject(Inputs.RemoveGoalInput),
    output: Outputs.GoalsResultOutput,
  }),
  approve_goals: define({
    name: "approve_goals",
    title: "Approve goals",
    description:
      "Approve a plan's goals so work under the plan can start: the ones named, or every goal awaiting approval. With none named, it skips goals already approved or achieved, and goals rejected and not edited since, and says which it skipped.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.ApproveGoalsInput),
    output: Outputs.ApproveGoalsOutput,
  }),
  reject_goal: define({
    name: "reject_goal",
    title: "Reject a goal",
    description: "Reject a plan's goal with the reason, so it is revised before work starts.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.RejectGoalInput),
    output: Outputs.GoalsResultOutput,
  }),
  mark_goal_achieved: define({
    name: "mark_goal_achieved",
    title: "Mark a goal achieved",
    description:
      "Mark a plan's goal achieved after running its verification, with the evidence it produced.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.MarkGoalAchievedInput),
    output: Outputs.GoalsResultOutput,
  }),
  mark_goal_unmet: define({
    name: "mark_goal_unmet",
    title: "Mark a goal unmet",
    description:
      "Mark a plan's goal unmet when its verification fails or can't run, with the evidence. A done plan reopens.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.MarkGoalUnmetInput),
    output: Outputs.GoalsResultOutput,
  }),
  add_comment: define({
    name: "add_comment",
    title: "Comment on a thing",
    description: "Add a comment to a thing, recording progress, a finding or a decision.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.AddCommentInput),
    output: Outputs.CommentOutput,
  }),
  delete_comment: define({
    name: "delete_comment",
    title: "Delete a comment",
    description: "Delete a comment from a thing, by the comment's id.",
    readOnly: false,
    destructive: true,
    input: Inputs.withProject(Inputs.DeleteCommentInput),
    output: Outputs.CommentOutput,
  }),
  apply: define({
    name: "apply",
    title: "Apply a batch of writes",
    description:
      "Run several writes in one transaction, all or nothing, such as a plan with its tasks and their edges. A create op's ref names the new thing for later ops.",
    readOnly: false,
    destructive: true,
    input: Inputs.withProject(Inputs.ApplyInput),
    output: Outputs.ApplyOutput,
  }),
  claim: define({
    name: "claim",
    title: "Claim things",
    description:
      "Claim things you are working on, so ready stops offering them. Returns a token to re-claim and release them with. A claim expires 30 minutes after the last call that carried its token: ready, claim, release or any write.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.ClaimInput),
    output: Outputs.ClaimsOutput,
  }),
  release: define({
    name: "release",
    title: "Release claims",
    description: "Release claimed things, so ready offers them again.",
    readOnly: false,
    destructive: false,
    input: Inputs.withProject(Inputs.ReleaseInput),
    output: Outputs.ReleasesOutput,
  }),
  prime: define({
    name: "prime",
    title: "Load a procedure",
    description:
      "Load a procedure for planning, implementing, executing, goal verification, delivery review and triage, or the reference for the model's rules, rendered for your harness.",
    readOnly: true,
    destructive: false,
    input: Inputs.PrimeInput,
  }),
  projects: define({
    name: "projects",
    title: "List projects",
    description: "List the projects on this server, with their aliases.",
    readOnly: true,
    destructive: false,
    input: Inputs.ProjectsInput,
    output: Outputs.ProjectsOutput,
  }),
  create_project: define({
    name: "create_project",
    title: "Create a project",
    description:
      "Start a new, empty project. Other tools refuse a project that doesn't exist, so a mistyped name never creates one: call this only when the human wants a new project by this name.",
    readOnly: false,
    destructive: false,
    input: Inputs.CreateProjectInput,
    output: Outputs.CreateProjectOutput,
  }),
};

export type ToolName = keyof typeof tools;

/** A tool's decoded input. */
export type InputOf<K extends ToolName> = (typeof tools)[K]["input"]["Type"];
/** An operation's result. */
export type OutputOf<K extends OperationName> = Effect.Success<ReturnType<(typeof operations)[K]>>;

const decodeOptions = { onExcessProperty: "error", errors: "all" } as const;

/** Decodes input against a schema strictly, refusing it with each problem it has. */
const decodeStrict = <A>(schema: Schema.Codec<A>, args: unknown) =>
  Schema.decodeUnknownEffect(schema)(args, decodeOptions).pipe(
    Effect.mapError((error) => inputRefusal(error.issue, args)),
  );

const isOpName = (name: unknown): name is Inputs.ApplyOpName =>
  typeof name === "string" && Object.hasOwn(Inputs.applyOps, name);

/**
 * Decodes apply's input: its shape, then each op by its `op` name, so a bad op
 * is refused with that op's own problems, located by its index. An op whose
 * `op` names no write tool is refused with the names it may take.
 */
const ApplyShellWithProject = Inputs.withProject(Inputs.ApplyShell);

const decodeApply = (args: unknown): Effect.Effect<InputOf<"apply">, ValidationError | Refused> =>
  Effect.gen(function* () {
    const shell = yield* decodeStrict(ApplyShellWithProject, args);
    const ops: Array<Inputs.ApplyOp> = [];
    for (const [index, raw] of shell.ops.entries()) {
      const name =
        typeof raw === "object" && raw !== null ? (raw as { readonly op?: unknown }).op : undefined;
      const schema = (
        isOpName(name) ? Inputs.applyOps[name] : Inputs.ApplyOp
      ) as Schema.Codec<Inputs.ApplyOp>;
      ops.push(
        yield* decodeStrict(schema, raw).pipe(
          Effect.mapError((error) => opFailure(index, isOpName(name) ? name : undefined, error)),
        ),
      );
    }
    return {
      ops,
      ...(shell.token === undefined ? {} : { token: shell.token }),
      ...(shell.project === undefined ? {} : { project: shell.project }),
    };
  });

/**
 * Decodes a tool's raw arguments against its input schema, strictly: an
 * unknown field, a wrong type or a missing required field is a ValidationError
 * (code `validation`) listing each problem with its path, never a protocol
 * error. A bad apply op is refused located at the op (a Refused).
 */
export const decodeToolInput = <K extends ToolName>(
  name: K,
  args: unknown,
): Effect.Effect<InputOf<K>, ValidationError | Refused> =>
  (name === "apply"
    ? decodeApply(args ?? {})
    : decodeStrict(tools[name].input as Schema.Codec<InputOf<K>>, args ?? {})) as Effect.Effect<
    InputOf<K>,
    ValidationError | Refused
  >;

/**
 * A decoded input without its `project`: the host has already chosen the
 * project the operation runs in, and the operation doesn't take one.
 */
export const withoutProject = <I extends object>(input: I): Omit<I, "project"> => {
  if (!("project" in input)) return input;
  const { project: _, ...rest } = input as I & { readonly project?: unknown };
  return rest;
};

/** Decodes a tool's raw arguments and runs its operation, ignoring `project`. */
export const runTool = <K extends OperationName>(
  name: K,
  args: unknown,
): Effect.Effect<OutputOf<K>, OperationError, OperationServices> =>
  Effect.flatMap(decodeToolInput(name, args), (input) =>
    (
      operations[name] as (
        input: unknown,
      ) => Effect.Effect<OutputOf<K>, OperationError, OperationServices>
    )(withoutProject(input)),
  );
