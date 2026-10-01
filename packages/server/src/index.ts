// The HTTP router, the MCP server and prime rendering. Runtime-agnostic: it
// depends on the core, Effect and Mustache only, so the Node host (packages/cli) and a
// Workers host can both serve it.
export { Backups } from "./Backups.ts";
export { addDashboard, DashboardAssets, httpStatusFor } from "./dashboard.ts";
export { errorResponse, isLoopbackHost, refuseHost, refuseWrite } from "./guard.ts";
export {
  actorOf,
  layerProjectMcp,
  protocols,
  registerToolkit,
  InternalRefusal,
  TextResult,
  ToolFailure,
  toolFailure,
  ToolRefusal,
} from "./mcp.ts";
export {
  harnessFor,
  harnesses,
  PrimeText,
  renderInstructions,
  renderTopic,
  topics,
  type Harness,
  type Topic,
} from "./prime.ts";
export { isSegment, projectNameClash, projectNameError } from "./project.ts";
export { layerApp, type AppOptions } from "./router.ts";
export { Store, StoreError } from "./Store.ts";
export { layerProjectServer, layerRegistrations, ThingsToolkit } from "./tools.ts";
