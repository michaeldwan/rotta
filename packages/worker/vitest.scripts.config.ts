// The Node scripts' tests (scripts/test), on Node rather than in workerd:
// they run scripts/access.ts and the cf CLI as processes.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["scripts/test/**/*.test.ts"], testTimeout: 60_000 },
});
