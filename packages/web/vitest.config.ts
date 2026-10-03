import solid from "vite-plugin-solid";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        plugins: [solid()],
        test: {
          name: "component",
          environment: "jsdom",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["src/test-setup.ts"],
          // Process the real stylesheets instead of the default proxy, which
          // returns a class name for any key you ask for — including one no rule
          // defines. Without this, a class-name assertion only proves the
          // component chose a key, so a deleted or misspelled CSS rule passes
          // every test. With it, an undefined key resolves to undefined.
          css: true,
        },
      },
    ],
  },
});
