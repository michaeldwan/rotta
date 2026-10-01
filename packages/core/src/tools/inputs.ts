import { Schema } from "effect";

// The input of every agent tool, as Effect Schemas. They decode strictly: an
// unknown field is refused (decode with `onExcessProperty: "error"`, which
// `decodeToolInput` does). Rules a schema can't state (reserved property keys,
// a blank subtype, tag normalization, the message a close needs) are checked
// by the operations and refused as ValidationError.
//
// Ids are integers. Wherever a thing is named, a tool takes 42, "42", "#42",
// or an imported thing's old 16-character id or a unique prefix of it; in
// apply, a "$name" declared by an earlier new op.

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

/** A reference to a thing, before it is looked up. */
export const ThingRefInput = Schema.Union([Schema.Int, Schema.String]).annotate({
  description:
    'A thing id: 42, "42", "#42", or an imported thing\'s old 16-character id or a unique prefix of it.',
});
export type ThingRefInput = typeof ThingRefInput.Type;

/** A goal's number within its plan, or a comment's id. */
const NumberRefInput = Schema.Union([Schema.Int, Schema.String]);

const nonEmpty = <S extends Schema.Top>(item: S) =>
  Schema.Array(item).pipe(Schema.check(Schema.isMinLength(1)));

const Ids = (description: string) => nonEmpty(ThingRefInput).annotate({ description });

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

const Fields = Schema.String.annotate({
  description: "Comma-separated dotted paths to return, or all or slim.",
});

const Message = Schema.String.annotate({
  description: "Why the thing closed: required when status is done or canceled.",
});

const Properties = Schema.Record(Schema.String, Schema.Unknown);

const propertiesDescription =
  "Free-form properties. A key naming a column (title, status, …) is refused.";

/** A goal declared on create: an outcome and how to verify it. */
export const GoalDeclaration = Schema.Struct({
  outcome: NonBlank,
  verification: NonBlank,
  position: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)))),
});
export type GoalDeclaration = typeof GoalDeclaration.Type;

/** One entry of an update's goals merge. */
export const GoalMerge = Schema.Struct({
  id: Schema.optionalKey(NumberRefInput),
  outcome: Schema.optionalKey(NonBlank),
  verification: Schema.optionalKey(NonBlank),
  position: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)))),
  remove: Schema.optionalKey(Schema.Boolean),
  stamp: Schema.optionalKey(
    Schema.Struct({ verdict: Verdict, description: Schema.optionalKey(Schema.String) }),
  ),
});
export type GoalMerge = typeof GoalMerge.Type;

/** One entry of an update's comments merge: remove-only. */
export const CommentRemoval = Schema.Struct({
  id: NumberRefInput,
  remove: Schema.Literal(true),
});
export type CommentRemoval = typeof CommentRemoval.Type;

const newFields = {
  title: Title,
  body: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(ThingType),
  status: Schema.optionalKey(Status),
  subtype: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  properties: Schema.optionalKey(Properties.annotate({ description: propertiesDescription })),
  goals: Schema.optionalKey(
    Schema.Array(GoalDeclaration).annotate({
      description:
        "A plan's goals, each an outcome and how to verify it. A plan without goals is blocked.",
    }),
  ),
  message: Schema.optionalKey(Message),
};

export const NewInput = Schema.Struct({ ...newFields, fields: Schema.optionalKey(Fields) });
export type NewInput = typeof NewInput.Type;

const updateFields = {
  id: ThingRefInput,
  title: Schema.optionalKey(Title),
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(ThingType),
  status: Schema.optionalKey(Status),
  subtype: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  properties: Schema.optionalKey(
    Properties.annotate({ description: `${propertiesDescription} null deletes a key.` }),
  ),
  goals: Schema.optionalKey(
    Schema.Array(GoalMerge).annotate({
      description:
        "Goal changes, each merged into the thing's goals: {id, outcome?, verification?, position?} edits one " +
        "(a prose edit returns it to declared), no id adds one, {id, remove:true} removes one, and " +
        "{id, stamp:{verdict, description?}} records a verdict. Goals not named are left as they are.",
    }),
  ),
  comments: Schema.optionalKey(
    Schema.Array(CommentRemoval).annotate({
      description: "Comments to remove, each {id, remove:true}. Add comments with comment.",
    }),
  ),
  message: Schema.optionalKey(Message),
  reparent_to: Schema.optionalKey(
    Schema.NullOr(ThingRefInput).annotate({
      description: "The thing's only child_of parent from now on; null removes every parent.",
    }),
  ),
  reparent_notes_to: Schema.optionalKey(
    ThingRefInput.annotate({
      description:
        "A plan above this thing to move its open note descendants under, in this update, so it can close.",
    }),
  ),
};

export const UpdateInput = Schema.Struct({ ...updateFields, fields: Schema.optionalKey(Fields) });
export type UpdateInput = typeof UpdateInput.Type;

export const CommentInput = Schema.Struct({
  id: ThingRefInput.annotate({
    description: "The thing to home the comment on (a comment has exactly one home).",
  }),
  title: Schema.optionalKey(CommentTitle),
  body: Schema.optionalKey(Schema.String),
  fields: Schema.optionalKey(Fields),
});
export type CommentInput = typeof CommentInput.Type;

const edgeFields = { source: ThingRefInput, target: ThingRefInput, type: EdgeType };

export const LinkInput = Schema.Struct({ ...edgeFields, fields: Schema.optionalKey(Fields) });
export type LinkInput = typeof LinkInput.Type;

export const UnlinkInput = LinkInput;
export type UnlinkInput = LinkInput;

export const DeleteInput = Schema.Struct({ id: ThingRefInput, fields: Schema.optionalKey(Fields) });
export type DeleteInput = typeof DeleteInput.Type;

export const ShowInput = Schema.Struct({
  ids: Ids("Thing ids."),
  fields: Schema.optionalKey(Fields),
});
export type ShowInput = typeof ShowInput.Type;

const StringOr = <S extends Schema.Top>(value: S) => Schema.Union([value, Schema.Array(value)]);

/** The list filter. Every key narrows; omitted, list returns open things. */
export const ListFilter = Schema.Struct({
  status: Schema.optionalKey(StringOr(Status)),
  type: Schema.optionalKey(StringOr(ThingType)),
  subtype: Schema.optionalKey(StringOr(Schema.String)),
  frontier: Schema.optionalKey(StringOr(Frontier)),
  unparented: Schema.optionalKey(Schema.Boolean),
  stale: Schema.optionalKey(Schema.Boolean),
  search: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(nonEmpty(Schema.String)),
  properties: Schema.optionalKey(Properties),
}).annotate({
  description:
    "status, type, subtype and frontier each take a value or a list (any of). " +
    'unparented:true keeps things with no child_of parent ({"type":"note","unparented":true} is the inbox); ' +
    "stale:true, things untouched for 14 days; search, any of its words in a title, body, goal or comment; " +
    "tags, things with all of them; properties, a key to a value or a list of values.",
});
export type ListFilter = typeof ListFilter.Type;

export const ListInput = Schema.Struct({
  filter: Schema.optionalKey(ListFilter),
  fields: Schema.optionalKey(Fields),
});
export type ListInput = typeof ListInput.Type;

export const TreeInput = Schema.Struct({
  ids: Ids("Root thing ids."),
  depth: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: "Max depth to walk (0 = unlimited).",
    }),
  ),
  fields: Schema.optionalKey(Fields),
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
      description: "Also return claimed work that is otherwise ready, with claimed_at.",
    }),
  ),
  fields: Schema.optionalKey(Fields),
});
export type ReadyInput = typeof ReadyInput.Type;

export const ClaimInput = Schema.Struct({
  ids: Ids("Thing ids to claim."),
  token: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "A token an earlier claim returned, to re-claim what it holds. Omit it to get a new one.",
    }),
  ),
});
export type ClaimInput = typeof ClaimInput.Type;

export const ReleaseInput = Schema.Struct({
  ids: Ids("Thing ids to release."),
  token: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The token the claim returned: releases only what it holds. Omit it to release whoever holds it.",
    }),
  ),
});
export type ReleaseInput = typeof ReleaseInput.Type;

const Ref = Schema.String.pipe(Schema.check(Schema.isPattern(/^\$.+/u)));

/** An apply op: the input of the tool it names, less fields. A new op may declare a $name. */
export const ApplyOp = Schema.Union([
  Schema.Struct({ op: Schema.Literal("new"), ref: Schema.optionalKey(Ref), ...newFields }),
  Schema.Struct({ op: Schema.Literal("update"), ...updateFields }),
  Schema.Struct({ op: Schema.Literal("link"), ...edgeFields }),
  Schema.Struct({ op: Schema.Literal("unlink"), ...edgeFields }),
  Schema.Struct({ op: Schema.Literal("delete"), id: ThingRefInput }),
]);
export type ApplyOp = typeof ApplyOp.Type;

export const ApplyInput = Schema.Struct({
  ops: nonEmpty(ApplyOp).annotate({
    description:
      "The ops to run, in order, all in one transaction. Each op is the input of the tool it names, " +
      "described there, less fields; a new op may set ref, a $name a later op uses in place of its id.",
  }),
  fields: Schema.optionalKey(Fields),
});
export type ApplyInput = typeof ApplyInput.Type;

export const PrimeInput = Schema.Struct({
  topic: Schema.String.annotate({
    description:
      "The procedure topic to load: one of planning, implementing, executing, goal-verification, delivery-review, triage, operating, reference.",
  }),
});
export type PrimeInput = typeof PrimeInput.Type;
