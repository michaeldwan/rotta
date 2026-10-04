// The dashboard API's shapes, from the core's Effect Schemas
// (packages/core/src/dashboard/schema.ts), which the server encodes its
// responses with. Type-only: nothing of the core or Effect reaches the bundle.
export type {
  Actor,
  ApiError,
  BackupStatus,
  Comment,
  EdgeRef,
  EffectEntry,
  Forest,
  FrontierReason,
  Goal,
  Meta,
  ProjectsResponse,
  SearchResponse,
  ServerStatus,
  StatusConflictDetail,
  StatusWriteRequest,
  StatusWriteResponse,
  Thing,
  TreeNode,
  VersionResponse,
} from "@things/core/dashboard/schema";

import type { Thing } from "@things/core/dashboard/schema";

/** A thing's status: open, done or canceled. */
export type Status = Thing["status"];

/** A thing's edges of each type, in one direction. */
export type EdgeGroups = NonNullable<NonNullable<Thing["edges"]>["outgoing"]>;

/** An edge type: child_of, blocks, duplicate_of, supersedes or relates_to. */
export type EdgeType = keyof EdgeGroups;
