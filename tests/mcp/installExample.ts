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
}

/** The worker and CLI tarballs `scripts/pack.ts` wrote to the directory ROTTA_TEST_PACKED names. */
export async function packedTarballs(): Promise<{ worker: string; cli: string }> {
  const packed = process.env["ROTTA_TEST_PACKED"];
  if (packed === undefined) {
    throw new Error(
      "ROTTA_TEST_PACKED must name a directory of packed tarballs; run `mise run test:mcp:example:cloudflare`",
    );
  }
  const found = new Map<string, string>();
  for (const name of await readdir(packed)) {
    if (!name.endsWith(".tgz")) continue;
    const tarball = join(packed, name);
    const { stdout } = await exec("tar", ["-xOzf", tarball, "package/package.json"]);
    found.set((JSON.parse(stdout) as Manifest).name, tarball);
  }
  const worker = found.get(workerPackage);
  const cli = found.get(cliPackage);
  if (worker === undefined || cli === undefined) {
    throw new Error(`${packed} lacks the packed ${workerPackage} or ${cliPackage}`);
  }
  return { worker, cli };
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
 * linked into node_modules/.bin, which runs the bin through its shebang.
 */
export async function installCli(
  dir: string,
  env: NodeJS.ProcessEnv,
  cliTarball: string,
): Promise<string> {
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ private: true, dependencies: { [cliPackage]: `file:${cliTarball}` } }),
  );
  await pnpmInstall(dir, env, "the packed CLI");
  const installed = join(dir, "node_modules", cliPackage);
  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8")) as Manifest;
  if (manifest.bin?.["rotta"] === undefined) {
    throw new Error(`The packed ${cliPackage} has no rotta bin`);
  }
  return join(dir, "node_modules", ".bin", "rotta");
}
