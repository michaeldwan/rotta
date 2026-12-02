import { Schema } from "effect";
import { Frontier, Status, ThingType } from "../tools/inputs.ts";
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
  ThingClaim,
  thingFields,
} from "../tools/outputs.ts";

// The dashboard API's wire shapes, served at /<project>/-/api and read by
// the SPA in packages/web, which imports these types. Unlike the tool outputs, nothing
// here is projected: a detail read returns the whole thing, and the list
// (`ThingList`) a fixed set of fields per thing. The shapes both describe (a
// thing's fields, its edges, goals, comments and ancestors) are the tool
// outputs' (../tools/outputs.ts).

export {
  Actor,
  Ancestor,
  ChildRef,
  Comment,
  EdgeRef,
  Edges,
  EffectEntry,
  FrontierReason,
  Goal,
  ThingClaim,
};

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

/**
 * How many of a plan's goals are in each state (`GoalState`). `unmet` counts
 * the goals whose latest check was recorded unmet; each of those is also
 * counted under its state, approved or declared.
 */
export const GoalCounts = Schema.Struct({
  declared: Schema.Int,
  approved: Schema.Int,
  achieved: Schema.Int,
  unmet: Schema.Int,
});
export type GoalCounts = typeof GoalCounts.Type;

const Ids = Schema.Array(Schema.Int);

/** A thing's edges of each type other than child_of, in one direction: the other ends' ids. */
export const LinkIds = Schema.Struct({
  blocks: optional(Ids),
  relates_to: optional(Ids),
  supersedes: optional(Ids),
  duplicate_of: optional(Ids),
});
export type LinkIds = typeof LinkIds.Type;

/**
 * A thing as the list carries it: what a list row, an outline row or a graph
 * node draws, without its body, properties, goal text or comments, which the
 * detail read (api/things/{id}) sends.
 */
export const ListThing = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  type: ThingType,
  status: Status,
  subtype: optional(Schema.String),
  tags: optional(Schema.Array(Schema.String)),
  /** The thing's own frontier: what is under it never changes it. */
  frontier: Frontier,
  /** Why it is blocked, or what a reviewable plan still has open; as show sends them. */
  frontier_reasons: optional(Schema.Array(FrontierReason)),
  /** The live claim on it, as show sends it; left out when none is held. */
  claim: optional(ThingClaim),
  /** Open and untouched for 14 days. */
  stale: optional(Schema.Boolean),
  /** Its child_of parents, oldest first. */
  parent_ids: optional(Ids),
  updated_at: Timestamp,
  updated_by: optional(Actor),
  /** Its current summary; sent for open things only, and left out when there is none. */
  summary: optional(Schema.String),
  /** Its goals' counts by state; left out when it has no goals. */
  goals: optional(GoalCounts),
  /**
   * Its edges other than child_of, by direction, each the other ends' ids.
   * Every end is a live thing the list carries; `parent_ids` has the
   * outgoing child_of edges, and a thing's children are the things whose
   * `parent_ids` name it.
   */
  edges: optional(Schema.Struct({ outgoing: optional(LinkIds), incoming: optional(LinkIds) })),
});
export type ListThing = typeof ListThing.Type;

/**
 * GET api/things: every live thing in the project, open and closed, oldest
 * first, as the list carries it.
 */
export const ThingList = Schema.Struct({ things: Schema.Array(ListThing) });
export type ThingList = typeof ThingList.Type;

/** GET api/search: at most 50 things, and whether another matched. */
export const SearchResponse = Schema.Struct({
  items: Schema.Array(Thing),
  has_more: Schema.Boolean,
});
export type SearchResponse = typeof SearchResponse.Type;

/**
 * GET api/version: a number that changes whenever the project's data does.
 * A server that pushes changes sends the same shape as each message on its
 * api/changes WebSocket (`Meta.changes`).
 */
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
 * GET api/meta: the project, the vocabularies the controls offer, the store
 * behind the server, and how the page learns of a write. `store.live` says
 * whether writes land in real data. `changes` is `poll` when the page reads
 * api/version on a timer, and `socket` when the server pushes each new data
 * version over the api/changes WebSocket, beginning with the current one.
 */
export const Meta = Schema.Struct({
  project: Schema.String,
  statuses: Schema.Array(Status),
  frontiers: Schema.Array(Frontier),
  /** The statuses a change to needs a message. */
  terminal: Schema.Array(Status),
  store: Schema.Struct({ path: Schema.String, live: Schema.Boolean }),
  changes: Schema.Literals(["poll", "socket"]),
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

/**
 * What needs attention in a project: the open plans that need a person
 * (`needs_you`: reviewable plans, and plans whose reasons include
 * goal_unapproved or no_goals), the open things a live claim holds
 * (`claimed`), the things whose frontier is ready that no live claim holds
 * (`ready`), and the open notes with no parent (`inbox`).
 */
export const ProjectCounts = Schema.Struct({
  needs_you: Schema.Int,
  claimed: Schema.Int,
  ready: Schema.Int,
  inbox: Schema.Int,
});
export type ProjectCounts = typeof ProjectCounts.Type;

/** A project's counts and when a thing in it last changed, as one read finds them. */
export const ProjectActivity = Schema.Struct({
  counts: ProjectCounts,
  /** The newest `updated_at` of its live things; left out when it has none. */
  updated_at: optional(Timestamp),
});
export type ProjectActivity = typeof ProjectActivity.Type;

/**
 * GET /_/projects: every project in the store's directory, by name, with its
 * aliases by name, its counts and when it last changed. A project whose
 * database can't be read is listed without `counts` and `updated_at`.
 */
export const ProjectsResponse = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      project: Schema.String,
      aliases: Schema.Array(Schema.String),
      counts: optional(ProjectCounts),
      updated_at: optional(Timestamp),
    }),
  ),
});
export type ProjectsResponse = typeof ProjectsResponse.Type;

const backupStateFields = {
  /** When the server last checked the backups; left out before its first check. */
  checked_at: optional(Timestamp),
  /** Why that check failed, or why the backups can't be read; left out when neither. */
  error: optional(Schema.String),
  /** When the newest backup, of any reason, was taken; left out when there is none. */
  newest_backup_at: optional(Timestamp),
  /**
   * The newest backup is older than twice the periodic interval, or there is
   * none after a check.
   */
  stale: Schema.Boolean,
};

/**
 * The periodic backups of one project, or of the store's directory,
 * `directory.db`, which has `directory: true` in place of `project`, as the
 * server that takes them sees them. A check backs the database up when a
 * backup is due, then applies retention.
 */
export const BackupStatus = Schema.Union([
  Schema.Struct({ project: Schema.String, ...backupStateFields }),
  Schema.Struct({ directory: Schema.Literal(true), ...backupStateFields }),
]);
export type BackupStatus = typeof BackupStatus.Type;

/**
 * GET /_/status: the server's version and the backups of each project, then
 * of the directory. A host that takes no periodic backups lists none.
 */
export const ServerStatus = Schema.Struct({
  version: Schema.String,
  backups: Schema.Array(BackupStatus),
});
export type ServerStatus = typeof ServerStatus.Type;
