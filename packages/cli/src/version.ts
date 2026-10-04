import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** A release tag, `vYYYY.M.N` with an optional `-suffix`; its version is the name without the `v`. */
const releaseTag = /^v(\d{4}\.(?:[1-9]|1[0-2])\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)$/;

/** What a build of the CLI reports about itself. */
export interface BuildVersion {
  /** The release tag's version, set only for a build of a release tag's exact commit with a clean tree. */
  readonly release: string | undefined;
  /** The checked-out commit's short sha, `-dirty` appended when the tree has changes; `unknown` outside git. */
  readonly commit: string;
  /** When it was built, to the second in UTC. */
  readonly time: string;
}

/**
 * Describes a build of the checkout `root` made now. With `release`, a clean
 * tree on the exact commit of a release tag takes that tag's version; it
 * refuses a commit with more than one release tag. Without it, the build is
 * always a dev build, as running from source is.
 */
export const describeBuild = (
  root: string,
  options: { readonly release: boolean },
): BuildVersion => {
  const time = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  let sha: string;
  let dirty: boolean;
  try {
    sha = git("rev-parse", "--short", "HEAD").trim();
    dirty = git("status", "--porcelain").trim() !== "";
  } catch {
    return { release: undefined, commit: "unknown", time };
  }
  const commit = dirty ? `${sha}-dirty` : sha;
  if (!options.release || dirty) return { release: undefined, commit, time };
  const releases = git("tag", "--points-at", "HEAD")
    .split("\n")
    .flatMap((tag) => releaseTag.exec(tag.trim())?.[1] ?? []);
  if (releases.length > 1) {
    throw new Error(`commit ${sha} has more than one release tag: ${releases.join(", ")}`);
  }
  return { release: releases[0], commit, time };
};

/** The version `things --version` prints after `things `: the release's, or `dev <commit> <time>`. */
export const formatVersion = (build: BuildVersion): string =>
  build.release ?? `dev ${build.commit} ${build.time}`;

/**
 * This CLI's version. From source it describes the checkout as a dev build
 * when the CLI starts. `scripts/compile.ts` replaces this module with one
 * holding the version it computed for the build.
 */
export const version: string = formatVersion(
  describeBuild(fileURLToPath(new URL("../../../", import.meta.url)), { release: false }),
);
