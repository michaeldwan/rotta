import { exports } from "cloudflare:workers";
import type { Directory } from "./Directory.ts";
import type { Project } from "./Project.ts";

// Both entrypoints expose these classes. Typing the loopback exports here keeps
// Cloudflare.GlobalProps available for the consuming Worker's own generated types.
export const workerExports = exports as {
  readonly Directory: DurableObjectNamespace<Directory>;
  readonly Project: DurableObjectNamespace<Project>;
};

export const projectObject = (name: string) => workerExports.Project.getByName(name);
