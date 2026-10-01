import { Schema } from "effect";

// The output of every agent tool, as Effect Schemas. A result is projected to
// the fields the call asked for (`fields`), so each schema types the fields a
// call returns when it omits `fields` and admits any other field untyped: every
// key is optional, and the rest pass through. Ids are integers; timestamps are
// ISO 8601 UTC strings with milliseconds.

const open = <F extends Schema.Struct.Fields>(fields: F, description: string) =>
  Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]).annotate({ description });

const Id = Schema.Int;

/** One secondary effect of a mutation: a cascaded, preserved or moved thing, or a removed parent. */
export const EffectEntry = Schema.Struct({
  record: Schema.Record(Schema.String, Schema.Unknown),
  relation: Schema.String,
});
export type EffectEntry = typeof EffectEntry.Type;

const thingFields = {
  id: Schema.optionalKey(Id),
  title: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  frontier: Schema.optionalKey(Schema.String),
  claimed: Schema.optionalKey(Schema.Boolean),
  stale: Schema.optionalKey(Schema.Boolean),
  type: Schema.optionalKey(Schema.String),
  subtype: Schema.optionalKey(Schema.String),
};

/** A thing new, update or delete returned, with the effects of the write. */
export const ThingResultOutput = open(
  { ...thingFields, effects: Schema.optionalKey(Schema.Array(EffectEntry)) },
  "A thing, projected to the selected fields; the working view when fields is omitted.",
);
export type ThingResultOutput = typeof ThingResultOutput.Type;

/** A thing show returned: the row with its comments, inherited context and siblings. */
export const ShowThingOutput = open(
  thingFields,
  "A thing with its edges, own comments, inherited context and siblings, projected to the selected fields.",
);

/** A thing list returned. */
export const ListThingOutput = open(
  { ...thingFields, updated_by: Schema.optionalKey(Schema.String) },
  "A thing, projected to the selected fields; the working view when fields is omitted.",
);

/** A thing ready returned. */
export const ReadyThingOutput = open(
  {
    ...thingFields,
    unblocks: Schema.optionalKey(Schema.Int),
    claimed_at: Schema.optionalKey(Schema.String),
  },
  "A thing on the actionable frontier plus an unblocks count; with include_claimed, claimed rows carry claimed_at.",
);

export interface TreeNodeOutput {
  readonly children: ReadonlyArray<TreeNodeOutput>;
  readonly [key: string]: unknown;
}

/** A node of a tree: a projected thing and its child_of children. */
export const TreeNodeOutput: Schema.Codec<TreeNodeOutput> = open(
  {
    ...thingFields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<TreeNodeOutput> => TreeNodeOutput)),
  },
  "A thing with its child_of subtree under children, each node projected to the selected fields.",
).annotate({ identifier: "TreeNode" });

/** An edge link or unlink returned. */
export const EdgeOutput = open(
  {
    source_id: Schema.optionalKey(Id),
    target_id: Schema.optionalKey(Id),
    type: Schema.optionalKey(Schema.String),
    updated_at: Schema.optionalKey(Schema.String),
    updated_by: Schema.optionalKey(Schema.String),
  },
  "An edge, projected to the selected fields; a trimmed default when fields is omitted.",
);
export type EdgeOutput = typeof EdgeOutput.Type;

/** A comment comment returned. */
export const CommentOutput = open(
  {
    id: Schema.optionalKey(Id),
    thing_id: Schema.optionalKey(Id),
    body: Schema.optionalKey(Schema.String),
    created_at: Schema.optionalKey(Schema.String),
    created_by: Schema.optionalKey(Schema.String),
  },
  "A comment, projected to the selected fields; a trimmed default when fields is omitted.",
);
export type CommentOutput = typeof CommentOutput.Type;

/** The claim now held on a thing. token is the value to pass back to re-claim or release. */
export const ClaimOutput = Schema.Struct({
  thing_id: Id,
  token: Schema.optionalKey(Schema.String),
  claimed_at: Schema.String,
  claimed_by: Schema.optionalKey(Schema.String),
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
