#!/usr/bin/env node
// Builds and packs the published packages into tarballs:
//
//   node scripts/pack.ts [--binaries <dir>] [<out-dir>]
//   (mise run pack -- [--binaries <dir>] [<out-dir>])
//
// <out-dir> defaults to dist/ at the repo root. It packs:
//
// - The platform packages, @michaeldwan/rotta-<os>-<cpu>, one for each
//   platform the CLI's binary is built for (scripts/platforms.ts). Each holds
//   that platform's binary and is limited to it by `os` and `cpu`. They have
//   no directory in the repo: their manifests and READMEs are written here at
//   the CLI package's version, so a release bumps nothing for them, and
//   `npm pack` packs them into <out-dir>/platforms/. pnpm's pack would drop
//   the binary's executable bit, which it keeps only for a `bin`. The
//   binaries are those in --binaries, a directory scripts/build-cli.ts wrote,
//   such as the release workflow's signed ones, or else a fresh build. Each
//   must be the one that build's SHA256SUMS lists.
// - @michaeldwan/rotta-worker, rotta and @michaeldwan/pi-rotta, from their
//   directories. A package's own `build` script, if it has one, writes what
//   its `files` publish, then `pnpm pack` writes the tarball: it resolves
//   `catalog:` versions and applies the package's publishConfig, and
//   .pnpmfile.mjs drops its devDependencies and scripts and gives rotta its
//   optional dependencies, the platform packages.
//
// The packed manifests are checked before any tarball's path is printed, so a
// tarball this prints can be installed outside the workspace. scripts/publish.ts
// packs through `pack` too.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  binaryName,
  hostPlatform,
  packagedBinary,
  type Platform,
  platformPackage,
  platforms,
} from "./platforms.ts";

/** The published packages packed from their directories. */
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

/** The rotta package's optional dependencies at `version`: every platform package, at that version. */
export const platformDependencies = (version: string): Record<string, string> =>
  Object.fromEntries(platforms.map((platform) => [platformPackage(platform), version]));

const sameEntries = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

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
  // rotta's bin runs a platform package's binary, so it depends on them all,
  // at its own version.
  if (manifest["name"] === "rotta") {
    const optional = (manifest["optionalDependencies"] ?? {}) as Record<string, string>;
    if (!sameEntries(optional, platformDependencies(String(manifest["version"])))) {
      problems.push(
        "its optionalDependencies aren't the platform packages at its version (.pnpmfile.mjs adds them)",
      );
    }
  }
  const platform = platforms.find((p) => platformPackage(p) === manifest["name"]);
  if (platform !== undefined) {
    const [os, cpu] = platform.split("-");
    if (!sameEntries({ os: manifest["os"], cpu: manifest["cpu"] }, { os: [os], cpu: [cpu] })) {
      problems.push(`its os and cpu aren't ["${os}"] and ["${cpu}"]`);
    }
    if (!files.includes(packagedBinary)) problems.push(`${packagedBinary} isn't packed`);
  }
  return problems;
};

/** A packed tarball and the manifest packed into it. */
export interface Packed {
  readonly tarball: string;
  readonly manifest: Record<string, unknown>;
}

const packedManifest = (tarball: string): Record<string, unknown> =>
  JSON.parse(run("tar", ["-xOzf", tarball, "package/package.json"], root));

/** The CLI package's fields a platform package's manifest copies. */
interface Cli {
  readonly version: string;
  readonly license: string;
  readonly bugs: unknown;
  readonly repository: { readonly url: string };
}

/** What a platform's README calls it. */
const platformTitles: Record<Platform, string> = {
  "darwin-arm64": "macOS on Apple silicon",
  "darwin-x64": "macOS on Intel",
  "linux-x64": "Linux on x64",
  "linux-arm64": "Linux on arm64",
};

/** The manifest of `platform`'s package, at the CLI package's version. */
export const platformManifest = (platform: Platform, cli: Cli): Record<string, unknown> => {
  const [os, cpu] = platform.split("-");
  return {
    name: platformPackage(platform),
    version: cli.version,
    description: `The rotta CLI's binary for ${platformTitles[platform]}, which the rotta package runs`,
    homepage: "https://github.com/michaeldwan/rotta#readme",
    bugs: cli.bugs,
    license: cli.license,
    repository: { type: "git", url: cli.repository.url },
    os: [os],
    cpu: [cpu],
    files: [packagedBinary],
  };
};

const platformReadme = (platform: Platform): string =>
  `# ${platformPackage(platform)}

The [rotta](https://github.com/michaeldwan/rotta) CLI's binary for ${platformTitles[platform]} (${platform}).

Install [\`rotta\`](https://www.npmjs.com/package/rotta) instead of this package. npm and pnpm install this one with it on ${platformTitles[platform]}, and its \`rotta\` command runs this binary:

\`\`\`sh
npm install -g rotta
\`\`\`
`;

/** Packs `platform`'s package, holding `binary`, into `out`. */
const packPlatform = (platform: Platform, binary: string, cli: Cli, out: string): Packed => {
  const stage = mkdtempSync(join(tmpdir(), "rotta-platform-"));
  try {
    writeFileSync(
      join(stage, "package.json"),
      `${JSON.stringify(platformManifest(platform, cli), null, 2)}\n`,
    );
    writeFileSync(join(stage, "README.md"), platformReadme(platform));
    copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
    mkdirSync(join(stage, "bin"));
    copyFileSync(binary, join(stage, packagedBinary));
    chmodSync(join(stage, packagedBinary), 0o755);
    const [result] = JSON.parse(
      run("npm", ["pack", "--json", "--pack-destination", out], stage),
    ) as ReadonlyArray<{
      readonly filename: string;
      readonly files: ReadonlyArray<{ readonly path: string; readonly mode: number }>;
    }>;
    const tarball = join(out, result!.filename);
    const manifest = packedManifest(tarball);
    const problems = manifestProblems(
      manifest,
      result!.files.map((file) => file.path),
    );
    const packed = result!.files.find((file) => file.path === packagedBinary);
    if (packed !== undefined && (packed.mode & 0o111) === 0) {
      problems.push(`${packagedBinary} isn't executable`);
    }
    if (problems.length > 0) {
      throw new Error(`${tarball}:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    }
    return { tarball, manifest };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
};

/** The checksums in `SHA256SUMS` text, by file name. */
export const listedSums = (text: string): Map<string, string> =>
  new Map(
    text
      .split("\n")
      .map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line))
      .filter((match) => match !== null)
      .map((match) => [match[2]!, match[1]!]),
  );

/**
 * Checks that `binaries` holds a binary for every platform, each the one the
 * SHA256SUMS beside them lists, and that this machine's, if there is one, is
 * the CLI package's version. scripts/build-cli.ts writes SHA256SUMS for the
 * binaries it built, so binaries left from an older build, beside a newer
 * build of only some platforms, aren't packed.
 */
export const checkBinaries = (binaries: string, version: string) => {
  const missing = platforms.filter((platform) => !existsSync(join(binaries, binaryName(platform))));
  if (missing.length > 0) {
    throw new Error(`${binaries} has no ${missing.map(binaryName).join(", ")}`);
  }
  const sumsFile = join(binaries, "SHA256SUMS");
  if (!existsSync(sumsFile)) {
    throw new Error(`${binaries} has no SHA256SUMS; build the binaries with scripts/build-cli.ts`);
  }
  const sums = listedSums(readFileSync(sumsFile, "utf8"));
  const unlisted = platforms.map(binaryName).filter(
    (name) =>
      sums.get(name) !==
      createHash("sha256")
        .update(readFileSync(join(binaries, name)))
        .digest("hex"),
  );
  if (unlisted.length > 0) {
    throw new Error(
      `${sumsFile} doesn't list ${unlisted.join(", ")} as built: they're from another build. Build all four again with scripts/build-cli.ts`,
    );
  }
  const host = hostPlatform();
  if (host === undefined) return;
  const binary = join(binaries, binaryName(host));
  const printed = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  if (printed !== `rotta ${version}`) {
    throw new Error(`${binary} prints "${printed}", not "rotta ${version}"; build it again`);
  }
};

export interface PackOptions {
  /**
   * A directory holding the binaries to pack, named rotta-<os>-<cpu> as
   * scripts/build-cli.ts writes them. Without it, they're built afresh.
   */
  readonly binaries?: string | undefined;
}

/**
 * Builds and packs every published package into `out`, the platform packages
 * first. Throws, naming each problem, if any packed manifest can't be
 * published.
 */
export const pack = (out: string, options: PackOptions = {}): Array<Packed> => {
  mkdirSync(out, { recursive: true });
  const cli = JSON.parse(
    readFileSync(join(root, "packages", "cli", "package.json"), "utf8"),
  ) as Cli;
  const packed: Array<Packed> = [];
  const failures: Array<string> = [];

  const built =
    options.binaries === undefined ? mkdtempSync(join(tmpdir(), "rotta-binaries-")) : undefined;
  try {
    if (built !== undefined) {
      // Its output goes to stderr, so stdout lists only the tarballs.
      execFileSync("bun", [join(root, "scripts", "build-cli.ts"), built], {
        stdio: ["ignore", 2, 2],
      });
    }
    const binaries = resolve(options.binaries ?? built!);
    checkBinaries(binaries, cli.version);
    const platformsOut = join(out, "platforms");
    mkdirSync(platformsOut, { recursive: true });
    for (const platform of platforms) {
      try {
        packed.push(
          packPlatform(platform, join(binaries, binaryName(platform)), cli, platformsOut),
        );
      } catch (error) {
        failures.push((error as Error).message);
      }
    }
  } finally {
    if (built !== undefined) rmSync(built, { recursive: true, force: true });
  }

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
    const manifest = packedManifest(tarball);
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
    const { values, positionals } = parseArgs({
      options: { binaries: { type: "string" } },
      allowPositionals: true,
    });
    if (positionals.length > 1) {
      throw new Error("usage: node scripts/pack.ts [--binaries <dir>] [<out-dir>]");
    }
    const out = resolve(positionals[0] ?? join(root, "dist"));
    for (const { tarball } of pack(out, { binaries: values.binaries })) {
      console.log(tarball);
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
