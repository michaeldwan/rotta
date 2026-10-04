import { fileURLToPath } from "node:url";

/**
 * Which store this CLI defaults to and whether it manages the LaunchAgent,
 * fixed by how it was built rather than by anything it's run with:
 *
 * - `production`: a release build, or a build `scripts/compile.ts
 *   --production` made, as `mise run binstall` does. It defaults to the real
 *   store.
 * - `development`: the CLI run from source, or any other build. It defaults to
 *   the development store of the checkout it was built from.
 * - `test`: the CLI run from source under vitest, or by a process vitest
 *   started, which inherits `VITEST`. It has no default store.
 */
export type Environment = "production" | "development" | "test";

export const environment: Environment = process.env["VITEST"] ? "test" : "development";

/**
 * The development store: the `storage/dev` of the checkout this CLI runs from,
 * or was compiled from, since a compiled CLI's `import.meta.url` is in bun's
 * embedded file system.
 */
export const developmentStore: string = fileURLToPath(
  new URL("../../../storage/dev", import.meta.url),
);
