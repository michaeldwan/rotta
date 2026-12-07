import { Effect, Path } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { describeBuild, formatVersion } from "./buildVersion.ts";
import { packedVersion } from "./packed.ts";

/** A dev build's version, once worked out: it runs git three times. */
let described: string | undefined;

/**
 * This CLI's version: the release a packed CLI was built as, or else the
 * checkout it runs from, described as a dev build. A dev build's is worked
 * out once per process.
 */
export const version: Effect.Effect<
  string,
  never,
  Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =
  packedVersion !== undefined
    ? Effect.succeed(packedVersion)
    : Effect.suspend(() =>
        described !== undefined
          ? Effect.succeed(described)
          : Effect.gen(function* () {
              const path = yield* Path.Path;
              const root = yield* path.fromFileUrl(new URL("../../../", import.meta.url));
              // A dev build's description fails only for a release build's tags.
              described = formatVersion(yield* describeBuild(root, { release: false }));
              return described;
            }).pipe(Effect.orDie),
      );
