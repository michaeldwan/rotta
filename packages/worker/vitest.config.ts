// The Worker's own tests, in workerd with its real bindings: authentication,
// who may reach which project, and creating projects. The MCP tools themselves
// are tests/mcp's, run against `cf dev` with THINGS_TEST_HOST=workers. Like
// tests/workerd, this runs vitest 4, which @cloudflare/vitest-pool-workers
// supports.
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import config, { summaryModel } from "../../cloudflare.config.ts";

// The pool's own wrangler doesn't read cloudflare.config.ts, so its Worker is
// described to Miniflare here from that file in explicit test mode: its
// entrypoint, compatibility, bindings and Durable Objects.
// Each Durable Object class is bound under its own name too, for tests that
// reach one directly (`env.Project`). Workers AI runs only on a Cloudflare
// account, so AI is bound to a stand-in (test/aiStub.js) that answers without
// a model, and SUMMARY_MODEL names the model a deployment asks.
const worker = config.worker({ mode: "test", isPreview: false }) as {
  readonly entrypoint: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: Array<string>;
  readonly exports: Record<string, { readonly type: string }>;
  readonly env: Record<string, { readonly type: string; readonly value?: string }>;
};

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
        kvNamespaces: ["OAUTH_KV"],
        r2Buckets: ["BACKUPS"],
        bindings: {
          ...Object.fromEntries(
            Object.entries(worker.env)
              .filter(([, binding]) => binding.type === "text")
              .map(([name, binding]) => [name, binding.value!]),
          ),
          GITHUB_CLIENT_ID: "test-github-client",
          OAUTH_ORIGIN: "https://things.example",
          GITHUB_CLIENT_SECRET: "test-github-secret",
          COOKIE_SECRET: "test-cookie-secret-at-least-32-characters",
          PEOPLE: JSON.stringify({
            "md@example.com": "md",
            "ann@example.com": "ann",
            "imp@example.com": "imp",
          }),
          SUMMARY_MODEL: summaryModel,
        },
      },
    }),
  ],
  test: { include: ["test/**/*.test.ts"], setupFiles: ["test/github.ts"] },
});
