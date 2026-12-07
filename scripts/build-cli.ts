#!/usr/bin/env bun
// Compiles the rotta CLI (packages/cli/src/main.ts) into single-file Bun
// executables, one per platform, named rotta-<os>-<cpu>:
//
//   bun scripts/build-cli.ts [--host] [--sign] [<out-dir>]
//   (mise run cli-build -- [--host] [--sign] [<out-dir>])
//
// It builds darwin-arm64, darwin-x64, linux-x64 and linux-arm64, or with
// --host only this machine's. <out-dir> defaults to dist/ at the repo root.
// Beside the binaries it writes SHA256SUMS, their SHA-256 checksums in
// `sha256sum`'s format, which install.sh checks a download against. Prints
// each binary's path.
//
// --sign gives each darwin binary a fresh ad-hoc signature with macOS's
// `codesign`, so it runs only on macOS. Bun signs the darwin-arm64 binary it
// writes, but the darwin-x64 one keeps the signature of the Bun runtime it
// was built from, which no longer matches once the CLI is added to it:
// `codesign --verify` reports it invalid. The release workflow signs both.
//
// Run it with Bun: it uses Bun's bundler, which downloads the Bun runtime for
// each other platform the first time it builds for it. The build changes
// three modules as it bundles them:
//
// - src/packed.ts gets the CLI package's version. `rotta --version` prints
//   it, and it makes the binary refuse a push or pull without --dir
//   (src/environment.ts).
// - src/bundledSkills.ts gets the checkout's skills, which `rotta setup
//   generic` installs.
// - src/platform.ts becomes src/platformBun.ts, so the binary opens its
//   databases with @effect/sql-sqlite-bun on bun:sqlite and runs on
//   @effect/platform-bun's services and runMain. The build fails if anything
//   still imports @effect/sql-sqlite-node or @effect/platform-node, the Node
//   packages those replace.
//
// A compiled Bun binary otherwise loads .env and bunfig.toml from the
// directory it runs in, setting variables and running bunfig's preload
// scripts. The relay runs in every project a harness opens, so the binary is
// built to load neither.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import cli from "../packages/cli/package.json" with { type: "json" };
import { type Skill, skillsPath } from "../packages/cli/src/skills.ts";
import { binaryName, hostPlatform, type Platform, platforms } from "./platforms.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "packages", "cli", "src");

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A module the build changes: the file `filter` matches, and what it becomes. */
interface Change {
  readonly name: string;
  readonly filter: RegExp;
  readonly contents: (path: string) => string;
}

const replaceModule = (path: string, contents: string): Change => ({
  name: path,
  filter: new RegExp(`^${escapeRegExp(path)}$`),
  contents: () => contents,
});

/**
 * The checkout's skills, as src/skills.ts's `readSkills` reads them: each
 * subdirectory's SKILL.md, by name.
 */
const readSkills = (dir: string): ReadonlyArray<Skill> =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => ({ name, content: readFileSync(join(dir, name, "SKILL.md"), "utf8") }));

const changes = (): ReadonlyArray<Change> => [
  replaceModule(
    join(source, "packed.ts"),
    `export const packedVersion = ${JSON.stringify(cli.version)};\n`,
  ),
  replaceModule(
    join(source, "bundledSkills.ts"),
    `import { Effect } from "effect";\nexport const bundledSkills = Effect.succeed(${JSON.stringify(readSkills(join(root, ...skillsPath)))});\n`,
  ),
  replaceModule(
    join(source, "platform.ts"),
    `export * from ${JSON.stringify(join(source, "platformBun.ts"))};\n`,
  ),
];

/** The Node packages src/platformBun.ts replaces, which nothing in the binary may import. */
const nodePackages = /^@effect\/(sql-sqlite-node|platform-node)(\/|$)/;

/**
 * Bun's compile target for `platform`. For x64 it's Bun's baseline runtime,
 * the one Bun publishes for CPUs without AVX2. In Bun 1.4.5 it is the same
 * file as the default x64 runtime; naming it keeps the binaries running on
 * any x64 CPU if a later Bun builds the two apart again. The CLI waits on the
 * network and SQLite, so it gains nothing from a runtime tuned for newer CPUs.
 */
const bunTarget = (platform: Platform): Bun.Build.CompileTarget =>
  platform.endsWith("-x64") ? `bun-${platform}-baseline` : `bun-${platform}`;

/** `file`'s line in SHA256SUMS, in `sha256sum`'s format. */
const checksumLine = (file: string): string =>
  `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${basename(file)}\n`;

/** Gives the darwin binary `file` a fresh ad-hoc signature, and checks it. */
const sign = (file: string) => {
  execFileSync("codesign", ["--force", "--sign", "-", file], { stdio: ["ignore", 2, 2] });
  execFileSync("codesign", ["--verify", "--strict", file], { stdio: ["ignore", 2, 2] });
};

interface BuildOptions {
  /** Ad-hoc sign the darwin binaries with `codesign`; macOS only. */
  readonly sign?: boolean;
}

/**
 * Compiles the CLI for each of `targets` into `out`, writes their checksums
 * to `out`/SHA256SUMS, and returns each binary's path. It works from the repo
 * root: the bundle names each module by its path from the working directory,
 * so the binaries are the same wherever this runs.
 */
const build = async (
  targets: ReadonlyArray<Platform>,
  out: string,
  options: BuildOptions = {},
): Promise<Array<string>> => {
  if (options.sign && process.platform !== "darwin") {
    throw new Error("signing the darwin binaries needs macOS's codesign");
  }
  out = resolve(out);
  process.chdir(root);
  mkdirSync(out, { recursive: true });
  const modules = changes();
  const binaries: Array<string> = [];
  for (const platform of targets) {
    const changed = new Set<string>();
    const nodeImports = new Set<string>();
    const outfile = join(out, binaryName(platform));
    const result = await Bun.build({
      entrypoints: [join(source, "main.ts")],
      compile: {
        target: bunTarget(platform),
        outfile,
        autoloadDotenv: false,
        autoloadBunfig: false,
      },
      plugins: [
        {
          name: "rotta-cli-changes",
          setup(builder) {
            builder.onResolve({ filter: nodePackages }, ({ path, importer }) => {
              nodeImports.add(`${importer} imports ${path}`);
              return undefined;
            });
            for (const change of modules) {
              builder.onLoad({ filter: change.filter }, ({ path }) => {
                changed.add(change.name);
                return {
                  contents: change.contents(path),
                  loader: path.endsWith(".ts") ? "ts" : "js",
                };
              });
            }
          },
        },
      ],
      throw: false,
    });
    if (!result.success) {
      throw new Error(
        `building ${binaryName(platform)} failed:\n${result.logs.map(String).join("\n")}`,
      );
    }
    if (nodeImports.size > 0) {
      throw new Error(
        `building ${binaryName(platform)}: ${[...nodeImports].join(", ")}; the binary takes these through src/platform.ts, which it builds as src/platformBun.ts`,
      );
    }
    // A module that moved would go into the binary unchanged.
    const missed = modules.filter((change) => !changed.has(change.name));
    if (missed.length > 0) {
      throw new Error(
        `building ${binaryName(platform)} didn't change ${missed.map((change) => change.name).join(", ")}`,
      );
    }
    if (options.sign && platform.startsWith("darwin-")) sign(outfile);
    binaries.push(outfile);
  }
  writeFileSync(join(out, "SHA256SUMS"), binaries.map(checksumLine).join(""));
  return binaries;
};

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        host: { type: "boolean", default: false },
        sign: { type: "boolean", default: false },
      },
      allowPositionals: true,
    });
    if (positionals.length > 1) {
      throw new Error("usage: build-cli.ts [--host] [--sign] [<out-dir>]");
    }
    let targets: ReadonlyArray<Platform> = platforms;
    if (values.host) {
      const host = hostPlatform();
      if (host === undefined) {
        throw new Error(`the CLI isn't built for ${process.platform}-${process.arch}`);
      }
      targets = [host];
    }
    const out = resolve(positionals[0] ?? join(root, "dist"));
    for (const binary of await build(targets, out, { sign: values.sign })) {
      console.log(binary);
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
