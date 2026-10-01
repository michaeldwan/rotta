import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A few tests build hundreds of things; under machine load they pass 5s without being wrong.
    testTimeout: 15_000,
  },
});
