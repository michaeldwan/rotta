// The version a build reports, from the git state of the checkout it's built in.
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describeBuild, formatVersion } from "../src/buildVersion.ts";
import { tempDir } from "./processes.ts";
import { notReleaseTags, releaseTags } from "./releaseTags.ts";
import { withServices } from "./services.ts";

const git = (dir: string, ...args: ReadonlyArray<string>) =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=tester",
      "-c",
      "user.email=tester@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

/** A checkout with one commit, and that commit's short sha. */
const checkout = Effect.promise(async () => {
  const dir = await tempDir("rotta-version-");
  git(dir, "init", "--quiet");
  await writeFile(join(dir, "file"), "one");
  git(dir, "add", "file");
  git(dir, "commit", "--quiet", "-m", "one");
  return { dir, sha: git(dir, "rev-parse", "--short", "HEAD") };
});

const describeAt = (dir: string, release: boolean) => withServices(describeBuild(dir, { release }));

const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

describe("describeBuild", () => {
  it.effect("takes the version of a release tag on the exact commit of a clean tree", () =>
    Effect.gen(function* () {
      const { dir, sha } = yield* checkout;
      git(dir, "tag", "v2026.10.1");
      const build = yield* describeAt(dir, true);
      assert.strictEqual(build.release, "2026.10.1");
      assert.strictEqual(build.commit, sha);
      assert.strictEqual(formatVersion(build), "2026.10.1");
    }),
  );

  it.effect("takes the version of every release tag, suffix included", () =>
    Effect.gen(function* () {
      const { dir } = yield* checkout;
      for (const { tag, version } of releaseTags) {
        git(dir, "tag", tag);
        assert.strictEqual((yield* describeAt(dir, true)).release, version, tag);
        git(dir, "tag", "--delete", tag);
      }
    }),
  );

  it.effect("is a dev build off a release tag's commit, with changes, or from source", () =>
    Effect.gen(function* () {
      const { dir, sha } = yield* checkout;
      git(dir, "tag", "v2026.10.1");
      const source = yield* describeAt(dir, false);
      assert.strictEqual(source.release, undefined);
      assert.match(formatVersion(source), new RegExp(`^dev ${sha} `));
      assert.match(source.time, time);

      yield* Effect.promise(() => writeFile(join(dir, "untracked"), ""));
      const dirty = yield* describeAt(dir, true);
      assert.strictEqual(dirty.release, undefined);
      assert.strictEqual(dirty.commit, `${sha}-dirty`);

      git(dir, "add", "untracked");
      git(dir, "commit", "--quiet", "-m", "two");
      const after = yield* describeAt(dir, true);
      assert.strictEqual(after.release, undefined);
      assert.strictEqual(after.commit, git(dir, "rev-parse", "--short", "HEAD"));
    }),
  );

  it.effect("ignores tags that aren't release tags", () =>
    Effect.gen(function* () {
      const { dir } = yield* checkout;
      for (const tag of notReleaseTags) {
        git(dir, "tag", tag);
      }
      assert.strictEqual((yield* describeAt(dir, true)).release, undefined);
    }),
  );

  it.effect("refuses a commit with two release tags", () =>
    Effect.gen(function* () {
      const { dir } = yield* checkout;
      git(dir, "tag", "v2026.10.1");
      git(dir, "tag", "v2026.10.2");
      const error = yield* Effect.flip(describeAt(dir, true));
      assert.match(error.message, /more than one release tag/);
    }),
  );

  it.effect("names no commit outside a git checkout", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() => tempDir("rotta-version-"));
      const build = yield* describeAt(dir, true);
      assert.strictEqual(build.release, undefined);
      assert.strictEqual(formatVersion(build), `dev unknown ${build.time}`);
    }),
  );
});
