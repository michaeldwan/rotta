import { defineConfig } from "vitest/config";
import { exampleHost } from "./example.js";

export default defineConfig({
  test: {
    environment: "node",
    // The example runs the deployment smoke test, and push and pull through the
    // packed CLI.
    include: exampleHost ? ["deployment.test.ts", "push-pull.test.ts"] : ["*.test.ts"],
    exclude: exampleHost ? [] : ["deployment.test.ts"],
    globalSetup: ["buildFixture.ts"],
    setupFiles: ["setup.ts"],
    hookTimeout: 120_000,
    testTimeout: 15_000,
  },
});
