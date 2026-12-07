import { Effect, Path } from "effect";
import { packedVersion } from "./packed.ts";

/**
 * Which store this CLI defaults to:
 *
 * - `development`: the CLI run from a checkout, as bin/rotta-dev does. It
 *   defaults to that checkout's development store.
 * - `test`: the CLI run from source under vitest, or by a process vitest
 *   started, which inherits `VITEST`. It has no default store.
 * - `installed`: the CLI built into the published package. It has no
 *   checkout, so no default store.
 */
export type Environment = "development" | "test" | "installed";

export const environment: Environment =
  packedVersion !== undefined ? "installed" : process.env["VITEST"] ? "test" : "development";

/** The development store: the `storage/dev` of the checkout this CLI runs from. */
export const developmentStore: Effect.Effect<string, never, Path.Path> = Effect.gen(function* () {
  const path = yield* Path.Path;
  return yield* path.fromFileUrl(new URL("../../../storage/dev", import.meta.url));
}).pipe(Effect.orDie);
