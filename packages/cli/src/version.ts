import { Effect, Path } from "effect";
import { describeBuild, formatVersion } from "./buildVersion.ts";
import { packedVersion } from "./packed.ts";

/**
 * This CLI's version: the release a packed CLI was built as, or else the
 * checkout it runs from, described as a dev build.
 */
export const version =
  packedVersion !== undefined
    ? Effect.succeed(packedVersion)
    : Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = yield* path.fromFileUrl(new URL("../../../", import.meta.url));
        // A dev build's description fails only for a release build's tags.
        return formatVersion(yield* describeBuild(root, { release: false }));
      }).pipe(Effect.orDie);
