#!/usr/bin/env bun
// Compiles the CLI with bun into a standalone `things` executable per target,
// each packed as a release asset:
//
//   bun packages/cli/scripts/compile.ts [--production] [--out <dir>] [<target>...]
//
// A target is darwin-arm64, darwin-x64, linux-x64 or linux-arm64, or `all`
// for the four; none means this machine's. For each, <out dir> (default dist/release) gets:
//
//   <os>-<arch>/things                          the executable
//   things-<version>-<os>-<arch>.tar.gz         that executable alone
//   things-<version>-<os>-<arch>.tar.gz.sha256  `<sha256>  <tarball name>`
//
// The executable carries the dashboard (the Effect UI one with
// THINGS_DASHBOARD=effect), the MCP prime text, the version and
// its environment (scripts/embed.ts, src/environment.ts), and bun's SQLite
// client (src/ProjectDatabase.ts). <version> is the release tag's on a clean
// tree at a release tag's exact commit, and a release build is production;
// otherwise the build is a dev build, `--version` prints `things dev <commit>
// <time>`, the asset names say `dev-<commit>`, and it's development unless
// `--production` asks for production, as `mise run binstall` does. Darwin executables are re-signed ad hoc and checked with
// codesign, so they build only on macOS.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { describeBuild } from "../src/buildVersion.ts";
import { embedPlugins } from "./embed.ts";

/** The part of bun's API this script uses. */
interface Bun {
  build(config: {
    entrypoints: ReadonlyArray<string>;
    compile: { target: string; outfile: string; autoloadDotenv: boolean; autoloadBunfig: boolean };
    format: "esm";
    bytecode: boolean;
    banner: string;
    plugins: ReturnType<typeof embedPlugins>;
  }): Promise<{ success: boolean; logs: ReadonlyArray<unknown> }>;
}
const bun = (globalThis as { Bun?: Bun }).Bun;

const usage =
  "usage: bun packages/cli/scripts/compile.ts [--production] [--out <dir>] [<target>...]\n";
function fail(message: string): never {
  process.stderr.write(`compile: ${message}\n`);
  process.exit(1);
}

const targets = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
type Target = (typeof targets)[number];
const isTarget = (name: string): name is Target =>
  (targets as ReadonlyArray<string>).includes(name);

const parse = () => {
  try {
    return parseArgs({
      options: { out: { type: "string" }, production: { type: "boolean" } },
      allowPositionals: true,
    });
  } catch {
    process.stderr.write(usage);
    process.exit(2);
  }
};
const { values, positionals } = parse();
const requested = positionals.length === 0 ? [`${process.platform}-${process.arch}`] : positionals;
const chosen = requested.flatMap((name): ReadonlyArray<Target> => {
  if (name === "all") return targets;
  return isTarget(name)
    ? [name]
    : fail(`unknown target ${name}; use one of ${targets.join(", ")} or all`);
});

if (bun === undefined) fail("run this script with bun");
if (process.platform !== "darwin" && chosen.some((target) => target.startsWith("darwin-"))) {
  fail("darwin executables are re-signed with codesign, so they build only on macOS");
}

const cli = fileURLToPath(new URL("../", import.meta.url));
const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = resolve(values.out ?? join(root, "dist", "release"));
// THINGS_DASHBOARD=effect compiles in the Effect UI dashboard in place of the
// Solid one, as it chooses for `things serve` from source (src/dashboardAssets.ts).
const effectDashboard = process.env["THINGS_DASHBOARD"]?.trim() === "effect";
const dashboardAssets = fileURLToPath(
  new URL(`../../${effectDashboard ? "dashboard" : "web"}/dist/assets.js`, import.meta.url),
);
if (!existsSync(dashboardAssets)) {
  fail(
    `${dashboardAssets} doesn't exist; run mise run ${effectDashboard ? "dashboard-build" : "web-build"}`,
  );
}

const build = describeBuild(root, { release: true });
const label = build.release ?? `dev-${build.commit}`;
const environment = build.release !== undefined || values.production ? "production" : "development";

/** Runs a command quietly; when it fails, the error carries its output. */
const run = (command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  execFileSync(command, args, { stdio: "pipe", encoding: "utf8", env });

mkdirSync(out, { recursive: true });
for (const target of chosen) {
  const dir = join(out, target);
  const executable = join(dir, "things");
  rmSync(dir, { recursive: true, force: true });
  const result = await bun.build({
    entrypoints: [join(cli, "src", "main.ts")],
    compile: {
      target: `bun-${target}`,
      outfile: executable,
      // The CLI reads its settings from its own environment and flags, not
      // from a .env or bunfig.toml in whatever directory it starts in.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
    format: "esm",
    bytecode: true,
    // scripts/install-cli identifies standalone builds by this marker.
    banner: "// things standalone executable",
    plugins: embedPlugins({ dashboardAssets, build, environment }),
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    fail(`bun couldn't compile bun-${target}`);
  }
  if (target.startsWith("darwin-")) {
    // bun signs what it compiles for macOS, but a cross-compiled executable's
    // signature is invalid, and macOS on arm64 won't run one.
    run("codesign", ["--force", "--sign", "-", executable]);
    run("codesign", ["--verify", executable]);
  }
  const tarball = `things-${label}-${target}.tar.gz`;
  // COPYFILE_DISABLE keeps macOS's tar from adding ._things metadata entries.
  run("tar", ["-czf", join(out, tarball), "-C", dir, "things"], {
    ...process.env,
    COPYFILE_DISABLE: "1",
  });
  const sha256 = createHash("sha256")
    .update(readFileSync(join(out, tarball)))
    .digest("hex");
  writeFileSync(join(out, `${tarball}.sha256`), `${sha256}  ${tarball}\n`);
  process.stdout.write(`${join(out, tarball)}\n`);
}
