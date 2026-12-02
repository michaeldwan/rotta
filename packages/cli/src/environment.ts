import { fileURLToPath } from "node:url";

/**
 * Which store this CLI defaults to:
 *
 * - `development`: the CLI run from a checkout, as bin/things-dev does. It
 *   defaults to that checkout's development store.
 * - `test`: the CLI run from source under vitest, or by a process vitest
 *   started, which inherits `VITEST`. It has no default store.
 */
export type Environment = "development" | "test";

export const environment: Environment = process.env["VITEST"] ? "test" : "development";

/** The development store: the `storage/dev` of the checkout this CLI runs from. */
export const developmentStore: string = fileURLToPath(
  new URL("../../../storage/dev", import.meta.url),
);
