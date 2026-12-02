import { defineConfig } from "vitest/config";

// Stories, Scenes and Plays run in Node: none of them needs a DOM.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
  },
});
