// The rotta skills an agent without a rotta plugin gets: one SKILL.md each
// for planning, executing and triage, which load their procedure through the
// `prime` tool. They're pi's skills, whose names carry the `rotta-` prefix a
// plugin would otherwise give them.
import { Effect, FileSystem, Path } from "effect";
import type { PlatformError } from "effect/PlatformError";

export interface Skill {
  /** The skill's directory name, such as `rotta-plan`. */
  readonly name: string;
  /** Its SKILL.md. */
  readonly content: string;
}

/** Where a rotta checkout keeps the skills, relative to its root. */
export const skillsPath = ["harness", "pi", "skills"] as const;

/** The skills in `dir`: each subdirectory's SKILL.md, by name. */
export const readSkills = (
  dir: string,
): Effect.Effect<ReadonlyArray<Skill>, PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = (yield* fs.readDirectoryEntries(dir))
      .filter((entry) => entry.type === "Directory")
      .map((entry) => entry.name)
      .sort();
    return yield* Effect.forEach(names, (name) =>
      Effect.map(fs.readFileString(path.join(dir, name, "SKILL.md")), (content) => ({
        name,
        content,
      })),
    );
  });
