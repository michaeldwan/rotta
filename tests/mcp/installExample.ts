import { execFile } from "node:child_process";
import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

const workerPackage = "@michaeldwan/rotta-worker";
const cliPackage = "rotta";

interface Manifest {
  name: string;
  version: string;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/** The packed tarballs, by package name. */
export interface Tarballs {
  readonly worker: string;
  readonly cli: string;
  /** The CLI's platform packages, which hold its binaries. */
  readonly platforms: Record<string, string>;
}

/** Each tarball in `dir`, by the name of the package it packs. */
async function tarballsIn(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".tgz")) continue;
    const tarball = join(dir, name);
    const { stdout } = await exec("tar", ["-xOzf", tarball, "package/package.json"]);
    found.set((JSON.parse(stdout) as Manifest).name, tarball);
  }
  return found;
}

/**
 * The tarballs `scripts/pack.ts` wrote to the directory ROTTA_TEST_PACKED
 * names: the worker's and the CLI's, and in its platforms/ the CLI's
 * platform packages.
 */
export async function packedTarballs(): Promise<Tarballs> {
  const packed = process.env["ROTTA_TEST_PACKED"];
  if (packed === undefined) {
    throw new Error(
      "ROTTA_TEST_PACKED must name a directory of packed tarballs; run `mise run test:mcp:example:cloudflare`",
    );
  }
  const found = await tarballsIn(packed);
  const worker = found.get(workerPackage);
  const cli = found.get(cliPackage);
  if (worker === undefined || cli === undefined) {
    throw new Error(`${packed} lacks the packed ${workerPackage} or ${cliPackage}`);
  }
  const platforms = Object.fromEntries(await tarballsIn(join(packed, "platforms")));
  return { worker, cli, platforms };
}

async function pnpmInstall(dir: string, env: NodeJS.ProcessEnv, what: string): Promise<void> {
  try {
    await exec("pnpm", ["install", "--no-frozen-lockfile"], { cwd: dir, env });
  } catch (error) {
    // pnpm writes install errors to stdout.
    throw new Error(`Installing ${what} failed:\n${(error as { stdout?: string }).stdout ?? ""}`, {
      cause: error,
    });
  }
}

/**
 * Installs the example in `dir` as a separate deployment repo would be, except
 * that its dependency on the worker package is the packed tarball, then
 * typechecks it against the packed declarations and dry-runs its deploy.
 */
export async function installExample(
  dir: string,
  env: NodeJS.ProcessEnv,
  workerTarball: string,
): Promise<void> {
  const source = fileURLToPath(new URL("../../examples/cloudflare/", import.meta.url));
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const copied = ["pnpm-workspace.yaml", "tsconfig.json"];
    if (entry.isFile() && (entry.name.endsWith(".ts") || copied.includes(entry.name))) {
      await copyFile(join(source, entry.name), join(dir, entry.name));
    }
  }

  const pkg = JSON.parse(await readFile(join(source, "package.json"), "utf8")) as Manifest;
  const worker = JSON.parse(
    await readFile(new URL("../../packages/worker/package.json", import.meta.url), "utf8"),
  ) as Manifest;
  const spec = pkg.dependencies?.[workerPackage];
  if (spec !== worker.version) {
    throw new Error(
      `examples/cloudflare depends on ${workerPackage} at ${spec}, not at the release version ${worker.version}`,
    );
  }
  pkg.dependencies![workerPackage] = `file:${workerTarball}`;
  await writeFile(join(dir, "package.json"), JSON.stringify(pkg));
  await pnpmInstall(dir, env, "the Cloudflare example");

  for (const [what, args] of [
    ["Typechecking", ["exec", "tsrs"]],
    ["Building", ["exec", "cf", "deploy", "--mode", "deploy", "--dry-run"]],
  ] as const) {
    try {
      await exec("pnpm", args, { cwd: dir, env });
    } catch (error) {
      const { stdout, stderr } = error as { stdout?: string; stderr?: string };
      throw new Error(`${what} the Cloudflare example failed:\n${stdout ?? ""}\n${stderr ?? ""}`, {
        cause: error,
      });
    }
  }
}

/**
 * Installs the packed CLI in `dir`, returning the `rotta` command pnpm
 * linked into node_modules/.bin. Its bin runs the binary of the platform
 * package pnpm installs for this machine. Overrides send each of the CLI's
 * optional dependencies on a platform package to its packed tarball, since
 * the registry needn't have this version.
 */
export async function installCli(
  dir: string,
  env: NodeJS.ProcessEnv,
  tarballs: Tarballs,
): Promise<string> {
  const { optionalDependencies = {} } = JSON.parse(
    (await exec("tar", ["-xOzf", tarballs.cli, "package/package.json"])).stdout,
  ) as Manifest;
  const overrides: Record<string, string> = {};
  for (const name of Object.keys(optionalDependencies)) {
    const tarball = tarballs.platforms[name];
    if (tarball === undefined) throw new Error(`No packed tarball for ${name}`);
    overrides[name] = `file:${tarball}`;
  }
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ private: true, dependencies: { [cliPackage]: `file:${tarballs.cli}` } }),
  );
  // JSON is YAML.
  await writeFile(join(dir, "pnpm-workspace.yaml"), JSON.stringify({ overrides }));
  await pnpmInstall(dir, env, "the packed CLI");
  const installed = join(dir, "node_modules", cliPackage);
  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8")) as Manifest;
  if (manifest.bin?.["rotta"] === undefined) {
    throw new Error(`The packed ${cliPackage} has no rotta bin`);
  }
  return join(dir, "node_modules", ".bin", "rotta");
}
