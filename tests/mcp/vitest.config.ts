import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["*.test.ts"],
    // Stops every server a test file started when the file ends.
    setupFiles: ["setup.ts"],
    hookTimeout: 30_000,
    testTimeout: 15_000,
  },
});
