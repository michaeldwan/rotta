// The published rotta package's bin, packages/cli/bin/rotta, run as a
// process from copies laid out as npm and pnpm install it, beside a stand-in
// for a platform package's binary. It runs this machine's binary with its
// arguments and exit code, with no Node on PATH, and names the other ways to
// install rotta when no binary is installed.
import { copyFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, it } from "vitest";
import { hostPlatform, type Platform, platformPackage } from "../../../scripts/platforms.ts";
import { runProgram, tempDir } from "./processes.ts";

const launcher = fileURLToPath(new URL("../bin/rotta", import.meta.url));

const host = hostPlatform();

const env = { PATH: "/usr/bin:/bin" };

/** Copies the bin into the package directory `dir`. */
const installLauncher = async (dir: string) => {
  await mkdir(join(dir, "bin"), { recursive: true });
  await copyFile(launcher, join(dir, "bin", "rotta"));
};

/** A platform package for `platform` in `modules`, whose binary prints its platform and arguments, then exits 3. */
const installPlatform = async (modules: string, platform: Platform) => {
  const dir = join(modules, platformPackage(platform), "bin");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "rotta"), `#!/bin/sh\nprintf '%s\\n' ${platform} "$@"\nexit 3\n`, {
    mode: 0o755,
  });
};

describe.runIf(host)("the rotta package's bin", () => {
  it("runs the binary nested in its package, as npm installs it globally", async () => {
    const prefix = await tempDir("rotta-npm-");
    const pkg = join(prefix, "lib", "node_modules", "rotta");
    await installLauncher(pkg);
    await installPlatform(join(pkg, "node_modules"), host!);
    await mkdir(join(prefix, "bin"));
    await symlink("../lib/node_modules/rotta/bin/rotta", join(prefix, "bin", "rotta"));

    const result = await runProgram(join(prefix, "bin", "rotta"), ["--version", "a b"], { env });
    assert.strictEqual(result.code, 3, result.stderr);
    assert.strictEqual(result.stdout, `${host}\n--version\na b\n`);
  });

  it("runs the binary beside its package, reached through a symlinked directory, as pnpm installs it", async () => {
    const root = await tempDir("rotta-pnpm-");
    const store = join(root, ".pnpm", "rotta@1", "node_modules");
    await installLauncher(join(store, "rotta"));
    const linked = join(root, ".pnpm", "platform@1", "node_modules");
    await installPlatform(linked, host!);
    await mkdir(dirname(join(store, platformPackage(host!))), { recursive: true });
    await symlink(join(linked, platformPackage(host!)), join(store, platformPackage(host!)));
    const project = join(root, "project", "node_modules");
    await mkdir(project, { recursive: true });
    await symlink(join(store, "rotta"), join(project, "rotta"));

    // pnpm's bin shim runs the bin with sh by its path through node_modules.
    const result = await runProgram("/bin/sh", [join(project, "rotta", "bin", "rotta"), "x"], {
      env,
    });
    assert.strictEqual(result.code, 3, result.stderr);
    assert.strictEqual(result.stdout, `${host}\nx\n`);
  });

  it("runs the binary npm hoisted above a rotta nested under another package", async () => {
    const project = await tempDir("rotta-nested-");
    const modules = join(project, "node_modules");
    // The project's own rotta, an earlier one with no platform package.
    await installLauncher(join(modules, "rotta"));
    const nested = join(modules, "tool", "node_modules", "rotta");
    await installLauncher(nested);
    await installPlatform(modules, host!);
    const result = await runProgram(join(nested, "bin", "rotta"), ["y"], { env });
    assert.strictEqual(result.code, 3, result.stderr);
    assert.strictEqual(result.stdout, `${host}\ny\n`);
  });

  it.runIf(host === "darwin-arm64")(
    "runs the darwin-x64 binary on Apple silicon when that's the one installed",
    async () => {
      const modules = join(await tempDir("rotta-x64-"), "node_modules");
      await installLauncher(join(modules, "rotta"));
      await installPlatform(modules, "darwin-x64");
      const result = await runProgram(join(modules, "rotta", "bin", "rotta"), [], { env });
      assert.strictEqual(result.code, 3, result.stderr);
      assert.strictEqual(result.stdout, "darwin-x64\n");
    },
  );

  it("names the other ways to install rotta when no binary is installed", async () => {
    const modules = join(await tempDir("rotta-missing-"), "node_modules");
    await installLauncher(join(modules, "rotta"));
    // Another platform's binary doesn't count.
    await installPlatform(modules, host === "linux-arm64" ? "linux-x64" : "linux-arm64");
    const result = await runProgram(join(modules, "rotta", "bin", "rotta"), ["--version"], { env });
    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.stdout, "");
    assert.include(result.stderr, platformPackage(host!));
    assert.include(
      result.stderr,
      "https://raw.githubusercontent.com/michaeldwan/rotta/main/install.sh",
    );
    assert.include(result.stderr, "mise use -g github:michaeldwan/rotta");
    assert.include(result.stderr, `rotta-${host}`);
  });
});
