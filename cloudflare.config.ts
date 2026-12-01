// Primary Worker configuration. Local wrappers select dev/test explicitly;
// deployment values never select a mode or turn on account-backed bindings.
import { fileURLToPath, URL } from "node:url";
import { bindings, defineConfig, exports, triggers } from "cf/config";
import { loadSettings, namesByEmail, onWorkersDev } from "./packages/worker/scripts/settings.ts";

export const summaryModel = "@cf/zai-org/glm-5.3-flash";
const entrypoint = (file: string) =>
  fileURLToPath(new URL(`./packages/worker/src/${file}`, import.meta.url));

export default defineConfig({
  worker: ({ mode }) => {
    if (!["deploy", "bootstrap", "dev", "dev-ai", "test"].includes(mode ?? "")) {
      throw new Error(
        "Unsupported Worker mode; use worker-deploy or worker-dev (root cf commands need an explicit --mode)",
      );
    }
    const hosted = mode === "deploy" || mode === "bootstrap";
    const settings = hosted ? loadSettings() : undefined;
    if (mode === "bootstrap") {
      // deploy.ts refuses bootstrap when this Worker already exists.
      return {
        name: settings!.name,
        compatibilityDate: "2026-08-15",
        entrypoint: entrypoint("bootstrap.ts"),
        workersDev: false,
        previewUrls: false,
        domains: [],
        env: {},
      };
    }
    const ai = hosted || mode === "dev-ai";
    return {
      name: settings?.name ?? "things",
      compatibilityDate: "2026-08-15",
      compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
      entrypoint: entrypoint("worker.ts"),
      // Keep these exported class names and SQLite storage unchanged: they
      // identify the deployed Worker's existing Durable Object namespaces.
      exports: {
        Project: exports.durableObject({ storage: "sqlite" }),
        Directory: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        GITHUB_CLIENT_ID: bindings.text(settings?.githubClientId ?? ""),
        OAUTH_ORIGIN: bindings.text(settings ? `https://${settings.domain}` : ""),
        OAUTH_KV: bindings.kv(),
        BACKUPS: bindings.r2(),
        ...(hosted
          ? {
              GITHUB_CLIENT_SECRET: bindings.secret(),
              COOKIE_SECRET: bindings.secret(),
            }
          : {}),
        DEV_EMAIL: bindings.text(""),
        PEOPLE: bindings.text(JSON.stringify(settings ? namesByEmail(settings.people) : {})),
        THINGS_CONFIG: bindings.text("{}"),
        ...(ai ? { AI: bindings.ai(), SUMMARY_MODEL: bindings.text(summaryModel) } : {}),
      },
      triggers: [triggers.scheduled({ schedule: "0 3 * * *" })],
      domains: settings === undefined || onWorkersDev(settings) ? [] : [settings.domain],
      workersDev: settings !== undefined && onWorkersDev(settings),
      previewUrls: false,
      observability: { enabled: true },
    };
  },
});
