// The version a build reports, from the git state of the checkout it's built in.
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "vitest";
import { describeBuild, formatVersion } from "../src/buildVersion.ts";
import { tempDir } from "./processes.ts";
import { notReleaseTags, releaseTags } from "./releaseTags.ts";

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
const checkout = async () => {
  const dir = await tempDir("things-version-");
  git(dir, "init", "--quiet");
  await writeFile(join(dir, "file"), "one");
  git(dir, "add", "file");
  git(dir, "commit", "--quiet", "-m", "one");
  return { dir, sha: git(dir, "rev-parse", "--short", "HEAD") };
};

const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

describe("describeBuild", () => {
  it("takes the version of a release tag on the exact commit of a clean tree", async () => {
    const { dir, sha } = await checkout();
    git(dir, "tag", "v2026.10.1");
    const build = describeBuild(dir, { release: true });
    assert.strictEqual(build.release, "2026.10.1");
    assert.strictEqual(build.commit, sha);
    assert.strictEqual(formatVersion(build), "2026.10.1");
  });

  it("takes the version of every release tag, suffix included", async () => {
    const { dir } = await checkout();
    for (const { tag, version } of releaseTags) {
      git(dir, "tag", tag);
      assert.strictEqual(describeBuild(dir, { release: true }).release, version, tag);
      git(dir, "tag", "--delete", tag);
    }
  });

  it("is a dev build off a release tag's commit, with changes, or from source", async () => {
    const { dir, sha } = await checkout();
    git(dir, "tag", "v2026.10.1");
    const source = describeBuild(dir, { release: false });
    assert.strictEqual(source.release, undefined);
    assert.match(formatVersion(source), new RegExp(`^dev ${sha} `));
    assert.match(source.time, time);

    await writeFile(join(dir, "untracked"), "");
    const dirty = describeBuild(dir, { release: true });
    assert.strictEqual(dirty.release, undefined);
    assert.strictEqual(dirty.commit, `${sha}-dirty`);

    git(dir, "add", "untracked");
    git(dir, "commit", "--quiet", "-m", "two");
    const after = describeBuild(dir, { release: true });
    assert.strictEqual(after.release, undefined);
    assert.strictEqual(after.commit, git(dir, "rev-parse", "--short", "HEAD"));
  });

  it("ignores tags that aren't release tags", async () => {
    const { dir } = await checkout();
    for (const tag of notReleaseTags) {
      git(dir, "tag", tag);
    }
    assert.strictEqual(describeBuild(dir, { release: true }).release, undefined);
  });

  it("refuses a commit with two release tags", async () => {
    const { dir } = await checkout();
    git(dir, "tag", "v2026.10.1");
    git(dir, "tag", "v2026.10.2");
    assert.throws(() => describeBuild(dir, { release: true }), /more than one release tag/);
  });

  it("names no commit outside a git checkout", async () => {
    const dir = await tempDir("things-version-");
    const build = describeBuild(dir, { release: true });
    assert.strictEqual(build.release, undefined);
    assert.strictEqual(formatVersion(build), `dev unknown ${build.time}`);
  });
});
