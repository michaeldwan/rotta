// The HTTP router, the MCP server and prime rendering. Runtime-agnostic: it
// depends on the core, Effect and Mustache only, so a host on another runtime
// than the Worker can serve it too.
export { noAuth, type AuthMiddleware, type AuthRequest, type AuthResult } from "./Auth.ts";
export { Backups } from "./Backups.ts";
export { addDashboard, DashboardAssets, httpStatusFor, layerDashboardAssets } from "./dashboard.ts";
export { errorResponse, isCrossSite, isLoopbackHost, refuseHost, refuseWrite } from "./guard.ts";
export { Identity } from "./Identity.ts";
export {
  actorHeaders,
  actorOf,
  layerMcp,
  listTools,
  promptList,
  protocols,
  registerToolkit,
  InternalRefusal,
  type ListedPrompt,
  NoProjectRefusal,
  TextResult,
  ToolRefusal,
  UnknownProjectRefusal,
} from "./mcp.ts";
export {
  contextHeading,
  harnessFor,
  harnesses,
  hooksHeader,
  parseHooks,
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
export {
  layerProjectServer,
  layerRegistrations,
  layerUnservedServer,
  RottaToolkit,
} from "./tools.ts";
