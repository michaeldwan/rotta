#!/usr/bin/env node
// Builds and packs the published packages into tarballs:
//
//   node scripts/pack.ts [<out-dir>]    (mise run pack -- [<out-dir>])
//
// <out-dir> defaults to dist/ at the repo root. Each package's own `build`
// script, if it has one, writes what its `files` publish, then `pnpm pack`
// writes the tarball: it resolves `catalog:` versions and applies the
// package's publishConfig, and .pnpmfile.mjs drops its devDependencies and
// scripts. The packed manifests are checked before any tarball's path is
// printed, so a tarball this prints can be installed outside the workspace.
// scripts/publish.ts packs through `pack` too.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The published packages, by directory. */
export const packages = ["packages/worker", "packages/cli", "harness/pi"];

const root = fileURLToPath(new URL("../", import.meta.url));

const run = (program: string, args: ReadonlyArray<string>, cwd: string): string =>
  execFileSync(program, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const dependencyFields = [
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
  "devDependencies",
  "bundleDependencies",
] as const;

/** Specifiers that resolve only inside this workspace, or not from npm. */
const unpublishable = /^(workspace|catalog|link|file|portal):|pkg\.pr\.new/;

/** What makes a packed manifest unfit to publish; empty when it's fit. */
export const manifestProblems = (
  manifest: Record<string, unknown>,
  files: ReadonlyArray<string>,
): Array<string> => {
  const problems: Array<string> = [];
  for (const field of dependencyFields) {
    const deps = (manifest[field] ?? {}) as Record<string, string>;
    for (const [name, spec] of Object.entries(deps)) {
      if (name.startsWith("@rotta/")) problems.push(`${field} lists ${name}`);
      if (unpublishable.test(String(spec))) problems.push(`${field}.${name} is ${spec}`);
    }
  }
  if (manifest["private"] === true) problems.push("it is private");
  // npm shows the packed README as the package's page.
  if (!files.some((file) => /^readme\.md$/i.test(file))) problems.push("it has no README.md");
  // Every exported or bin file must be in the tarball.
  const targets = (value: unknown): Array<string> =>
    typeof value === "string"
      ? [value]
      : value !== null && typeof value === "object"
        ? Object.values(value).flatMap(targets)
        : [];
  for (const target of targets([manifest["exports"], manifest["bin"]])) {
    if (!files.includes(target.replace(/^\.\//, ""))) problems.push(`${target} isn't packed`);
  }
  return problems;
};

/** A packed tarball and the manifest packed into it. */
export interface Packed {
  readonly tarball: string;
  readonly manifest: Record<string, unknown>;
}

/**
 * Builds and packs every published package into `out`. Throws, naming each
 * problem, if any packed manifest can't be published.
 */
export const pack = (out: string): Array<Packed> => {
  mkdirSync(out, { recursive: true });
  const packed: Array<Packed> = [];
  const failures: Array<string> = [];
  for (const dir of packages) {
    const cwd = join(root, dir);
    const scripts = (
      JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as {
        readonly scripts?: Record<string, string>;
      }
    ).scripts;
    // Builds write progress to stdout; keep it on stderr, so stdout lists
    // only the tarballs.
    if (scripts?.["build"] !== undefined) {
      execFileSync("pnpm", ["run", "build"], { cwd, stdio: ["ignore", 2, 2] });
    }
    const result = JSON.parse(run("pnpm", ["pack", "--json", "--pack-destination", out], cwd)) as {
      readonly filename: string;
      readonly files: ReadonlyArray<{ readonly path: string }>;
    };
    const tarball = resolve(cwd, result.filename);
    const manifest = JSON.parse(run("tar", ["-xOzf", tarball, "package/package.json"], cwd));
    const problems = manifestProblems(
      manifest,
      result.files.map((file) => file.path),
    );
    if (problems.length > 0) {
      failures.push(`${tarball}:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    } else {
      packed.push({ tarball, manifest });
    }
  }
  if (failures.length > 0) {
    throw new Error(`These packed manifests can't be published:\n${failures.join("\n")}`);
  }
  return packed;
};

if (import.meta.main) {
  try {
    for (const { tarball } of pack(resolve(process.argv[2] ?? join(root, "dist")))) {
      console.log(tarball);
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
