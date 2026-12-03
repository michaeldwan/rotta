import { defineConfig } from "vitest/config";
import { exampleHost } from "./example.js";

export default defineConfig({
  test: {
    environment: "node",
    include: [exampleHost ? "deployment.test.ts" : "*.test.ts"],
    exclude: exampleHost ? [] : ["deployment.test.ts"],
    globalSetup: ["buildFixture.ts"],
    setupFiles: ["setup.ts"],
    hookTimeout: 120_000,
    testTimeout: 15_000,
  },
});
