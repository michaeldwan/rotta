#!/usr/bin/env node
// Makes the release workflow the npm trusted publisher of every package it
// publishes. A maintainer of the packages runs it, signed in to npm with
// two-factor authentication, before the first release that publishes a
// package npm doesn't have yet:
//
//   node scripts/npm-trust.ts [--dry-run]
//   (mise run npm-trust -- [--dry-run])
//
// npm sets a trusted publisher up only for a package it already has. So for
// each package it lacks, this first publishes a placeholder, version 0.0.0,
// holding only a README. Then, for each package without a trusted publisher,
// it registers .github/workflows/release.yml, in the npm environment. A new
// trusted publisher expires unless a publish uses it within 2 days, so run
// this shortly before cutting the release. --dry-run prints the npm commands
// that change anything instead of running them.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { packages } from "./pack.ts";
import { platformPackage, platforms } from "./platforms.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

/** The workflow that publishes, and its GitHub environment, as release.yml names it. */
export const workflow = { file: "release.yml", environment: "npm" } as const;

/** `owner/repo` from a package's `repository.url`, such as git+https://github.com/owner/repo.git. */
export const repositorySlug = (url: string): string => {
  const match = /github\.com[/:]([^/]+\/[^/.]+)(\.git)?$/.exec(url);
  if (!match) throw new Error(`${url} isn't a GitHub repository`);
  return match[1]!;
};

/** Every package the release publishes: the platform packages, then those packed from their directories. */
export const publishedNames = (): Array<string> => [
  ...platforms.map(platformPackage),
  ...packages.map(
    (dir) =>
      (JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { name: string }).name,
  ),
];

/** The placeholder's manifest, for `name` in `repository`. */
export const placeholderManifest = (name: string, repository: string) => ({
  name,
  version: "0.0.0",
  description: `A placeholder, so this package can have a trusted publisher; rotta's releases publish its real versions`,
  license: "MIT",
  repository: { type: "git", url: repository },
  files: ["README.md"],
});

/** The arguments to `npm` that make the release workflow `name`'s trusted publisher. */
export const trustArgs = (name: string, slug: string): Array<string> => [
  "trust",
  "github",
  name,
  "--file",
  workflow.file,
  "--repository",
  slug,
  "--environment",
  workflow.environment,
  "--allow-publish",
  "--yes",
];

/** Whether npm has `name`. */
const published = (name: string): boolean => {
  const result = spawnSync("npm", ["view", name, "name"], { encoding: "utf8" });
  if (result.status === 0) return result.stdout.trim() === name;
  if (/E404/.test(result.stderr)) return false;
  throw new Error(`npm view ${name} failed:\n${result.stderr}`);
};

/** Whether `name` has a trusted publisher. */
const trusted = (name: string): boolean => {
  const listed = JSON.parse(
    execFileSync("npm", ["trust", "list", name, "--json"], { encoding: "utf8" }) || "[]",
  ) as unknown;
  if (Array.isArray(listed)) return listed.length > 0;
  return typeof listed === "object" && listed !== null && Object.keys(listed).length > 0;
};

/** Runs npm with `args`, its prompts and output on this terminal, or prints them with `dryRun`. */
const npm = (args: ReadonlyArray<string>, cwd: string | undefined, dryRun: boolean) => {
  if (dryRun) {
    console.log(`would run: npm ${args.join(" ")}`);
    return;
  }
  execFileSync("npm", args, { cwd, stdio: "inherit" });
};

const publishPlaceholder = (name: string, repository: string, dryRun: boolean) => {
  const stage = mkdtempSync(join(tmpdir(), "rotta-placeholder-"));
  try {
    writeFileSync(
      join(stage, "package.json"),
      `${JSON.stringify(placeholderManifest(name, repository), null, 2)}\n`,
    );
    writeFileSync(
      join(stage, "README.md"),
      `# ${name}\n\nA placeholder. Install [rotta](https://www.npmjs.com/package/rotta) instead.\n`,
    );
    npm(["publish", "--access", "public"], stage, dryRun);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });
    const dryRun = values["dry-run"];
    const repository = (
      JSON.parse(readFileSync(join(root, "packages", "cli", "package.json"), "utf8")) as {
        repository: { url: string };
      }
    ).repository.url;
    const slug = repositorySlug(repository);
    for (const name of publishedNames()) {
      if (!published(name)) {
        console.log(`${name}: npm doesn't have it; publishing a placeholder`);
        publishPlaceholder(name, repository, dryRun);
      } else if (!dryRun && trusted(name)) {
        console.log(`${name}: has a trusted publisher`);
        continue;
      }
      console.log(`${name}: making ${workflow.file} its trusted publisher`);
      npm(trustArgs(name, slug), undefined, dryRun);
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
