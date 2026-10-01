import { Schema, Struct } from "effect";
import { EdgeType, Frontier, Status, ThingType, Verdict } from "./inputs.ts";

// The output of every agent tool, as Effect Schemas, and the shapes they share
// with the dashboard API (../dashboard/schema.ts). A result is projected to the
// fields the call asked for (`fields`), so every key of a tool's result is
// optional; every field a result can carry is typed, and no schema admits a key
// it doesn't name. `fields` reaches into an object only through `properties`
// and `edges`, whose keys are all optional, so every other nested object keeps
// its required keys. Ids are integers; timestamps are ISO 8601 UTC strings
// with milliseconds.

const Id = Schema.Int;
/** An ISO 8601 UTC timestamp with milliseconds. */
const Timestamp = Schema.String;
const optional = Schema.optionalKey;

/**
 * A goal's derived review state: approved or achieved by its latest stamp, or
 * declared when it was never stamped, was rejected, or was edited since.
 */
export const GoalState = Schema.Literals(["declared", "approved", "achieved"]);
export type GoalState = typeof GoalState.Type;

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

/** The thing at the other end of an edge, with the edge's last write. */
export const EdgeRef = Schema.Struct({
  id: Id,
  title: Schema.String,
  status: Status,
  updated_at: optional(Timestamp),
  updated_by: optional(Schema.String),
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
  /** The thing responsible; for goal_unapproved, the goal's number within the thing. */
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
  created_by: optional(Schema.String),
  updated_at: optional(Timestamp),
  updated_by: optional(Schema.String),
  verdict: optional(Verdict),
  state: GoalState,
  description: optional(Schema.String),
  stamped_at: optional(Timestamp),
  stamp_actor: optional(Schema.String),
});
export type Goal = typeof Goal.Type;

/**
 * A comment homed on the thing; a status change's message carries from_status
 * and to_status. They are strings, not Status: a comment imported from the Go
 * store can name a status Go had before open, done and canceled (active,
 * planned, observed, submitted).
 */
export const Comment = Schema.Struct({
  id: Id,
  body: Schema.String,
  created_at: Timestamp,
  created_by: optional(Schema.String),
  from_status: optional(Schema.String),
  to_status: optional(Schema.String),
});
export type Comment = typeof Comment.Type;

/** An ancestor's title and body; `id` is the ancestor's. */
export const InheritedBody = Schema.Struct({
  id: Id,
  title: Schema.String,
  body: Schema.String,
});
export type InheritedBody = typeof InheritedBody.Type;

/**
 * A comment homed on an ancestor: `comment_id` is the comment's, `thing_id` the
 * ancestor's. Comment ids count separately from thing ids, so it has no `id`.
 */
export const InheritedComment = Schema.Struct({
  kind: Schema.Literal("comment"),
  comment_id: Id,
  thing_id: Id,
  title: Schema.String,
  body: Schema.String,
  created_at: Timestamp,
  created_by: optional(Schema.String),
});
export type InheritedComment = typeof InheritedComment.Type;

/**
 * What a thing inherits along child_of: each ancestor's title and body, then
 * the comments homed on them. `id` is only ever a thing's.
 */
export const InheritedContext = Schema.Union([InheritedBody, InheritedComment]);
export type InheritedContext = typeof InheritedContext.Type;

/** A thing sharing a child_of parent. */
export const Sibling = Schema.Struct({ id: Id, title: Schema.String, status: Status });
export type Sibling = typeof Sibling.Type;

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
  claimed: optional(Schema.Boolean),
  stale: optional(Schema.Boolean),
  created_at: Timestamp,
  updated_at: Timestamp,
  created_by: optional(Schema.String),
  updated_by: optional(Schema.String),
  edges: optional(Edges),
  goals: optional(Schema.Array(Goal)),
};

/** What a thing's detail read (show, the dashboard's api/things/{id}) composes onto it. */
export const detailFields = {
  /** The thing's own comments. */
  comments: optional(Schema.Array(Comment)),
  inherited_context: optional(Schema.Array(InheritedContext)),
  siblings: optional(Schema.Array(Sibling)),
};

/** Fields with every key optional, for a projected result. */
const projected = <F extends Schema.Struct.Fields>(fields: F) =>
  Struct.map(fields, Schema.optionalKey);

const projectedStruct = <F extends Schema.Struct.Fields>(fields: F, description: string) =>
  Schema.Struct(projected(fields)).annotate({ description });

/** A thing new, update or delete returned, with the effects of the write. */
export const ThingResultOutput = projectedStruct(
  { ...thingFields, effects: Schema.Array(EffectEntry) },
  "A thing, projected to the selected fields; the working view when fields is omitted.",
);
export type ThingResultOutput = typeof ThingResultOutput.Type;

/** A thing show returned: the row with its comments, inherited context and siblings. */
export const ShowThingOutput = projectedStruct(
  { ...thingFields, ...detailFields },
  "A thing with its edges, own comments, inherited context and siblings, projected to the selected fields.",
);
export type ShowThingOutput = typeof ShowThingOutput.Type;

/** A thing list returned. */
export const ListThingOutput = projectedStruct(
  thingFields,
  "A thing, projected to the selected fields; the working view when fields is omitted.",
);
export type ListThingOutput = typeof ListThingOutput.Type;

/** A thing ready returned. */
export const ReadyThingOutput = projectedStruct(
  { ...thingFields, unblocks: Schema.Int, claimed_at: Timestamp },
  "A thing on the actionable frontier plus an unblocks count; with include_claimed, claimed rows carry claimed_at.",
);
export type ReadyThingOutput = typeof ReadyThingOutput.Type;

export interface TreeNodeOutput extends ListThingOutput {
  readonly children: ReadonlyArray<TreeNodeOutput>;
}

/** A node of a tree: a projected thing and its child_of children. */
export const TreeNodeOutput: Schema.Codec<TreeNodeOutput> = Schema.Struct({
  ...projected(thingFields),
  children: Schema.Array(Schema.suspend((): Schema.Codec<TreeNodeOutput> => TreeNodeOutput)),
}).annotate({
  identifier: "TreeNode",
  description:
    "A thing with its child_of subtree under children, each node projected to the selected fields.",
});

/** An edge as link and unlink return it whole. */
export const edgeFields = {
  source_id: Id,
  target_id: Id,
  type: EdgeType,
  created_at: Timestamp,
  created_by: optional(Schema.String),
  updated_at: optional(Timestamp),
  updated_by: optional(Schema.String),
};

/** An edge link or unlink returned. */
export const EdgeOutput = projectedStruct(
  edgeFields,
  "An edge, projected to the selected fields; a trimmed default when fields is omitted.",
);
export type EdgeOutput = typeof EdgeOutput.Type;

/** A comment as comment returns it whole. from_status and to_status are strings, as on Comment. */
export const commentFields = {
  id: Id,
  thing_id: Id,
  title: optional(Schema.String),
  body: Schema.String,
  created_at: Timestamp,
  created_by: optional(Schema.String),
  updated_at: optional(Timestamp),
  updated_by: optional(Schema.String),
  from_status: optional(Schema.String),
  to_status: optional(Schema.String),
};

/** A comment comment returned. */
export const CommentOutput = projectedStruct(
  commentFields,
  "A comment, projected to the selected fields; a trimmed default when fields is omitted.",
);
export type CommentOutput = typeof CommentOutput.Type;

/** The claim now held on a thing. token is the value to pass back to re-claim or release. */
export const ClaimOutput = Schema.Struct({
  thing_id: Id,
  token: optional(Schema.String),
  claimed_at: Timestamp,
  claimed_by: optional(Schema.String),
});
export type ClaimOutput = typeof ClaimOutput.Type;

/** A released thing's id. Releasing an unclaimed thing is not an error. */
export const ReleaseOutput = Schema.Struct({ thing_id: Id });
export type ReleaseOutput = typeof ReleaseOutput.Type;

const items = <S extends Schema.Top>(item: S, description: string) =>
  Schema.Struct({ items: Schema.Array(item).annotate({ description }) });

export const NewOutput = ThingResultOutput;
export type NewOutput = ThingResultOutput;
export const UpdateOutput = ThingResultOutput;
export type UpdateOutput = ThingResultOutput;
export const DeleteOutput = ThingResultOutput;
export type DeleteOutput = ThingResultOutput;
export const LinkOutput = EdgeOutput;
export type LinkOutput = EdgeOutput;
export const UnlinkOutput = EdgeOutput;
export type UnlinkOutput = EdgeOutput;

export const ShowOutput = items(ShowThingOutput, "One thing per id, in the order given.");
export type ShowOutput = typeof ShowOutput.Type;
export const ListOutput = items(ListThingOutput, "The matching things.");
export type ListOutput = typeof ListOutput.Type;
export const TreeOutput = items(TreeNodeOutput, "One tree per id, in the order given.");
export type TreeOutput = typeof TreeOutput.Type;
export const ReadyOutput = items(ReadyThingOutput, "The things ready to pick up.");
export type ReadyOutput = typeof ReadyOutput.Type;
export const ApplyOutput = items(
  Schema.Union([ThingResultOutput, EdgeOutput]),
  "One result per op, in the order given: a thing for new, update and delete, an edge for link and unlink.",
);
export type ApplyOutput = typeof ApplyOutput.Type;
export const ClaimsOutput = items(ClaimOutput, "One claim per id, in the order given.");
export type ClaimsOutput = typeof ClaimsOutput.Type;
export const ReleasesOutput = items(ReleaseOutput, "One result per id, in the order given.");
export type ReleasesOutput = typeof ReleasesOutput.Type;
