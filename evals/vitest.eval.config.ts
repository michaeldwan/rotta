import { defineConfig } from "vitest/config";

import { baseTestOptions } from "./vitest.config.js";

// The eval config is the only path that collects the live *.eval.ts files —
// reached solely by `pnpm run eval` (mise run eval), never by `pnpm run test`.
// It reuses every base run setting and adds the eval include; the
// vitest-evals reporter is supplied on the command line in package.json.
export default defineConfig({
  test: {
    ...baseTestOptions,
    include: ["*.eval.ts"],
  },
});
