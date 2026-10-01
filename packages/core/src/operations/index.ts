import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import type { Caller } from "../Caller.ts";
import { ValidationError, type OperationError } from "../errors.ts";
import type { IdCounter } from "../IdCounter.ts";
import * as Inputs from "../tools/inputs.ts";
import * as Outputs from "../tools/outputs.ts";
import { list, show, tree } from "./reads.ts";
import {
  apply,
  claim,
  comment,
  create,
  link,
  ready,
  release,
  remove,
  unlink,
  update,
} from "./writes.ts";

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
 * One program per tool, keyed by tool name. Each fails with a ThingsError, or
 * a PartialFailure: for show, tree, claim and release when some ids were
 * refused, and for apply when an op was. `prime` is the host's: it renders
 * procedure text.
 */
export const operations = {
  show: operation(show),
  list: operation(list),
  tree: operation(tree),
  ready: operation(ready),
  new: operation(create),
  comment: operation(comment),
  update: operation(update),
  link: operation(link),
  unlink: operation(unlink),
  delete: operation(remove),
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
  /** Can delete or overwrite what's there, not only add to it. Meaningful only when not readOnly. */
  readonly destructive: boolean;
  readonly input: Schema.Codec<I>;
  /** Absent for prime, whose result is text. */
  readonly output?: Schema.Codec<O>;
  /**
   * For a call over several ids that fails with a PartialFailure: the result
   * its lines carry for each id that succeeded, beside the refusals.
   */
  readonly partialResult?: Schema.Codec<unknown>;
}

const define = <I, O>(tool: ToolDefinition<I, O>) => tool;

/** The 14 agent tools: names, titles, descriptions, annotations and schemas. */
export const tools = {
  show: define({
    name: "show",
    title: "Show things",
    description: "Show things by id.",
    readOnly: true,
    destructive: false,
    input: Inputs.ShowInput,
    output: Outputs.ShowOutput,
    partialResult: Outputs.ShowThingOutput,
  }),
  list: define({
    name: "list",
    title: "List things",
    description: "List things.",
    readOnly: true,
    destructive: false,
    input: Inputs.ListInput,
    output: Outputs.ListOutput,
  }),
  tree: define({
    name: "tree",
    title: "Show a subtree",
    description: "Show the child_of hierarchy rooted at a thing.",
    readOnly: true,
    destructive: false,
    input: Inputs.TreeInput,
    output: Outputs.TreeOutput,
    partialResult: Outputs.TreeNodeOutput,
  }),
  ready: define({
    name: "ready",
    title: "List ready work",
    description: "List actionable work, optionally including claimed rows.",
    readOnly: true,
    destructive: false,
    input: Inputs.ReadyInput,
    output: Outputs.ReadyOutput,
  }),
  new: define({
    name: "new",
    title: "Create a thing",
    description: "Create a new work thing.",
    readOnly: false,
    destructive: false,
    input: Inputs.NewInput,
    output: Outputs.NewOutput,
  }),
  comment: define({
    name: "comment",
    title: "Comment on a thing",
    description: "Capture a comment homed on a thing.",
    readOnly: false,
    destructive: false,
    input: Inputs.CommentInput,
    output: Outputs.CommentOutput,
  }),
  update: define({
    name: "update",
    title: "Update a thing",
    description: "Update a thing.",
    readOnly: false,
    destructive: false,
    input: Inputs.UpdateInput,
    output: Outputs.UpdateOutput,
  }),
  link: define({
    name: "link",
    title: "Link two things",
    description: "Create a typed edge between two things.",
    readOnly: false,
    destructive: false,
    input: Inputs.LinkInput,
    output: Outputs.LinkOutput,
  }),
  unlink: define({
    name: "unlink",
    title: "Unlink two things",
    description: "Remove a typed edge between two things.",
    readOnly: false,
    destructive: false,
    input: Inputs.UnlinkInput,
    output: Outputs.UnlinkOutput,
  }),
  delete: define({
    name: "delete",
    title: "Delete a thing",
    description: "Delete a thing and the rows it owns, and the child_of subtree only it holds.",
    readOnly: false,
    destructive: true,
    input: Inputs.DeleteInput,
    output: Outputs.DeleteOutput,
  }),
  apply: define({
    name: "apply",
    title: "Apply a batch of ops",
    description: "Run a batch of op-tagged operations in one transaction, with $ref handles.",
    readOnly: false,
    destructive: true,
    input: Inputs.ApplyInput,
    output: Outputs.ApplyOutput,
  }),
  claim: define({
    name: "claim",
    title: "Claim things",
    description: "Claim a thing as being worked right now (sets the claimed signal, out of ready).",
    readOnly: false,
    destructive: false,
    input: Inputs.ClaimInput,
    output: Outputs.ClaimsOutput,
    partialResult: Outputs.ClaimOutput,
  }),
  release: define({
    name: "release",
    title: "Release claims",
    description: "Release a claimed thing (clears the claimed signal).",
    readOnly: false,
    destructive: false,
    input: Inputs.ReleaseInput,
    output: Outputs.ReleasesOutput,
    partialResult: Outputs.ReleaseOutput,
  }),
  prime: define({
    name: "prime",
    title: "Load a procedure",
    description:
      "Return a procedure topic, rendered for this server and your harness: planning, implementing, executing, goal-verification, delivery-review, triage, operating, reference.",
    readOnly: true,
    destructive: false,
    input: Inputs.PrimeInput,
  }),
};

export type ToolName = keyof typeof tools;

/** A tool's decoded input. */
export type InputOf<K extends ToolName> = (typeof tools)[K]["input"]["Type"];
/** An operation's result. */
export type OutputOf<K extends OperationName> = Effect.Success<ReturnType<(typeof operations)[K]>>;

/**
 * Decodes a tool's raw arguments against its input schema, strictly: an
 * unknown field, a wrong type or a missing required field is a ValidationError
 * (code `validation`), never a protocol error.
 */
export const decodeToolInput = <K extends ToolName>(
  name: K,
  args: unknown,
): Effect.Effect<InputOf<K>, ValidationError> =>
  Schema.decodeUnknownEffect(tools[name].input as Schema.Codec<InputOf<K>>)(args ?? {}, {
    onExcessProperty: "error",
    errors: "all",
  }).pipe(Effect.mapError((error) => new ValidationError({ reason: error.message })));

/** Decodes a tool's raw arguments and runs its operation. */
export const runTool = <K extends OperationName>(
  name: K,
  args: unknown,
): Effect.Effect<OutputOf<K>, OperationError, OperationServices> =>
  Effect.flatMap(decodeToolInput(name, args), (input) =>
    (
      operations[name] as (
        input: unknown,
      ) => Effect.Effect<OutputOf<K>, OperationError, OperationServices>
    )(input),
  );
