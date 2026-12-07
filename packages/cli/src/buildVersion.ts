// How a checkout describes itself, for src/version.ts and the version the
// Worker reports (packages/worker/scripts/primeModule.ts).
import { Clock, Data, Effect } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { describeCause } from "./describeCause.ts";
import { runProgram } from "./runProgram.ts";

/**
 * A release tag, `vYYYY.M.N` with an optional `-suffix` npm accepts as a
 * prerelease: dot-separated identifiers, numeric ones without a leading zero.
 * Its version is the name without the `v`.
 */
const releaseTag =
  /^v(\d{4}\.(?:[1-9]|1[0-2])\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?)$/;

/** What a build of the CLI reports about itself. */
export interface BuildVersion {
  /** The release tag's version, set only for a build of a release tag's exact commit with a clean tree. */
  readonly release: string | undefined;
  /** The checked-out commit's short sha, `-dirty` appended when the tree has changes; `unknown` outside git. */
  readonly commit: string;
  /** When it was built, to the second in UTC. */
  readonly time: string;
}

/** A release build that can't be described: its commit has more than one release tag, or git failed. */
export class BuildVersionError extends Data.TaggedError("BuildVersionError")<{
  readonly message: string;
}> {}

/** `git <args>` in `root`: its stdout, failing when git can't run or exits non-zero. */
const git = (root: string, ...args: ReadonlyArray<string>) =>
  runProgram("git", args, { cwd: root }).pipe(
    Effect.mapError((cause) => new BuildVersionError({ message: describeCause(cause) })),
    Effect.flatMap(({ exitCode, stdout }) =>
      exitCode === 0
        ? Effect.succeed(stdout)
        : Effect.fail(
            new BuildVersionError({ message: `git ${args.join(" ")} exited with ${exitCode}` }),
          ),
    ),
  );

/**
 * Describes a build of the checkout `root` made now. With `release`, a clean
 * tree on the exact commit of a release tag takes that tag's version; it
 * refuses a commit with more than one release tag. Without it, the build is
 * always a dev build, as running from source is.
 */
export const describeBuild = (
  root: string,
  options: { readonly release: boolean },
): Effect.Effect<BuildVersion, BuildVersionError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const time = new Date(yield* Clock.currentTimeMillis).toISOString().replace(/\.\d+Z$/, "Z");
    const state = yield* Effect.option(
      Effect.all([git(root, "rev-parse", "--short", "HEAD"), git(root, "status", "--porcelain")]),
    );
    if (state._tag === "None") return { release: undefined, commit: "unknown", time };
    const [head, status] = state.value;
    const sha = head.trim();
    const dirty = status.trim() !== "";
    const commit = dirty ? `${sha}-dirty` : sha;
    if (!options.release || dirty) return { release: undefined, commit, time };
    const releases = (yield* git(root, "tag", "--points-at", "HEAD"))
      .split("\n")
      .flatMap((tag) => releaseTag.exec(tag.trim())?.[1] ?? []);
    if (releases.length > 1) {
      return yield* new BuildVersionError({
        message: `commit ${sha} has more than one release tag: ${releases.join(", ")}`,
      });
    }
    return { release: releases[0], commit, time };
  });

/** The version `rotta --version` prints after `rotta `: the release's, or `dev <commit> <time>`. */
export const formatVersion = (build: BuildVersion): string =>
  build.release ?? `dev ${build.commit} ${build.time}`;
