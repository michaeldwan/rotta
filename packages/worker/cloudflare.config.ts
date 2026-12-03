// Local dev reads .dev.vars and keeps state beside this config. Scratch
// Workers call localWorkerConfig directly so they never opt in to Workers AI.
import { fileURLToPath, URL } from "node:url";
import { bindings, defineConfig } from "cf/config";
import {
  backupBinding,
  compatibilityDate,
  compatibilityFlags,
  summaryModel,
  rottaExports,
  rottaTriggers,
} from "./src/config.ts";

export const localWorkerConfig = (ai = false) => ({
  name: "rotta",
  entrypoint: fileURLToPath(new URL("./src/worker.ts", import.meta.url)),
  compatibilityDate,
  compatibilityFlags,
  exports: rottaExports(),
  env: {
    BACKUPS: backupBinding(),
    ROTTA_CONFIG: bindings.text("{}"),
    ...(ai ? { AI: bindings.ai(), SUMMARY_MODEL: bindings.text(summaryModel) } : {}),
  },
  triggers: rottaTriggers(),
  domains: [],
  workersDev: false,
  previewUrls: false,
});

export const localWorkerForMode = (mode: string | undefined, ai = false) => {
  if (mode !== "dev") throw new Error("This Worker config is local only. Use cf dev --mode dev.");
  return localWorkerConfig(ai);
};

export default defineConfig({
  worker: ({ mode }) => localWorkerForMode(mode, process.env["ROTTA_DEV_AI"] === "1"),
});
