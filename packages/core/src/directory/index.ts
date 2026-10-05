// The directory: users, projects and the aliases projects answer to, in a
// database of its own. Exported from the core as `Directory`.
export * from "./errors.ts";
export { makeMigrate, migrate } from "./migrate.ts";
export { migrations } from "./migrations/index.ts";
export {
  addAlias,
  listProjects,
  projectDatabases,
  registerDatabases,
  registerProject,
  registerUser,
  removeAlias,
  renameProject,
  resolveProject,
  unregisterProject,
  type DirectoryProject,
  type LeftOutDatabase,
} from "./operations.ts";
