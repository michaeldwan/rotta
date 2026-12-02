// The dashboard's API over the core: its reads, its writes, and the
// wire schemas the server encodes with and the dashboard (packages/dashboard) decodes with.
export { projectActivity, thingList } from "./list.ts";
export { dataVersion, search, searchLimit, thingDetail } from "./reads.ts";
export {
  addComment,
  approveGoals,
  closeThings,
  createFromDashboard,
  makeTasks,
  moveThings,
  releaseClaim,
  reopenThings,
  StatusConflictError,
  type WriteError,
  type WriteServices,
} from "./writes.ts";
export * from "./schema.ts";
export { AmbiguousPrefixError, parseThingRef } from "./thingRef.ts";
