import { bindings, exports, triggers, type ConfigContext, type WorkerConfig } from "cf/config";
import { buildHost } from "../scripts/buildHost.ts";
import type { WorkerOptions } from "./options.ts";

export const compatibilityDate = "2026-08-15";
export const compatibilityFlags = ["nodejs_compat", "global_fetch_strictly_public"];
export const backupBinding = () => bindings.r2();

export const summaryModel = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

export const thingsBindings = (options: WorkerOptions, { ai = true } = {}) => {
  if (options.auth.bindings && "THINGS_DEV_EMAIL" in options.auth.bindings) {
    throw new Error("THINGS_DEV_EMAIL is reserved for local development");
  }
  const selectedModel = options.summaryModel?.trim() ?? summaryModel;
  if (ai && selectedModel === "") {
    throw new Error("summaryModel must be a non-empty Workers AI model ID");
  }
  return {
    ...options.auth.bindings,
    BACKUPS: backupBinding(),
    THINGS_CONFIG: bindings.text(JSON.stringify(options.config ?? {})),
    ...(ai ? { AI: bindings.ai(), SUMMARY_MODEL: bindings.text(selectedModel) } : {}),
  };
};

// Keep both names and SQLite storage stable across deployments.
export const thingsDurableObjects = () => ({
  Project: exports.durableObject({ storage: "sqlite" }),
  Directory: exports.durableObject({ storage: "sqlite" }),
});

export const thingsExports = () => ({
  ...thingsDurableObjects(),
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
    if (mode !== "deploy" && mode !== "dev" && mode !== "dev-ai") {
      throw new Error("Select --mode deploy, --mode dev, or --mode dev-ai explicitly");
    }
    const deploy = mode === "deploy";
    const env = thingsBindings(options, { ai: deploy || mode === "dev-ai" });
    if (deploy && options.auth.allowsAnonymous) {
      console.warn("Warning: this deployment accepts requests without authentication.");
    }
    await buildHost();
    return {
      name: options.name,
      entrypoint,
      compatibilityDate,
      compatibilityFlags,
      exports: thingsExports(),
      env,
      triggers: thingsTriggers(),
      ...(deploy
        ? thingsRouting(options.domain)
        : { domains: [], workersDev: false, previewUrls: false }),
      observability: { enabled: true, traces: { enabled: true } },
    };
  };
