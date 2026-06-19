import { defineConfig } from "vitest/config";

// The unit tests cover pure logic (forest flattening/sorting/filtering, time
// formatting) — no DOM — so the node environment is enough and avoids a jsdom
// dependency.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
