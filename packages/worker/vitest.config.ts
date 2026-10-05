// The Worker's own tests, in workerd with its real bindings: authentication,
// who may reach which project, and creating projects. The MCP tools themselves
// are tests/mcp's, run against `cf dev` with THINGS_TEST_HOST=workers. Like
// tests/workerd, this runs vitest 4, which @cloudflare/vitest-pool-workers
// supports.
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { generateKeyPairSync } from "node:crypto";
import { defineConfig } from "vitest/config";
import config, { summaryModel } from "./cloudflare.config.ts";

// A signing key standing in for Cloudflare Access's: the Worker trusts its
// public half (ACCESS_JWKS), and the tests sign tokens with the private half.
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = "test-key";

// The pool's own wrangler doesn't read cloudflare.config.ts, so its Worker is
// described to Miniflare here from that file, as `cf dev` evaluates it (no
// mode): its entrypoint, compatibility, text bindings and Durable Objects.
// Each Durable Object class is bound under its own name too, for tests that
// reach one directly (`env.Project`). Workers AI runs only on a Cloudflare
// account, so AI is bound to a stand-in (test/aiStub.js) that answers without
// a model, and SUMMARY_MODEL names the model a deployment asks.
const worker = config.worker({ mode: undefined, isPreview: false }) as {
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
        bindings: {
          ...Object.fromEntries(
            Object.entries(worker.env)
              .filter(([, binding]) => binding.type === "text")
              .map(([name, binding]) => [name, binding.value!]),
          ),
          ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
          ACCESS_AUD: "test-aud",
          ACCESS_JWKS: JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid }] }),
          PEOPLE: JSON.stringify({
            "md@example.com": "md",
            "ann@example.com": "ann",
            "imp@example.com": "imp",
          }),
          SUMMARY_MODEL: summaryModel,
          TEST_ACCESS_KEY: JSON.stringify({ ...privateKey.export({ format: "jwk" }), kid }),
        },
      },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
