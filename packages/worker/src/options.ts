import type { ConfigFile } from "@things/core";
import type { AuthMiddleware } from "@things/server";
import type { WorkerConfig } from "cf/config";
import type { AccessContext } from "./access.ts";

export interface WorkerAuthContext extends AccessContext {
  readonly env: Readonly<Record<string, unknown>>;
}

export interface WorkerOptions {
  readonly name: string;
  /** Omit to use the Worker's workers.dev hostname. */
  readonly domain?: string;
  readonly auth: AuthMiddleware<WorkerAuthContext, Readonly<NonNullable<WorkerConfig["env"]>>>;
  readonly config?: Pick<ConfigFile, "models" | "hooks" | "harness">;
}
