#!/usr/bin/env node
// Builds and packs the published packages into tarballs:
//
//   node scripts/pack.ts [<out-dir>]    (mise run pack -- [<out-dir>])
//
// <out-dir> defaults to dist/ at the repo root. Each package's own `build`
// script writes what its `files` publish, then `pnpm pack` writes the
// tarball: it resolves `catalog:` versions and applies the package's
// publishConfig, and .pnpmfile.mjs drops its devDependencies and scripts.
// The packed manifest is checked before the tarball's path is printed, so a
// tarball this prints can be installed outside the workspace.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The published packages, by directory. */
const packages = ["packages/worker", "packages/cli"];

const root = fileURLToPath(new URL("../", import.meta.url));
const out = resolve(process.argv[2] ?? join(root, "dist"));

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

if (import.meta.main) {
  mkdirSync(out, { recursive: true });
  const failures: Array<string> = [];
  for (const dir of packages) {
    const cwd = join(root, dir);
    // Builds write progress to stdout; keep it on stderr, so stdout lists
    // only the tarballs.
    execFileSync("pnpm", ["run", "build"], { cwd, stdio: ["ignore", 2, 2] });
    const packed = JSON.parse(run("pnpm", ["pack", "--json", "--pack-destination", out], cwd)) as {
      readonly filename: string;
      readonly files: ReadonlyArray<{ readonly path: string }>;
    };
    const tarball = resolve(cwd, packed.filename);
    const manifest = JSON.parse(run("tar", ["-xOzf", tarball, "package/package.json"], cwd));
    const problems = manifestProblems(
      manifest,
      packed.files.map((file) => file.path),
    );
    if (problems.length > 0) {
      failures.push(`${tarball}:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    } else {
      console.log(tarball);
    }
  }
  if (failures.length > 0) {
    console.error(`These packed manifests can't be published:\n${failures.join("\n")}`);
    process.exitCode = 1;
  }
}
