import { Schema, Struct } from "effect";
import { Actor } from "../Actor.ts";
import { IdRefusal } from "../errors.ts";
import { commentResultNames, edgeResultNames, workingFieldNames } from "../fields.ts";
import { EdgeType, Frontier, GoalState, Status, ThingType, Verdict } from "./inputs.ts";

// The output of every agent tool, as Effect Schemas, and the shapes they share
// with the dashboard API (../dashboard/schema.ts). A read's result is projected
// to the fields the call asked for (`fields`), and a write's to its default
// view, so every top-level key of a tool's result item is optional; every
// field a result can carry is typed, and no schema admits a key it doesn't
// name. Nested objects keep their required keys. Ids are integers; timestamps
// are ISO 8601 UTC strings with milliseconds.

const Id = Schema.Int;
/** An ISO 8601 UTC timestamp with milliseconds. */
const Timestamp = Schema.String;
const optional = Schema.optionalKey;

export { Actor } from "../Actor.ts";
export { GoalState } from "./inputs.ts";

/**
 * Why a thing reads blocked, or, for open_descendant, what a reviewable plan
 * still has open; in the order a thing's reasons sort in.
 */
export const FrontierReasonType = Schema.Literals([
  "open_blocker",
  "ancestor_blocker",
  "ancestor_unapproved",
  "open_child",
  "unplanned_child",
  "goal_unapproved",
  "no_goals",
  "open_descendant",
]);
export type FrontierReasonType = typeof FrontierReasonType.Type;

/**
 * A thing's current summary, else null: a TLDR of what it is and why it exists,
 * generated from its title, body and goal outcomes as they are now.
 */
const Summary = Schema.NullOr(Schema.String).annotate({
  description:
    "A short summary of its title, body and goal outcomes as they are now; null when there is no current summary.",
});

/** The thing at the other end of an edge, with its summary and the edge's last write. */
export const EdgeRef = Schema.Struct({
  id: Id,
  title: Schema.String,
  status: Status,
  /** Sent by the tool reads (show, and list, tree and ready when edges is named); the dashboard leaves it out. */
  summary: optional(Summary),
  updated_at: optional(Timestamp),
  updated_by: optional(Actor),
}).annotate({ identifier: "EdgeRef" });
export type EdgeRef = typeof EdgeRef.Type;

const EdgeGroups = Schema.Record(EdgeType, optional(Schema.Array(EdgeRef)));

/** A thing's live edges by direction, then edge type. */
export const Edges = Schema.Struct({
  outgoing: optional(EdgeGroups),
  incoming: optional(EdgeGroups),
});
export type Edges = typeof Edges.Type;

/** Why a thing reads blocked, or what a reviewable plan still has open. */
export const FrontierReason = Schema.Struct({
  type: FrontierReasonType,
  /** The thing responsible; for goal_unapproved, the goal's id within the thing. */
  thing_id: Id,
});
export type FrontierReason = typeof FrontierReason.Type;

/** A live goal with its derived review state. */
export const Goal = Schema.Struct({
  id: Id,
  thing_id: Id,
  outcome: Schema.String,
  verification: Schema.String,
  position: Schema.Int,
  created_at: Timestamp,
  created_by: optional(Actor),
  updated_at: optional(Timestamp),
  updated_by: optional(Actor),
  verdict: optional(Verdict),
  state: GoalState,
  description: optional(Schema.String),
  stamped_at: optional(Timestamp),
  stamp_actor: optional(Actor),
});
export type Goal = typeof Goal.Type;

/**
 * A comment homed on a thing; a status change's message carries from_status
 * and to_status. They are strings, not Status: historical comments can name
 * statuses outside the current set.
 */
export const Comment = Schema.Struct({
  id: Id,
  title: optional(Schema.String),
  body: Schema.String,
  created_at: Timestamp,
  created_by: optional(Actor),
  from_status: optional(Schema.String),
  to_status: optional(Schema.String),
});
export type Comment = typeof Comment.Type;

/** A thing with a child_of edge to an ancestor. */
export const ChildRef = Schema.Struct({ id: Id, title: Schema.String, status: Status });
export type ChildRef = typeof ChildRef.Type;

/**
 * A child_of ancestor of a thing show returned, sent once per call however
 * many items name it: what it is, its summary and its children. Show its id
 * for the rest.
 */
export const Ancestor = Schema.Struct({
  id: Id,
  title: Schema.String,
  type: ThingType,
  status: Status,
  summary: Summary,
  /** Every thing with a child_of edge to it, oldest first. */
  children: optional(Schema.Array(ChildRef)),
}).annotate({ identifier: "Ancestor" });
export type Ancestor = typeof Ancestor.Type;

/**
 * A thing named in a mutation's effects: enough to act on without another
 * read. A moved note also names the parents it lost and the thing it moved to.
 */
export const EffectRecord = Schema.Struct({
  id: Id,
  title: Schema.String,
  status: Status,
  type: ThingType,
  removed_parents: optional(Schema.Array(Id)),
  linked_to: optional(Id),
});
export type EffectRecord = typeof EffectRecord.Type;

/** One secondary effect of a mutation: a cascaded, preserved or moved thing, or a removed parent. */
export const EffectEntry = Schema.Struct({
  record: EffectRecord,
  relation: Schema.Literals([
    "reparented_note",
    "removed_parent",
    "cascaded_descendant",
    "preserved_boundary",
  ]),
});
export type EffectEntry = typeof EffectEntry.Type;

/**
 * The live claim on a thing: who took it, when it was first taken, and when it
 * expires unless a call carrying its token renews it.
 */
export const ThingClaim = Schema.Struct({
  claimed_by: optional(Actor),
  claimed_at: Timestamp,
  expires_at: Timestamp,
  yours: optional(
    Schema.Boolean.annotate({
      description: "Present, true, when ready was given the token that holds the claim.",
    }),
  ),
}).annotate({ identifier: "ThingClaim" });
export type ThingClaim = typeof ThingClaim.Type;

/**
 * Every field of a thing as a read returns it whole. A field a thing doesn't
 * have (no subtype, no edges, not claimed) is left out, never null.
 */
export const thingFields = {
  id: Id,
  title: Schema.String,
  body: Schema.String,
  type: ThingType,
  status: Status,
  subtype: optional(Schema.String),
  tags: optional(Schema.Array(Schema.String)),
  /** Free-form by design: any JSON value under any key. */
  properties: optional(Schema.Record(Schema.String, Schema.Unknown)),
  frontier: optional(Frontier),
  frontier_reasons: optional(Schema.Array(FrontierReason)),
  /** A live claim is held. */
  claimed: optional(Schema.Boolean),
  claim: optional(ThingClaim),
  stale: optional(Schema.Boolean),
  created_at: Timestamp,
  updated_at: Timestamp,
  created_by: optional(Actor),
  updated_by: optional(Actor),
  edges: optional(Edges),
  goals: optional(Schema.Array(Goal)),
  /** The thing's child_of parents, oldest first. */
  parent_ids: optional(Schema.Array(Id)),
};

/** What a thing's detail read (show, the dashboard's api/things/{id}) composes onto it. */
export const detailFields = {
  /** The thing's own comments. */
  comments: optional(Schema.Array(Comment)),
  /** Every child_of ancestor's id, nearest first. */
  ancestor_ids: optional(Schema.Array(Id)),
};

/** The summary list, tree, ready and show can add to a thing. */
export const summaryFields = { summary: optional(Summary) };

/** Fields with every key optional, for a projected result. */
const projected = <F extends Schema.Struct.Fields>(fields: F) =>
  Struct.map(fields, Schema.optionalKey);

const projectedStruct = <F extends Schema.Struct.Fields>(fields: F, description: string) =>
  Schema.Struct(projected(fields)).annotate({ description });

/** The working view: the fields every write that returns a thing returns. */
const workingFields = Struct.pick(thingFields, workingFieldNames);

const effectsField = {
  effects: Schema.Array(EffectEntry).annotate({
    description:
      "What the write changed besides the thing: work a cancel cascaded to, notes it moved, parents it removed. Absent when nothing else changed.",
  }),
};

/** What create, update and reopen return. */
export const ThingResultOutput = projectedStruct(workingFields, "The thing in its working view.");
export type ThingResultOutput = typeof ThingResultOutput.Type;

/** What close, move and delete return: the thing, and what else the write changed. */
export const ThingEffectsOutput = projectedStruct(
  { ...workingFields, ...effectsField },
  "The thing in its working view, with the write's effects.",
);
export type ThingEffectsOutput = typeof ThingEffectsOutput.Type;

/** What the goal tools return: the plan with its goals. */
export const GoalsResultOutput = projectedStruct(
  { ...workingFields, goals: thingFields.goals },
  "The plan in its working view, with its goals.",
);
export type GoalsResultOutput = typeof GoalsResultOutput.Type;

/**
 * A goal approve_goals left alone when no goals were named: already approved
 * or achieved, or rejected and not edited since.
 */
export const SkippedGoal = Schema.Struct({
  id: Id,
  reason: Schema.Literals(["approved", "achieved", "rejected"]),
});
export type SkippedGoal = typeof SkippedGoal.Type;

const skippedField = {
  skipped: Schema.Array(SkippedGoal).annotate({
    description:
      "Goals approve_goals left alone because none were named, each with why: approved or achieved already, or rejected and not edited since. Absent when it skipped none.",
  }),
};

/** What approve_goals returns: the plan with its goals, and the goals it skipped. */
export const ApproveGoalsOutput = projectedStruct(
  { ...workingFields, goals: thingFields.goals, ...skippedField },
  "The plan in its working view, with its goals and the goals the call skipped.",
);
export type ApproveGoalsOutput = typeof ApproveGoalsOutput.Type;

/** A thing an apply op returned: any of the shapes the write tools above return. */
const ApplyThingOutput = projectedStruct(
  { ...workingFields, goals: thingFields.goals, ...skippedField, ...effectsField },
  "The thing in its working view, with the plan's goals for a goal op, the goals approve_goals skipped, and the write's effects for close, move and delete.",
);

/** A thing show returned: the row with its comments, its ancestors' ids and its summary. */
export const ShowThingOutput = projectedStruct(
  { ...thingFields, ...detailFields, ...summaryFields },
  "A thing with its edges, own comments, ancestor ids and summary, projected to the selected fields.",
);
export type ShowThingOutput = typeof ShowThingOutput.Type;

/** A thing list returned. */
export const ListThingOutput = projectedStruct(
  { ...thingFields, ...summaryFields },
  "A thing, projected to the selected fields; the working view when fields is omitted.",
);
export type ListThingOutput = typeof ListThingOutput.Type;

/** A thing ready returned. */
export const ReadyThingOutput = projectedStruct(
  { ...thingFields, ...summaryFields, unblocks: Schema.Int },
  "A thing on the actionable frontier plus an unblocks count; with include_claimed, claimed rows carry their claim.",
);
export type ReadyThingOutput = typeof ReadyThingOutput.Type;

export interface TreeNodeOutput extends ListThingOutput {
  readonly children: ReadonlyArray<TreeNodeOutput>;
}

/** A node of a tree: a projected thing and its child_of children. */
export const TreeNodeOutput: Schema.Codec<TreeNodeOutput> = Schema.Struct({
  ...projected({ ...thingFields, ...summaryFields }),
  children: Schema.Array(Schema.suspend((): Schema.Codec<TreeNodeOutput> => TreeNodeOutput)),
}).annotate({
  identifier: "TreeNode",
  description:
    "A thing with its child_of subtree under children, each node projected to the selected fields.",
});

/** Every field of an edge row. link and unlink return the ones `edgeView` names. */
export const edgeFields = {
  source_id: Id,
  target_id: Id,
  type: EdgeType,
  created_at: Timestamp,
  created_by: optional(Actor),
  updated_at: optional(Timestamp),
  updated_by: optional(Actor),
};

/** An edge link or unlink returned. */
export const EdgeOutput = projectedStruct(
  Struct.pick(edgeFields, edgeResultNames),
  "The edge, with its last write.",
);
export type EdgeOutput = typeof EdgeOutput.Type;

/**
 * Every field of a comment row; from_status and to_status are strings, as on
 * Comment. add_comment and delete_comment return the ones `commentView` names.
 */
export const commentFields = {
  id: Id,
  thing_id: Id,
  title: optional(Schema.String),
  body: Schema.String,
  created_at: Timestamp,
  created_by: optional(Actor),
  updated_at: optional(Timestamp),
  updated_by: optional(Actor),
  from_status: optional(Schema.String),
  to_status: optional(Schema.String),
};

/** A comment add_comment or delete_comment returned. */
export const CommentOutput = projectedStruct(
  Struct.pick(commentFields, commentResultNames),
  "The comment: its id, home, body and who wrote it when.",
);
export type CommentOutput = typeof CommentOutput.Type;

/**
 * The claim now held on a thing. token is the value to pass back to re-claim,
 * release and renew. It expires at expires_at unless a call carrying the token
 * renews it first.
 */
export const ClaimOutput = Schema.Struct({
  thing_id: Id,
  token: optional(Schema.String),
  claimed_at: Timestamp,
  expires_at: Timestamp,
  claimed_by: optional(Actor),
});
export type ClaimOutput = typeof ClaimOutput.Type;

/** A released thing's id. Releasing an unclaimed thing is not an error. */
export const ReleaseOutput = Schema.Struct({ thing_id: Id });
export type ReleaseOutput = typeof ReleaseOutput.Type;

const items = <S extends Schema.Top>(item: S, description: string) =>
  Schema.Struct({ items: Schema.Array(item).annotate({ description }) });

/**
 * The result of a call over several ids: the ids that worked, and a refusal
 * for each that didn't. The call is refused only when every id failed.
 */
const eachIdResult = <S extends Schema.Top>(item: S, description: string) =>
  Schema.Struct({
    items: Schema.Array(item).annotate({ description }),
    errors: optional(
      Schema.Array(IdRefusal).annotate({
        description:
          "Present when some ids failed: a refusal for each, with its id. The call is refused only when every id failed.",
      }),
    ),
  });

export const ShowOutput = Schema.Struct({
  ...eachIdResult(ShowThingOutput, "One thing per id that worked, in the order given.").fields,
  ancestors: optional(
    Schema.Array(Ancestor).annotate({
      description:
        "Each ancestor an item's ancestor_ids names, once, in the order first named: its id, title, type, status, summary and children. Present when the items include ancestor_ids.",
    }),
  ),
});
export type ShowOutput = typeof ShowOutput.Type;
export const ListOutput = items(ListThingOutput, "The matching things.");
export type ListOutput = typeof ListOutput.Type;
export const TreeOutput = eachIdResult(
  TreeNodeOutput,
  "One tree per id that worked, in the order given.",
);
export type TreeOutput = typeof TreeOutput.Type;
export const ReadyOutput = items(ReadyThingOutput, "The things ready to pick up.");
export type ReadyOutput = typeof ReadyOutput.Type;
export const ApplyOutput = items(
  Schema.Union([ApplyThingOutput, EdgeOutput, CommentOutput]),
  "One result per op, in the order given, as the tool it names returns it: an edge for link and unlink, a comment for add_comment and delete_comment, else the thing.",
);
export type ApplyOutput = typeof ApplyOutput.Type;
export const ClaimsOutput = eachIdResult(
  ClaimOutput,
  "One claim per id that worked, in the order given.",
);
export type ClaimsOutput = typeof ClaimsOutput.Type;
export const ReleasesOutput = eachIdResult(
  ReleaseOutput,
  "One result per id that worked, in the order given.",
);
export type ReleasesOutput = typeof ReleasesOutput.Type;

export const ProjectsOutput = items(
  Schema.Struct({
    name: Schema.String.annotate({ description: "The project's name." }),
    aliases: Schema.Array(Schema.String).annotate({
      description: "Other names that reach the project.",
    }),
  }),
  "Every project on this server, by name.",
);

export const CreateProjectOutput = Schema.Struct({
  project: Schema.String.annotate({ description: "The project's own name." }),
  created: Schema.Boolean.annotate({
    description: "false when a project by this name or alias already existed.",
  }),
});
