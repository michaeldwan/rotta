import { Schema } from "effect";
import { Frontier, Status, ThingType } from "../tools/inputs.ts";
import { EffectEntry } from "../tools/outputs.ts";

export { EffectEntry };

// The dashboard API's wire shapes, served at /{owner}/{project}/api and read by
// the SPA in web/, which imports these types. Unlike the tool outputs, nothing
// here is projected: the API returns whole things. A field a thing doesn't have
// (no subtype, no edges, not claimed) is left out, never null.

const Id = Schema.Int;
/** An ISO 8601 UTC timestamp with milliseconds. */
const Timestamp = Schema.String;
const optional = Schema.optionalKey;

/** The thing at the other end of an edge, with the edge's last write. */
export const EdgeRef = Schema.Struct({
  id: Id,
  title: Schema.String,
  status: Status,
  updated_at: optional(Timestamp),
  updated_by: optional(Schema.String),
});
export type EdgeRef = typeof EdgeRef.Type;

const EdgeGroups = Schema.Record(Schema.String, Schema.Array(EdgeRef));

/** A thing's live edges by direction, then edge type. */
export const Edges = Schema.Struct({
  outgoing: optional(EdgeGroups),
  incoming: optional(EdgeGroups),
});
export type Edges = typeof Edges.Type;

/** Why a thing reads blocked, or what a reviewable plan still has open. */
export const FrontierReason = Schema.Struct({
  type: Schema.String,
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
  verdict: optional(Schema.String),
  state: Schema.String,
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

/**
 * What a thing inherits along child_of: each ancestor's title and body, then
 * the comments homed on them (`kind: "comment"`, and `id` is the comment's).
 */
export const InheritedContext = Schema.Struct({
  id: Id,
  title: Schema.String,
  body: Schema.String,
  kind: optional(Schema.Literal("comment")),
  created_at: optional(Timestamp),
  created_by: optional(Schema.String),
});
export type InheritedContext = typeof InheritedContext.Type;

/** A thing sharing a child_of parent. */
export const Sibling = Schema.Struct({ id: Id, title: Schema.String, status: Status });
export type Sibling = typeof Sibling.Type;

const thingFields = {
  id: Id,
  title: Schema.String,
  body: Schema.String,
  type: ThingType,
  status: Status,
  subtype: optional(Schema.String),
  tags: optional(Schema.Array(Schema.String)),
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
  /** The detail read only: the thing's own comments. */
  comments: optional(Schema.Array(Comment)),
  /** The detail read only. */
  inherited_context: optional(Schema.Array(InheritedContext)),
  /** The detail read only. */
  siblings: optional(Schema.Array(Sibling)),
};

/**
 * A thing as the API returns it. The forest's things carry edges; search rows
 * don't; the detail read adds comments, inherited context and siblings.
 */
export const Thing = Schema.Struct(thingFields);
export type Thing = typeof Thing.Type;

/** A forest node: a thing and its child_of children, in display order. */
export interface TreeNode {
  readonly thing: Thing;
  /** Left out for a leaf. */
  readonly children?: ReadonlyArray<TreeNode>;
}
export const TreeNode: Schema.Codec<TreeNode> = Schema.Struct({
  thing: Thing,
  children: optional(Schema.Array(Schema.suspend((): Schema.Codec<TreeNode> => TreeNode))),
}).annotate({ identifier: "TreeNode" });

/** GET api/forest: every root (a thing with no child_of parent) and its subtree. */
export const Forest = Schema.Array(TreeNode);
export type Forest = typeof Forest.Type;

/** GET api/search: at most 50 things, and whether another matched. */
export const SearchResponse = Schema.Struct({
  items: Schema.Array(Thing),
  has_more: Schema.Boolean,
});
export type SearchResponse = typeof SearchResponse.Type;

/** GET api/version: a number that changes whenever the project's data does. */
export const VersionResponse = Schema.Struct({ data_version: Schema.Int });
export type VersionResponse = typeof VersionResponse.Type;

/** Every failure: `{error, code, detail?}`, the shape the MCP tools refuse with. */
export const ApiError = Schema.Struct({
  error: Schema.String,
  code: Schema.String,
  detail: optional(Schema.Unknown),
});
export type ApiError = typeof ApiError.Type;

/**
 * GET api/meta: the project, the vocabularies the controls offer, and the
 * store behind the server. `store.live` says whether writes land in real data.
 */
export const Meta = Schema.Struct({
  owner: Schema.String,
  project: Schema.String,
  statuses: Schema.Array(Status),
  frontiers: Schema.Array(Frontier),
  /** The statuses a change to needs a message. */
  terminal: Schema.Array(Status),
  store: Schema.Struct({ path: Schema.String, live: Schema.Boolean }),
});
export type Meta = typeof Meta.Type;

/**
 * POST api/things/{id}/status. `from` is the status the client saw: the write
 * lands only while the thing still has it. `message` is required for done and
 * canceled, and lands as a comment.
 */
export const StatusWriteRequest = Schema.Struct({
  status: Status,
  from: Status,
  message: optional(Schema.String),
});
export type StatusWriteRequest = typeof StatusWriteRequest.Type;

/** The detail of a 409 `conflict`: the status sent as `from`, and the one the thing has. */
export const StatusConflictDetail = Schema.Struct({ expected: Status, current: Status });
export type StatusConflictDetail = typeof StatusConflictDetail.Type;

/** The status write's result: the thing after the write, and the write's effects. */
export const StatusWriteResponse = Schema.Struct({
  ...thingFields,
  effects: optional(Schema.Array(EffectEntry)),
});
export type StatusWriteResponse = typeof StatusWriteResponse.Type;

/** GET /_/projects: every project the server serves, by owner. */
export const ProjectsResponse = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ owner: Schema.String, project: Schema.String })),
});
export type ProjectsResponse = typeof ProjectsResponse.Type;

/**
 * One project's periodic backups, as the server that takes them sees them.
 * A check backs the project up when a backup is due, then applies retention.
 */
export const BackupStatus = Schema.Struct({
  project: Schema.String,
  /** When the server last checked the project's backups; left out before its first check. */
  checked_at: optional(Timestamp),
  /** Why that check failed, or why the project's backups can't be read; left out when neither. */
  error: optional(Schema.String),
  /** When the newest backup of the project, of any reason, was taken; left out when it has none. */
  newest_backup_at: optional(Timestamp),
  /**
   * The newest backup is older than twice the periodic interval, or there is
   * none after a check.
   */
  stale: Schema.Boolean,
});
export type BackupStatus = typeof BackupStatus.Type;

/**
 * GET /_/status: the server's version and each project's backups. A host that
 * takes no periodic backups lists none.
 */
export const ServerStatus = Schema.Struct({
  version: Schema.String,
  backups: Schema.Array(BackupStatus),
});
export type ServerStatus = typeof ServerStatus.Type;
