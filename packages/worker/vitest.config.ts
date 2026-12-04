// The Worker's own tests, in workerd with its real bindings: authentication,
// who may reach which project, and cases that edit Durable Object storage.
// tests/mcp runs the black-box suite against the built Worker.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { localWorkerConfig } from "./cloudflare.config.ts";
import { summaryModel } from "./src/config.ts";

// Use the local config's entrypoint and compatibility settings with explicit
// test bindings so the suite doesn't read developer credentials.
// Each Durable Object class is bound under its own name too, for tests that
// reach one directly (`env.Project`). Workers AI runs only on a Cloudflare
// account, so AI is bound to a stand-in (test/aiStub.js) that answers without
// a model, and SUMMARY_MODEL names the model a deployment asks.
const worker = localWorkerConfig();

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: worker.entrypoint,
      remoteBindings: false,
      miniflare: {
        compatibilityDate: worker.compatibilityDate,
        compatibilityFlags: worker.compatibilityFlags,
        durableObjects: Object.fromEntries(
          Object.entries(worker.exports)
            .filter(([, entry]) => entry.type === "durable-object")
            .map(([name]) => [name, { className: name, useSQLite: true }]),
        ),
        workers: [
          {
            name: "ai-stub",
            modules: true,
            scriptPath: "test/aiStub.js",
            compatibilityDate: worker.compatibilityDate,
          },
        ],
        serviceBindings: { AI: "ai-stub" },
        r2Buckets: ["BACKUPS"],
        bindings: {
          ROTTA_CONFIG: worker.env.ROTTA_CONFIG.value,
          SUMMARY_MODEL: summaryModel,
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
    // With Vitest 5.1.2, workerd exits when the pool replays cached modules.
    fsModuleCache: false,
  },
});
