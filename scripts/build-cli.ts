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
// - @effect/sql-sqlite-node opens each database with extension loading
//   allowed, then turns it off. On macOS, Bun's node:sqlite runs on the
//   system's SQLite, which is built without extension loading and refuses
//   that option. The CLI loads no extensions, so the build opens databases
//   without it.
//
// A compiled Bun binary otherwise loads .env and bunfig.toml from the
// directory it runs in, setting variables and running bunfig's preload
// scripts. The relay runs in every project a harness opens, so the binary is
// built to load neither.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import cli from "../packages/cli/package.json" with { type: "json" };
import { readSkills, skillsPath } from "../packages/cli/src/skills.ts";
import { binaryName, type Platform, platforms } from "./platforms.ts";

export { binaryName, type Platform, platforms };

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

const changes = (): ReadonlyArray<Change> => [
  replaceModule(
    join(source, "packed.ts"),
    `export const packedVersion = ${JSON.stringify(cli.version)};\n`,
  ),
  replaceModule(
    join(source, "bundledSkills.ts"),
    `export const bundledSkills = () => ${JSON.stringify(readSkills(join(root, ...skillsPath)))};\n`,
  ),
  {
    name: "@effect/sql-sqlite-node's SqliteClient.js",
    filter: /[\\/]@effect[\\/]sql-sqlite-node[\\/]dist[\\/]SqliteClient\.js$/,
    contents: (path) => {
      const text = readFileSync(path, "utf8");
      const option = "allowExtension: true";
      if (text.split(option).length !== 2) {
        throw new Error(`${path} doesn't open databases with \`${option}\` once`);
      }
      return text.replace(option, "allowExtension: false");
    },
  },
];

/**
 * Bun's compile target for `platform`. For x64 it's Bun's baseline runtime,
 * the one Bun publishes for CPUs without AVX2. In Bun 1.4.5 it is the same
 * file as the default x64 runtime; naming it keeps the binaries running on
 * any x64 CPU if a later Bun builds the two apart again. The CLI waits on the
 * network and SQLite, so it gains nothing from a runtime tuned for newer CPUs.
 */
const bunTarget = (platform: Platform): string =>
  platform.endsWith("-x64") ? `bun-${platform}-baseline` : `bun-${platform}`;

/** `file`'s line in SHA256SUMS, in `sha256sum`'s format. */
const checksumLine = (file: string): string =>
  `${createHash("sha256").update(readFileSync(file)).digest("hex")}  ${basename(file)}\n`;

/** Gives the darwin binary `file` a fresh ad-hoc signature, and checks it. */
const sign = (file: string) => {
  execFileSync("codesign", ["--force", "--sign", "-", file], { stdio: ["ignore", 2, 2] });
  execFileSync("codesign", ["--verify", "--strict", file], { stdio: ["ignore", 2, 2] });
};

export interface BuildOptions {
  /** Ad-hoc sign the darwin binaries with `codesign`; macOS only. */
  readonly sign?: boolean;
}

/**
 * Compiles the CLI for each of `targets` into `out`, writes their checksums
 * to `out`/SHA256SUMS, and returns each binary's path. It works from the repo
 * root: the bundle names each module by its path from the working directory,
 * so the binaries are the same wherever this runs.
 */
export const build = async (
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

/** This machine's platform, if the CLI is built for it. */
const hostPlatform = (): Platform | undefined =>
  platforms.find((platform) => platform === `${process.platform}-${process.arch}`);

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
