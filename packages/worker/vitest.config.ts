// The Worker's own tests, in workerd with its real bindings: authentication,
// who may reach which project, and creating projects. The MCP tools themselves
// are tests/mcp's, run against `cf dev` with THINGS_TEST_HOST=workers. Like
// tests/workerd, this runs vitest 4, which @cloudflare/vitest-pool-workers
// supports.
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import { localWorkerConfig } from "./cloudflare.config.ts";
import { summaryModel } from "./src/config.ts";

// The pool's own wrangler doesn't read cloudflare.config.ts, so its Worker is
// described to Miniflare here from the local config: its
// entrypoint, compatibility, bindings and Durable Objects.
// Each Durable Object class is bound under its own name too, for tests that
// reach one directly (`env.Project`). Workers AI runs only on a Cloudflare
// account, so AI is bound to a stand-in (test/aiStub.js) that answers without
// a model, and SUMMARY_MODEL names the model a deployment asks.
const worker = localWorkerConfig();

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: worker.entrypoint,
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
          THINGS_CONFIG: worker.env.THINGS_CONFIG.value,
          SUMMARY_MODEL: summaryModel,
        },
      },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
