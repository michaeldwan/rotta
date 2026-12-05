import { Schema } from "effect";

// The dashboard API's wire shapes are the core's: the server encodes with
// them (packages/server/src/dashboard.ts), and the dashboard decodes with
// the same Schemas.
export {
  ActiveClaim,
  Actor,
  BackupStatus,
  ApiError as ApiErrorBody,
  ApproveResponse,
  BatchWriteResponse,
  Comment,
  FrontierReason,
  GoalCounts,
  ListThing,
  Meta,
  ProjectCounts,
  ProjectFocus,
  ProjectsResponse,
  ReleaseResponse,
  SearchResponse,
  ServerStatus,
  Thing,
  ThingClaim,
  ThingList,
  VersionResponse,
  WriteResult,
} from "@rotta/core/dashboard/schema";

/**
 * A request to the dashboard API that failed: the server's `{error}`, or what
 * went wrong on the way. `status` is the HTTP status when a response came
 * back, so a 404 says the thing or project isn't there.
 */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
}) {}
