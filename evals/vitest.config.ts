import { defineConfig } from "vitest/config";

// baseTestOptions holds the run settings shared by the unit-test config (this
// file) and the eval config (vitest.eval.config.ts). The two configs differ
// only in `include`: unit tests collect src/**/*.test.ts, evals collect the
// live *.eval.ts files. Keeping them apart means `pnpm run test` (and the mise
// test/check tasks that depend on it) can never collect a live eval, so
// exporting CLOUDFLARE_* locally and running test can't fire a model call.
export const baseTestOptions = {
  globalSetup: ["./global-setup.ts"],
  // High enough for the verify-before-close trap: a capable model walking the
  // conditions ran ~148s, and EVAL_WALL_CLOCK_MS defaults to 240s for it.
  testTimeout: 300_000,
  hookTimeout: 120_000,
  pool: "forks" as const,
  maxWorkers: 1,
  fileParallelism: false,
  isolate: false,
  maxConcurrency: 1,
};

export default defineConfig({
  test: {
    ...baseTestOptions,
    include: ["src/**/*.test.ts"],
  },
});
