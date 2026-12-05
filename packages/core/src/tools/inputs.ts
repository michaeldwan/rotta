import { Schema } from "effect";
import { listSets, readySets, showSets, treeSets, type ProjectionSets } from "../fields.ts";

// The input of every agent tool, as Effect Schemas. They decode strictly: an
// unknown field is refused (decode with `onExcessProperty: "error"`, which
// `decodeToolInput` does). Rules a schema can't state (reserved property keys,
// a blank subtype, tag normalization) are checked by the operations and
// refused as ValidationError.
//
// Ids are integers. Wherever a thing is named, a tool takes its integer id; in
// apply, a "$name" declared by an earlier create op may stand in for one.

export const Status = Schema.Literals(["open", "done", "canceled"]);
export type Status = typeof Status.Type;

export const ThingType = Schema.Literals(["note", "task", "plan"]);
export type ThingType = typeof ThingType.Type;

export const EdgeType = Schema.Literals([
  "child_of",
  "blocks",
  "duplicate_of",
  "supersedes",
  "relates_to",
]);
export type EdgeType = typeof EdgeType.Type;

export const Frontier = Schema.Literals([
  "ready",
  "blocked",
  "reviewable",
  "open",
  "done",
  "canceled",
]);
export type Frontier = typeof Frontier.Type;

export const Verdict = Schema.Literals(["approved", "rejected", "achieved", "unmet"]);
export type Verdict = typeof Verdict.Type;

/**
 * A goal's derived review state: approved or achieved by its latest stamp, or
 * declared when it was never stamped, was rejected, or was edited since.
 */
export const GoalState = Schema.Literals(["declared", "approved", "achieved"]);
export type GoalState = typeof GoalState.Type;

const PositiveInt = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)));

/** A thing's id, as a tool takes it. */
export const ThingIdInput = PositiveInt.annotate({ description: "A thing id." });
export type ThingIdInput = typeof ThingIdInput.Type;

/** A "$name" an earlier create op in the same apply declared with `ref`. */
const RefName = Schema.String.pipe(Schema.check(Schema.isPattern(/^\$.+/u)));

/** Where an apply op names a thing: its id, or a "$name" an earlier create op declared. */
export const ApplyIdInput = Schema.Union([PositiveInt, RefName]).annotate({
  description: 'A thing id, or a "$name" an earlier create op in this apply declared with ref.',
  expected: 'a thing id (an integer from 1) or a "$name" declared by an earlier create op',
});
export type ApplyIdInput = typeof ApplyIdInput.Type;

/** A goal's id within its plan: the `id` show returns, which stays fixed when goals are reordered. */
const GoalIdInput = PositiveInt.annotate({
  description: "The goal's id within the plan, as show returns it (not its position).",
});

/** A comment's id. Comment ids count separately from thing ids. */
const CommentIdInput = PositiveInt.annotate({ description: "The comment's id." });

const nonEmpty = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).pipe(Schema.check(Schema.isMinLength(1)));

const Ids = (description: string) => nonEmpty(ThingIdInput).annotate({ description });

/**
 * A single-line label: no control characters (C0, DEL, C1). Written as ranges
 * rather than \p{Cc} so the published JSON Schema pattern is plain ECMA-262.
 */
// oxlint-disable-next-line no-control-regex
const controlFree = /^[^\x00-\x1f\x7f-\x9f]*$/u;
const nonBlank = /\S/u;

export const Title = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isPattern(controlFree)),
);
const CommentTitle = Schema.String.pipe(Schema.check(Schema.isPattern(controlFree)));
const NonBlank = Schema.String.pipe(Schema.check(Schema.isPattern(nonBlank)));

/**
 * A read's `fields`: the names of the fields to return, from the ones its
 * results have. The description names the read's default view.
 */
const Fields = (sets: ProjectionSets) =>
  nonEmpty(Schema.Literals(sets.names as readonly [string, ...Array<string>])).annotate({
    description: sets.default.all
      ? "The fields to return. Omitted, every field."
      : `The fields to return. Omitted: ${sets.default.names.join(", ")}.`,
  });

const Properties = Schema.Record(Schema.String, Schema.Unknown);

const propertiesDescription =
  "Free-form properties. A key naming a column (title, status, …) is refused.";

/**
 * A write's or apply's `token`: a token a claim returned, presented
 * only to keep that token's claims from expiring. It never checks who holds
 * what the call touches.
 */
const RenewToken = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "A token a claim returned: this call renews every claim the token holds, so they don't expire. It needn't hold what the call writes.",
  }),
);

/** A goal declared on create: an outcome and how to verify it. */
export const GoalDeclaration = Schema.Struct({
  outcome: NonBlank,
  verification: NonBlank,
  position: Schema.optionalKey(PositiveInt),
});
export type GoalDeclaration = typeof GoalDeclaration.Type;

// Each write tool's fields, built with `Id` wherever a thing is named: the
// tool's own input takes ThingIdInput, and its apply op ApplyIdInput, so a
// "$name" can stand in for any thing id of a later op.

/** create's fields. */
const createFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  title: Title,
  body: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(
    ThingType.annotate({
      description: "Omitted: a plan when goals are given, else a note.",
    }),
  ),
  subtype: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  properties: Schema.optionalKey(Properties.annotate({ description: propertiesDescription })),
  goals: Schema.optionalKey(
    Schema.Array(GoalDeclaration).annotate({
      description:
        "A plan's goals, each an outcome and how to verify it. A plan without goals is blocked.",
    }),
  ),
  parent: Schema.optionalKey(
    Id.annotate({
      description:
        "The plan or task to file the thing under: its child_of parent, linked with the create. A task needs one.",
    }),
  ),
});

/** update's fields: content only. */
const updateFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: Id,
  title: Schema.optionalKey(Title),
  body: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({ description: "The new body; null clears it." }),
  ),
  type: Schema.optionalKey(ThingType),
  subtype: Schema.optionalKey(
    Schema.NullOr(Schema.String).annotate({ description: "The new subtype; null clears it." }),
  ),
  tags: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({ description: "The thing's tags, replacing its own." }),
  ),
  properties: Schema.optionalKey(
    Properties.annotate({
      description: `Merged into the thing's properties, key by key. ${propertiesDescription} null deletes a key.`,
    }),
  ),
});

/** close's fields. */
const closeFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: Id,
  status: Schema.Literals(["done", "canceled"]).annotate({
    description:
      "done: the work finished. canceled: it won't be done, and its open work below it is canceled too.",
  }),
  message: NonBlank.annotate({
    description: "Why the thing closed, recorded as a comment narrating the change.",
  }),
  reparent_notes_to: Schema.optionalKey(
    Id.annotate({
      description:
        "A plan above this thing to move its open note descendants under, in this close, so they don't hold it open.",
    }),
  ),
});

/** reopen's fields. */
const reopenFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: Id,
  message: Schema.optionalKey(
    Schema.String.annotate({
      description: "Why the thing reopened, recorded as a comment narrating the change.",
    }),
  ),
});

/** move's fields. */
const moveFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: Id,
  parent: Schema.NullOr(Id).annotate({
    description: "The thing's only child_of parent from now on; null removes every parent.",
  }),
});

/** delete's fields. */
const deleteFieldsWith = <Id extends Schema.Top>(Id: Id) => ({ id: Id });

/** link's and unlink's fields. */
const edgeFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  source: Id,
  target: Id,
  type: EdgeType,
});

/** The plan a goal tool works on. */
const planId = <Id extends Schema.Top>(Id: Id) => Id.annotate({ description: "The plan's id." });

/** add_goal's fields. */
const addGoalFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: planId(Id),
  outcome: NonBlank,
  verification: NonBlank.annotate({ description: "How to check the outcome holds." }),
  position: Schema.optionalKey(
    PositiveInt.annotate({
      description: "Where the goal goes in the plan's order, from 1. Omitted, at the end.",
    }),
  ),
});

/** edit_goal's fields. */
const editGoalFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: planId(Id),
  goal: GoalIdInput,
  outcome: Schema.optionalKey(NonBlank),
  verification: Schema.optionalKey(NonBlank),
  position: Schema.optionalKey(
    PositiveInt.annotate({ description: "Where the goal moves in the plan's order, from 1." }),
  ),
});

/** remove_goal's fields. */
const removeGoalFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: planId(Id),
  goal: GoalIdInput,
});

/** approve_goals' fields. */
const approveGoalsFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: planId(Id),
  goals: Schema.optionalKey(
    nonEmpty(GoalIdInput).annotate({
      description:
        "The goals to approve, by id. Omitted, every goal awaiting approval, skipping goals already approved or achieved and goals rejected and not edited since.",
    }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({ description: "Who approved the goals, or why." }),
  ),
});

/** reject_goal's fields. */
const rejectGoalFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: planId(Id),
  goal: GoalIdInput,
  reason: NonBlank.annotate({ description: "Why the goal is rejected: what to change." }),
});

/** mark_goal_achieved's and mark_goal_unmet's fields. */
const markGoalFieldsWith = <Id extends Schema.Top>(Id: Id, evidence: string) => ({
  id: planId(Id),
  goal: GoalIdInput,
  evidence: NonBlank.annotate({ description: evidence }),
});

const achievedEvidence = "What the verification ran and saw that shows the outcome holds.";
const unmetEvidence = "What the verification ran and saw that shows the outcome doesn't hold.";

/** add_comment's fields. */
const addCommentFieldsWith = <Id extends Schema.Top>(Id: Id) => ({
  id: Id.annotate({
    description: "The thing to home the comment on (a comment has exactly one home).",
  }),
  title: Schema.optionalKey(CommentTitle),
  body: Schema.optionalKey(Schema.String),
});

/** delete_comment's fields: a comment id, which no "$name" stands for. */
const deleteCommentFields = { id: CommentIdInput };

export const CreateInput = Schema.Struct({ ...createFieldsWith(ThingIdInput), token: RenewToken });
export type CreateInput = typeof CreateInput.Type;

export const UpdateInput = Schema.Struct({ ...updateFieldsWith(ThingIdInput), token: RenewToken });
export type UpdateInput = typeof UpdateInput.Type;

export const CloseInput = Schema.Struct({ ...closeFieldsWith(ThingIdInput), token: RenewToken });
export type CloseInput = typeof CloseInput.Type;

export const ReopenInput = Schema.Struct({ ...reopenFieldsWith(ThingIdInput), token: RenewToken });
export type ReopenInput = typeof ReopenInput.Type;

export const MoveInput = Schema.Struct({ ...moveFieldsWith(ThingIdInput), token: RenewToken });
export type MoveInput = typeof MoveInput.Type;

export const DeleteInput = Schema.Struct({ ...deleteFieldsWith(ThingIdInput), token: RenewToken });
export type DeleteInput = typeof DeleteInput.Type;

export const LinkInput = Schema.Struct({ ...edgeFieldsWith(ThingIdInput), token: RenewToken });
export type LinkInput = typeof LinkInput.Type;

export const UnlinkInput = LinkInput;
export type UnlinkInput = LinkInput;

export const AddGoalInput = Schema.Struct({
  ...addGoalFieldsWith(ThingIdInput),
  token: RenewToken,
});
export type AddGoalInput = typeof AddGoalInput.Type;

export const EditGoalInput = Schema.Struct({
  ...editGoalFieldsWith(ThingIdInput),
  token: RenewToken,
});
export type EditGoalInput = typeof EditGoalInput.Type;

export const RemoveGoalInput = Schema.Struct({
  ...removeGoalFieldsWith(ThingIdInput),
  token: RenewToken,
});
export type RemoveGoalInput = typeof RemoveGoalInput.Type;

export const ApproveGoalsInput = Schema.Struct({
  ...approveGoalsFieldsWith(ThingIdInput),
  token: RenewToken,
});
export type ApproveGoalsInput = typeof ApproveGoalsInput.Type;

export const RejectGoalInput = Schema.Struct({
  ...rejectGoalFieldsWith(ThingIdInput),
  token: RenewToken,
});
export type RejectGoalInput = typeof RejectGoalInput.Type;

export const MarkGoalAchievedInput = Schema.Struct({
  ...markGoalFieldsWith(ThingIdInput, achievedEvidence),
  token: RenewToken,
});
export type MarkGoalAchievedInput = typeof MarkGoalAchievedInput.Type;

export const MarkGoalUnmetInput = Schema.Struct({
  ...markGoalFieldsWith(ThingIdInput, unmetEvidence),
  token: RenewToken,
});
export type MarkGoalUnmetInput = typeof MarkGoalUnmetInput.Type;

export const AddCommentInput = Schema.Struct({
  ...addCommentFieldsWith(ThingIdInput),
  token: RenewToken,
});
export type AddCommentInput = typeof AddCommentInput.Type;

export const DeleteCommentInput = Schema.Struct({ ...deleteCommentFields, token: RenewToken });
export type DeleteCommentInput = typeof DeleteCommentInput.Type;

export const ShowInput = Schema.Struct({
  ids: Ids("Thing ids."),
  fields: Schema.optionalKey(Fields(showSets)),
});
export type ShowInput = typeof ShowInput.Type;

/** The list filter. Every key narrows; omitted, list returns open things. */
export const ListFilter = Schema.Struct({
  status: Schema.optionalKey(nonEmpty(Status)),
  type: Schema.optionalKey(nonEmpty(ThingType)),
  subtype: Schema.optionalKey(nonEmpty(Schema.String)),
  frontier: Schema.optionalKey(nonEmpty(Frontier)),
  unparented: Schema.optionalKey(Schema.Boolean),
  stale: Schema.optionalKey(Schema.Boolean),
  search: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(nonEmpty(Schema.String)),
  properties: Schema.optionalKey(Schema.Record(Schema.String, nonEmpty(Schema.Unknown))),
}).annotate({
  description:
    "status, type, subtype and frontier each take a list (any of). " +
    'unparented:true keeps things with no child_of parent ({"type":"note","unparented":true} is the inbox); ' +
    "stale:true, things untouched for 14 days; search, things with every one of its words in a title, body, goal or comment; " +
    "tags, things with all of them; properties, a key to a list of values (any of).",
});
export type ListFilter = typeof ListFilter.Type;

export const ListInput = Schema.Struct({
  filter: Schema.optionalKey(ListFilter),
  fields: Schema.optionalKey(Fields(listSets)),
});
export type ListInput = typeof ListInput.Type;

export const TreeInput = Schema.Struct({
  ids: Ids("Root thing ids."),
  depth: Schema.optionalKey(
    PositiveInt.annotate({
      description: "How many levels below each root to walk. Omitted, the whole subtree.",
    }),
  ),
  fields: Schema.optionalKey(Fields(treeSets)),
});
export type TreeInput = typeof TreeInput.Type;

export const ReadyInput = Schema.Struct({
  targets: Schema.optionalKey(
    Ids(
      "Thing ids: the ready work under them and their unfinished blockers. Omit for the whole project.",
    ),
  ),
  include_claimed: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Also return claimed work that is otherwise ready, with its claim.",
    }),
  ),
  token: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "A token a claim returned: this call renews every claim the token holds, so they don't expire, and marks the rows it holds claim.yours.",
    }),
  ),
  fields: Schema.optionalKey(Fields(readySets)),
});
export type ReadyInput = typeof ReadyInput.Type;

export const ClaimInput = Schema.Struct({
  ids: Ids("Thing ids to claim."),
  token: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "A token an earlier claim returned: claims the ids with it, keeping when it first took each, and renews every claim it holds, so they don't expire. Omit it to get a new one.",
    }),
  ),
});
export type ClaimInput = typeof ClaimInput.Type;

export const ReleaseInput = Schema.Struct({
  ids: Ids("Thing ids to release."),
  token: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The token the claim returned: releases only what it holds, and renews every other claim it holds, so they don't expire. Omit it to release whoever holds it.",
    }),
  ),
});
export type ReleaseInput = typeof ReleaseInput.Type;

/** An apply op for the write tool `name`: `op`, then that tool's fields. */
const op = <N extends string, F extends Schema.Struct.Fields>(name: N, fields: F) =>
  Schema.Struct({ op: Schema.Literal(name), ...fields });

/**
 * Every apply op, keyed by the write tool it runs: that tool's input, where a
 * thing id may also be a "$name". A create op may declare one with `ref`.
 * claim, release and apply itself have no op.
 */
export const applyOps = {
  create: op("create", {
    ref: Schema.optionalKey(
      RefName.annotate({
        description: 'A "$name" later ops in this apply may use in place of the new thing\'s id.',
      }),
    ),
    ...createFieldsWith(ApplyIdInput),
  }),
  update: op("update", updateFieldsWith(ApplyIdInput)),
  close: op("close", closeFieldsWith(ApplyIdInput)),
  reopen: op("reopen", reopenFieldsWith(ApplyIdInput)),
  move: op("move", moveFieldsWith(ApplyIdInput)),
  delete: op("delete", deleteFieldsWith(ApplyIdInput)),
  link: op("link", edgeFieldsWith(ApplyIdInput)),
  unlink: op("unlink", edgeFieldsWith(ApplyIdInput)),
  add_goal: op("add_goal", addGoalFieldsWith(ApplyIdInput)),
  edit_goal: op("edit_goal", editGoalFieldsWith(ApplyIdInput)),
  remove_goal: op("remove_goal", removeGoalFieldsWith(ApplyIdInput)),
  approve_goals: op("approve_goals", approveGoalsFieldsWith(ApplyIdInput)),
  reject_goal: op("reject_goal", rejectGoalFieldsWith(ApplyIdInput)),
  mark_goal_achieved: op("mark_goal_achieved", markGoalFieldsWith(ApplyIdInput, achievedEvidence)),
  mark_goal_unmet: op("mark_goal_unmet", markGoalFieldsWith(ApplyIdInput, unmetEvidence)),
  add_comment: op("add_comment", addCommentFieldsWith(ApplyIdInput)),
  delete_comment: op("delete_comment", deleteCommentFields),
};

/** A write tool apply can run. */
export type ApplyOpName = keyof typeof applyOps;

/** The fields of each apply op that name a thing, where a "$name" may stand for its id. */
export const applyOpIdFields: { readonly [K in ApplyOpName]: ReadonlyArray<string> } = {
  create: ["parent"],
  update: ["id"],
  close: ["id", "reparent_notes_to"],
  reopen: ["id"],
  move: ["id", "parent"],
  delete: ["id"],
  link: ["source", "target"],
  unlink: ["source", "target"],
  add_goal: ["id"],
  edit_goal: ["id"],
  remove_goal: ["id"],
  approve_goals: ["id"],
  reject_goal: ["id"],
  mark_goal_achieved: ["id"],
  mark_goal_unmet: ["id"],
  add_comment: ["id"],
  delete_comment: [],
};

export const ApplyOp = Schema.Union(Object.values(applyOps));
export type ApplyOp = typeof ApplyOp.Type;

const opsDescription =
  "The ops to run, in order, all in one transaction. Each op is {op: <write tool name>, ...that tool's input}; " +
  'a create op may set ref, a "$name" a later op uses wherever it takes a thing id.';

export const ApplyInput = Schema.Struct({
  ops: nonEmpty(ApplyOp).annotate({ description: opsDescription }),
  token: RenewToken,
});
export type ApplyInput = typeof ApplyInput.Type;

/**
 * apply's input with each op left undecoded: `decodeToolInput` checks this
 * first, then decodes each op by its `op` name, so a bad op is refused with its
 * own problems and its index rather than against every op shape.
 */
export const ApplyShell = Schema.Struct({
  ops: nonEmpty(Schema.Unknown).annotate({ description: opsDescription }),
  token: RenewToken,
});

/**
 * The project a call works in, which every tool but `prime`, `projects` and
 * `create_project` takes. The host reads it: a relay sends it to the server as
 * the request's project, and the server refuses one that names a different
 * project from the request's.
 */
export const ProjectArgument = Schema.String.annotate({
  description:
    "The project to work in, by name or alias. Omit it for the session's project; pass it when the session has none or another project is meant.",
});

/** A tool's published input: `input`'s fields, then an optional `project`. */
export const withProject = <F extends Schema.Struct.Fields>(input: Schema.Struct<F>) =>
  Schema.Struct({ ...input.fields, project: Schema.optionalKey(ProjectArgument) });

/**
 * `projects` takes nothing: an object with no keys. (An empty Struct would
 * admit any value but null.)
 */
export const ProjectsInput = Schema.Record(Schema.String, Schema.Never);
export type ProjectsInput = typeof ProjectsInput.Type;

export const CreateProjectInput = Schema.Struct({
  project: Schema.String.annotate({
    description:
      "The new project's name: one or more `/`-separated segments of letters, digits, `.`, `_` and `-`.",
  }),
});
export type CreateProjectInput = typeof CreateProjectInput.Type;

/** The procedure topics `prime` serves, in the order a refusal lists them. */
export const primeTopics = [
  "planning",
  "implementing",
  "executing",
  "goal-verification",
  "delivery-review",
  "triage",
  "reference",
] as const;

export const PrimeInput = Schema.Struct({
  topic: Schema.Literals(primeTopics).annotate({ description: "The procedure to load." }),
});
export type PrimeInput = typeof PrimeInput.Type;
