import { Schema } from "effect";

// The dashboard API's wire shapes are the core's: the server encodes with
// them (packages/server/src/dashboard.ts), and the dashboard decodes with
// the same Schemas.
export { ProjectsResponse } from "@things/core/dashboard/schema";

/** A request to the dashboard API that failed: the server's `{error}` or what went wrong on the way. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  message: Schema.String,
}) {}
