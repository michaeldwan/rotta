// scripts/check-release-tag, which the release workflow runs on a pushed tag,
// and scripts/release, which cuts the next release. Each runs on a copy in a
// scratch repository with a bare origin, under a git config of its own, and
// scripts/release under a `date` that says January 2026 and an `npm` that has
// every package except those listed in the bin directory's npm-missing.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { tempDir as makeTempDir } from "./processes.ts";
import { notReleaseTags, releaseTags } from "./releaseTags.ts";
import { platformPackage, platforms } from "../../../scripts/platforms.ts";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const scripts = join(checkout, "scripts");

const tempDir = () => makeTempDir("rotta-release-");

/** The files whose top-level version a release sets, from scripts/release-manifests. */
const rawManifests = readFileSync(join(scripts, "release-manifests"), "utf8");
const versioned = rawManifests.endsWith("\n")
  ? rawManifests.slice(0, -1).split("\n")
  : rawManifests.split("\n");

/** The example deployment, whose dependency on the worker a release sets. */
const example = "examples/cloudflare/package.json";

/** A versioned file's text, with a nested version a release leaves alone. */
const manifest = (version: string) =>
  `{\n  "name": "things",\n  "version": "${version}",\n  "nested": {\n    "version": "kept"\n  }\n}\n`;

/** The example's text, depending on the worker at `version`. */
const exampleManifest = (version: string) =>
  `{\n  "name": "example",\n  "private": true,\n  "dependencies": {\n    "@michaeldwan/rotta-worker": "${version}"\n  },\n  "devDependencies": {\n    "cf": "1.0.0"\n  }\n}\n`;

/** The environment the scripts and git run with: a git config apart from the user's, and `date` and `npm` stubbed. */
const environment = async () => {
  const dir = await tempDir();
  const config = join(dir, "gitconfig");
  await writeFile(
    config,
    "[user]\n\tname = tester\n\temail = tester@example.com\n" +
      "[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n",
  );
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(
    join(bin, "date"),
    '#!/bin/sh\ncase "$1" in\n  +%Y) echo 2026 ;;\n  +%m) echo 01 ;;\n  *) exec /bin/date "$@" ;;\nesac\n',
    { mode: 0o755 },
  );
  await writeFile(
    join(bin, "npm"),
    '#!/bin/sh\n[ "$1" = view ] || exit 2\n' +
      'if grep -qxF "$2" "$(dirname "$0")/npm-missing" 2>/dev/null; then echo "E404 $2" >&2; exit 1; fi\n' +
      'echo "$2"\n',
    { mode: 0o755 },
  );
  return {
    bin,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: config,
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: `${bin}:${process.env["PATH"]}`,
    },
  };
};

/** Sets `version` in the versioned files of the checkout `root`. */
const setVersion = async (root: string, version: string) => {
  for (const file of versioned) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), manifest(version));
  }
  await mkdir(dirname(join(root, example)), { recursive: true });
  await writeFile(join(root, example), exampleManifest(version));
};

/**
 * A checkout of a repository whose versioned files set `version`, holding
 * copies of the two scripts and the platform list scripts/release reads, with
 * its main pushed to a bare origin.
 */
const repository = async (version: string) => {
  const { bin, env } = await environment();
  const run = (cwd: string, command: string, ...args: ReadonlyArray<string>) => {
    const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const git = (cwd: string, ...args: ReadonlyArray<string>) => {
    const result = run(cwd, "git", ...args);
    assert.strictEqual(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  const origin = await tempDir();
  git(origin, "init", "--quiet", "--bare");
  const root = await tempDir();
  git(root, "init", "--quiet");
  await mkdir(join(root, "scripts"));
  for (const script of ["release", "check-release-tag"]) {
    await writeFile(join(root, "scripts", script), await readFile(join(scripts, script)), {
      mode: 0o755,
    });
  }
  await writeFile(
    join(root, "scripts", "release-manifests"),
    await readFile(join(scripts, "release-manifests")),
  );
  await writeFile(
    join(root, "scripts", "platforms.ts"),
    await readFile(join(scripts, "platforms.ts")),
  );
  await setVersion(root, version);
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "one");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "--quiet", "--set-upstream", "origin", "main");
  return {
    root,
    /** Makes the stubbed npm lack `name`. */
    lackOnNpm: (name: string) => writeFile(join(bin, "npm-missing"), `${name}\n`),
    git: (...args: ReadonlyArray<string>) => git(root, ...args),
    originGit: (...args: ReadonlyArray<string>) => git(origin, ...args),
    script: (name: string, ...args: ReadonlyArray<string>) =>
      run(root, join(root, "scripts", name), ...args),
  };
};

describe("scripts/release-manifests", () => {
  it("matches every release package and harness plugin manifest in the checkout", () => {
    assert.isTrue(rawManifests.endsWith("\n"), "ends with a trailing newline");
    assert.isAbove(versioned.length, 0);
    for (const file of versioned) {
      assert.strictEqual(
        file,
        file.trim(),
        `${JSON.stringify(file)} has no surrounding whitespace`,
      );
      assert.notStrictEqual(file, "", "no blank lines");
      assert.isTrue(existsSync(join(checkout, file)), `${file} exists in checkout`);
    }
    const discovered: Array<string> = ["packages/cli/package.json", "packages/worker/package.json"];
    const walkHarness = (dir: string, relative: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules") continue;
        const nextRelative = `${relative}/${entry.name}`;
        if (entry.isDirectory()) {
          walkHarness(join(dir, entry.name), nextRelative);
        } else if (entry.name === "plugin.json" || entry.name === "package.json") {
          discovered.push(nextRelative);
        }
      }
    };
    walkHarness(join(checkout, "harness"), "harness");
    assert.deepStrictEqual([...versioned].sort(), discovered.sort());
  });
});

describe("scripts/check-release-tag", () => {
  it("accepts every release tag whose version the versioned files set", async () => {
    const repo = await repository("2026.10.1");
    for (const { tag, version, prerelease } of releaseTags) {
      await setVersion(repo.root, version);
      const result = repo.script("check-release-tag", tag);
      assert.strictEqual(result.code, 0, `${tag}: ${result.stderr}`);
      assert.strictEqual(result.stdout, `version=${version}\nprerelease=${prerelease}\n`);
    }
  });

  it("refuses tags that aren't release tags", async () => {
    const repo = await repository("2026.10.1");
    for (const tag of notReleaseTags) {
      const result = repo.script("check-release-tag", tag);
      assert.strictEqual(result.code, 1, tag);
      assert.match(result.stderr, /isn't a release tag/);
    }
  });

  it("refuses a tag whose version a versioned file doesn't set", async () => {
    const repo = await repository("2026.10.1");
    const result = repo.script("check-release-tag", "v2026.10.2");
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /packages\/cli\/package\.json sets 2026\.10\.1/);
  });

  it("refuses a tag whose version the example doesn't depend on the worker at", async () => {
    const repo = await repository("2026.10.1");
    await writeFile(join(repo.root, example), exampleManifest("2026.10.0"));
    const result = repo.script("check-release-tag", "v2026.10.1");
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /examples\/cloudflare\/package\.json depends on .* at 2026\.10\.0/);
  });

  it("refuses a commit that isn't on origin/main", async () => {
    const repo = await repository("2026.10.1");
    repo.git("commit", "--quiet", "--allow-empty", "-m", "unpushed");
    const result = repo.script("check-release-tag", "v2026.10.1");
    assert.strictEqual(result.code, 1);
    assert.match(result.stderr, /isn't on origin\/main/);
  });
});

describe("scripts/release", () => {
  it("releases the month's next version, counting only its unsuffixed release tags", async () => {
    const repo = await repository("2026.1.10");
    for (const tag of [
      "v2026.1.2",
      "v2026.1.10",
      ...releaseTags.map(({ tag }) => tag),
      ...notReleaseTags,
    ]) {
      repo.git("tag", tag);
    }
    repo.git("push", "--quiet", "--tags", "origin");

    const result = repo.script("release");
    assert.strictEqual(result.code, 0, result.stderr);
    assert.strictEqual(result.stdout, "released 2026.1.11: pushed main and v2026.1.11\n");
    for (const file of versioned) {
      assert.strictEqual(await readFile(join(repo.root, file), "utf8"), manifest("2026.1.11"));
    }
    assert.strictEqual(
      await readFile(join(repo.root, example), "utf8"),
      exampleManifest("2026.1.11"),
    );
    const head = repo.git("rev-parse", "HEAD");
    assert.strictEqual(repo.git("log", "-1", "--format=%s"), "Release 2026.1.11");
    assert.strictEqual(repo.git("status", "--porcelain"), "");
    assert.strictEqual(repo.originGit("rev-parse", "main"), head);
    assert.strictEqual(repo.originGit("cat-file", "-t", "v2026.1.11"), "tag");
    assert.strictEqual(repo.originGit("rev-parse", "v2026.1.11^{commit}"), head);

    // The release it cut passes the workflow's check of the pushed tag.
    assert.strictEqual(repo.script("check-release-tag", "v2026.1.11").code, 0);
  });

  it("starts a month at 1", async () => {
    const repo = await repository("2025.12.4");
    repo.git("tag", "v2025.12.4");
    const result = repo.script("release");
    assert.strictEqual(result.code, 0, result.stderr);
    assert.strictEqual(result.stdout, "released 2026.1.1: pushed main and v2026.1.1\n");
  });

  it("refuses off main, with changes, ahead of origin/main, or while npm lacks a platform package, and pushes nothing", async () => {
    const cases: ReadonlyArray<{
      readonly setup: (repo: Awaited<ReturnType<typeof repository>>) => Promise<void> | void;
      readonly refusal: RegExp;
    }> = [
      {
        setup: (repo) => void repo.git("switch", "--quiet", "-c", "other"),
        refusal: /refusing on branch 'other'/,
      },
      {
        setup: (repo) => writeFile(join(repo.root, "untracked"), ""),
        refusal: /the tree has changes/,
      },
      {
        setup: (repo) => void repo.git("commit", "--quiet", "--allow-empty", "-m", "unpushed"),
        refusal: /main isn't origin\/main/,
      },
      {
        setup: (repo) => repo.lackOnNpm(platformPackage(platforms[1]!)),
        refusal: new RegExp(`npm has no ${platformPackage(platforms[1]!)}.*mise run npm-trust`),
      },
    ];
    for (const { setup, refusal } of cases) {
      const repo = await repository("2026.1.1");
      const pushed = repo.originGit("rev-parse", "main");
      await setup(repo);
      const result = repo.script("release");
      assert.strictEqual(result.code, 1);
      assert.match(result.stderr, refusal);
      assert.strictEqual(repo.originGit("rev-parse", "main"), pushed);
      assert.strictEqual(repo.originGit("tag", "--list"), "");
    }
  });
});
