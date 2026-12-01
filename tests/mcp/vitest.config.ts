import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["*.test.ts"],
    globalSetup: ["installExample.ts"],
    // Stops every server a test file started when the file ends.
    setupFiles: ["setup.ts"],
    // A hosted server (hosted.ts) starts cf dev, which builds the Worker first.
    hookTimeout: ["workers", "example-cloudflare"].includes(process.env["THINGS_TEST_HOST"] ?? "")
      ? 120_000
      : 30_000,
    testTimeout: 15_000,
  },
});
