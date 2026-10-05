// The workerd tests run under their own vitest 4, since
// @cloudflare/vitest-pool-workers doesn't support vitest 5, which
// @effect/vitest (used by packages/*) needs.
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/worker.ts",
      miniflare: {
        // The newest date the workerd bundled with pool-workers supports.
        compatibilityDate: "2026-08-15",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          PROJECT: { className: "ProjectStore", useSQLite: true },
          DIRECTORY: { className: "DirectoryStore", useSQLite: true },
        },
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
