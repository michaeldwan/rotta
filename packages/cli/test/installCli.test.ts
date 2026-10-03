// scripts/install-cli's refusals, which it checks before it builds anything,
// and its recovery from a failed build.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAssetsModule } from "@things/web/assets-module";
import { assert, describe, it } from "vitest";
import {
  fakeLaunchctl,
  freePort,
  tempDir as makeTempDir,
  track,
  waitForServer,
} from "./processes.ts";

const script = fileURLToPath(new URL("../../../scripts/install-cli", import.meta.url));

const tempDir = () => makeTempDir("things-install-");

const install = (
  installDir: string,
  binDir: string,
  {
    webAssets,
    executable = script,
    env = {},
  }: { webAssets?: string; executable?: string; env?: Record<string, string> } = {},
) => {
  const args = [...(webAssets ? ["--web-assets", webAssets] : []), installDir, binDir];
  const child = track(
    spawn(executable, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }),
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise<{ code: number | null; stderr: string }>((resolve) =>
    child.once("close", (code) => resolve({ code, stderr })),
  );
};

/** A bin dir holding an unrelated executable at things. */
const binWithUnrelatedExecutable = async () => {
  const bin = await tempDir();
  await writeFile(join(bin, "things"), "unrelated executable");
  return bin;
};

/** A main.js that starts the way bundle.ts's output does, and prints THINGS_EXECUTABLE. */
const stubMain =
  "#!/usr/bin/env node\n// things CLI, built by packages/cli/scripts/bundle.ts\nconsole.log(process.env.THINGS_EXECUTABLE);\n";

/**
 * A checkout holding a copy of install-cli and a stub bundle.ts that takes no
 * --web-assets, and fails after creating its out dir when FAIL_BUNDLE is set. It
 * isolates shell handling from the default SPA build, which a fresh test
 * checkout needn't have; the integration case uses the real bundle.
 */
const stubCheckout = async () => {
  const root = await tempDir();
  const scripts = join(root, "scripts");
  const bundler = join(root, "packages", "cli", "scripts");
  await mkdir(scripts);
  await mkdir(bundler, { recursive: true });
  const executable = join(scripts, "install-cli");
  await writeFile(executable, await readFile(script), { mode: 0o755 });
  await writeFile(
    join(bundler, "bundle.ts"),
    `import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
assert.equal(process.argv.length, 3);
const out = process.argv[2];
mkdirSync(out);
if (process.env.FAIL_BUNDLE) process.exit(1);
writeFileSync(join(out, "main.js"), ${JSON.stringify(stubMain)});
`,
  );
  return { root, executable };
};

describe("scripts/install-cli", () => {
  it("passes default bundle arguments on the system bash without a dashboard override", async () => {
    const { root, executable } = await stubCheckout();
    const share = join(root, "install");
    const bin = join(root, "bin");
    const result = await install(share, bin, { executable });
    assert.strictEqual(result.code, 0, result.stderr);
    assert.isTrue(existsSync(join(share, "main.js")));
    assert.isTrue(existsSync(join(bin, "things")));
    assert.deepStrictEqual(await readdir(bin), ["things"]);
    // The launcher passes its own path to the CLI.
    const run = spawnSync(join(bin, "things"), [], {
      env: { ...process.env, THINGS_EXECUTABLE: "inherited" },
      encoding: "utf8",
    });
    assert.strictEqual(run.stdout, `${join(bin, "things")}\n`, run.stderr);
  });

  it("removes its staging paths after a failed bundle, so a retry installs", async () => {
    const { root, executable } = await stubCheckout();
    const share = join(root, "install");
    const bin = join(root, "bin");
    assert.strictEqual((await install(share, bin, { executable })).code, 0);

    const failed = await install(share, bin, { executable, env: { FAIL_BUNDLE: "1" } });
    assert.strictEqual(failed.code, 1);
    assert.isFalse(existsSync(`${share}.new`));
    assert.isTrue(existsSync(join(share, "main.js")));

    const retry = await install(share, bin, { executable });
    assert.strictEqual(retry.code, 0, retry.stderr);
    assert.deepStrictEqual(await readdir(bin), ["things"]);
    assert.deepStrictEqual((await readdir(root)).toSorted(), [
      "bin",
      "install",
      "packages",
      "scripts",
    ]);
  });

  it("refuses an unrelated executable whether or not an adjacent file exists", async () => {
    for (const adjacentFileExists of [false, true]) {
      const dir = await tempDir();
      const share = join(dir, "cli");
      const bin = await binWithUnrelatedExecutable();
      if (adjacentFileExists) await writeFile(join(bin, "keep.txt"), "leave this alone");

      const result = await install(share, bin);
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, "isn't this script's launcher");
      assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "unrelated executable");
      assert.strictEqual(existsSync(join(bin, "keep.txt")), adjacentFileExists);
      if (adjacentFileExists) {
        assert.strictEqual(await readFile(join(bin, "keep.txt"), "utf8"), "leave this alone");
      }
      assert.isFalse(existsSync(share));
      assert.isFalse(existsSync(`${share}.new`));
    }
  });

  it("refuses an install-directory symlink without replacing its target", async () => {
    const root = await tempDir();
    const target = join(root, "original");
    await mkdir(target);
    await writeFile(join(target, "keep"), "unrelated");
    const share = join(root, "cli");
    await symlink(target, share);
    const result = await install(share, join(root, "bin"));
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "is a symlink");
    assert.strictEqual(await readlink(share), target);
    assert.strictEqual(await readFile(join(target, "keep"), "utf8"), "unrelated");
  });

  it("refuses launcher symlinks, including a dangling one, without changing their target", async () => {
    const root = await tempDir();
    const target = join(root, "original");
    await writeFile(target, "# things launcher, written by scripts/install-cli\nkeep");
    for (const linkTarget of [target, join(root, "missing")]) {
      const bin = await tempDir();
      await symlink(linkTarget, join(bin, "things"));
      const result = await install(join(root, "cli"), bin);
      assert.strictEqual(result.code, 1);
      assert.include(result.stderr, "isn't this script's launcher");
      assert.strictEqual(await readlink(join(bin, "things")), linkTarget);
      assert.strictEqual(
        await readFile(target, "utf8"),
        "# things launcher, written by scripts/install-cli\nkeep",
      );
    }
  });

  it("installs and reinstalls a standalone scratch launcher", async () => {
    const root = await tempDir();
    const share = join(root, "cli");
    const bin = join(root, "bin");
    const site = join(root, "site");
    const assets = join(root, "assets.js");
    const store = join(root, "store");
    await mkdir(site);
    await writeFile(join(site, "index.html"), "<!doctype html><title>scratch</title>");
    writeAssetsModule(site, assets);
    for (let i = 0; i < 2; i++) {
      const result = await install(share, bin, { webAssets: assets });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.deepStrictEqual(await readdir(bin), ["things"]);
    }
    // Exercise the launcher, not just the bundle, outside this checkout.
    const port = await freePort();
    const child = track(
      spawn(join(bin, "things"), ["serve", "--dir", store], {
        cwd: root,
        env: { ...process.env, THINGS_WEB_PORT: String(port) },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
    await waitForServer({ child, exited, stdout: () => "", stderr: () => stderr }, store);
    const response = await fetch(`http://127.0.0.1:${port}/`);
    assert.strictEqual(response.status, 200);
    child.kill("SIGTERM");
    assert.strictEqual(await exited, 0, stderr);

    // The launcher's things service installs a LaunchAgent that runs the
    // launcher, into a scratch home, with a launchctl that records its calls.
    const home = join(root, "home");
    await mkdir(home);
    const launchctl = await fakeLaunchctl();
    const env = { ...process.env, HOME: home, PATH: launchctl.path, THINGS_WEB_PORT: String(port) };
    const found = spawnSync("sh", ["-c", "command -v launchctl"], { env, encoding: "utf8" });
    assert.strictEqual(found.stdout.trim(), join(launchctl.bin, "launchctl"));
    const service = (...args: Array<string>) =>
      spawnSync(join(bin, "things"), ["service", ...args], { cwd: root, env, encoding: "utf8" });
    const plist = join(home, "Library", "LaunchAgents", "dev.things.serve.plist");

    const installed = service("install", "--dir", store);
    if (process.platform !== "darwin") {
      assert.strictEqual(installed.status, 1);
      assert.include(installed.stderr, "macOS");
      assert.isFalse(existsSync(plist));
      assert.deepStrictEqual(await launchctl.calls(), []);
      return;
    }
    assert.strictEqual(installed.status, 0, installed.stderr);
    const lint = spawnSync("plutil", ["-lint", plist], { encoding: "utf8" });
    assert.strictEqual(lint.status, 0, lint.stdout);
    const json = spawnSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" });
    const agent = JSON.parse(json.stdout) as Record<string, unknown>;
    assert.deepStrictEqual(agent["ProgramArguments"], [join(bin, "things"), "serve"]);
    assert.deepStrictEqual(agent["EnvironmentVariables"], {
      THINGS_DIR: store,
      THINGS_WEB_PORT: String(port),
    });
    assert.isTrue(agent["RunAtLoad"]);
    assert.isTrue(agent["KeepAlive"]);
    const uid = process.getuid?.();
    assert.deepStrictEqual(await launchctl.calls(), [
      `print gui/${uid}/dev.things.serve`,
      `bootstrap gui/${uid} ${plist}`,
    ]);

    const uninstalled = service("uninstall");
    assert.strictEqual(uninstalled.status, 0, uninstalled.stderr);
    assert.isFalse(existsSync(plist));
  });

  it("replaces an install from before the bundle marker, with package.json and prime/ beside main.js", async () => {
    const { root, executable } = await stubCheckout();
    const share = join(root, "install");
    await mkdir(join(share, "prime"), { recursive: true });
    await mkdir(join(share, "web", "dist"), { recursive: true });
    await writeFile(join(share, "main.js"), "console.log('earlier CLI');");
    await writeFile(join(share, "package.json"), '{\n  "name": "@michaeldwan/things"\n}\n');
    await writeFile(join(share, "prime", "header.md"), "earlier prime");

    const result = await install(share, join(root, "bin"), { executable });

    assert.strictEqual(result.code, 0, result.stderr);
    assert.deepStrictEqual(await readdir(share), ["main.js"]);
    assert.strictEqual(await readFile(join(share, "main.js"), "utf8"), stubMain);
  });

  it("refuses an install dir whose main.js isn't the bundle's, and changes nothing", async () => {
    const share = await tempDir();
    await writeFile(join(share, "main.js"), "console.log('another program');");
    const bin = await tempDir();

    const result = await install(share, bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't an earlier install");
    assert.strictEqual(
      await readFile(join(share, "main.js"), "utf8"),
      "console.log('another program');",
    );
    assert.deepStrictEqual(await readdir(bin), []);
  });

  it("refuses occupied staging paths instead of deleting unrelated files", async () => {
    const root = await tempDir();
    const share = join(root, "cli");
    const bin = join(root, "bin");
    await mkdir(`${share}.new`);
    await writeFile(join(`${share}.new`, "keep"), "unrelated");
    const result = await install(share, bin);
    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "staging path already exists");
    assert.strictEqual(await readFile(join(`${share}.new`, "keep"), "utf8"), "unrelated");
    assert.isFalse(existsSync(join(bin, "things")));
  });

  it("refuses an install dir holding files it didn't install, and changes nothing", async () => {
    // The install destination contains unrelated plugin files.
    const share = await tempDir();
    await mkdir(join(share, "plugins"));
    await writeFile(join(share, "plugins", "marketplace.json"), "{}");
    const bin = await binWithUnrelatedExecutable();

    const result = await install(share, bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't an earlier install");
    assert.strictEqual(await readFile(join(share, "plugins", "marketplace.json"), "utf8"), "{}");
    assert.deepStrictEqual((await readdir(share)).toSorted(), ["plugins"]);
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "unrelated executable");
    assert.deepStrictEqual(await readdir(bin), ["things"]);
  });

  it("refuses an earlier install with files beside it, and changes nothing", async () => {
    // The layout an install into ~/.local/share/things itself would leave.
    const share = await tempDir();
    await writeFile(join(share, "main.js"), "");
    await writeFile(join(share, "package.json"), '{\n  "name": "@michaeldwan/things"\n}\n');
    await mkdir(join(share, "plugins"));
    await writeFile(join(share, "plugins", "marketplace.json"), "{}");
    const bin = await binWithUnrelatedExecutable();

    const result = await install(share, bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't an earlier install");
    assert.strictEqual(await readFile(join(share, "plugins", "marketplace.json"), "utf8"), "{}");
    assert.deepStrictEqual((await readdir(share)).toSorted(), [
      "main.js",
      "package.json",
      "plugins",
    ]);
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "unrelated executable");
  });

  it("refuses an install dir that is a file", async () => {
    const parent = await tempDir();
    await writeFile(join(parent, "cli"), "a file");
    const bin = await binWithUnrelatedExecutable();

    const result = await install(join(parent, "cli"), bin);

    assert.strictEqual(result.code, 1);
    assert.include(result.stderr, "isn't a directory");
    assert.strictEqual(await readFile(join(parent, "cli"), "utf8"), "a file");
    assert.strictEqual(await readFile(join(bin, "things"), "utf8"), "unrelated executable");
  });
});
