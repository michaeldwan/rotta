import { Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { readSkills, type Skill, skillsPath } from "./skills.ts";

/**
 * The skills this CLI was built with. From source they're read from the
 * checkout the CLI runs from; the binary's build (scripts/build-cli.ts)
 * replaces this module with their text.
 */
export const bundledSkills: Effect.Effect<
  ReadonlyArray<Skill>,
  PlatformError,
  FileSystem.FileSystem | Path.Path
> = Effect.gen(function* () {
  const path = yield* Path.Path;
  const dir = yield* path
    .fromFileUrl(new URL(`../../../${skillsPath.join("/")}`, import.meta.url))
    .pipe(Effect.orDie);
  return yield* readSkills(dir);
});
