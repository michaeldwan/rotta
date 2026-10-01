import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Kills the child processes a test started, and removes its temporary files, when it ends.
    setupFiles: ["test/setup.ts"],
    // Most tests start the CLI as a process (about 1s each on an idle machine), so the 5s default fails under load.
    testTimeout: 30_000,
  },
});
