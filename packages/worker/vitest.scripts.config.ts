// The Node scripts' tests (scripts/test), on Node rather than in workerd:
// they exercise import sign-in and run the cf CLI as processes.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["scripts/test/**/*.test.ts"], testTimeout: 60_000 },
});
