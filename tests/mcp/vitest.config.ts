import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [process.env["THINGS_TEST_SERVER"] ? "compiled.test.ts" : "*.test.ts"],
    exclude: process.env["THINGS_TEST_SERVER"] ? [] : ["compiled.test.ts"],
    globalSetup: ["installExample.ts"],
    // Stops every server a test file started when the file ends.
    setupFiles: ["setup.ts"],
    // cf dev builds the Worker before it serves requests.
    hookTimeout: 120_000,
    testTimeout: 15_000,
  },
});
