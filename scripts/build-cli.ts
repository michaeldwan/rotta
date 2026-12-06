#!/usr/bin/env bun
// Compiles the rotta CLI (packages/cli/src/main.ts) into single-file Bun
// executables, one per platform, named rotta-<os>-<cpu>:
//
//   bun scripts/build-cli.ts [--host] [<out-dir>]    (mise run cli-build -- [--host] [<out-dir>])
//
// It builds darwin-arm64, darwin-x64, linux-x64 and linux-arm64, or with
// --host only this machine's. <out-dir> defaults to dist/ at the repo root.
// Prints each binary's path.
//
// Run it with Bun: it uses Bun's bundler, which downloads the Bun runtime for
// each other platform the first time it builds for it. The build changes
// three modules as it bundles them:
//
// - src/packed.ts gets the CLI package's version, as the npm package's build
//   does (packages/cli/tsdown.config.ts). `rotta --version` prints it, and it
//   makes the binary refuse a push or pull without --dir (src/environment.ts).
// - src/bundledSkills.ts gets the checkout's skills, which `rotta setup
//   generic` installs, as the npm package's build does.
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
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import cli from "../packages/cli/package.json" with { type: "json" };
import { readSkills, skillsPath } from "../packages/cli/src/skills.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "packages", "cli", "src");

/** The platforms the CLI is built for, as `<os>-<cpu>`. */
export const platforms = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
export type Platform = (typeof platforms)[number];

/** The binary's file name for `platform`. */
export const binaryName = (platform: Platform): string => `rotta-${platform}`;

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
 * Compiles the CLI for each of `targets` into `out`, returning each binary's
 * path. It works from the repo root: the bundle names each module by its path
 * from the working directory, so the binaries are the same wherever this runs.
 */
export const build = async (
  targets: ReadonlyArray<Platform>,
  out: string,
): Promise<Array<string>> => {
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
        target: `bun-${platform}`,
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
    binaries.push(outfile);
  }
  return binaries;
};

/** This machine's platform, if the CLI is built for it. */
const hostPlatform = (): Platform | undefined =>
  platforms.find((platform) => platform === `${process.platform}-${process.arch}`);

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      options: { host: { type: "boolean", default: false } },
      allowPositionals: true,
    });
    if (positionals.length > 1) throw new Error("usage: build-cli.ts [--host] [<out-dir>]");
    let targets: ReadonlyArray<Platform> = platforms;
    if (values.host) {
      const host = hostPlatform();
      if (host === undefined) {
        throw new Error(`the CLI isn't built for ${process.platform}-${process.arch}`);
      }
      targets = [host];
    }
    for (const binary of await build(targets, resolve(positionals[0] ?? join(root, "dist")))) {
      console.log(binary);
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
