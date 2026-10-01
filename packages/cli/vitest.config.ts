import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Most tests start the CLI as a process (about 1s each on an idle machine), so the 5s default fails under load.
    testTimeout: 30_000,
  },
});
