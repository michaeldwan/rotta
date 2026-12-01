// The HTTP router, the MCP server and prime rendering. Runtime-agnostic: it
// depends on the core, Effect and Mustache only, so the Node host (packages/cli) and a
// Workers host can both serve it.
export { noAuth, type AuthMiddleware, type AuthRequest, type AuthResult } from "./Auth.ts";
export { Backups } from "./Backups.ts";
export { addDashboard, DashboardAssets, httpStatusFor, layerDashboardAssets } from "./dashboard.ts";
export { errorResponse, isCrossSite, isLoopbackHost, refuseHost, refuseWrite } from "./guard.ts";
export { Identity } from "./Identity.ts";
export {
  actorHeaders,
  actorOf,
  layerMcp,
  protocols,
  registerToolkit,
  InternalRefusal,
  TextResult,
  ToolRefusal,
} from "./mcp.ts";
export {
  harnessFor,
  harnesses,
  PrimeText,
  renderInstructions,
  renderNoProject,
  renderTopic,
  topics,
  type Harness,
  type Topic,
} from "./prime.ts";
export { headerProject, parseDashboardPath, projectHeader, projectPath } from "./project.ts";
export { layerProjectDatabase, ProjectDatabase } from "./ProjectDatabase.ts";
export { layerApp, type AppOptions } from "./router.ts";
export { makeStoreDirectory, Store, StoreError, type StoreDirectory } from "./Store.ts";
export { layerSummaryWorker, summaryBatchSize, summaryConcurrency } from "./summaries.ts";
export {
  layerNoProjectServer,
  layerProjectServer,
  layerRegistrations,
  PrimeToolkit,
  ThingsToolkit,
} from "./tools.ts";
