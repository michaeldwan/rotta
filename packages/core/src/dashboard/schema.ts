import { Schema } from "effect";
import { Frontier, Status } from "../tools/inputs.ts";
import {
  Actor,
  Ancestor,
  ChildRef,
  Comment,
  detailFields,
  EdgeRef,
  Edges,
  EffectEntry,
  FrontierReason,
  Goal,
  summaryFields,
  thingFields,
} from "../tools/outputs.ts";

// The dashboard API's wire shapes, served at /<project>/-/api and read by
// the SPA in packages/web, which imports these types. Unlike the tool outputs, nothing
// here is projected: the API returns whole things. The shapes both describe
// (a thing's fields, its edges, goals, comments and ancestors) are the tool
// outputs' (../tools/outputs.ts).

export { Actor, Ancestor, ChildRef, Comment, EdgeRef, Edges, EffectEntry, FrontierReason, Goal };

/** An ISO 8601 UTC timestamp with milliseconds. */
const Timestamp = Schema.String;
const optional = Schema.optionalKey;

/**
 * A thing as the API returns it. The forest's things carry edges; search rows
 * don't; the detail read adds comments, ancestor_ids, the thing's own
 * summary, and the ancestors those name, which show returns beside its items.
 */
export const Thing = Schema.Struct({
  ...thingFields,
  ...detailFields,
  ...summaryFields,
  ancestors: optional(Schema.Array(Ancestor)),
});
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
  ...detailFields,
  effects: optional(Schema.Array(EffectEntry)),
});
export type StatusWriteResponse = typeof StatusWriteResponse.Type;

/** GET /_/projects: every project the server serves, by name. */
export const ProjectsResponse = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ project: Schema.String })),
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
