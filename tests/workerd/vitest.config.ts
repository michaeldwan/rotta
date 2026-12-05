import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/worker.ts",
      remoteBindings: false,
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
