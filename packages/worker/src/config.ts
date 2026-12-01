import { bindings, exports, triggers, type ConfigContext, type WorkerConfig } from "cf/config";
import { buildHost } from "../scripts/buildHost.ts";
import type { WorkerOptions } from "./options.ts";

export const summaryModel = "@cf/zai-org/glm-5.3-flash";

export const thingsBindings = (options: WorkerOptions, { ai = true } = {}) => ({
  ...options.auth.bindings,
  BACKUPS: bindings.r2(),
  THINGS_CONFIG: bindings.text(JSON.stringify(options.config ?? {})),
  ...(ai ? { AI: bindings.ai(), SUMMARY_MODEL: bindings.text(summaryModel) } : {}),
});

export const thingsExports = () => ({
  Project: exports.durableObject({ storage: "sqlite" }),
  Directory: exports.durableObject({ storage: "sqlite" }),
  BackupAdmin: exports.worker(),
});

export const thingsTriggers = () => [triggers.scheduled({ schedule: "0 3 * * *" })];

export const thingsRouting = (domain: WorkerOptions["domain"]) => {
  const workersDev = domain === undefined || domain.endsWith(".workers.dev");
  return { domains: workersDev ? [] : [domain], workersDev, previewUrls: false };
};

// Use the linked checkout's assets and prime text even when cf runs from
// an outside app and the checkout has not been built yet.
export const thingsWorker =
  (
    options: WorkerOptions,
    entrypoint: string,
  ): ((context: ConfigContext) => Promise<WorkerConfig>) =>
  async ({ mode }) => {
    await buildHost();
    return {
      name: options.name,
      entrypoint,
      compatibilityDate: "2026-08-15",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      exports: thingsExports(),
      env: thingsBindings(options, { ai: mode !== "dev" }),
      triggers: thingsTriggers(),
      ...thingsRouting(options.domain),
      observability: { enabled: true, traces: { enabled: true } },
    };
  };
